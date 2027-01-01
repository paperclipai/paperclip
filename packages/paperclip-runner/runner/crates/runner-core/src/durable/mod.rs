mod ordinary_label_values;
mod runner;
mod state;
mod transport;

use std::error::Error;
use std::fmt::{self, Display, Formatter};
use std::path::PathBuf;
use std::time::Duration;

use sha2::{Digest, Sha256};

use crate::stable_identity::{is_stable_id, DURABLE_STABLE_ID_CHARS, SHORT_STABLE_ID_CHARS};

pub use runner::{
    run_durable_runner, run_durable_runner_with_host_control, CommandExecution, CommandExecutor,
    PolledEvent, TerminalDeliveryReconciliation,
};
pub(crate) use state::{
    create_private_temporary_file, open_private_regular_file, redact_sensitive_text_values,
    redact_text, sanitize_value, validate_external_assignment_payload,
    validate_semantic_tool_input, verify_private_directory,
};
pub use state::{
    Command, CommandDisposition, DurableState, DurableStateStore, EventPriority,
    StoredCommandResult, StoredOutboxEvent,
};
pub(crate) use transport::current_unix_ms;

pub const PROTOCOL: &str = "paperclip.runner";
pub const PROTOCOL_MIN_VERSION: u64 = 1;
pub const PROTOCOL_VERSION: u64 = 3;
pub const BOOTSTRAP_TICKET_ENV: &str = "PAPERCLIP_RUNNER_BOOTSTRAP_TICKET";
pub const DEFAULT_CONTROLLER_SILENCE: Duration = Duration::from_secs(90);
const MAX_OUTBOX_BYTES: usize = 512 * 1024 * 1024;
const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;

/// Redacts and bounds a diagnostic before a process boundary may persist it.
pub fn redact_diagnostic_text(input: &str) -> String {
    state::redact_text(input)
}

/// Saved provider state was written under a launch or provider profile that
/// this runner cannot adopt. The outcome is deterministic for this runner
/// build: retrying the same restore cannot succeed.
pub const PROVIDER_STATE_INCOMPATIBLE: &str = "provider_state_incompatible";

/// The runner refused to attach a new run to a saved provider session because
/// the durable provider profile or a protected launch argument would change.
/// The refusal leaves the saved state unchanged and repeats on every retry.
pub const PROVIDER_ATTACH_REFUSED: &str = "provider_attach_refused";

/// The saved provider session still owns a side-effecting tool call without a
/// recorded result. Replacing the session could repeat or lose that action.
pub const PROVIDER_SIDE_EFFECT_PENDING: &str = "provider_side_effect_pending";

/// The runner closed this run's provider session after a turn start whose
/// prompt may have reached the provider. No later `turn.start` of the same run
/// can reopen it; only a new run's attachment can. Resending could duplicate
/// the prompt, so the controller stops same-run retries and offers Retry.
pub const PROVIDER_SESSION_CLOSED: &str = "provider_session_closed";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DurableRunnerError(
    String,
    Option<serde_json::Value>,
    Option<&'static str>,
    Option<serde_json::Value>,
);

impl DurableRunnerError {
    pub fn invalid(message: impl Into<String>) -> Self {
        Self(message.into(), None, None, None)
    }

    /// See [`crate::local_runner::LocalRunnerError::with_sidecar_rejection`].
    pub fn with_sidecar_rejection(mut self, detail: Option<serde_json::Value>) -> Self {
        self.3 = detail;
        self
    }

    pub fn sidecar_rejection(&self) -> Option<serde_json::Value> {
        self.3.clone()
    }

    pub fn with_provider_failure(mut self, value: Option<serde_json::Value>) -> Self {
        self.1 = crate::provider_failure::validated_provider_failure(value);
        self
    }

    pub fn provider_failure(&self) -> Option<serde_json::Value> {
        self.1.clone()
    }

    /// Adds a closed failure class that the controller reads from the command
    /// result instead of parsing the message.
    pub fn with_classification(mut self, classification: &'static str) -> Self {
        self.2 = Some(classification);
        self
    }

    pub fn classification(&self) -> Option<&'static str> {
        self.2
    }
}

impl Display for DurableRunnerError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl Error for DurableRunnerError {}

#[derive(Debug)]
struct Secret(Vec<u8>);

impl Secret {
    fn new(value: String) -> Self {
        Self(value.into_bytes())
    }

    fn expose(&self) -> Result<&str, DurableRunnerError> {
        std::str::from_utf8(&self.0)
            .map_err(|_| DurableRunnerError::invalid("transport credential is not valid UTF-8"))
    }
}

impl Drop for Secret {
    fn drop(&mut self) {
        self.0.fill(0);
    }
}

#[derive(Debug)]
pub struct BootstrapTicket(Secret);

impl BootstrapTicket {
    pub fn new(value: String) -> Result<Self, DurableRunnerError> {
        if value.trim().is_empty() {
            return Err(DurableRunnerError::invalid(
                "bootstrap ticket must not be empty",
            ));
        }
        Ok(Self(Secret::new(value)))
    }

    fn expose(&self) -> Result<&str, DurableRunnerError> {
        self.0.expose()
    }
}

pub fn capture_bootstrap_ticket() -> Result<Option<BootstrapTicket>, DurableRunnerError> {
    let value = match std::env::var(BOOTSTRAP_TICKET_ENV) {
        Ok(value) => value,
        Err(std::env::VarError::NotPresent) => return Ok(None),
        Err(error) => {
            return Err(DurableRunnerError::invalid(format!(
                "failed to read bootstrap ticket: {error}"
            )))
        }
    };
    std::env::remove_var(BOOTSTRAP_TICKET_ENV);
    BootstrapTicket::new(value).map(Some)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct QualifiedLaunchArtifact {
    pub path: PathBuf,
    pub sha256: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AcpxLaunchProfile {
    pub authority_digest: String,
    pub command: PathBuf,
    pub args: Vec<String>,
    pub artifacts: Vec<QualifiedLaunchArtifact>,
    pub candidate_admission: Option<crate::acpx_candidate_admission::AcpxCandidateAdmission>,
}

impl AcpxLaunchProfile {
    pub fn canonical_digest(&self) -> Result<String, DurableRunnerError> {
        fn update(hasher: &mut Sha256, value: &[u8]) {
            hasher.update((value.len() as u64).to_be_bytes());
            hasher.update(value);
        }

        let mut artifacts = self.artifacts.iter().collect::<Vec<_>>();
        artifacts.sort_by(|left, right| left.path.cmp(&right.path));
        let mut digest = Sha256::new();
        update(&mut digest, b"paperclip.runner.acpx-launch-profile.v1");
        update(&mut digest, self.authority_digest.as_bytes());
        update(
            &mut digest,
            self.command
                .to_str()
                .ok_or_else(|| {
                    DurableRunnerError::invalid(
                        "ACPX launch profile command path must be valid UTF-8",
                    )
                })?
                .as_bytes(),
        );
        update(&mut digest, &(self.args.len() as u64).to_be_bytes());
        for argument in &self.args {
            update(&mut digest, argument.as_bytes());
        }
        update(&mut digest, &(artifacts.len() as u64).to_be_bytes());
        for artifact in artifacts {
            update(
                &mut digest,
                artifact
                    .path
                    .to_str()
                    .ok_or_else(|| {
                        DurableRunnerError::invalid(
                            "ACPX launch artifact paths must be valid UTF-8",
                        )
                    })?
                    .as_bytes(),
            );
            update(&mut digest, artifact.sha256.as_bytes());
        }
        if let Some(admission) = &self.candidate_admission {
            update(&mut digest, b"paperclip.acpx-candidate-admission.v1");
            update(
                &mut digest,
                &serde_json::to_vec(admission).map_err(|_| {
                    DurableRunnerError::invalid(
                        "ACPX candidate admission could not be bound to launch identity",
                    )
                })?,
            );
        }
        Ok(format!("sha256:{:x}", digest.finalize()))
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OpenCodeLaunchProfile {
    pub command: QualifiedLaunchArtifact,
    pub proxy_script: QualifiedLaunchArtifact,
    pub executable: QualifiedLaunchArtifact,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CursorCloudLaunchProfile {
    pub command: QualifiedLaunchArtifact,
    pub proxy_script: QualifiedLaunchArtifact,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DurableRunnerConfig {
    pub connect_url: String,
    pub ca_bundle_path: Option<PathBuf>,
    pub state_dir: PathBuf,
    pub runner_instance_id: String,
    pub environment_lease_id: String,
    pub run_id: String,
    pub normalized_session_id: String,
    pub turn_id: String,
    pub item_id: String,
    pub runner_version: String,
    pub runner_digest: String,
    pub acpx_launch_profile: Option<AcpxLaunchProfile>,
    pub opencode_launch_profile: Option<OpenCodeLaunchProfile>,
    pub cursor_cloud_launch_profile: Option<CursorCloudLaunchProfile>,
    pub max_outbox_bytes: usize,
    pub p0_reserve_bytes: usize,
    pub max_frame_bytes: usize,
    pub reconnect_delay: Duration,
    pub reconnect_grace: Option<Duration>,
    /// Zero disables the total process lifetime limit.
    pub max_runtime: Duration,
    /// The controller launched this Runner for one run (`--lifecycle-mode
    /// per_turn`): the process exits with its run, so nothing reuses a provider
    /// generation prepared after its turn settles.
    pub turn_scoped: bool,
    pub controller_silence: Duration,
}

impl DurableRunnerConfig {
    pub fn validate(&self) -> Result<(), DurableRunnerError> {
        for (name, value) in [
            ("connect_url", self.connect_url.as_str()),
            ("runner_instance_id", self.runner_instance_id.as_str()),
            ("environment_lease_id", self.environment_lease_id.as_str()),
            ("run_id", self.run_id.as_str()),
            ("normalized_session_id", self.normalized_session_id.as_str()),
            ("turn_id", self.turn_id.as_str()),
            ("item_id", self.item_id.as_str()),
            ("runner_version", self.runner_version.as_str()),
            ("runner_digest", self.runner_digest.as_str()),
        ] {
            if value.is_empty() || value.len() > 512 || value.chars().any(char::is_control) {
                return Err(DurableRunnerError::invalid(format!(
                    "{name} must be a non-empty bounded string without control characters"
                )));
            }
        }
        for (name, value, max_chars) in [
            ("run_id", self.run_id.as_str(), SHORT_STABLE_ID_CHARS),
            (
                "normalized_session_id",
                self.normalized_session_id.as_str(),
                SHORT_STABLE_ID_CHARS,
            ),
            ("turn_id", self.turn_id.as_str(), DURABLE_STABLE_ID_CHARS),
            ("item_id", self.item_id.as_str(), DURABLE_STABLE_ID_CHARS),
        ] {
            if !is_stable_id(value, max_chars) {
                return Err(DurableRunnerError::invalid(format!(
                    "{name} must be a stable identity no longer than {max_chars} characters"
                )));
            }
        }
        if self.max_outbox_bytes == 0
            || self.max_outbox_bytes > MAX_OUTBOX_BYTES
            || self.p0_reserve_bytes >= self.max_outbox_bytes
        {
            return Err(DurableRunnerError::invalid(
                "P0 reserve must be smaller than an outbox limit no larger than 512 MiB",
            ));
        }
        if !(1024..=MAX_FRAME_BYTES).contains(&self.max_frame_bytes) {
            return Err(DurableRunnerError::invalid(
                "transport frame limit must be between 1 KiB and 16 MiB",
            ));
        }
        if self.reconnect_delay.is_zero() || self.reconnect_delay > Duration::from_secs(60) {
            return Err(DurableRunnerError::invalid(
                "reconnect delay must be between one millisecond and 60 seconds",
            ));
        }
        if self.controller_silence < Duration::from_millis(100)
            || self.controller_silence > Duration::from_secs(3600)
        {
            return Err(DurableRunnerError::invalid(
                "controller silence must be between 100 milliseconds and one hour",
            ));
        }
        if self.reconnect_grace.is_some_and(|grace| grace.is_zero()) {
            return Err(DurableRunnerError::invalid(
                "reconnect grace must be non-zero when configured",
            ));
        }
        if let Some(profile) = self.acpx_launch_profile.as_ref() {
            if let Some(admission) = &profile.candidate_admission {
                admission
                    .validate_binding(
                        &admission.agent,
                        &admission.model,
                        &self.run_id,
                        &self.normalized_session_id,
                    )
                    .map_err(|error| DurableRunnerError::invalid(error.to_string()))?;
            }
            if profile.authority_digest.len() != 71
                || !profile.authority_digest.starts_with("sha256:")
                || !profile.authority_digest[7..]
                    .bytes()
                    .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
                || !profile.command.is_absolute()
                || profile.command.to_str().is_none()
                || profile.args.len() > 32
                || profile.args.iter().any(|argument| {
                    argument.is_empty() || argument.len() > 4_096 || argument.contains('\0')
                })
                || profile.artifacts.is_empty()
                || profile.artifacts.len() > 8
                || profile.artifacts.iter().any(|artifact| {
                    !artifact.path.is_absolute()
                        || artifact.path.to_str().is_none()
                        || artifact.sha256.len() != 71
                        || !artifact.sha256.starts_with("sha256:")
                        || !artifact.sha256[7..]
                            .bytes()
                            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
                })
                || !profile
                    .artifacts
                    .iter()
                    .any(|artifact| artifact.path == profile.command)
                || profile
                    .artifacts
                    .iter()
                    .enumerate()
                    .any(|(index, artifact)| {
                        profile.artifacts[..index]
                            .iter()
                            .any(|prior| prior.path == artifact.path)
                    })
            {
                return Err(DurableRunnerError::invalid(
                    "ACPX runner launch profile is malformed",
                ));
            }
        }
        if let Some(profile) = self.opencode_launch_profile.as_ref() {
            let artifacts = [&profile.command, &profile.proxy_script, &profile.executable];
            if artifacts.iter().any(|artifact| {
                !artifact.path.is_absolute()
                    || artifact.path.to_str().is_none()
                    || artifact.sha256.len() != 71
                    || !artifact.sha256.starts_with("sha256:")
                    || !artifact.sha256[7..]
                        .bytes()
                        .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
            }) || profile.command.path == profile.proxy_script.path
                || profile.command.path == profile.executable.path
                || profile.proxy_script.path == profile.executable.path
            {
                return Err(DurableRunnerError::invalid(
                    "OpenCode runner launch profile is malformed",
                ));
            }
        }
        if let Some(profile) = self.cursor_cloud_launch_profile.as_ref() {
            if [&profile.command, &profile.proxy_script]
                .iter()
                .any(|artifact| {
                    !artifact.path.is_absolute()
                        || artifact.path.to_str().is_none()
                        || artifact.sha256.len() != 71
                        || !artifact.sha256.starts_with("sha256:")
                        || !artifact.sha256[7..]
                            .bytes()
                            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
                })
                || profile.command.path == profile.proxy_script.path
            {
                return Err(DurableRunnerError::invalid(
                    "Cursor Cloud runner launch profile is malformed",
                ));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config() -> DurableRunnerConfig {
        DurableRunnerConfig {
            connect_url: "ws://127.0.0.1/runner".to_owned(),
            ca_bundle_path: None,
            state_dir: PathBuf::from("state"),
            runner_instance_id: "runner-1".to_owned(),
            environment_lease_id: "lease-1".to_owned(),
            run_id: "run-1".to_owned(),
            normalized_session_id: "session-1".to_owned(),
            turn_id: "turn-1".to_owned(),
            item_id: "item-1".to_owned(),
            runner_version: "1.0.0".to_owned(),
            runner_digest: "sha256:digest".to_owned(),
            acpx_launch_profile: None,
            opencode_launch_profile: None,
            cursor_cloud_launch_profile: None,
            max_outbox_bytes: 1024 * 1024,
            p0_reserve_bytes: 64 * 1024,
            max_frame_bytes: 64 * 1024,
            reconnect_delay: Duration::from_millis(1),
            reconnect_grace: None,
            max_runtime: Duration::from_secs(60),
            turn_scoped: false,
            controller_silence: crate::durable::DEFAULT_CONTROLLER_SILENCE,
        }
    }

    #[test]
    #[cfg(any(
        all(target_os = "macos", target_arch = "aarch64"),
        all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        )
    ))]
    fn candidate_launch_digest_binds_authority_and_config_binds_actual_identity() {
        let mut profile = AcpxLaunchProfile {
            authority_digest: format!("sha256:{}", "a".repeat(64)),
            command: PathBuf::from("/qualified/node"),
            args: vec!["/qualified/sidecar.cjs".to_owned()],
            artifacts: vec![QualifiedLaunchArtifact {
                path: PathBuf::from("/qualified/node"),
                sha256: format!("sha256:{}", "b".repeat(64)),
            }],
            candidate_admission: None,
        };
        let ordinary = profile.canonical_digest().unwrap();
        assert_eq!(
            ordinary,
            "sha256:652c2eb4b49d3a38b028ea5a9803a91188c14a283f1bb478d823681b95be69c6"
        );
        profile.candidate_admission = Some(crate::acpx_candidate_admission::test_admission(
            "run-1",
            "session-1",
        ));
        let candidate = profile.canonical_digest().unwrap();
        assert_ne!(ordinary, candidate);
        let mut config = config();
        config.acpx_launch_profile = Some(AcpxLaunchProfile {
            candidate_admission: None,
            ..profile.clone()
        });
        config.validate().unwrap();
        // Released Antigravity rejects any candidate grant attached to config.
        config.acpx_launch_profile = Some(profile.clone());
        assert!(config.validate().is_err());
        config.run_id = "wrong-run".to_owned();
        assert!(config.validate().is_err());
        profile.candidate_admission.as_mut().unwrap().company_id = "company-2".to_owned();
        assert_ne!(candidate, profile.canonical_digest().unwrap());
        profile.candidate_admission = None;
        assert_eq!(ordinary, profile.canonical_digest().unwrap());
    }

    #[test]
    fn validates_durable_event_identity_boundaries() {
        let mut boundary = config();
        boundary.run_id = "r".repeat(SHORT_STABLE_ID_CHARS);
        boundary.normalized_session_id = "s".repeat(SHORT_STABLE_ID_CHARS);
        boundary.turn_id = "t".repeat(DURABLE_STABLE_ID_CHARS);
        boundary.item_id = "i".repeat(DURABLE_STABLE_ID_CHARS);
        boundary.validate().unwrap();

        for (field, invalid) in [
            ("run_id", "run 1".to_owned()),
            ("normalized_session_id", "session/1".to_owned()),
            ("turn_id", "_turn-1".to_owned()),
            ("item_id", "itém-1".to_owned()),
            ("run_id", "r".repeat(SHORT_STABLE_ID_CHARS + 1)),
            ("turn_id", "t".repeat(DURABLE_STABLE_ID_CHARS + 1)),
        ] {
            let mut invalid_config = config();
            match field {
                "run_id" => invalid_config.run_id = invalid,
                "normalized_session_id" => invalid_config.normalized_session_id = invalid,
                "turn_id" => invalid_config.turn_id = invalid,
                "item_id" => invalid_config.item_id = invalid,
                _ => unreachable!(),
            }
            let error = invalid_config.validate().unwrap_err().to_string();
            assert!(error.contains(field), "{error}");
            assert!(error.contains("stable identity"), "{error}");
        }
    }
}
