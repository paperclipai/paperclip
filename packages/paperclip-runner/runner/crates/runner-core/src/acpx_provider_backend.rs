use crate::generated_acpx_profiles::{
    acpx_release_profile, ACPX_DRIVER_KIND, QUALIFIED_ACPX_VERSION,
};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::fs::{self, DirBuilder, File};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::acpx_provider_capabilities::{run_attachment_policy, RunAttachmentPolicy};
use crate::acpx_provider_session::{
    goal_is_dormant, validate_session_open_frame_budget, AcpxPermissionMode,
    AcpxProviderRuntimePolicy, AcpxProviderSession, AcpxProviderSessionConfig,
    AcpxProviderSessionIdentity, AcpxSessionOpenFrameParams, AcpxTurnControlCapabilities,
    LiveRequestSnapshot, PiThinkingLevel,
};
use crate::acpx_sidecar_transport::{AcpxSidecarTransport, AcpxSidecarTransportConfig};
use crate::acpx_turn_dispatch::{read_turn_dispatch_journal, TurnDispatchEvidence};
#[cfg(test)]
use crate::durable::QualifiedLaunchArtifact;
use crate::durable::{
    create_private_temporary_file, open_private_regular_file, verify_private_directory,
    AcpxLaunchProfile, Command, CommandExecution, CommandExecutor, DurableRunnerConfig,
    DurableRunnerError, EventPriority, PolledEvent, PROVIDER_SESSION_CLOSED,
    PROVIDER_STATE_INCOMPATIBLE,
};
use crate::generated_acpx_sidecar_contract::GeneratedAcpxSidecarCommand;
use crate::process_supervisor::{VerifiedProcessArgument, VerifiedProcessLaunch};
use crate::provider_bridge::{
    authorized_tool_catalog_digest, AuthorizedToolSet, ToolResult, TOOL_SET_SCHEMA,
};
use crate::provider_events::{
    project_acpx_state_event, AcpxEventProjectionContext, NormalizedProviderEvent,
};
use crate::qualified_launch::{verify_executable_launch_artifact, verify_launch_artifact};

#[path = "acpx_park_preparation.rs"]
mod park_preparation;
#[path = "acpx_provider_turn_wait.rs"]
mod provider_turn_wait;

fn bounded_turn_timing(response: &Value, elapsed: Duration) -> Value {
    let mut receipt = serde_json::Map::new();
    for key in [
        "statusMs",
        "statusOffsetMs",
        "promptMs",
        "promptOffsetMs",
        "sidecarMs",
    ] {
        if let Some(value) = response
            .get("timing")
            .and_then(|v| v.get(key))
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && *v >= 0.0 && *v <= 300_000.0)
        {
            receipt.insert(key.to_owned(), json!(value));
        }
    }
    receipt.insert("runnerMs".to_owned(), json!(elapsed.as_secs_f64() * 1000.0));
    Value::Object(receipt)
}

pub(crate) fn is_reserved_terminal_operation_id(operation_id: &str) -> bool {
    matches!(operation_id, "paperclip_finish" | "paperclip_block")
}
use crate::stable_identity::{is_stable_id, DURABLE_STABLE_ID_CHARS};

pub const ACPX_PROVIDER_STATE_FILE: &str = "acpx-provider-state.json";
const ACPX_PROVIDER_STATE_SCHEMA: &str = "paperclip.runner.acpx-provider-state.v3";
const MAX_PROVIDER_STATE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_PENDING_EVENTS: usize = 8_320;
// Matches the bounded number of pending ACPX tool calls.
const MAX_OPEN_SEMANTIC_CALLS: usize = 4_096;
const MAX_EVENTS_PER_POLL: usize = 128;
const LIVE_REQUEST_SNAPSHOT_TIME_LIMIT: Duration = Duration::from_secs(5);
const PROVIDER_LIFETIME_CONFIRMATION_TIMEOUT: Duration = Duration::from_secs(5);
const PROVIDER_LIFETIME_CONFIRMATION_RETRY: Duration = Duration::from_millis(10);

fn initial_event_sequence() -> u64 {
    1
}

fn event_id(sequence: u64) -> String {
    format!("acpx_provider_{sequence:016}")
}

fn event_sequence(value: &str) -> Option<u64> {
    let sequence = value.strip_prefix("acpx_provider_")?.parse().ok()?;
    (event_id(sequence) == value).then_some(sequence)
}

fn try_acquire_provider_lifetime_fence(
    candidates: [u16; 3],
) -> Result<Option<Vec<TcpListener>>, DurableRunnerError> {
    let mut listeners = Vec::with_capacity(2);
    for port in candidates {
        match TcpListener::bind(("127.0.0.1", port)) {
            Ok(listener) => {
                listeners.push(listener);
                if listeners.len() == 2 {
                    return Ok(Some(listeners));
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::AddrInUse => {}
            Err(error) => {
                return Err(DurableRunnerError::invalid(format!(
                    "failed to prove ACPX provider lifetime cleanup: {error}"
                )))
            }
        }
    }
    Ok(None)
}

fn turn_start_request(payload: &Value) -> Result<(&str, String), DurableRunnerError> {
    let text = payload
        .get("text")
        .and_then(Value::as_str)
        .ok_or_else(|| DurableRunnerError::invalid("turn.start payload.text is required"))?;
    let provider_turn_id = payload
        .get("turnId")
        .and_then(Value::as_str)
        .ok_or_else(|| DurableRunnerError::invalid("turn.start payload.turnId is required"))?
        .to_owned();
    if !is_stable_id(&provider_turn_id, DURABLE_STABLE_ID_CHARS) {
        return Err(DurableRunnerError::invalid(
            "turn.start payload.turnId is invalid",
        ));
    }
    Ok((text, provider_turn_id))
}

fn await_provider_lifetime_fence(
    candidates: [u16; 3],
) -> Result<Vec<TcpListener>, DurableRunnerError> {
    let deadline = Instant::now() + PROVIDER_LIFETIME_CONFIRMATION_TIMEOUT;
    loop {
        if let Some(listeners) = try_acquire_provider_lifetime_fence(candidates)? {
            return Ok(listeners);
        }
        if Instant::now() >= deadline {
            return Err(DurableRunnerError::invalid(
                "ACPX original provider lifetime remains active; provider exit is not confirmed",
            ));
        }
        std::thread::sleep(PROVIDER_LIFETIME_CONFIRMATION_RETRY);
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AcpxProviderDescriptor {
    kind: String,
    provider: String,
    driver: String,
    provider_version: String,
    agent: String,
    model: String,
    acpx_version: String,
    agent_server_package: String,
    agent_server_version: String,
    agent_runtime_package: Option<String>,
    agent_runtime_version: Option<String>,
    command_digest: String,
    sidecar_command: PathBuf,
    #[serde(default)]
    sidecar_args: Vec<String>,
    runtime_directory: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    harness_state_directory: Option<PathBuf>,
    normalized_session_id: String,
    run_id: String,
    cwd: String,
    #[serde(default)]
    instructions: String,
    permission_mode: AcpxPermissionMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pi_thinking_level: Option<PiThinkingLevel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    claude_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    grok_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    grok_disable_web_search: Option<bool>,
    permission_mode_pinned: bool,
    #[serde(default)]
    provider_policy: Option<AcpxProviderRuntimePolicy>,
    #[serde(default)]
    runtime_context: Value,
}

// Only controller-authenticated run grants move between provider lifetimes.
// Keep prompt, bundle/skill identities, assignment policy, and unknown fields
// in this comparison; a new filesystem copy is not a new provider profile.
fn runtime_context_session_identity(context: &Value) -> Option<Value> {
    let mut identity = context.clone();
    for pointer in [
        "/instructions/bundle/rootPath",
        "/instructions/workingCopy/rootPath",
    ] {
        if let Some(value) = identity.pointer_mut(pointer) {
            if !value.as_str().is_some_and(|path| !path.is_empty()) {
                return None;
            }
            *value = Value::Null;
        }
    }
    if let Some(skills) = identity.get_mut("skills").and_then(Value::as_array_mut) {
        for skill in skills {
            if let Some(value) = skill.pointer_mut("/bundle/rootPath") {
                if !value.as_str().is_some_and(|path| !path.is_empty()) {
                    return None;
                }
                *value = Value::Null;
            }
        }
    }
    if let Some(value) = identity.pointer_mut("/mcp/bindingId") {
        if !value.is_null() && !value.as_str().is_some_and(|binding| !binding.is_empty()) {
            return None;
        }
        *value = Value::Null;
    }
    Some(identity)
}

// Mirrors only the canonical asset suffix from composeNativeSystemInstructions.
// No replacement is allowed inside the prompt or a user's custom entry.
fn registered_asset_suffix(context: &Value) -> Option<String> {
    let instructions = context.get("instructions")?;
    let root = instructions.pointer("/bundle/rootPath")?.as_str()?;
    if root.is_empty() {
        return None;
    }
    let mut blocks = Vec::new();
    if let Some(copy) = instructions
        .get("workingCopy")
        .filter(|value| !value.is_null())
    {
        let path = copy.get("rootPath")?.as_str()?;
        let entry = copy.get("entryPath")?.as_str()?;
        if path.is_empty() || entry.is_empty() {
            return None;
        }
        blocks.push(if copy.get("kind").and_then(Value::as_str) == Some("agent_files") {
            format!("Your persistent agent directory (AGENT_HOME) is {path}. This is the current turn's copy; its absolute path may change between turns. In shell commands, use the current $AGENT_HOME environment variable instead of an absolute agent-directory path from an earlier turn. Your instruction entry is {entry}, relative to that directory. All supported files and subfolders there are restored across tasks and sessions, and collected after this provider stops. Write task deliverables in the task working directory. Only changed or deleted files synchronize; the last sync wins for the same file. Temporary copies are cleaned up without retaining file history. Check the save receipt before claiming persistence.")
        } else {
            format!("Your editable agent instruction file is {path}/{entry}. Edit this registered private copy normally. After this run stops, Paperclip saves changed content as a persistent revision if your responsible user still has permission and the baseline has not changed. Check the run's instruction-save receipt before claiming persistence. Conflicts are preserved for explicit resolution. Repository instruction files, skills, and this run's loaded prompt are separate and are not collected.")
        });
    }
    blocks.push(format!("Read-only instruction sibling root: {root}"));
    Some(blocks.join("\n\n"))
}

fn only_registered_asset_text_changed(
    current: &AcpxProviderDescriptor,
    prior: &AcpxProviderDescriptor,
) -> bool {
    if current.instructions == prior.instructions
        && current
            .runtime_context
            .pointer("/instructions/workingCopy/rootPath")
            == prior
                .runtime_context
                .pointer("/instructions/workingCopy/rootPath")
        && current
            .runtime_context
            .pointer("/instructions/bundle/rootPath")
            == prior
                .runtime_context
                .pointer("/instructions/bundle/rootPath")
    {
        return true;
    }
    let Some(current_suffix) = registered_asset_suffix(&current.runtime_context) else {
        return false;
    };
    let Some(prior_suffix) = registered_asset_suffix(&prior.runtime_context) else {
        return false;
    };
    current
        .instructions
        .strip_suffix(&format!("\n\n{current_suffix}"))
        .zip(
            prior
                .instructions
                .strip_suffix(&format!("\n\n{prior_suffix}")),
        )
        .is_some_and(|(current_prefix, prior_prefix)| current_prefix == prior_prefix)
}

// Earlier ACPX releases whose saved sessions this build continues. The current
// ACPX loads the session records they wrote, so a saved descriptor naming one
// is moved to the current release. The launch profile rebind and validation
// still decide whether that session resumes.
const CARRIED_ACPX_RELEASES: &[&str] = &["0.13.1"];

impl AcpxProviderDescriptor {
    fn carry_forward_acpx_release(&mut self) {
        if self.acpx_version == self.provider_version
            && CARRIED_ACPX_RELEASES.contains(&self.acpx_version.as_str())
        {
            self.acpx_version = QUALIFIED_ACPX_VERSION.to_owned();
            self.provider_version = QUALIFIED_ACPX_VERSION.to_owned();
        }
    }

    // Whether this build qualifies the release that the descriptor names.
    fn names_qualified_release(&self) -> bool {
        acpx_release_profile(&self.agent).is_some_and(|expected| {
            self.provider_version == QUALIFIED_ACPX_VERSION
                && self.acpx_version == QUALIFIED_ACPX_VERSION
                && self.agent_server_package == expected.agent_server_package
                && self.agent_server_version == expected.agent_server_version
                && self.agent_runtime_package.as_deref() == expected.agent_runtime_package
                && self.agent_runtime_version.as_deref() == expected.agent_runtime_version
                && self.command_digest == expected.command_digest
        })
    }

    fn supports_host_parking(&self) -> bool {
        matches!(
            self.agent.as_str(),
            "codex" | "claude" | "antigravity" | "grok"
        ) && self.names_qualified_release()
            && crate::acpx_candidate_admission::release_profile(&self.agent)
                .is_some_and(|profile| !profile.qualification_pending)
    }

    pub(super) fn supports_warm_continuation(&self) -> bool {
        self.mode.as_deref() != Some("swarm")
            && self.names_qualified_release()
            && crate::acpx_candidate_admission::release_profile(&self.agent)
                .is_some_and(|profile| !profile.qualification_pending)
    }

    fn validate_session(
        &self,
        context: &AcpxEventProjectionContext,
    ) -> Result<(), DurableRunnerError> {
        let expected = acpx_release_profile(&self.agent).ok_or_else(|| {
            DurableRunnerError::invalid("ACPX agent must name a known immutable profile")
        })?;
        if self.kind != "acpx"
            || self.provider != "acpx"
            || self.driver != ACPX_DRIVER_KIND
            || self.provider_version != QUALIFIED_ACPX_VERSION
            || self.acpx_version != QUALIFIED_ACPX_VERSION
            || self.model.trim().is_empty()
            || self.model.len() > 240
            || self.model.contains('\0')
            || ((self.agent == "pi") != self.pi_thinking_level.is_some())
            || self.claude_effort.as_ref().is_some_and(|effort| {
                self.agent != "claude"
                    || !matches!(effort.as_str(), "low" | "medium" | "high" | "xhigh" | "max")
            })
            || (self.grok_disable_web_search.is_some() && self.agent != "grok")
            || self.grok_effort.as_ref().is_some_and(|effort| {
                self.agent != "grok"
                    || !matches!(
                        effort.as_str(),
                        "minimal" | "low" | "medium" | "high" | "xhigh"
                    )
            })
            || self.mode.as_ref().is_some_and(|mode| {
                mode.trim().is_empty()
                    || mode.chars().count() > 240
                    || mode.chars().any(char::is_control)
            })
            || (expected.requires_provider_policy && self.provider_policy.is_none())
            || self.agent_server_package != expected.agent_server_package
            || self.agent_server_version != expected.agent_server_version
            || self.agent_runtime_package.as_deref() != expected.agent_runtime_package
            || self.agent_runtime_version.as_deref() != expected.agent_runtime_version
            || self.command_digest != expected.command_digest
        {
            return Err(DurableRunnerError::invalid(
                "ACPX provider descriptor does not match a qualified immutable profile",
            ));
        }
        if !self.permission_mode_pinned {
            return Err(DurableRunnerError::invalid(
                "ACPX permission mode must be pinned by runner policy",
            ));
        }
        if self.normalized_session_id != context.normalized_session_id {
            return Err(DurableRunnerError::invalid(
                "ACPX descriptor identity conflicts with the durable runner identity",
            ));
        }
        if self.run_id.is_empty()
            || self.run_id.len() > 160
            || !self.run_id.bytes().all(|value| {
                value.is_ascii_alphanumeric() || matches!(value, b'.' | b'_' | b':' | b'-')
            })
        {
            return Err(DurableRunnerError::invalid(
                "ACPX descriptor run identity is malformed",
            ));
        }
        if self.instructions.len() > 1024 * 1024 || self.instructions.contains('\0') {
            return Err(DurableRunnerError::invalid(
                "ACPX instructions exceed their bounded contract",
            ));
        }
        if !self.runtime_context.is_null() && !self.runtime_context.is_object() {
            return Err(DurableRunnerError::invalid(
                "ACPX runtimeContext must be an object or null",
            ));
        }
        Ok(())
    }

    fn validate(&self, context: &AcpxEventProjectionContext) -> Result<(), DurableRunnerError> {
        self.validate_session(context)?;
        if self.run_id != context.run_id {
            return Err(DurableRunnerError::invalid(
                "ACPX descriptor identity conflicts with the durable runner identity",
            ));
        }
        Ok(())
    }

    fn provider_tool_set(
        tool_set: &AuthorizedToolSet,
    ) -> Result<AuthorizedToolSet, DurableRunnerError> {
        // Keep the controller's full authority catalog durable so terminal
        // semantic results can be correlated through the reserved bridge.
        // The ACPX provider session receives only dynamic operations: its
        // reserved finish/block contract is runner-owned and validated by
        // AcpxProviderSession itself.
        let provider_operations = tool_set
            .operations
            .iter()
            .filter(|tool| !is_reserved_terminal_operation_id(&tool.operation_id))
            .cloned()
            .collect::<Vec<_>>();
        Ok(AuthorizedToolSet {
            schema: tool_set.schema.clone(),
            schema_version: tool_set.schema_version,
            catalog_digest: authorized_tool_catalog_digest(&provider_operations).map_err(
                |error| {
                    DurableRunnerError::invalid(format!(
                        "ACPX provider tool catalog is invalid: {error}"
                    ))
                },
            )?,
            operations: provider_operations,
        })
    }

    fn validate_session_open_frame_budget(
        &self,
        tool_set: &AuthorizedToolSet,
        expected_identity: Option<&AcpxProviderSessionIdentity>,
        candidate_admission: Option<&crate::acpx_candidate_admission::AcpxCandidateAdmission>,
    ) -> Result<(), DurableRunnerError> {
        let provider_tool_set = Self::provider_tool_set(tool_set)?;
        let system_instructions = crate::task_memory::instructions_with_memory_note(
            &self.instructions,
            crate::acpx_provider_session::MAX_SYSTEM_INSTRUCTIONS_BYTES,
        );
        validate_session_open_frame_budget(&AcpxSessionOpenFrameParams {
            runtime_directory: &self.runtime_directory,
            harness_state_directory: self.harness_state_directory.as_deref(),
            normalized_session_id: &self.normalized_session_id,
            working_directory: Path::new(&self.cwd),
            agent: &self.agent,
            model: &self.model,
            permission_mode: self.permission_mode,
            permission_mode_pinned: self.permission_mode_pinned,
            provider_policy: self.provider_policy.as_ref(),
            system_instructions: system_instructions.as_ref(),
            runtime_context: &self.runtime_context,
            tool_set: &provider_tool_set,
            expected_identity,
            candidate_admission,
            claude_effort: self.claude_effort.as_deref(),
            grok_effort: self.grok_effort.as_deref(),
            grok_disable_web_search: self.grok_disable_web_search,
            pi_thinking_level: self.pi_thinking_level,
            mode: self.mode.as_deref(),
        })
        .map(|_| ())
        .map_err(|error| DurableRunnerError::invalid(error.to_string()))
    }

    fn session_config(
        &self,
        tool_set: AuthorizedToolSet,
        expected_identity: Option<AcpxProviderSessionIdentity>,
        launch_profile: Option<&AcpxLaunchProfile>,
    ) -> Result<AcpxProviderSessionConfig, DurableRunnerError> {
        let transport = self.verified_transport(launch_profile)?;
        self.session_config_with_transport(tool_set, expected_identity, launch_profile, transport)
    }

    fn session_config_with_transport(
        &self,
        tool_set: AuthorizedToolSet,
        expected_identity: Option<AcpxProviderSessionIdentity>,
        launch_profile: Option<&AcpxLaunchProfile>,
        transport: AcpxSidecarTransportConfig,
    ) -> Result<AcpxProviderSessionConfig, DurableRunnerError> {
        let candidate_admission =
            launch_profile.and_then(|profile| profile.candidate_admission.clone());
        if let Some(admission) = &candidate_admission {
            admission
                .validate_binding(
                    &self.agent,
                    &self.model,
                    &self.run_id,
                    &self.normalized_session_id,
                )
                .map_err(|error| DurableRunnerError::invalid(error.to_string()))?;
        }
        secure_directory(&self.runtime_directory, "ACPX runtime")?;
        let provider_tool_set = Self::provider_tool_set(&tool_set)?;
        Ok(AcpxProviderSessionConfig {
            candidate_admission,
            transport,
            agent: self.agent.clone(),
            model: self.model.clone(),
            run_id: self.run_id.clone(),
            catalog_revision: 1,
            runtime_directory: self.runtime_directory.clone(),
            harness_state_directory: self.harness_state_directory.clone(),
            normalized_session_id: self.normalized_session_id.clone(),
            working_directory: PathBuf::from(&self.cwd),
            permission_mode: self.permission_mode,
            mode: self.mode.clone(),
            pi_thinking_level: self.pi_thinking_level,
            claude_effort: self.claude_effort.clone(),
            grok_effort: self.grok_effort.clone(),
            grok_disable_web_search: self.grok_disable_web_search.clone(),
            permission_mode_pinned: self.permission_mode_pinned,
            provider_policy: self.provider_policy.clone(),
            system_instructions: crate::task_memory::instructions_with_memory_note(
                &self.instructions,
                crate::acpx_provider_session::MAX_SYSTEM_INSTRUCTIONS_BYTES,
            )
            .into_owned(),
            runtime_context: self.runtime_context.clone(),
            tool_set: provider_tool_set,
            expected_identity,
        })
    }

    fn verified_transport(
        &self,
        launch_profile: Option<&AcpxLaunchProfile>,
    ) -> Result<AcpxSidecarTransportConfig, DurableRunnerError> {
        let launch_profile = launch_profile.ok_or_else(|| {
            DurableRunnerError::invalid(
                "ACPX runner startup omitted its qualified sidecar launch profile",
            )
        })?;
        if self.sidecar_command != launch_profile.command
            || self.sidecar_args != launch_profile.args
        {
            return Err(DurableRunnerError::invalid(
                "ACPX descriptor sidecar launch does not match the runner-owned qualified profile",
            ));
        }

        let mut verified = HashMap::new();
        for artifact in &launch_profile.artifacts {
            if verified.contains_key(&artifact.path) {
                return Err(DurableRunnerError::invalid(
                    "ACPX runner launch profile repeats an artifact path",
                ));
            }
            let snapshot = if artifact.path == launch_profile.command {
                verify_executable_launch_artifact(artifact, "ACPX")?
            } else {
                verify_launch_artifact(artifact, "ACPX")?
            };
            verified.insert(artifact.path.clone(), snapshot);
        }
        let command = verified
            .get(&launch_profile.command)
            .cloned()
            .ok_or_else(|| {
                DurableRunnerError::invalid(
                    "ACPX runner launch profile does not authenticate its command",
                )
            })?;
        let verified_args = launch_profile
            .args
            .iter()
            .enumerate()
            .map(|(index, argument)| {
                let path = Path::new(argument);
                if !path.is_absolute() {
                    return Ok(VerifiedProcessArgument::Literal(argument.clone()));
                }
                verified
                    .get(path)
                    .cloned()
                    .map(|artifact| {
                        if index == 0 {
                            VerifiedProcessArgument::CommonJsArtifact(artifact)
                        } else {
                            VerifiedProcessArgument::Artifact(artifact)
                        }
                    })
                    .ok_or_else(|| {
                        DurableRunnerError::invalid(
                            "ACPX runner launch profile does not authenticate an absolute argument",
                        )
                    })
            })
            .collect::<Result<Vec<_>, _>>()?;
        Ok(AcpxSidecarTransportConfig {
            command: launch_profile.command.clone(),
            args: launch_profile.args.clone(),
            verified_launch: Some(
                VerifiedProcessLaunch::new(command, verified_args)
                    .with_inherited_runtime_executable(),
            ),
            request_timeout: Duration::from_secs(30),
            shutdown_grace: Duration::from_secs(2),
        })
    }

    fn public_descriptor(&self, identity: Option<&AcpxProviderSessionIdentity>) -> Value {
        let mut descriptor = json!({
            "provider": "acpx",
            "driver": "acpx_runtime",
            "providerVersion": self.provider_version,
            "agent": self.agent,
            "model": self.model,
            "requestedModel": self.model,
            "executionKind": "local_process",
            "acpProtocolVersion": 1,
            "agentServerPackage": self.agent_server_package,
            "agentServerVersion": self.agent_server_version,
            "agentRuntimePackage": self.agent_runtime_package,
            "agentRuntimeVersion": self.agent_runtime_version,
            "providerSessionId": identity.map(|value| value.agent_session_id.as_str()),
            "acpxRecordId": identity.map(|value| value.acpx_record_id.as_str()),
            "permissionMode": self.permission_mode,
        });
        if let Some(effort) = &self.claude_effort {
            descriptor["claudeEffort"] = json!(effort);
        }
        if let Some(effort) = &self.grok_effort {
            descriptor["grokEffort"] = json!(effort);
        }
        if let Some(disabled) = self.grok_disable_web_search {
            descriptor["grokDisableWebSearch"] = json!(disabled);
        }
        if let Some(level) = self.pi_thinking_level {
            descriptor["piThinkingLevel"] = json!(level);
        }
        if let Some(mode) = self.mode.as_deref() {
            descriptor["mode"] = json!(mode);
        }
        descriptor
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AcpxDurableState {
    schema: String,
    launch_profile_digest: String,
    lifecycle: String,
    descriptor: AcpxProviderDescriptor,
    tool_set: AuthorizedToolSet,
    #[serde(default)]
    identity: Option<AcpxProviderSessionIdentity>,
    #[serde(default)]
    active_turn_id: Option<String>,
    #[serde(default)]
    attempted_turn_controls: HashSet<String>,
    #[serde(default)]
    provider_exit_unconfirmed: bool,
    #[serde(default)]
    semantic_result: Option<Value>,
    #[serde(default)]
    goal_projection: Value,
    #[serde(default)]
    turn_controls: AcpxTurnControlCapabilities,
    #[serde(default)]
    goal_revision: u64,
    #[serde(default)]
    goal_source_revision: Option<u64>,
    #[serde(default)]
    pending_events: VecDeque<PolledEvent>,
    #[serde(default)]
    pending_runtime_requests: BTreeMap<String, Value>,
    #[serde(default = "initial_event_sequence")]
    next_event_sequence: u64,
    /// Semantic tool calls emitted to the controller without a result yet.
    #[serde(default)]
    open_semantic_calls: BTreeSet<String>,
    /// Open calls of a turn lost to a runner restart. The restored provider
    /// never sees their results; the controller may still deliver them.
    #[serde(default)]
    retired_semantic_calls: BTreeSet<String>,
    /// The run whose turn-end provider restart failed. Its later turns fail
    /// closed, even after a Runner process restart; the next run's attach
    /// clears it and resumes the saved session. Written only while set.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    turn_end_restart_failed_run: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    provider_turn_wait: Option<provider_turn_wait::AcpxProviderTurnWait>,
}

/// The saved launch names the same executable and sidecar files as this
/// startup's qualified profile, possibly installed under a different directory
/// (an `npx` versioned cache, a new image layout or checkout). File names and
/// every non-path argument must match exactly.
fn same_launch_shape(descriptor: &AcpxProviderDescriptor, profile: &AcpxLaunchProfile) -> bool {
    fn same_file_name(saved: &Path, current: &Path) -> bool {
        saved.is_absolute()
            && current.is_absolute()
            && saved.file_name().is_some()
            && saved.file_name() == current.file_name()
    }
    same_file_name(&descriptor.sidecar_command, &profile.command)
        && descriptor.sidecar_args.len() == profile.args.len()
        && descriptor
            .sidecar_args
            .iter()
            .zip(&profile.args)
            .all(|(saved, current)| {
                saved == current || same_file_name(Path::new(saved), Path::new(current))
            })
}

/// Why a saved checkpoint is not settled. A settled checkpoint has a provider
/// identity to resume, no active turn, no unconfirmed provider exit, and no
/// undelivered event except the `session.resumed` notice of a restore, which
/// `run.attach` consumes. Nothing from the old provider process is in flight,
/// so a new run can attach to it and a new Runner build can adopt it.
fn settled_checkpoint_blockers(state: &AcpxDurableState) -> Vec<&'static str> {
    let mut blockers = Vec::new();
    if state.lifecycle == "closed" {
        blockers.push("durable_closed");
    }
    if state.provider_exit_unconfirmed {
        blockers.push("provider_exit_unconfirmed");
    }
    if state.identity.is_none() {
        blockers.push("provider_identity_unavailable");
    }
    if state.active_turn_id.is_some() {
        blockers.push("durable_active_turn");
    }
    if state
        .pending_events
        .iter()
        .any(|event| event.event_type != "session.resumed")
    {
        blockers.push("durable_pending_events");
    }
    blockers
}

struct AttachmentRollback {
    state: AcpxDurableState,
    candidate_admission: Option<crate::acpx_candidate_admission::AcpxCandidateAdmission>,
    failed_turn_end_restart: Option<String>,
}

impl AcpxDurableState {
    fn new(
        descriptor: AcpxProviderDescriptor,
        tool_set: AuthorizedToolSet,
        launch_profile_digest: String,
    ) -> Self {
        Self {
            schema: ACPX_PROVIDER_STATE_SCHEMA.to_owned(),
            launch_profile_digest,
            lifecycle: "prepared".to_owned(),
            descriptor,
            tool_set,
            identity: None,
            active_turn_id: None,
            attempted_turn_controls: HashSet::new(),
            provider_exit_unconfirmed: false,
            semantic_result: None,
            goal_projection: Value::Null,
            turn_controls: AcpxTurnControlCapabilities::default(),
            goal_revision: 0,
            goal_source_revision: None,
            pending_events: VecDeque::new(),
            pending_runtime_requests: BTreeMap::new(),
            next_event_sequence: initial_event_sequence(),
            open_semantic_calls: BTreeSet::new(),
            retired_semantic_calls: BTreeSet::new(),
            turn_end_restart_failed_run: None,
            provider_turn_wait: None,
        }
    }

    fn validate(
        &self,
        context: &AcpxEventProjectionContext,
        expected_launch_profile_digest: &str,
    ) -> Result<(), DurableRunnerError> {
        self.validate_restored(context, expected_launch_profile_digest, &[])
    }

    /// `validate`, naming why restore did not re-bind a saved launch profile
    /// digest to this startup when that digest is the mismatch.
    fn validate_restored(
        &self,
        context: &AcpxEventProjectionContext,
        expected_launch_profile_digest: &str,
        rebind_blockers: &[&str],
    ) -> Result<(), DurableRunnerError> {
        // The normalized session is the durable provider boundary. A settled
        // provider can outlive one heartbeat run and be attached to the next,
        // so its persisted descriptor legitimately carries the prior run ID
        // until run.attach rotates authority. Fresh command descriptors still
        // use validate(), which binds them to the current run.
        // A deploy that changes the agent's qualified release also leaves
        // saved state that this build cannot restore. Keep the same check and
        // only name its class.
        self.descriptor.validate_session(context).map_err(|error| {
            if self.descriptor.names_qualified_release() {
                error
            } else {
                error.with_classification(PROVIDER_STATE_INCOMPATIBLE)
            }
        })?;
        if self.launch_profile_digest != expected_launch_profile_digest {
            let mut message =
                "ACPX durable launch profile digest does not match runner startup".to_owned();
            if !rebind_blockers.is_empty() {
                message.push_str(&format!(" (not re-bound: {})", rebind_blockers.join(", ")));
            }
            return Err(DurableRunnerError::invalid(message)
                .with_classification(PROVIDER_STATE_INCOMPATIBLE));
        }
        validate_pending_runtime_requests(&self.pending_runtime_requests)?;
        let mut ids = HashSet::new();
        if self.schema != ACPX_PROVIDER_STATE_SCHEMA
            || self.launch_profile_digest.len() != 71
            || !self.launch_profile_digest.starts_with("sha256:")
            || !matches!(
                self.lifecycle.as_str(),
                "prepared"
                    | "session_open"
                    | "turn_starting"
                    | "turn_active"
                    | "suspended"
                    | "closed"
            )
            || self.next_event_sequence == 0
            || self.attempted_turn_controls.len() > 1024
            || self
                .attempted_turn_controls
                .iter()
                .any(|id| !is_stable_id(id, 160))
            || (!self.pending_runtime_requests.is_empty() && self.active_turn_id.is_none())
            || self.pending_events.len() > MAX_PENDING_EVENTS
            || self.pending_events.iter().any(|event| {
                event_sequence(&event.executor_event_id)
                    .is_none_or(|sequence| sequence >= self.next_event_sequence)
                    || !ids.insert(event.executor_event_id.as_str())
                    || event.event_type.is_empty()
                    || !event.payload.is_object()
            })
            || (matches!(self.lifecycle.as_str(), "turn_starting" | "turn_active")
                != self.active_turn_id.is_some())
            || (self.provider_exit_unconfirmed
                && (!matches!(self.lifecycle.as_str(), "prepared" | "closed")
                    || self.identity.is_none()))
            || self
                .semantic_result
                .as_ref()
                .is_some_and(|result| !result.is_object())
            || (self.identity.is_none()
                && !matches!(self.lifecycle.as_str(), "prepared" | "closed"))
            || self
                .turn_end_restart_failed_run
                .as_ref()
                .is_some_and(|run_id| *run_id != self.descriptor.run_id)
            || self
                .provider_turn_wait
                .as_ref()
                .is_some_and(|wait| !wait.is_consistent(self))
        {
            return Err(DurableRunnerError::invalid(
                "ACPX durable provider state is malformed or inconsistent",
            ));
        }
        if let Some(identity) = self.identity.as_ref() {
            identity
                .validate()
                .map_err(|error| DurableRunnerError::invalid(error.to_string()))?;
            if identity.profile_digest != self.descriptor.command_digest
                || identity.mode != self.descriptor.mode
                || identity.pi_thinking_level != self.descriptor.pi_thinking_level
                || identity.claude_effort != self.descriptor.claude_effort
                || identity.grok_effort != self.descriptor.grok_effort
                || identity.grok_disable_web_search != self.descriptor.grok_disable_web_search
            {
                return Err(DurableRunnerError::invalid(
                    "ACPX durable identity no longer matches its qualified profile or provider mode",
                ));
            }
        }
        Ok(())
    }

    fn expire_runtime_requests(
        &mut self,
        reason: &str,
        cancelled: bool,
    ) -> Result<(), DurableRunnerError> {
        for request in self
            .pending_runtime_requests
            .values()
            .cloned()
            .collect::<Vec<_>>()
        {
            let input = request.get("type").and_then(Value::as_str) == Some("input");
            let mut payload = json!({
                "provider":"acpx", "requestId":request["requestId"],
                "requestKind":request["requestKind"], "requestType":request["type"],
                "turnId":request["turnId"], "itemId":request["itemId"],
                "reason":reason, "replayAllowed":false, "adapter":"acpx-runtime-sidecar",
            });
            if input {
                payload["request"] = request;
            }
            self.push(NormalizedProviderEvent {
                event_type: if cancelled {
                    "runtime_request.cancelled"
                } else {
                    "runtime_request.expired"
                }
                .to_owned(),
                priority: EventPriority::P0,
                payload,
            })?;
        }
        Ok(())
    }

    fn push(&mut self, event: NormalizedProviderEvent) -> Result<(), DurableRunnerError> {
        if self.pending_events.len() >= MAX_PENDING_EVENTS {
            return Err(DurableRunnerError::invalid(
                "ACPX provider event backlog exceeds its durable limit",
            ));
        }
        // Check every fallible admission condition before changing the request
        // ledger. A rejected settlement must leave its pending request intact.
        let sequence = self.next_event_sequence;
        let next_sequence = sequence
            .checked_add(1)
            .ok_or_else(|| DurableRunnerError::invalid("ACPX event sequence exhausted"))?;
        if event.event_type == "runtime_request.created" {
            let request = event.payload.get("request").cloned().ok_or_else(|| {
                DurableRunnerError::invalid("ACPX runtime request omitted its payload")
            })?;
            let request_id = request
                .get("requestId")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    DurableRunnerError::invalid("ACPX runtime request omitted its identity")
                })?
                .to_owned();
            let mut next = self.pending_runtime_requests.clone();
            if next.insert(request_id, request).is_some() {
                return Err(DurableRunnerError::invalid(
                    "ACPX runtime request reused a pending durable identity",
                ));
            }
            validate_pending_runtime_requests(&next)?;
            self.pending_runtime_requests = next;
        } else if matches!(
            event.event_type.as_str(),
            "runtime_request.resolved" | "runtime_request.expired" | "runtime_request.cancelled"
        ) {
            if let Some(id) = event.payload.get("requestId").and_then(Value::as_str) {
                self.pending_runtime_requests.remove(id);
            }
        } else if let Some(call_id) = event
            .payload
            .pointer("/semantic_tool/callId")
            .and_then(Value::as_str)
        {
            // Remember semantic calls the controller may still answer. A lost
            // turn's open calls become retired calls on restore, so a later
            // controller result for them settles instead of failing.
            match event.event_type.as_str() {
                "semantic_tool.input"
                    if self.open_semantic_calls.len() < MAX_OPEN_SEMANTIC_CALLS =>
                {
                    self.open_semantic_calls.insert(call_id.to_owned());
                }
                "semantic_tool.result" => {
                    self.open_semantic_calls.remove(call_id);
                }
                _ => {}
            }
        } else if matches!(
            event.event_type.as_str(),
            "turn.completed" | "turn.failed" | "turn.cancelled" | "turn.interrupted"
        ) {
            // A provider-observed terminal settles its calls in the live bridge.
            self.open_semantic_calls.clear();
        }
        self.next_event_sequence = next_sequence;
        self.pending_events.push_back(PolledEvent {
            executor_event_id: event_id(sequence),
            event_type: event.event_type,
            priority: event.priority,
            payload: event.payload,
        });
        Ok(())
    }
}

fn validate_pending_runtime_requests(
    requests: &BTreeMap<String, Value>,
) -> Result<(), DurableRunnerError> {
    if requests.len() > 1024
        || serde_json::to_vec(requests).map_or(true, |bytes| bytes.len() > 8 * 1024 * 1024)
    {
        return Err(DurableRunnerError::invalid(
            "ACPX durable runtime request ledger exceeds its bound",
        ));
    }
    for (id, request) in requests {
        let input = request.get("type").and_then(Value::as_str) == Some("input");
        if !is_stable_id(id, 160)
            || request.get("requestId").and_then(Value::as_str) != Some(id)
            || request.get("schema").and_then(Value::as_str) != Some("paperclip.runtime_request.v2")
            || request.get("status").and_then(Value::as_str) != Some("pending")
            || request.get("requestKind").and_then(Value::as_str)
                != Some(if input {
                    "runtime"
                } else {
                    "permission_approval"
                })
            || (!input && request.get("type").and_then(Value::as_str) != Some("permission"))
            || ["turnId", "itemId"].iter().any(|field| {
                request
                    .get(field)
                    .and_then(Value::as_str)
                    .is_none_or(|value| !is_stable_id(value, DURABLE_STABLE_ID_CHARS))
            })
            || (input
                && request.pointer("/input/schema").and_then(Value::as_str)
                    != Some("paperclip.question_set.v1"))
            || (!input && request.get("input").is_some())
            || serde_json::to_vec(request).map_or(true, |bytes| bytes.len() > 256 * 1024)
        {
            return Err(DurableRunnerError::invalid(
                "ACPX durable runtime request ledger has an invalid identity or type",
            ));
        }
        if input {
            crate::acpx_event_payload::validate_question_set(&request["input"])
                .map_err(|error| DurableRunnerError::invalid(error.to_string()))?;
        }
    }
    Ok(())
}

/// The sidecar refused to reload a saved conversation in a new provider
/// process (ACP `session/load` or `session/resume` behind a recovering
/// `session.open`). Only the typed rejection decides; the message never does.
fn saved_state_reload_refused(error: &crate::local_runner::LocalRunnerError) -> bool {
    error.command_rejection().is_some_and(|rejection| {
        rejection.command == GeneratedAcpxSidecarCommand::SessionOpen.as_str()
            && rejection.classification
                == crate::acpx_sidecar_transport::ANTIGRAVITY_SAVED_STATE_INCOMPATIBLE
    })
}

fn attested_pending_runtime_requests(
    pending: &BTreeMap<String, Value>,
    provider: &crate::acpx_provider_state::AcpxProviderState,
    live: &BTreeMap<String, String>,
    durable_turn_id: &str,
) -> Vec<Value> {
    pending
        .values()
        .filter(|request| {
            let id = request["requestId"].as_str().unwrap_or("");
            // Canonical requests bind the durable PRP turn. The sidecar
            // separately attests the provider-assigned turn.
            request["turnId"].as_str() == Some(durable_turn_id)
                && if request["type"] == "input" {
                    provider
                        .pending_provider_input_request_id(id)
                        .and_then(|provider_id| live.get(provider_id))
                        .is_some_and(|kind| kind == "input")
                } else {
                    provider.pending_permission(id).is_some()
                        && live.get(id).is_some_and(|kind| kind == "permission")
                }
        })
        .cloned()
        .collect()
}

struct PrefetchedSidecar {
    agent: String,
    launch_profile_digest: String,
    transport_config: AcpxSidecarTransportConfig,
    transport: AcpxSidecarTransport,
}

pub struct AcpxCommandExecutor {
    state_dir: PathBuf,
    context: AcpxEventProjectionContext,
    state: Option<AcpxDurableState>,
    session: Option<AcpxProviderSession>,
    prefetched_sidecar: Option<PrefetchedSidecar>,
    restore_checked: bool,
    restore_error: Option<DurableRunnerError>,
    persistence_error: Option<DurableRunnerError>,
    /// Provider outputs read in the current poll changed the in-memory state
    /// after its last save. The poll saves them once before it returns.
    polled_state_unsaved: bool,
    #[cfg(test)]
    fail_after_state_rename: bool,
    #[cfg(test)]
    state_writes: std::cell::Cell<usize>,
    launch_profile: Option<AcpxLaunchProfile>,
    recovery_pending_effects: Option<usize>,
    parked_relaunch: bool,
    /// The failed turn-end restart's cause, reported by the next turn start.
    failed_turn_end_restart: Option<String>,
    /// The failed turn-end restart's cause, until the Runner records it.
    unreported_turn_end_restart_failure: Option<String>,
    turn_accepts_provider_turns: bool,
}

// The durable command's turn and the live provider callback have separate IDs.
// Legacy direct callers use turnId for both; an explicit provider binding must
// never fall back to the durable ID if it is malformed.
fn turn_control_provider_turn_id(payload: &Value) -> Result<&str, DurableRunnerError> {
    let durable_turn_id = payload
        .get("turnId")
        .and_then(Value::as_str)
        .ok_or_else(|| DurableRunnerError::invalid("turn.steer payload.turnId is required"))?;
    let provider_turn_id = match payload.get("providerTurnId") {
        None => durable_turn_id,
        Some(value) => value.as_str().ok_or_else(|| {
            DurableRunnerError::invalid("turn.steer payload.providerTurnId must be a string")
        })?,
    };
    if !is_stable_id(provider_turn_id, DURABLE_STABLE_ID_CHARS) {
        return Err(DurableRunnerError::invalid(
            "turn.steer provider turn identity is invalid",
        ));
    }
    Ok(provider_turn_id)
}

impl AcpxCommandExecutor {
    pub fn with_runner_config(state_dir: impl Into<PathBuf>, config: &DurableRunnerConfig) -> Self {
        Self {
            state_dir: state_dir.into(),
            context: AcpxEventProjectionContext {
                run_id: config.run_id.clone(),
                normalized_session_id: config.normalized_session_id.clone(),
                turn_id: config.turn_id.clone(),
                provider_turn_id: None,
                item_id: config.item_id.clone(),
            },
            state: None,
            session: None,
            prefetched_sidecar: None,
            restore_checked: false,
            recovery_pending_effects: None,
            parked_relaunch: false,
            failed_turn_end_restart: None,
            unreported_turn_end_restart_failure: None,
            turn_accepts_provider_turns: false,
            restore_error: None,
            persistence_error: None,
            polled_state_unsaved: false,
            #[cfg(test)]
            fail_after_state_rename: false,
            #[cfg(test)]
            state_writes: std::cell::Cell::new(0),
            launch_profile: config.acpx_launch_profile.clone(),
        }
    }

    pub fn state_path(&self) -> PathBuf {
        self.state_dir.join(ACPX_PROVIDER_STATE_FILE)
    }

    pub(crate) fn observe_recovery_state(&mut self, state: &crate::durable::DurableState) {
        self.recovery_pending_effects = Some(state.recovery_pending_effects());
    }

    pub(crate) fn defer_parked_acpx_restore(&mut self) -> Result<(), DurableRunnerError> {
        self.ensure_persistence_healthy()?;
        self.load_state_without_session()?;
        let settled = self.state.as_ref().is_some_and(|state| {
            state.descriptor.supports_host_parking()
                && state.descriptor.run_id == self.context.run_id
                && matches!(state.lifecycle.as_str(), "session_open" | "suspended")
                && settled_checkpoint_blockers(state).is_empty()
                && state.pending_events.is_empty()
                && state.pending_runtime_requests.is_empty()
                && state.provider_turn_wait.is_none()
                && (state.goal_projection.is_null() || goal_is_dormant(&state.goal_projection))
        });
        if !settled
            || self.recovery_pending_effects != Some(0)
            || self.candidate_admission().is_some()
        {
            return Err(DurableRunnerError::invalid(
                "parked ACPX recovery requires a settled provider checkpoint qualified for host parking",
            )
            .with_classification(crate::durable::PROVIDER_ATTACH_REFUSED));
        }
        self.restore_checked = true;
        self.parked_relaunch = true;
        Ok(())
    }

    fn candidate_admission(
        &self,
    ) -> Option<&crate::acpx_candidate_admission::AcpxCandidateAdmission> {
        self.launch_profile
            .as_ref()
            .and_then(|profile| profile.candidate_admission.as_ref())
    }

    fn launch_profile_digest(&self) -> Result<String, DurableRunnerError> {
        self.launch_profile
            .as_ref()
            .ok_or_else(|| {
                DurableRunnerError::invalid(
                    "ACPX runner startup omitted its qualified sidecar launch profile",
                )
            })?
            .canonical_digest()
    }

    fn restore_launch_profile_digest(
        &self,
        state: &AcpxDurableState,
    ) -> Result<String, DurableRunnerError> {
        let Some(profile) = self.launch_profile.as_ref() else {
            return self.launch_profile_digest();
        };
        let Some(current) = profile.candidate_admission.as_ref().filter(|grant| {
            grant.agent == "kimi" && state.descriptor.run_id != self.context.run_id
        }) else {
            return profile.canonical_digest();
        };
        let mut prior = profile.clone();
        prior.candidate_admission.as_mut().unwrap().run_id = state.descriptor.run_id.clone();
        prior
            .candidate_admission
            .as_ref()
            .unwrap()
            .validate_next_run(
                current,
                &state.descriptor.agent,
                &state.descriptor.model,
                &self.context.run_id,
                &self.context.normalized_session_id,
            )
            .map_err(|error| DurableRunnerError::invalid(error.to_string()))?;
        prior.canonical_digest()
    }

    // A deploy changes the provider-pack authority and the sidecar and Node
    // artifact digests, so a saved digest from the previous build never
    // matches. The digest is a hash, so restore cannot tell which part
    // changed. Re-bind only when no provider work is in flight, and return
    // why not otherwise (empty when the digest is re-bound):
    // - The checkpoint is settled (`settled_checkpoint_blockers`), whichever
    //   run saved it: the same state `run.attach` admits. Nothing from the old
    //   provider process continues; the next launch only loads the
    //   conversation. Or it is an interrupted turn of this same run
    //   (`rebinds_interrupted_turn`).
    // - No runtime request is pending.
    // - The startup is ordinary. Candidate admission carries company, model
    //   and expiry authority in the digest, so candidate sessions stay
    //   exactly bound.
    // - The saved descriptor names this startup's sidecar command and
    //   arguments. Only the qualified content at those paths changed.
    // validate() still binds the descriptor to this build's qualified agent
    // profile (ACPX, agent server and command digest), and session start
    // still verifies every artifact and the restored provider identity.
    fn launch_profile_rebind_blockers(&self, state: &AcpxDurableState) -> Vec<&'static str> {
        let mut blockers = match self.launch_profile.as_ref() {
            None => vec!["launch_profile_unavailable"],
            Some(profile) if profile.candidate_admission.is_some() => {
                vec!["candidate_admission"]
            }
            Some(profile) if !same_launch_shape(&state.descriptor, profile) => {
                vec!["launch_shape_changed"]
            }
            Some(_) => Vec::new(),
        };
        if !state.pending_runtime_requests.is_empty() {
            blockers.push("pending_runtime_requests");
        }
        if !self.rebinds_interrupted_turn(state) {
            blockers.extend(settled_checkpoint_blockers(state));
        }
        blockers
    }

    // A deploy that restarts the runner mid-turn resumes the SAME heartbeat
    // run with a saved active turn. A same-build restart recovers it through
    // `restore_conversation_after_lost_turn`; an upgraded build must take the
    // same path instead of refusing the digest. Re-bind only when that
    // recovery's own preconditions hold, so its provider-lifetime fence check
    // still decides whether the conversation is restored or the turn is
    // closed. A different run's active turn stays strict.
    fn rebinds_interrupted_turn(&self, state: &AcpxDurableState) -> bool {
        state.descriptor.run_id == self.context.run_id
            && matches!(state.lifecycle.as_str(), "turn_starting" | "turn_active")
            && state.active_turn_id.is_some()
            && state.identity.is_some()
            && !state.provider_exit_unconfirmed
            && state.semantic_result.is_none()
            && (state.goal_projection.is_null() || goal_is_dormant(&state.goal_projection))
    }

    fn restore(&mut self) -> Result<(), DurableRunnerError> {
        self.ensure_persistence_healthy()?;
        if self.restore_checked {
            return Ok(());
        }
        if let Some(error) = self.restore_error.as_ref() {
            return Err(error.clone());
        }
        match self.restore_once() {
            Ok(()) => {
                self.restore_checked = true;
                Ok(())
            }
            Err(error) => {
                self.restore_error = Some(error.clone());
                Err(error)
            }
        }
    }

    fn restore_once(&mut self) -> Result<(), DurableRunnerError> {
        self.load_state_without_session()?;
        self.restore_session_if_needed()
    }

    fn load_state_without_session(&mut self) -> Result<(), DurableRunnerError> {
        let path = self.state_path();
        let mut file = match open_private_regular_file(&path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => {
                return Err(DurableRunnerError::invalid(format!(
                    "failed to open private ACPX provider state: {error}"
                )))
            }
        };
        if self
            .candidate_admission()
            .is_some_and(|admission| admission.agent == "antigravity")
        {
            return Err(DurableRunnerError::invalid(
                "ACPX candidate cannot adopt a prior durable runner activation",
            ));
        }
        let length = file
            .metadata()
            .map_err(|error| {
                DurableRunnerError::invalid(format!(
                    "failed to inspect ACPX provider state: {error}"
                ))
            })?
            .len();
        if length > MAX_PROVIDER_STATE_BYTES {
            return Err(DurableRunnerError::invalid(
                "ACPX provider state exceeds the 16 MiB limit",
            ));
        }
        let mut bytes = Vec::with_capacity(length as usize);
        file.read_to_end(&mut bytes).map_err(|error| {
            DurableRunnerError::invalid(format!("failed to read ACPX provider state: {error}"))
        })?;
        let mut state: AcpxDurableState = serde_json::from_slice(&bytes).map_err(|error| {
            DurableRunnerError::invalid(format!("ACPX provider state is malformed: {error}"))
        })?;
        state.descriptor.carry_forward_acpx_release();
        let launch_profile_digest = self.restore_launch_profile_digest(&state)?;
        let digest_changed = state.launch_profile_digest != launch_profile_digest;
        let rebind_blockers = if digest_changed {
            self.launch_profile_rebind_blockers(&state)
        } else {
            Vec::new()
        };
        if digest_changed && rebind_blockers.is_empty() {
            state.launch_profile_digest = launch_profile_digest.clone();
            // An upgrade may install the same launch files at a new path. The
            // runner-owned qualified profile is authoritative for where they
            // live; the saved descriptor only recorded the old location.
            let profile = self
                .launch_profile
                .as_ref()
                .expect("a re-bind requires the runner launch profile");
            state.descriptor.sidecar_command = profile.command.clone();
            state.descriptor.sidecar_args = profile.args.clone();
        }
        state.validate_restored(&self.context, &launch_profile_digest, &rebind_blockers)?;
        self.state = Some(state);
        Ok(())
    }

    fn restore_session_if_needed(&mut self) -> Result<(), DurableRunnerError> {
        if self.session.is_some() {
            return Ok(());
        }
        if self.awaiting_provider_turn() {
            let same_run = self
                .state
                .as_ref()
                .is_some_and(|state| state.descriptor.run_id == self.context.run_id);
            self.end_provider_turn_wait(same_run)?;
            self.save_state()?;
        }
        let Some(state) = self.state.as_ref() else {
            return Ok(());
        };
        // A replacement runner for a new heartbeat run must first execute
        // run.attach. Do not restart the provider under the prior run authority
        // or emit prior-run events into the new run while attachment is pending.
        if state.descriptor.run_id != self.context.run_id {
            return Ok(());
        }
        // This run's turn-end provider restart failed; its turns fail closed.
        if state.turn_end_restart_failed_run.as_deref() == Some(self.context.run_id.as_str()) {
            return Ok(());
        }
        if !matches!(
            state.lifecycle.as_str(),
            "session_open" | "turn_starting" | "turn_active" | "suspended"
        ) {
            return Ok(());
        }
        let unsafe_active = matches!(state.lifecycle.as_str(), "turn_starting" | "turn_active");
        let previous_turn = state.active_turn_id.clone();
        if unsafe_active {
            self.context.provider_turn_id = None;
            if self.restore_conversation_after_lost_turn(previous_turn.clone())? {
                return Ok(());
            }
            let state = self
                .state
                .as_mut()
                .expect("ACPX state remains available during recovery");
            state.expire_runtime_requests("provider_process_lost", false)?;
            state.lifecycle = "closed".to_owned();
            state.active_turn_id = None;
            state.provider_exit_unconfirmed = true;
            state.push(NormalizedProviderEvent {
                event_type: "turn.failed".to_owned(),
                priority: EventPriority::P0,
                payload: json!({
                    "provider": "acpx",
                    "providerTurnId": previous_turn,
                    "status": "failed",
                    "providerTerminalObserved": false,
                    "code": "acpx_active_turn_recovery_closed",
                    "providerShutdownFailed": true,
                    // Keep the cause through the controller facade, which
                    // forwards only the structured error of a failed turn.
                    "error": {
                        "code": "acpx_active_turn_recovery_closed",
                        "recoverable": false,
                        "message": "The runner restarted during this turn and could not restore the conversation.",
                    },
                }),
            })?;
            state.push(NormalizedProviderEvent {
                event_type: "run.terminal".to_owned(),
                priority: EventPriority::P0,
                payload: json!({
                    "schema": "paperclip.prp.terminal.v1",
                    "status": "failed",
                    "turnTerminalState": "failed",
                    "runTerminalState": "failed",
                    "reportedWorkDisposition": "needs_review",
                    "provider": "acpx",
                }),
            })?;
            self.save_state()?;
            return Ok(());
        }
        let session = self.start_session(true)?;
        let identity = session.identity().clone();
        let process_id = session.process_id();
        let turn_controls = session.turn_control_capabilities();
        let state = self
            .state
            .as_mut()
            .expect("ACPX state remains available during recovery");
        state.lifecycle = "session_open".to_owned();
        state.turn_controls = turn_controls;
        state.push(NormalizedProviderEvent {
            event_type: "session.resumed".to_owned(),
            priority: EventPriority::P0,
            payload: session_event_payload(&state.descriptor, &identity, process_id, turn_controls),
        })?;
        self.recovery_pending_effects = None;
        self.session = Some(session);
        self.save_state()
    }

    /// A turn start that failed without a definite answer (a lost or late
    /// reply, an exited or frozen sidecar) leaves the prompt's fate unknown:
    /// resending could duplicate it and continuing could lose it. Once the
    /// sidecar and provider are proven gone, the sidecar's dispatch journal
    /// can prove that the prompt never left. Then the session is saved
    /// reopenable with no active turn, so the run's next `turn.start` sends
    /// the prompt once. Returns false, changing nothing, without that proof.
    fn reopen_after_undispatched_turn_start(
        &mut self,
        turn_id: &str,
    ) -> Result<bool, DurableRunnerError> {
        let session_identity = self
            .session
            .as_ref()
            .map(|session| session.identity().clone());
        let Some(state) = self.state.as_ref() else {
            return Ok(false);
        };
        let Some(identity) = state.identity.clone() else {
            return Ok(false);
        };
        if session_identity.as_ref() != Some(&identity)
            || state.lifecycle != "turn_starting"
            || state.active_turn_id.as_deref() != Some(turn_id)
            || state.provider_exit_unconfirmed
            || !state.pending_runtime_requests.is_empty()
            || state.semantic_result.is_some()
            || !state
                .pending_events
                .iter()
                .all(|event| event.event_type == "session.resumed")
            || !(state.goal_projection.is_null() || goal_is_dormant(&state.goal_projection))
        {
            return Ok(false);
        }
        // The saved state still says `turn_starting` until a proof settles it,
        // so a Runner killed during this wait restores through the same check.
        self.session = None;
        let Ok(_provider_lifetime_fence) =
            await_provider_lifetime_fence(identity.provider_lifetime_fence_candidates)
        else {
            return Ok(false);
        };
        let runtime_directory = state.descriptor.runtime_directory.clone();
        if read_turn_dispatch_journal(&runtime_directory, turn_id)
            != TurnDispatchEvidence::NotDispatched
        {
            return Ok(false);
        }
        let state = self
            .state
            .as_mut()
            .expect("ACPX state remains available after an undispatched turn start");
        state.lifecycle = "prepared".to_owned();
        state.active_turn_id = None;
        self.context.provider_turn_id = None;
        self.save_state()?;
        Ok(true)
    }

    /// Restores the conversation of a turn that was active when the runner
    /// died, without inventing its outcome. The original provider lifetime
    /// must have lost its fence quorum first, so no second provider can act on
    /// the same session. The lost turn is recorded with a recoverable
    /// `provider_turn_lost_on_restore` cause and the run stays open, so the
    /// controller can send its single same-conversation continuation. Returns
    /// false, leaving state untouched, when restoration is not safe.
    fn restore_conversation_after_lost_turn(
        &mut self,
        previous_turn: Option<String>,
    ) -> Result<bool, DurableRunnerError> {
        let Some(state) = self.state.as_ref() else {
            return Ok(false);
        };
        // An accepted result, an unanswered runtime request, or an active goal
        // needs its own reconciliation; a plain continuation cannot settle it.
        let Some(identity) = state.identity.as_ref() else {
            return Ok(false);
        };
        if previous_turn.is_none()
            || state.provider_exit_unconfirmed
            || state.semantic_result.is_some()
            || !state.pending_runtime_requests.is_empty()
            || !(state.goal_projection.is_null() || goal_is_dormant(&state.goal_projection))
        {
            return Ok(false);
        }
        // A Runner killed while the start was in flight saved `turn_starting`.
        // When the sidecar's journal proves the prompt never left, no
        // provider turn exists: restore the session idle so the run's next
        // turn.start sends the prompt once, instead of a continuation that
        // would lose it.
        let start_turn_id = (state.lifecycle == "turn_starting")
            .then(|| previous_turn.clone())
            .flatten();
        let runtime_directory = state.descriptor.runtime_directory.clone();
        let undispatched =
            match await_provider_lifetime_fence(identity.provider_lifetime_fence_candidates) {
                // Read the journal while the quorum proves the sidecar is gone,
                // then release it so the restored provider can inherit it.
                Ok(listeners) => {
                    let undispatched = start_turn_id.is_some_and(|turn_id| {
                        read_turn_dispatch_journal(&runtime_directory, &turn_id)
                            == TurnDispatchEvidence::NotDispatched
                    });
                    drop(listeners);
                    undispatched
                }
                Err(_) => return Ok(false),
            };
        let session = match self.start_session(true) {
            Ok(session) => session,
            // The provider refused this saved conversation by name: closing
            // the turn as a generic interruption would hide that the server
            // must start a replacement conversation.
            Err(error)
                if error.classification() == Some(crate::durable::PROVIDER_STATE_INCOMPATIBLE) =>
            {
                return Err(error)
            }
            Err(_) => return Ok(false),
        };
        let identity = session.identity().clone();
        let process_id = session.process_id();
        let turn_controls = session.turn_control_capabilities();
        let state = self
            .state
            .as_mut()
            .expect("ACPX state remains available during recovery");
        state.lifecycle = "session_open".to_owned();
        state.active_turn_id = None;
        state.turn_controls = turn_controls;
        // The controller may still answer the lost turn's semantic calls.
        // The restored provider never issued them, so settle them on arrival.
        let open = std::mem::take(&mut state.open_semantic_calls);
        state.retired_semantic_calls.extend(open);
        state.push(NormalizedProviderEvent {
            event_type: "session.resumed".to_owned(),
            priority: EventPriority::P0,
            payload: session_event_payload(&state.descriptor, &identity, process_id, turn_controls),
        })?;
        if undispatched {
            self.recovery_pending_effects = None;
            self.session = Some(session);
            self.save_state()?;
            return Ok(true);
        }
        state.push(NormalizedProviderEvent {
            event_type: "turn.failed".to_owned(),
            priority: EventPriority::P0,
            payload: json!({
                "provider": "acpx",
                "providerTurnId": previous_turn,
                "status": "failed",
                "providerTerminalObserved": false,
                "code": "provider_turn_lost_on_restore",
                "error": {
                    "code": "provider_turn_lost_on_restore",
                    "recoverable": true,
                    "message": "The runner restored the conversation after process loss, but the previous turn is no longer active.",
                },
            }),
        })?;
        self.recovery_pending_effects = None;
        self.session = Some(session);
        self.save_state()?;
        Ok(true)
    }

    fn discard_prefetched_sidecar(&mut self) {
        if let Some(mut prefetched) = self.prefetched_sidecar.take() {
            let _ = prefetched.transport.shutdown();
        }
    }

    fn take_prefetched_sidecar(
        &mut self,
        agent: &str,
        launch_profile_digest: &str,
        recovering: bool,
    ) -> Option<(AcpxSidecarTransportConfig, AcpxSidecarTransport)> {
        let mut prefetched = self.prefetched_sidecar.take()?;
        if !recovering
            && prefetched.agent == agent
            && prefetched.launch_profile_digest == launch_profile_digest
        {
            return Some((prefetched.transport_config, prefetched.transport));
        }
        let _ = prefetched.transport.shutdown();
        None
    }

    fn start_session(
        &mut self,
        recovering: bool,
    ) -> Result<AcpxProviderSession, DurableRunnerError> {
        let (agent, launch_profile_digest) = {
            let state = self.state.as_ref().ok_or_else(|| {
                DurableRunnerError::invalid("ACPX provider has not been prepared")
            })?;
            (
                state.descriptor.agent.clone(),
                state.launch_profile_digest.clone(),
            )
        };
        let prefetched = self.take_prefetched_sidecar(&agent, &launch_profile_digest, recovering);
        let state = self
            .state
            .as_ref()
            .ok_or_else(|| DurableRunnerError::invalid("ACPX provider has not been prepared"))?;
        self.start_session_from(state, recovering, prefetched)
    }

    fn start_session_from(
        &self,
        state: &AcpxDurableState,
        recovering: bool,
        prefetched: Option<(AcpxSidecarTransportConfig, AcpxSidecarTransport)>,
    ) -> Result<AcpxProviderSession, DurableRunnerError> {
        let expected = recovering.then(|| state.identity.clone()).flatten();
        let (config, prefetched_transport) = match prefetched {
            Some((transport_config, mut transport)) => {
                match state.descriptor.session_config_with_transport(
                    state.tool_set.clone(),
                    expected,
                    self.launch_profile.as_ref(),
                    transport_config,
                ) {
                    Ok(config) => (config, Some(transport)),
                    Err(error) => {
                        let _ = transport.shutdown();
                        return Err(error);
                    }
                }
            }
            None => (
                state.descriptor.session_config(
                    state.tool_set.clone(),
                    expected,
                    self.launch_profile.as_ref(),
                )?,
                None,
            ),
        };
        let started = match prefetched_transport {
            Some(transport) => AcpxProviderSession::start_with_transport(&config, transport),
            None => AcpxProviderSession::start(&config),
        };
        let mut session = started.map_err(|error| {
            let incompatible = recovering && saved_state_reload_refused(&error);
            let failure =
                DurableRunnerError::invalid(format!("failed to start ACPX provider: {error}"))
                    .with_provider_failure(error.provider_failure())
                    .with_sidecar_rejection(error.sidecar_rejection());
            if incompatible {
                failure.with_classification(crate::durable::PROVIDER_STATE_INCOMPATIBLE)
            } else {
                failure
            }
        })?;
        if session.identity().profile_digest != state.descriptor.command_digest {
            let _ = session.shutdown("qualified ACPX profile digest mismatch");
            return Err(DurableRunnerError::invalid(
                "ACPX provider identity did not attest the qualified command digest",
            ));
        }
        let expected_dormant = recovering
            && self.recovery_pending_effects == Some(0)
            && self.candidate_admission().is_none()
            && crate::acpx_candidate_admission::release_profile(&state.descriptor.agent)
                .is_some_and(|profile| !profile.qualification_pending)
            && matches!(state.lifecycle.as_str(), "session_open" | "suspended")
            && state.active_turn_id.is_none()
            && !state.provider_exit_unconfirmed
            && state.pending_runtime_requests.is_empty()
            && (state.goal_projection.is_null() || goal_is_dormant(&state.goal_projection));
        if expected_dormant {
            session
                .verify_dormant_session()
                .map_err(|error| DurableRunnerError::invalid(error.to_string()))?;
        }
        Ok(session)
    }

    fn ensure_persistence_healthy(&self) -> Result<(), DurableRunnerError> {
        match self.persistence_error.as_ref() {
            Some(error) => Err(error.clone()),
            None => Ok(()),
        }
    }

    fn record_state_write(
        &mut self,
        result: Result<(), DurableRunnerError>,
    ) -> Result<(), DurableRunnerError> {
        if let Err(error) = result.as_ref() {
            // A rename may have succeeded before directory fsync or protection
            // failed. Neither rolling back nor continuing from memory can prove
            // which state survived. Stop publication and mutations until a fresh
            // executor reloads the complete atomic snapshot; never resend input.
            self.persistence_error = Some(error.clone());
        }
        result
    }

    fn save_state(&mut self) -> Result<(), DurableRunnerError> {
        self.ensure_persistence_healthy()?;
        if let Some(state) = self.state.as_mut() {
            state.leave_finished_provider_turn_wait()?;
        }
        let result = self
            .state
            .as_ref()
            .ok_or_else(|| DurableRunnerError::invalid("ACPX provider state is unavailable"))
            .and_then(|state| self.write_state(state));
        self.record_state_write(result)?;
        self.polled_state_unsaved = false;
        Ok(())
    }

    /// Keeps the effects of one provider output in memory until the poll
    /// saves. It applies the same state transition as `save_state`, so the
    /// event order does not depend on when the save occurs.
    fn stage_polled_state(&mut self) -> Result<(), DurableRunnerError> {
        self.ensure_persistence_healthy()?;
        if let Some(state) = self.state.as_mut() {
            state.leave_finished_provider_turn_wait()?;
        }
        self.polled_state_unsaved = true;
        Ok(())
    }

    fn save_polled_state(&mut self) -> Result<(), DurableRunnerError> {
        if self.polled_state_unsaved {
            self.save_state()?;
        }
        Ok(())
    }

    fn commit_staged_state(&mut self, state: AcpxDurableState) -> Result<(), DurableRunnerError> {
        self.ensure_persistence_healthy()?;
        let result = self.write_state(&state);
        self.record_state_write(result)?;
        self.state = Some(state);
        Ok(())
    }

    fn write_state(&self, state: &AcpxDurableState) -> Result<(), DurableRunnerError> {
        let launch_profile_digest = self.launch_profile_digest()?;
        state.validate(&self.context, &launch_profile_digest)?;
        secure_directory(&self.state_dir, "provider state")?;
        let path = self.state_path();
        let bytes = serde_json::to_vec_pretty(state).map_err(|error| {
            DurableRunnerError::invalid(format!("failed to serialize ACPX state: {error}"))
        })?;
        if bytes.len() as u64 > MAX_PROVIDER_STATE_BYTES {
            return Err(DurableRunnerError::invalid(
                "ACPX provider state exceeds the 16 MiB limit",
            ));
        }
        let (temporary, mut file) = create_private_temporary_file(&path)?;
        let result = (|| -> std::io::Result<()> {
            file.write_all(&bytes)?;
            file.sync_all()?;
            drop(file);
            fs::rename(&temporary, &path)?;
            #[cfg(test)]
            if self.fail_after_state_rename {
                return Err(std::io::Error::other("injected post-rename sync failure"));
            }
            #[cfg(unix)]
            File::open(&self.state_dir)?.sync_all()?;
            Ok(())
        })();
        if let Err(error) = result {
            let _ = fs::remove_file(&temporary);
            return Err(DurableRunnerError::invalid(format!(
                "failed to atomically replace ACPX provider state: {error}"
            )));
        }
        #[cfg(unix)]
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).map_err(|error| {
            DurableRunnerError::invalid(format!("failed to protect ACPX provider state: {error}"))
        })?;
        #[cfg(test)]
        self.state_writes.set(self.state_writes.get() + 1);
        Ok(())
    }

    fn prepare(&mut self, payload: &Value) -> Result<CommandExecution, DurableRunnerError> {
        let descriptor: AcpxProviderDescriptor = serde_json::from_value(
            payload
                .get("provider")
                .cloned()
                .ok_or_else(|| DurableRunnerError::invalid("run.prepare requires provider"))?,
        )
        .map_err(|error| {
            DurableRunnerError::invalid(format!("run.prepare ACPX provider is invalid: {error}"))
        })?;
        descriptor.validate(&self.context)?;
        if let Some(admission) = self.candidate_admission() {
            admission
                .validate_binding(
                    &descriptor.agent,
                    &descriptor.model,
                    &descriptor.run_id,
                    &descriptor.normalized_session_id,
                )
                .map_err(|error| DurableRunnerError::invalid(error.to_string()))?;
        }
        let tool_set = authorized_tool_set(payload)?;
        descriptor.validate_session_open_frame_budget(
            &tool_set,
            None,
            self.candidate_admission(),
        )?;
        let launch_profile_digest = self.launch_profile_digest()?;
        if let Some(state) = self.state.as_ref() {
            if state.descriptor != descriptor || state.tool_set != tool_set {
                return Err(DurableRunnerError::invalid(
                    "ACPX provider or authorized tool contract changed across the durable run",
                ));
            }
            if state.lifecycle == "closed" {
                return Err(DurableRunnerError::invalid(
                    "ACPX provider session is already closed",
                ));
            }
        } else {
            let prefetch_agent = descriptor.agent.clone();
            let prefetch_transport_config =
                if self.session.is_none() && self.prefetched_sidecar.is_none() {
                    descriptor
                        .verified_transport(self.launch_profile.as_ref())
                        .ok()
                } else {
                    None
                };
            self.state = Some(AcpxDurableState::new(
                descriptor,
                tool_set,
                launch_profile_digest.clone(),
            ));
            // Overlap non-blocking Node.js sidecar cold boot with durable state
            // persistence and the run.prepare reply round-trip. Any prefetch
            // failure stays silent so session.open surfaces canonical errors.
            if let Some(transport_config) = prefetch_transport_config {
                if let Ok(transport) =
                    AcpxSidecarTransport::start_for_agent(&transport_config, &prefetch_agent)
                {
                    self.prefetched_sidecar = Some(PrefetchedSidecar {
                        agent: prefetch_agent,
                        launch_profile_digest,
                        transport_config,
                        transport,
                    });
                }
            }
            if let Err(error) = self.save_state() {
                self.discard_prefetched_sidecar();
                return Err(error);
            }
        }
        Ok(CommandExecution::result(json!({
            "status": "prepared",
            "provider": "acpx",
            "driver": "acpx_runtime",
        })))
    }

    fn attach_run(&mut self, payload: &Value) -> Result<(), DurableRunnerError> {
        self.discard_prefetched_sidecar();
        if self
            .candidate_admission()
            .is_some_and(|admission| admission.agent == "antigravity")
        {
            return Err(DurableRunnerError::invalid(
                "ACPX candidate cannot rotate or adopt a live runner authority",
            ));
        }
        let descriptor: AcpxProviderDescriptor = serde_json::from_value(
            payload
                .get("provider")
                .cloned()
                .ok_or_else(|| DurableRunnerError::invalid("run.attach requires provider"))?,
        )
        .map_err(|error| {
            DurableRunnerError::invalid(format!("run.attach ACPX provider is invalid: {error}"))
        })?;
        let mut attachment_context = self.context.clone();
        if let Some(boundary) = payload.get("paperclipNextAuthority") {
            // The durable runner validates this authority's immutable bindings
            // and PRP v2 handoff capability before dispatching run.attach. Its
            // activation follows our command result, so self.context must keep
            // correlating audit events with the old run until rotate_authority.
            let identity = boundary.get("identity").ok_or_else(|| {
                DurableRunnerError::invalid("run.attach authority identity is required")
            })?;
            let run_id = identity
                .get("runId")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    DurableRunnerError::invalid("run.attach authority runId is required")
                })?;
            if run_id == self.context.run_id
                || identity.get("normalizedSessionId").and_then(Value::as_str)
                    != Some(self.context.normalized_session_id.as_str())
            {
                return Err(DurableRunnerError::invalid(
                    "run.attach authority changed an immutable session binding",
                ));
            }
            attachment_context.run_id = run_id.to_owned();
        }
        descriptor.validate(&attachment_context)?;
        let cold_candidate_attachment = self
            .candidate_admission()
            .is_some_and(|grant| grant.agent == "kimi")
            && payload.get("paperclipNextAuthority").is_none()
            && self
                .state
                .as_ref()
                .is_some_and(|state| state.descriptor.run_id != self.context.run_id);
        let next_candidate = if let Some(admission) = self
            .candidate_admission()
            .filter(|admission| admission.agent == "kimi")
        {
            if cold_candidate_attachment {
                let state = self.state.as_ref().unwrap();
                let digest = self.restore_launch_profile_digest(state)?;
                state.validate(&self.context, &digest)?;
                admission
                    .validate_binding(
                        &descriptor.agent,
                        &descriptor.model,
                        &self.context.run_id,
                        &self.context.normalized_session_id,
                    )
                    .map_err(|error| DurableRunnerError::invalid(error.to_string()))?;
                Some(admission.clone())
            } else {
                let proposed: crate::acpx_candidate_admission::AcpxCandidateAdmission =
                    serde_json::from_value(
                        payload
                            .pointer("/paperclipNextAuthority/candidateAdmission")
                            .cloned()
                            .ok_or_else(|| {
                                DurableRunnerError::invalid(
                                    "Kimi run.attach requires exact trusted candidate admission",
                                )
                            })?,
                    )
                    .map_err(|_| {
                        DurableRunnerError::invalid(
                            "Kimi run.attach candidate admission is invalid",
                        )
                    })?;
                admission
                    .validate_next_run(
                        &proposed,
                        &descriptor.agent,
                        &descriptor.model,
                        &descriptor.run_id,
                        &descriptor.normalized_session_id,
                    )
                    .map_err(|error| DurableRunnerError::invalid(error.to_string()))?;
                Some(proposed)
            }
        } else {
            None
        };
        let tool_set = authorized_tool_set(payload)?;
        self.retain_buffered_provider_events()?;
        let state = self
            .state
            .as_ref()
            .ok_or_else(|| DurableRunnerError::invalid("ACPX provider has not been prepared"))?;
        descriptor.validate_session_open_frame_budget(
            &tool_set,
            state.identity.as_ref(),
            next_candidate
                .as_ref()
                .or_else(|| self.candidate_admission()),
        )?;
        // The controller attaches with the payload it saved before an upgrade
        // moved the install. A launch of the same shape names the same files;
        // the runner-owned qualified profile says where they live now.
        let mut descriptor = descriptor;
        if let Some(profile) = self
            .launch_profile
            .as_ref()
            .filter(|profile| profile.candidate_admission.is_none())
        {
            if same_launch_shape(&descriptor, profile) {
                descriptor.sidecar_command = profile.command.clone();
                descriptor.sidecar_args = profile.args.clone();
            }
        }
        let mut durable_descriptor = descriptor.clone();
        durable_descriptor.run_id = state.descriptor.run_id.clone();
        // session/load reconnects MCP using this attachment's bindings. All
        // other context remains part of the immutable provider profile.
        let mut previous_descriptor = state.descriptor.clone();
        for context in [
            &mut durable_descriptor.runtime_context,
            &mut previous_descriptor.runtime_context,
        ] {
            if let Some(object) = context.as_object_mut() {
                object.remove("mcp");
                object.remove("aggregateDigest");
            }
        }
        let attachment_policy = run_attachment_policy(&descriptor.agent);
        if attachment_policy != RunAttachmentPolicy::ImmutableInstructions {
            // New runs rotate authenticated instruction text and registered
            // file-copy grants. Preserve mainline MCP refresh while comparing
            // every remaining context identity, including unknown policy fields.
            let compatible = runtime_context_session_identity(&durable_descriptor.runtime_context)
                .zip(runtime_context_session_identity(
                    &previous_descriptor.runtime_context,
                ))
                .is_some_and(|(current, prior)| current == prior);
            let grants_changed = descriptor.instructions != state.descriptor.instructions
                || descriptor.runtime_context != state.descriptor.runtime_context;
            let text_compatible = attachment_policy == RunAttachmentPolicy::AuthenticatedRunGrants
                || only_registered_asset_text_changed(&descriptor, &state.descriptor);
            if !compatible
                || !text_compatible
                || (grants_changed && descriptor.run_id == state.descriptor.run_id)
            {
                return Err(DurableRunnerError::invalid(
                    "ACPX run.attach changed runtime context outside a new authenticated run",
                ));
            }
            durable_descriptor.instructions = previous_descriptor.instructions.clone();
            durable_descriptor.runtime_context = previous_descriptor.runtime_context.clone();
        }
        if !settled_checkpoint_blockers(state).is_empty() {
            return Err(DurableRunnerError::invalid(
                "run.attach requires the same settled ACPX provider profile and session",
            ));
        }
        if durable_descriptor != previous_descriptor {
            // The saved conversation is settled: no turn, provider exit or
            // event is in flight. Its provider profile differs from this
            // attachment's (a deploy or a configuration change), so this
            // build cannot resume it, and retrying refuses the same way.
            // Name the class so the controller can continue the task in a
            // fresh provider session instead of leaving it for a person.
            return Err(DurableRunnerError::invalid(
                "run.attach requires the same settled ACPX provider profile and session",
            )
            .with_classification(PROVIDER_STATE_INCOMPATIBLE));
        }
        let different_run = state.descriptor.run_id != attachment_context.run_id;
        let rebound_warm =
            self.rebind_prepared_session(&descriptor, &tool_set, next_candidate.is_some());
        if !rebound_warm {
            if let Some(session) = self.session.as_mut() {
                session
                    .shutdown("run authority rotation")
                    .map_err(|error| {
                        DurableRunnerError::invalid(format!(
                            "failed to checkpoint ACPX before attaching a new run: {error}"
                        ))
                    })?;
            }
            self.session = None;
        }
        if let Some(admission) = next_candidate {
            self.launch_profile
                .as_mut()
                .expect("candidate launch profile remains available")
                .candidate_admission = Some(admission);
        }
        let launch_profile_digest = self.launch_profile_digest()?;
        let mut state = self
            .state
            .as_ref()
            .expect("ACPX state remains available while attaching a run")
            .clone();
        state.launch_profile_digest = launch_profile_digest.clone();
        state.descriptor = descriptor;
        state.tool_set = tool_set;
        state.semantic_result = None;
        state.pending_events.clear();
        state.lifecycle = "suspended".to_owned();
        let ended_wait = if different_run {
            state.provider_turn_wait.take()
        } else {
            None
        };
        // A new run starts a fresh provider generation; the previous run's
        // failed turn-end restart no longer applies to it. A same-run attach
        // keeps the restriction.
        let clears_turn_end_restart_failure = state
            .turn_end_restart_failed_run
            .as_ref()
            .is_some_and(|run_id| *run_id != attachment_context.run_id);
        if clears_turn_end_restart_failure {
            state.turn_end_restart_failed_run = None;
        }
        let saved = if self.parked_relaunch {
            let session = self.start_session_from(&state, true, None)?;
            self.commit_staged_state(state)?;
            self.session = Some(session);
            Ok(())
        } else if cold_candidate_attachment {
            self.commit_staged_state(state)
        } else if rebound_warm && ended_wait.is_none() {
            // Warm rebind already owns a verified live session; open_session()
            // immediately transitions lifecycle to "session_open" and persists
            // the authoritative state once via accept_goal_projection, avoiding
            // a redundant intermediate fsync pair on the warm attach path.
            self.ensure_persistence_healthy()?;
            state.validate(&self.context, &launch_profile_digest)?;
            self.state = Some(state);
            Ok(())
        } else {
            self.state = Some(state);
            self.save_state()
        };
        if saved.is_ok() && clears_turn_end_restart_failure {
            self.failed_turn_end_restart = None;
        }
        if let (true, Some(wait), Some(session)) =
            (saved.is_ok(), ended_wait.as_ref(), self.session.as_mut())
        {
            session.disarm_provider_turn(&wait.turn_id);
        }
        saved
    }

    fn attachment_rollback(&self) -> Option<AttachmentRollback> {
        let state = self
            .state
            .as_ref()
            .filter(|state| state.descriptor.run_id == self.context.run_id)?;
        Some(AttachmentRollback {
            state: state.clone(),
            candidate_admission: self
                .launch_profile
                .as_ref()
                .and_then(|profile| profile.candidate_admission.clone()),
            failed_turn_end_restart: self.failed_turn_end_restart.clone(),
        })
    }

    fn abandon_attachment(&mut self, previous: AttachmentRollback) {
        if self.state.as_ref().is_none_or(|state| {
            state.provider_exit_unconfirmed || state.descriptor.run_id == self.context.run_id
        }) || self.persistence_error.is_some()
        {
            return;
        }
        if let Some(session) = self.session.as_mut() {
            if session.shutdown("run attachment failed").is_err() {
                return;
            }
        }
        self.session = None;
        if let Some(profile) = self.launch_profile.as_mut() {
            profile.candidate_admission = previous.candidate_admission;
        }
        self.failed_turn_end_restart = previous.failed_turn_end_restart;
        let mut state = previous.state;
        state.lifecycle = "suspended".to_owned();
        self.state = Some(state);
        let _ = self.save_state();
    }

    fn open_session(&mut self) -> Result<CommandExecution, DurableRunnerError> {
        if self
            .state
            .as_ref()
            .is_some_and(|state| state.provider_exit_unconfirmed)
        {
            return Err(DurableRunnerError::invalid(
                "ACPX provider lifetime cleanup is not yet proven",
            ));
        }
        // No path (session.open, a same-run run.attach) reopens a session whose
        // run failed closed at its turn-end provider restart.
        if self.session.is_none()
            && self.state.as_ref().is_some_and(|state| {
                state.turn_end_restart_failed_run.as_deref() == Some(self.context.run_id.as_str())
            })
        {
            return Err(DurableRunnerError::invalid(
                "ACPX session failed closed after this run's turn-end provider restart failed",
            ));
        }
        if self.session.is_none() {
            let recovering = self
                .state
                .as_ref()
                .and_then(|state| state.identity.as_ref())
                .is_some();
            self.session = Some(self.start_session(recovering)?);
        }
        let session = self
            .session
            .as_ref()
            .expect("ACPX session exists after successful start");
        let identity = session.identity().clone();
        let process_id = session.process_id();
        let turn_controls = session.turn_control_capabilities();
        let resumed = self
            .state
            .as_ref()
            .and_then(|state| state.identity.as_ref())
            .is_some();
        self.context.provider_turn_id = None;
        let state = self
            .state
            .as_mut()
            .ok_or_else(|| DurableRunnerError::invalid("ACPX provider has not been prepared"))?;
        state.identity = Some(identity.clone());
        state.active_turn_id = None;
        state.lifecycle = "session_open".to_owned();
        state.turn_controls = turn_controls;
        let payload =
            session_event_payload(&state.descriptor, &identity, process_id, turn_controls);
        // Reuse the goal projection returned inline by session.open when
        // available to avoid an extra sidecar IPC round-trip. Both paths call
        // accept_goal_projection, which persists the updated durable state once.
        let initial_goal = self
            .session
            .as_mut()
            .and_then(AcpxProviderSession::take_initial_goal);
        let goal = match initial_goal {
            Some(projection) => {
                self.accept_goal_projection("session.goal.get", &json!({}), projection)?
            }
            None => self.goal_control("session.goal.get", &json!({}))?,
        };
        let mut result = json!({
            "status": if resumed { "resumed" } else { "started" },
            "provider": "acpx",
            "driver": "acpx_runtime",
            "providerVersion": QUALIFIED_ACPX_VERSION,
            "providerSessionId": identity.acpx_record_id,
            "sessionId": identity.agent_session_id,
            "processId": process_id,
        });
        if let Some(effort) = &identity.claude_effort {
            result["claudeEffort"] = json!(effort);
        }
        if let Some(effort) = &identity.grok_effort {
            result["grokEffort"] = json!(effort);
        }
        if let Some(disabled) = identity.grok_disable_web_search {
            result["grokDisableWebSearch"] = json!(disabled);
        }
        if let Some(level) = identity.pi_thinking_level {
            // This identity is admitted only after the sidecar's effective-mode ACK.
            result["piThinkingLevel"] = json!(level);
        }
        Ok(CommandExecution {
            result,
            events: [(
                if resumed {
                    "session.resumed"
                } else {
                    "session.started"
                }
                .to_owned(),
                EventPriority::P0,
                payload,
            )]
            .into_iter()
            .chain(goal.events)
            .collect(),
        })
    }

    fn goal_control(
        &mut self,
        command: &str,
        payload: &Value,
    ) -> Result<CommandExecution, DurableRunnerError> {
        let sidecar_command = match command {
            "session.goal.get" => GeneratedAcpxSidecarCommand::SessionGoalGet,
            "session.goal.set" => GeneratedAcpxSidecarCommand::SessionGoalSet,
            "session.goal.clear" => GeneratedAcpxSidecarCommand::SessionGoalClear,
            _ => return Err(DurableRunnerError::invalid("unknown ACPX goal control")),
        };
        if command != "session.goal.get" {
            let action = if command == "session.goal.clear" {
                "clear"
            } else if payload.get("objective").is_some() {
                "set"
            } else if payload.get("status").and_then(Value::as_str) == Some("paused") {
                "pause"
            } else {
                "resume"
            };
            let available = self.state.as_ref().is_some_and(|state| {
                state
                    .goal_projection
                    .pointer("/sessionGoals/availability")
                    .and_then(Value::as_str)
                    == Some("available")
                    && state
                        .goal_projection
                        .pointer("/sessionGoals/actions")
                        .and_then(Value::as_array)
                        .is_some_and(|actions| {
                            actions.iter().any(|value| value.as_str() == Some(action))
                        })
            });
            if !available {
                return Ok(CommandExecution::result(
                    json!({"status":"rejected", "code":"session_goal_action_unavailable", "message":"The negotiated ACP extension does not support this goal action"}),
                ));
            }
        }
        let projection = self
            .session
            .as_mut()
            .ok_or_else(|| {
                DurableRunnerError::invalid("ACPX goal control requires an open session")
            })?
            .goal_control(sidecar_command, payload.clone())
            .map_err(|error| {
                DurableRunnerError::invalid(format!("ACPX goal control failed: {error}"))
            })?;
        self.accept_goal_projection(command, payload, projection)
    }

    fn accept_goal_projection(
        &mut self,
        command: &str,
        payload: &Value,
        mut projection: Value,
    ) -> Result<CommandExecution, DurableRunnerError> {
        if projection.get("schema").and_then(Value::as_str)
            != Some("paperclip.session_goal.snapshot.v1")
        {
            return Err(DurableRunnerError::invalid(
                "ACPX returned an invalid goal snapshot",
            ));
        }
        let state = self
            .state
            .as_mut()
            .expect("open ACPX session has durable state");
        state.goal_revision += 1;
        state.goal_source_revision = projection.get("providerRevision").and_then(Value::as_u64);
        projection["revision"] = json!(state.goal_revision);
        if let Some(request_id) = payload.get("requestId") {
            projection["requestId"] = request_id.clone();
        }
        state.goal_projection = projection.clone();
        let turn_controls = state.turn_controls;
        self.save_state()?;
        let event_type = match command {
            "session.goal.clear" => "session.goal.cleared",
            "session.goal.set" => "session.goal.updated",
            _ => "session.goal.snapshot",
        };
        Ok(CommandExecution {
            result: projection.clone(),
            events: vec![
                (
                    "session.capabilities.updated".to_owned(),
                    EventPriority::P0,
                    json!({"sessionGoals":projection["sessionGoals"], "turnControls":turn_controls}),
                ),
                (event_type.to_owned(), EventPriority::P0, projection),
            ],
        })
    }

    fn start_turn(&mut self, payload: &Value) -> Result<CommandExecution, DurableRunnerError> {
        turn_start_request(payload)?;
        // A failed turn-end restart fails every later turn of this run closed,
        // like a failed restart at turn start: the first names the cause, later
        // ones find no open session. The restriction is saved, so it outlasts a
        // Runner process restart; only the next run's attach clears it.
        if self.session.is_none()
            && self.state.as_ref().is_some_and(|state| {
                state.turn_end_restart_failed_run.as_deref() == Some(self.context.run_id.as_str())
            })
        {
            return Err(match self.failed_turn_end_restart.take() {
                Some(error) => {
                    DurableRunnerError::invalid(format!("ACPX turn start failed closed: {error}"))
                }
                None => DurableRunnerError::invalid("ACPX session is not open"),
            }
            .with_classification(PROVIDER_SESSION_CLOSED));
        }
        let reopenable = self.session.is_none()
            && self.state.as_ref().is_some_and(|state| {
                state.identity.is_some()
                    && !state.provider_exit_unconfirmed
                    && state.descriptor.run_id == self.context.run_id
                    && matches!(
                        state.lifecycle.as_str(),
                        "prepared" | "suspended" | "session_open"
                    )
            });
        let reopened = if reopenable {
            Some(self.open_session()?)
        } else {
            None
        };
        match self.start_turn_in_open_session(payload) {
            Ok(mut execution) => {
                if let Some(opened) = reopened {
                    let mut events = opened.events;
                    events.append(&mut execution.events);
                    execution.events = events;
                }
                Ok(execution)
            }
            Err(error) => {
                if let Some(opened) = reopened {
                    self.retain_reopened_session_events(opened.events)?;
                }
                Err(error)
            }
        }
    }

    fn retain_reopened_session_events(
        &mut self,
        events: Vec<(String, EventPriority, Value)>,
    ) -> Result<(), DurableRunnerError> {
        let state = self
            .state
            .as_mut()
            .ok_or_else(|| DurableRunnerError::invalid("ACPX provider is not prepared"))?;
        for (event_type, priority, payload) in events {
            state.push(NormalizedProviderEvent {
                event_type,
                priority,
                payload,
            })?;
        }
        self.save_state()
    }

    fn start_turn_in_open_session(
        &mut self,
        payload: &Value,
    ) -> Result<CommandExecution, DurableRunnerError> {
        let (text, provider_turn_id) = turn_start_request(payload)?;
        // Retain the old sidecar's read tail before its MCP receipt epoch changes.
        if self
            .session
            .as_ref()
            .is_some_and(AcpxProviderSession::generation_has_run_turn)
        {
            self.retain_buffered_provider_events()?;
        }
        if self.session.is_none() {
            let error = DurableRunnerError::invalid("ACPX session is not open");
            // Only a session this run closed is permanently closed for it. A
            // session awaiting provider-exit proof can reopen after a restart.
            let closed_for_run = self.state.as_ref().is_some_and(|state| {
                state.lifecycle == "closed" && state.descriptor.run_id == self.context.run_id
            });
            return Err(if closed_for_run {
                error.with_classification(PROVIDER_SESSION_CLOSED)
            } else {
                error
            });
        }
        let previous_process_id = self
            .session
            .as_ref()
            .map(|session| {
                session
                    .restarted_after_turn_from()
                    .unwrap_or_else(|| session.process_id())
            })
            .expect("ACPX session exists after availability check");
        {
            let state = self
                .state
                .as_mut()
                .ok_or_else(|| DurableRunnerError::invalid("ACPX provider is not prepared"))?;
            if state.lifecycle != "session_open" {
                return Err(DurableRunnerError::invalid(
                    "ACPX provider cannot start a turn in its current lifecycle",
                ));
            }
            state.active_turn_id = Some(provider_turn_id.clone());
            state.attempted_turn_controls.clear();
            state.semantic_result = None;
            state.lifecycle = "turn_starting".to_owned();
        }
        // ACPX provider events are scoped to the requested provider turn while
        // semantic events remain correlated to the immutable durable PRP turn.
        self.context.provider_turn_id = Some(provider_turn_id.clone());
        self.save_state()?;
        let working_directory = self
            .state
            .as_ref()
            .map(|state| PathBuf::from(&state.descriptor.cwd))
            .expect("ACPX state exists before turn start");
        let measure = payload.get("performance").and_then(Value::as_bool) == Some(true);
        self.turn_accepts_provider_turns =
            payload.get("providerStartedTurns").and_then(Value::as_bool) == Some(true);
        let timing_started = std::time::Instant::now();
        let start_result = self
            .session
            .as_mut()
            .expect("ACPX session exists before turn start")
            .start_turn_timed(&provider_turn_id, text, &working_directory, measure);
        if let Err(error) = &start_result {
            let rejected_checkpoint = self
                .session
                .as_ref()
                .and_then(AcpxProviderSession::rejected_start_checkpoint)
                .filter(|identity| {
                    self.state.as_ref().is_some_and(|state| {
                        state.identity.as_ref() == Some(*identity)
                            && !state.provider_exit_unconfirmed
                            && state.pending_runtime_requests.is_empty()
                            && state
                                .pending_events
                                .iter()
                                .all(|event| event.event_type == "session.resumed")
                            && (state.goal_projection.is_null()
                                || goal_is_dormant(&state.goal_projection))
                    })
                })
                .cloned();
            if rejected_checkpoint.is_none()
                && self.reopen_after_undispatched_turn_start(&provider_turn_id)?
            {
                return Err(DurableRunnerError::invalid(format!(
                    "ACPX turn start failed before its prompt reached the provider: {error}"
                )));
            }
            let state = self
                .state
                .as_mut()
                .expect("ACPX state remains available after failed turn start");
            state.lifecycle = if rejected_checkpoint.is_some() {
                "prepared"
            } else {
                "closed"
            }
            .to_owned();
            state.provider_exit_unconfirmed = rejected_checkpoint.is_some();
            let rejected_checkpoint_reopenable = rejected_checkpoint.is_some();
            state.active_turn_id = None;
            self.context.provider_turn_id = None;
            self.session = None;
            self.save_state()?;
            if let Some(identity) = rejected_checkpoint {
                let _provider_lifetime_fence =
                    await_provider_lifetime_fence(identity.provider_lifetime_fence_candidates)?;
                self.state
                    .as_mut()
                    .expect("ACPX rejected checkpoint remains available")
                    .provider_exit_unconfirmed = false;
                if let Err(error) = self.save_state() {
                    self.state
                        .as_mut()
                        .expect("ACPX rejected checkpoint remains available")
                        .provider_exit_unconfirmed = true;
                    return Err(error);
                }
            }
            let failure =
                DurableRunnerError::invalid(format!("ACPX turn start failed closed: {error}"));
            // A rejected checkpoint stays `prepared` and reopens on the next
            // start. A `closed` session cannot reopen for this run.
            return Err(if rejected_checkpoint_reopenable {
                failure
            } else {
                failure.with_classification(PROVIDER_SESSION_CLOSED)
            });
        }
        // Copy numeric timing fields only. Sidecar contents never enter the receipt.
        let timing = if measure {
            bounded_turn_timing(
                &start_result.ok().unwrap_or(Value::Null),
                timing_started.elapsed(),
            )
        } else {
            Value::Null
        };
        let state = self
            .state
            .as_mut()
            .expect("ACPX state exists after turn start");
        state.lifecycle = "turn_active".to_owned();
        let previous_turn_controls = state.turn_controls;
        state.turn_controls = self
            .session
            .as_ref()
            .expect("live ACPX session")
            .turn_control_capabilities();
        // session.open already published these capabilities. Preserve legacy
        // turn ordering when nothing changed, while exposing lazy discovery
        // and capability loss after a provider process replacement.
        let capabilities = (state.turn_controls != previous_turn_controls).then(|| {
            json!({"sessionGoals": state.goal_projection["sessionGoals"], "turnControls":state.turn_controls})
        });
        self.save_state()?;
        let provider_process_was_replaced = self
            .session
            .as_ref()
            .is_some_and(AcpxProviderSession::turn_start_replaced_provider);
        let mut events = Vec::with_capacity(if provider_process_was_replaced { 2 } else { 1 });
        if provider_process_was_replaced {
            let session = self
                .session
                .as_ref()
                .expect("ACPX replacement session exists after turn start");
            events.push((
                "session.reconciled".to_owned(),
                EventPriority::P0,
                replacement_continuity_payload(
                    session.identity(),
                    previous_process_id,
                    session.process_id(),
                    &provider_turn_id,
                ),
            ));
        }
        if let Some(capabilities) = capabilities {
            events.push((
                "session.capabilities.updated".to_owned(),
                EventPriority::P0,
                capabilities,
            ));
        }
        events.push((
            "turn.started".to_owned(),
            EventPriority::P0,
            json!({
                "provider": "acpx",
                "providerTurnId": provider_turn_id.clone(),
                "status": "inProgress",
                "turn": {"id": provider_turn_id.clone(), "status": "inProgress"},
            }),
        ));
        Ok(CommandExecution {
            result: if measure {
                json!({"status":"accepted", "providerTurnId":provider_turn_id, "timing":timing})
            } else {
                json!({"status": "accepted", "providerTurnId": provider_turn_id})
            },
            events,
        })
    }

    fn steer_turn(
        &mut self,
        command_id: &str,
        payload: &Value,
    ) -> Result<CommandExecution, DurableRunnerError> {
        let text = payload
            .get("text")
            .and_then(Value::as_str)
            .ok_or_else(|| DurableRunnerError::invalid("turn.steer payload.text is required"))?;
        let turn_id = turn_control_provider_turn_id(payload)?;
        let mode = match payload.get("mode") {
            None => "steer",
            Some(Value::String(mode)) => mode.as_str(),
            _ => {
                return Err(DurableRunnerError::invalid(
                    "turn.steer payload.mode must be a string",
                ))
            }
        };
        if !matches!(mode, "steer" | "follow_up")
            || text.trim().is_empty()
            || text.len() > 65_536
            || text.contains('\0')
        {
            return Err(DurableRunnerError::invalid(
                "turn.steer violates its bounded contract",
            ));
        }
        let control_id = match payload.get("correlationId") {
            Some(Value::String(id)) if is_stable_id(id, 160) => id.clone(),
            None => format!("control-{:x}", Sha256::digest(command_id.as_bytes())),
            _ => {
                return Err(DurableRunnerError::invalid(
                    "turn.steer correlationId is invalid",
                ))
            }
        };
        let state = self
            .state
            .as_mut()
            .ok_or_else(|| DurableRunnerError::invalid("ACPX provider is not prepared"))?;
        if state.lifecycle != "turn_active"
            || state.active_turn_id.as_deref() != Some(turn_id)
            || self.session.is_none()
        {
            return Err(DurableRunnerError::invalid(
                "turn.steer named a stale or inactive turn",
            ));
        }
        if state.attempted_turn_controls.contains(&control_id)
            || state.attempted_turn_controls.len() >= 1024
        {
            return Err(DurableRunnerError::invalid(
                "turn.steer is duplicate or exceeds the turn control limit",
            ));
        }
        state.attempted_turn_controls.insert(control_id.clone());
        // Retain before the potentially mutating RPC. Controller reconnects may
        // read its acknowledgement but must not replay an ambiguous attempt.
        self.save_state()?;
        self.session
            .as_mut()
            .expect("checked live session")
            .steer_turn(turn_id, &control_id, mode, text)
            .map_err(|error| {
                DurableRunnerError::invalid(format!("ACPX turn control failed: {error}"))
                    .with_sidecar_rejection(error.sidecar_rejection())
            })?;
        Ok(CommandExecution {
            result: json!({"status": "accepted", "mode": mode, "providerTurnId": turn_id, "correlationId": control_id}),
            events: vec![(
                "item.completed".to_owned(),
                EventPriority::P0,
                json!({
                    "provider": "acpx", "providerTurnId": turn_id,
                    "itemId": format!("acpx-control-{:x}", Sha256::digest(format!("{turn_id}:{control_id}").as_bytes())),
                    "kind": "steering_acknowledgement", "mode": mode, "status": "acknowledged",
                    "text": if mode == "steer" { "Steering acknowledged for the active turn." } else { "Follow-up queued after the active work." },
                }),
            )],
        })
    }

    fn interrupt_turn(&mut self, reason: &str) -> Result<CommandExecution, DurableRunnerError> {
        let turn_id = self
            .state
            .as_ref()
            .and_then(|state| state.active_turn_id.clone());
        let Some(turn_id) = turn_id else {
            return self.settled_without_turn(reason);
        };
        self.session
            .as_mut()
            .ok_or_else(|| DurableRunnerError::invalid("ACPX session is unavailable"))?
            .interrupt_turn(&turn_id, reason)
            .map_err(|error| {
                DurableRunnerError::invalid(format!("ACPX turn interrupt failed: {error}"))
            })?;
        Ok(CommandExecution::result(json!({
            "status": "interrupt_requested",
            "providerTurnId": turn_id,
            "reason": reason,
        })))
    }

    fn stop_turn_for_suspension(
        &mut self,
        reason: &str,
    ) -> Result<CommandExecution, DurableRunnerError> {
        let turn_id = self
            .state
            .as_ref()
            .and_then(|state| state.active_turn_id.clone());
        let stop_idle_pi = turn_id.is_none()
            && self.session.is_some()
            && self
                .state
                .as_ref()
                .is_some_and(|state| state.descriptor.agent == "pi");
        if turn_id.is_none() && !stop_idle_pi {
            return self.settled_without_turn(reason);
        }
        let provider_lifetime_fence_candidates = {
            let session = self
                .session
                .as_mut()
                .ok_or_else(|| DurableRunnerError::invalid("ACPX session is unavailable"))?;
            let candidates = session.identity().provider_lifetime_fence_candidates;
            match turn_id.as_deref() {
                Some(turn_id) => session.terminate_active_turn_for_suspension(turn_id),
                None => session.terminate_idle_for_suspension(),
            }
            .map_err(|error| {
                DurableRunnerError::invalid(format!(
                    "failed to terminate ACPX provider at the suspension boundary: {error}"
                ))
            })?;
            candidates
        };
        // Process-group termination reaps the sidecar leader and its ordinary
        // descendants, but an escaped provider or guardian can outlive that
        // group. Require the inherited listener quorum before making this
        // durable session attachable, and retain it through the state write.
        self.session = None;
        let state = self
            .state
            .as_mut()
            .expect("ACPX state remains available after provider termination");
        state.expire_runtime_requests("explicit_cancellation", true)?;
        state.active_turn_id = None;
        self.context.provider_turn_id = None;
        // Persist a non-attachable, recoverable boundary before the fallible
        // lifetime proof. Terminal cleanup can then retry a timed-out fence
        // without reviving the stopped provider.
        state.lifecycle = "prepared".to_owned();
        state.provider_exit_unconfirmed = true;
        self.save_state()?;
        let _provider_lifetime_fence =
            await_provider_lifetime_fence(provider_lifetime_fence_candidates)?;
        let state = self
            .state
            .as_mut()
            .expect("ACPX state remains available after provider termination");
        state.provider_exit_unconfirmed = false;
        let open = std::mem::take(&mut state.open_semantic_calls);
        state.retired_semantic_calls.extend(open);
        if let Err(error) = self.save_state() {
            self.state
                .as_mut()
                .expect("ACPX state remains available after save failure")
                .provider_exit_unconfirmed = true;
            return Err(error);
        }
        Ok(CommandExecution::result(json!({
            "status": "stopped",
            "providerTurnId": turn_id,
            "reason": reason,
            "providerExitConfirmed": true,
        })))
    }

    fn resolve_request(&mut self, payload: &Value) -> Result<CommandExecution, DurableRunnerError> {
        let request_id = payload
            .get("requestId")
            .and_then(Value::as_str)
            .ok_or_else(|| DurableRunnerError::invalid("request.resolve requires requestId"))?;
        let turn_id = self
            .state
            .as_ref()
            .and_then(|state| state.active_turn_id.clone())
            .ok_or_else(|| DurableRunnerError::invalid("ACPX provider has no active turn"))?;
        if payload
            .get("turnId")
            .and_then(Value::as_str)
            .is_some_and(|id| id != self.context.turn_id)
        {
            return Err(DurableRunnerError::invalid(
                "ACPX runtime response belongs to a stale turn",
            ));
        }
        let session = self
            .session
            .as_mut()
            .ok_or_else(|| DurableRunnerError::invalid("ACPX session is unavailable"))?;
        let resolution = payload
            .get("resolution")
            .cloned()
            .or_else(|| {
                payload
                    .get("response")
                    .map(|response| json!({"action":"submit","response":response}))
            })
            .ok_or_else(|| {
                DurableRunnerError::invalid("request.resolve requires resolution or response")
            })?;
        let permission = session.state().pending_permission(request_id).is_some();
        // Admit the event before sending the response, but keep its request
        // retirement and outbox entry private until the state write succeeds.
        let mut staged = self
            .state
            .clone()
            .expect("ACPX response has an active durable turn");
        staged.push(NormalizedProviderEvent {
            event_type: "runtime_request.resolved".to_owned(),
            priority: EventPriority::P0,
            payload: json!({"provider": "acpx", "requestId": request_id, "status": "delivered",
                "requestKind": if permission {"permission_approval"} else {"runtime"},
                "turnId":self.context.turn_id,"itemId":self.context.item_id,"action":resolution.get("action")}),
        })?;
        (if permission {
            session.resolve_permission(request_id, &turn_id, &resolution)
        } else {
            session.resolve_input(request_id, &turn_id, &resolution)
        })
        .map_err(|error| {
            DurableRunnerError::invalid(format!("ACPX runtime response failed: {error}"))
        })?;
        // The sidecar ACK proves the selected response was handed to ACPX as
        // the provider reply (a permission reply is matched to its exact
        // outbound message), not durable controller settlement.
        // Retain that fact in the same atomic state write that retires the
        // pending request. A crash before this write expires the old request;
        // a crash after it replays this event, never the provider response.
        self.commit_staged_state(staged)?;
        Ok(CommandExecution::result(
            json!({"status": "delivered", "requestId": request_id}),
        ))
    }

    fn deliver_tool_result(
        &mut self,
        payload: &Value,
    ) -> Result<CommandExecution, DurableRunnerError> {
        let result: ToolResult = serde_json::from_value(payload.clone()).map_err(|error| {
            DurableRunnerError::invalid(format!("semantic tool result is invalid: {error}"))
        })?;
        if let Some(state) = self.state.as_ref() {
            if state.retired_semantic_calls.contains(&result.call_id) {
                // The call belonged to a turn lost to a runner restart. Its
                // provider process is gone; acknowledge the controller result
                // so the call settles, without sending it to the new provider.
                // The retained receipt makes this idempotent: a delivery left
                // indeterminate by a crash replays to the same acknowledgement.
                return Ok(CommandExecution::result(json!({
                    "status": "delivered",
                    "callId": result.call_id,
                    "retired": true,
                })));
            }
        }
        self.session
            .as_mut()
            .ok_or_else(|| DurableRunnerError::invalid("ACPX session is unavailable"))?
            .deliver_tool_result(&result)
            .map_err(|error| {
                DurableRunnerError::invalid(format!(
                    "failed to return semantic tool result to ACPX: {error}"
                ))
            })?;
        Ok(CommandExecution::result(json!({
            "status": "delivered",
            "callId": result.call_id,
        })))
    }

    fn snapshot(&self) -> Result<CommandExecution, DurableRunnerError> {
        let state = self
            .state
            .as_ref()
            .ok_or_else(|| DurableRunnerError::invalid("ACPX provider has not been prepared"))?;
        // The shared transport waits for an explicit readiness contract before
        // rotating run authority. ACPX checkpoints its process during attach,
        // but must first settle the same durable guards enforced by attach_run.
        // Do not consume events here: the durable runner commits and ACKs the
        // old authority's retained prefix before a later probe can report ready.
        let mut warm_attach_blockers = settled_checkpoint_blockers(state);
        // The probe also waits for the `session.resumed` notice that run.attach
        // itself may consume, so that it too is committed and acknowledged.
        if !state.pending_events.is_empty()
            && !warm_attach_blockers.contains(&"durable_pending_events")
        {
            warm_attach_blockers.push("durable_pending_events");
        }
        Ok(CommandExecution::result(json!({
            "status": state.lifecycle,
            "provider": "acpx",
            "driver": "acpx_runtime",
            "driverSessionId": state.identity.as_ref().map(|value| value.acpx_record_id.as_str()),
            "providerSessionId": state.identity.as_ref().map(|value| value.acpx_record_id.as_str()),
            "sessionId": state.identity.as_ref().map(|value| value.agent_session_id.as_str()),
            "providerAccountSessionId": state.identity.as_ref().map(|value| value.agent_session_id.as_str()),
            "providerIdentity": state.identity,
            "activeProviderTurnId": state.active_turn_id,
            "warmAttachReady": warm_attach_blockers.is_empty(),
            "warmAttachBlockers": warm_attach_blockers,
        })))
    }

    fn snapshot_live_requests(&mut self) -> Result<CommandExecution, DurableRunnerError> {
        let deadline = Instant::now() + LIVE_REQUEST_SNAPSHOT_TIME_LIMIT;
        let mut saw_turn_change = false;
        let live_requests = loop {
            let session = self.session.as_mut().ok_or_else(|| {
                DurableRunnerError::invalid("ACPX request snapshot requires the surviving provider")
            })?;
            match session
                .read_live_request_snapshot(Some(deadline))
                .map_err(|error| {
                    DurableRunnerError::invalid(format!(
                        "ACPX live request snapshot failed: {error}"
                    ))
                })? {
                LiveRequestSnapshot::Requests(live_requests) => break live_requests,
                LiveRequestSnapshot::TurnChanged => {
                    saw_turn_change = true;
                    if Instant::now() >= deadline
                        || !self.retain_buffered_provider_events_within(Some(deadline))?
                        || Instant::now() >= deadline
                    {
                        return Err(DurableRunnerError::invalid(
                            "ACPX live request snapshot failed: ACPX request snapshot changed session or turn",
                        ));
                    }
                }
                LiveRequestSnapshot::TimedOut(error) => {
                    let detail = if saw_turn_change {
                        "ACPX request snapshot changed session or turn".to_owned()
                    } else {
                        error.to_string()
                    };
                    return Err(DurableRunnerError::invalid(format!(
                        "ACPX live request snapshot failed: {detail}"
                    )));
                }
            }
        };
        let session = self.session.as_ref().ok_or_else(|| {
            DurableRunnerError::invalid("ACPX request snapshot requires the surviving provider")
        })?;
        let state = self
            .state
            .as_ref()
            .ok_or_else(|| DurableRunnerError::invalid("ACPX provider state is unavailable"))?;
        if state.provider_exit_unconfirmed
            || state.lifecycle == "closed"
            || state.identity.as_ref() != Some(session.identity())
            || state.active_turn_id.as_deref() != session.state().active_turn_id()
        {
            return Err(DurableRunnerError::invalid(
                "ACPX live request snapshot lost its provider binding",
            ));
        }
        validate_pending_runtime_requests(&state.pending_runtime_requests)?;
        let requests = attested_pending_runtime_requests(
            &state.pending_runtime_requests,
            session.state(),
            &live_requests,
            &self.context.turn_id,
        );
        let mut snapshot = self.snapshot()?;
        snapshot.result["pendingRuntimeRequests"] = json!(requests);
        snapshot.result["runtimeRequestsLive"] = json!(true);
        snapshot.result["runtimeRequestTurnId"] = json!(self.context.turn_id);
        Ok(snapshot)
    }

    fn close_session(&mut self, reason: &str) -> Result<CommandExecution, DurableRunnerError> {
        self.discard_prefetched_sidecar();
        if let Some(session) = self.session.as_mut() {
            session.shutdown(reason).map_err(|error| {
                DurableRunnerError::invalid(format!("failed to stop ACPX provider: {error}"))
            })?;
        }
        self.session = None;
        let state = self
            .state
            .as_mut()
            .ok_or_else(|| DurableRunnerError::invalid("ACPX provider is not prepared"))?;
        state.expire_runtime_requests("explicit_cancellation", true)?;
        state.lifecycle = "closed".to_owned();
        state.active_turn_id = None;
        self.context.provider_turn_id = None;
        let provider_session_id = state
            .identity
            .as_ref()
            .map(|value| value.acpx_record_id.clone());
        self.save_state()?;
        Ok(CommandExecution {
            result: json!({"status": "closed", "providerSessionId": provider_session_id}),
            events: vec![(
                "session.closed".to_owned(),
                EventPriority::P0,
                json!({"provider": "acpx", "providerSessionId": provider_session_id}),
            )],
        })
    }

    fn suspend(&mut self) -> Result<CommandExecution, DurableRunnerError> {
        self.discard_prefetched_sidecar();
        if self
            .candidate_admission()
            .is_some_and(|admission| admission.agent == "antigravity")
        {
            return self.close_session("candidate runner.suspend retires the owned process");
        }
        if self
            .state
            .as_ref()
            .is_some_and(|state| state.provider_exit_unconfirmed)
        {
            return Err(DurableRunnerError::invalid(
                "ACPX provider lifetime cleanup is not yet proven",
            ));
        }
        if let Some(session) = self.session.as_mut() {
            let identity = session.suspend("runner.suspend").map_err(|error| {
                DurableRunnerError::invalid(format!("failed to suspend ACPX provider: {error}"))
            })?;
            let state = self
                .state
                .as_mut()
                .expect("ACPX state exists while suspending provider");
            state.identity = Some(identity);
            state.lifecycle = "suspended".to_owned();
            state.active_turn_id = None;
            self.context.provider_turn_id = None;
            self.session = None;
            self.save_state()?;
        } else if self.state.as_ref().is_some_and(|state| {
            state.lifecycle == "prepared"
                && state.identity.is_some()
                && !state.provider_exit_unconfirmed
                && state.active_turn_id.is_none()
        }) {
            // turn.stop deliberately leaves an already-reaped provider in a
            // non-recoverable `prepared` state while runner.drain crosses the
            // durable event barrier. Once the following runner.suspend reaches
            // this boundary, publish the exact stopped checkpoint as
            // recoverable instead of reporting a no-op success that can never
            // emit session.resumed in the replacement runner.
            self.state
                .as_mut()
                .expect("ACPX stopped provider state remains available")
                .lifecycle = "suspended".to_owned();
            self.save_state()?;
        }
        Ok(CommandExecution::result(json!({"status": "completed"})))
    }

    fn poll_provider(&mut self, disconnected: bool) -> Result<(), DurableRunnerError> {
        if self
            .state
            .as_ref()
            .is_some_and(|state| !state.pending_events.is_empty() || state.lifecycle == "closed")
            || self
                .session
                .as_ref()
                .is_none_or(AcpxProviderSession::awaits_next_turn)
        {
            return Ok(());
        }
        self.poll_provider_events(MAX_EVENTS_PER_POLL, disconnected)
    }

    fn retain_buffered_provider_events(&mut self) -> Result<bool, DurableRunnerError> {
        self.retain_buffered_provider_events_within(None)
    }

    fn retain_buffered_provider_events_within(
        &mut self,
        deadline: Option<Instant>,
    ) -> Result<bool, DurableRunnerError> {
        if self
            .session
            .as_ref()
            .is_some_and(AcpxProviderSession::awaits_next_turn)
        {
            return Ok(false);
        }
        let previous_deadline = deadline.and_then(|deadline| {
            self.session
                .as_mut()
                .map(|session| session.bound_requests_by(Some(deadline)))
        });
        let result = (|| {
            if let Some(session) = self.session.as_mut() {
                session.settle_park_observation().map_err(|error| {
                    DurableRunnerError::invalid(format!(
                        "ACPX observation settlement failed: {error}"
                    ))
                })?;
            }
            let mut processed = false;
            loop {
                let count = self
                    .session
                    .as_ref()
                    .map_or(0, AcpxProviderSession::buffered_event_count);
                if count == 0 {
                    return Ok(processed);
                }
                self.poll_provider_events(count.min(MAX_EVENTS_PER_POLL), false)?;
                processed = true;
                if deadline.is_some_and(|deadline| Instant::now() >= deadline) {
                    return Ok(processed);
                }
            }
        })();
        if let (Some(previous), Some(session)) = (previous_deadline, self.session.as_mut()) {
            session.bound_requests_by(previous);
        }
        result
    }

    /// Reads up to `count` provider outputs and saves their state once, before
    /// any event derived from them can leave this executor. An output that
    /// ends a turn, calls a tool, or reports a lost provider turn is saved at
    /// once, as is a provider failure. A tool rejection that the session sends
    /// to the provider waits until the outputs read before it are saved.
    fn poll_provider_events(
        &mut self,
        count: usize,
        disconnected: bool,
    ) -> Result<(), DurableRunnerError> {
        if let Some(session) = self.session.as_mut() {
            session.hold_tool_rejections();
        }
        let polled = self.poll_provider_outputs(count, disconnected);
        let saved = self.save_polled_state();
        let released = if saved.is_ok() {
            self.release_tool_rejections(false).map(|_| ())
        } else {
            Ok(())
        };
        polled?;
        saved?;
        released
    }

    /// Sends held provider tool rejections. Returns `true` when the provider
    /// failed and the poll must stop.
    fn release_tool_rejections(&mut self, keep_holding: bool) -> Result<bool, DurableRunnerError> {
        let Some(session) = self.session.as_mut() else {
            return Ok(false);
        };
        match session.release_tool_rejections(keep_holding) {
            Ok(()) => Ok(false),
            Err(error) => {
                self.fail_polled_provider(&error)?;
                Ok(true)
            }
        }
    }

    fn fail_polled_provider(
        &mut self,
        error: &crate::local_runner::LocalRunnerError,
    ) -> Result<(), DurableRunnerError> {
        let state = self
            .state
            .as_mut()
            .expect("ACPX failed provider has durable state");
        state.expire_runtime_requests("provider_process_lost", false)?;
        let failed_turn = state.active_turn_id.take();
        state.lifecycle = "closed".to_owned();
        state.provider_exit_unconfirmed = true;
        if let Some(turn_id) = failed_turn {
            let message = crate::durable::redact_text(&error.to_string());
            state.push(NormalizedProviderEvent { event_type: "turn.failed".to_owned(), priority: EventPriority::P0,
                payload: json!({"provider":"acpx","providerTurnId":turn_id,"status":"failed","providerTerminalObserved":false,
                    "code":"acpx_provider_transport_failed","message":message,
                    "error":{"code":"acpx_provider_transport_failed","message":message,"recoverable":false}}) })?;
            state.push(NormalizedProviderEvent { event_type: "run.terminal".to_owned(), priority: EventPriority::P0,
                payload: json!({"schema":"paperclip.prp.terminal.v1","status":"failed","turnTerminalState":"failed","runTerminalState":"failed","reportedWorkDisposition":"needs_review","provider":"acpx"}) })?;
        }
        self.context.provider_turn_id = None;
        // A failed transport cannot attest escaped provider cleanup.
        // Drop the closed process owner; later cleanup must prove the lifetime fence.
        self.session = None;
        self.save_state()
    }

    fn poll_provider_outputs(
        &mut self,
        count: usize,
        disconnected: bool,
    ) -> Result<(), DurableRunnerError> {
        for _ in 0..count {
            let events = self
                .session
                .as_mut()
                .expect("ACPX session remains available while polling")
                .poll_output(
                    Duration::from_millis(1),
                    disconnected,
                    self.state
                        .as_ref()
                        .and_then(|state| state.goal_source_revision),
                    self.state
                        .as_ref()
                        .is_some_and(|state| state.provider_turn_wait.is_some()),
                );
            let events = match events {
                Ok(events) => events,
                Err(error) => {
                    self.fail_polled_provider(&error)?;
                    return Ok(());
                }
            };
            let Some((events, mut terminal_goal)) = events else {
                break;
            };
            let mut provider_turn_settled = false;
            let mut gates_effect = false;
            for event in events {
                gates_effect |= matches!(
                    &event,
                    crate::acpx_provider_state::AcpxProviderStateEvent::ToolCall { .. }
                );
                if let crate::acpx_provider_state::AcpxProviderStateEvent::ProviderTurnStarted {
                    turn_id,
                } = &event
                {
                    let state = self
                        .state
                        .as_mut()
                        .expect("ACPX state remains available while polling");
                    if state.lifecycle != "session_open" || state.active_turn_id.is_some() {
                        return Err(DurableRunnerError::invalid(
                            "ACPX provider turn started outside an open idle session",
                        ));
                    }
                    state.active_turn_id = Some(turn_id.clone());
                    state.attempted_turn_controls.clear();
                    state.semantic_result = None;
                    state.lifecycle = "turn_active".to_owned();
                    self.context.provider_turn_id = Some(turn_id.clone());
                }
                let provider_process_lost = matches!(
                    &event,
                    crate::acpx_provider_state::AcpxProviderStateEvent::TurnTerminal {
                        error: Some(error), ..
                    } if error.get("code").and_then(Value::as_str) == Some("ACPX_PROVIDER_PROCESS_LOST")
                );
                let normalized = project_acpx_state_event(&self.context, &event)
                    .map_err(|error| DurableRunnerError::invalid(error.to_string()))?;
                let terminal = normalized.iter().find_map(|event| {
                    matches!(
                        event.event_type.as_str(),
                        "turn.completed" | "turn.failed" | "turn.cancelled" | "turn.interrupted"
                    )
                    .then(|| event.event_type.clone())
                });
                // A failed provider cannot answer session controls. Its
                // terminal receipt must remain publishable without another
                // protocol request, and must revoke future warm admission.
                let mut sidecar_lost = false;
                if terminal.is_some() && !provider_process_lost {
                    let goal_result = match terminal_goal.take() {
                        Some(goal) => {
                            self.accept_goal_projection("session.goal.get", &Value::Null, goal)
                        }
                        None => self.goal_control("session.goal.get", &json!({})),
                    };
                    match goal_result {
                        Ok(snapshot) => {
                            let state =
                                self.state.as_mut().expect("ACPX session has durable state");
                            for (event_type, priority, payload) in snapshot.events {
                                state.push(NormalizedProviderEvent {
                                    event_type,
                                    priority,
                                    payload,
                                })?;
                            }
                        }
                        Err(error) => {
                            self.ensure_persistence_healthy()?;
                            sidecar_lost = self
                                .session
                                .as_mut()
                                .is_none_or(|session| !session.can_continue());
                            let state =
                                self.state.as_mut().expect("ACPX session has durable state");
                            state.push(NormalizedProviderEvent {
                                event_type: "provider.notice.recorded".to_owned(),
                                priority: EventPriority::P0,
                                payload: json!({
                                    "schema": "paperclip.provider.notice.v1",
                                    "noticeId": "acpx-goal-reconcile-failed",
                                    "severity": "warning",
                                    "category": "goal_reconciliation",
                                    "scope": "session",
                                    "recoverable": !sidecar_lost,
                                    "userActionable": false,
                                    "summary": if sidecar_lost {
                                        "ACPX goal state could not be reconciled because the sidecar stopped after the turn; Paperclip settled the turn."
                                    } else {
                                        "ACPX goal state could not be reconciled after the turn; Paperclip retained the last durable snapshot."
                                    },
                                    "detail": crate::durable::redact_text(&error.to_string()),
                                }),
                            })?;
                        }
                    }
                }
                let provider_lost = matches!(
                    &event,
                    crate::acpx_provider_state::AcpxProviderStateEvent::Diagnostic { code, .. }
                        if code == crate::generated_acpx_sidecar_contract::GENERATED_ACPX_PROVIDER_TURN_LOST_CODE
                );
                let state = self
                    .state
                    .as_mut()
                    .expect("ACPX state remains available while polling");
                let mut accepted = Vec::with_capacity(normalized.len());
                for mut event in normalized {
                    if matches!(
                        event.event_type.as_str(),
                        "session.goal.updated" | "session.goal.cleared"
                    ) {
                        let revision = event
                            .payload
                            .get("providerRevision")
                            .and_then(Value::as_u64);
                        // Requests consume a newer authoritative snapshot while
                        // older notifications may still be queued in the transport.
                        if !goal_notification_is_newer(revision, state.goal_source_revision) {
                            continue;
                        }
                        state.goal_source_revision = revision;
                        state.goal_revision += 1;
                        event.payload["revision"] = json!(state.goal_revision);
                        state.goal_projection = event.payload.clone();
                    }
                    if event.event_type == "run.result.proposed" {
                        state.semantic_result = Some(event.payload.clone());
                    }
                    accepted.push(event);
                }
                let turn_ended = terminal.is_some();
                gates_effect |= turn_ended || provider_lost;
                let mut run_terminal = None;
                if let Some(event_type) = terminal {
                    state.active_turn_id = None;
                    state.provider_exit_unconfirmed |= provider_process_lost || sidecar_lost;
                    state.lifecycle = if provider_process_lost
                        || sidecar_lost
                        || self
                            .session
                            .as_ref()
                            .is_some_and(|session| session.runtime_retired())
                    {
                        "closed"
                    } else {
                        "session_open"
                    }
                    .to_owned();
                    provider_turn_settled = true;
                    // An ACP goal has session lifetime, not prompt lifetime.
                    // Out-of-prompt goal updates remain observable after quiescence.
                    let goal_continues = !provider_process_lost
                        && !sidecar_lost
                        && state
                            .goal_projection
                            .pointer("/goal/status")
                            .and_then(Value::as_str)
                            == Some("active");
                    let (turn_terminal_state, status) = match event_type.as_str() {
                        "turn.completed" => ("completed", "succeeded"),
                        "turn.cancelled" => ("cancelled", "cancelled"),
                        "turn.interrupted" => ("interrupted", "cancelled"),
                        _ => ("failed", "failed"),
                    };
                    let disposition = goal_terminal_disposition(
                        state
                            .goal_projection
                            .pointer("/goal/status")
                            .and_then(Value::as_str),
                        state
                            .semantic_result
                            .as_ref()
                            .and_then(|result| result.get("reportedWorkDisposition"))
                            .and_then(Value::as_str),
                        status == "succeeded",
                    );
                    run_terminal = (!goal_continues).then(|| {
                        json!({
                            "schema": "paperclip.prp.terminal.v1",
                            "status": status,
                            "turnTerminalState": turn_terminal_state,
                            "runTerminalState": status,
                            "reportedWorkDisposition": disposition,
                            "provider": "acpx",
                        })
                    });
                }
                self.settle_turn_events(accepted, turn_ended, run_terminal)?;
                if provider_lost {
                    self.end_provider_turn_wait(true)?;
                }
                if sidecar_lost {
                    self.context.provider_turn_id = None;
                    self.session = None;
                    self.save_state()?;
                    return Ok(());
                }
            }
            if provider_turn_settled {
                self.context.provider_turn_id = None;
            }
            let session_holds_rejections = self
                .session
                .as_ref()
                .is_some_and(AcpxProviderSession::has_held_tool_rejections);
            if gates_effect || session_holds_rejections {
                self.save_state()?;
                if self.release_tool_rejections(true)? {
                    return Ok(());
                }
            } else {
                self.stage_polled_state()?;
            }
        }
        Ok(())
    }
}

fn goal_notification_is_newer(next: Option<u64>, last: Option<u64>) -> bool {
    next.is_some_and(|next| last.is_none_or(|last| next > last))
}

fn goal_terminal_disposition<'a>(
    goal_status: Option<&str>,
    semantic_disposition: Option<&'a str>,
    succeeded: bool,
) -> &'a str {
    match goal_status {
        Some("blocked") => "blocked",
        Some("paused" | "limited" | "usage_limited" | "budget_limited") => "yielded",
        Some("complete") => "done",
        _ => semantic_disposition.unwrap_or(if succeeded { "done" } else { "needs_review" }),
    }
}

impl Drop for AcpxCommandExecutor {
    fn drop(&mut self) {
        self.discard_prefetched_sidecar();
    }
}

impl CommandExecutor for AcpxCommandExecutor {
    /// A restored session keeps durable receipts for the lost turn's calls.
    /// Acknowledging one is idempotent and never reaches the provider or the
    /// business operation, so an indeterminate delivery may replay. Live
    /// calls have no durable receipt; without retired receipts this stays off.
    fn can_reconcile_result_delivery(&mut self) -> Result<bool, DurableRunnerError> {
        self.restore()?;
        Ok(self
            .state
            .as_ref()
            .is_some_and(|state| !state.retired_semantic_calls.is_empty()))
    }

    fn host_park_ready(&mut self) -> Result<bool, DurableRunnerError> {
        self.ensure_persistence_healthy()?;
        let Some(state) = self.state.as_ref() else {
            return Ok(false);
        };
        if !self.host_parkable_settled_state(state)
            || self.session.is_none()
            || state.provider_turn_wait.is_some()
            || self.candidate_admission().is_some()
        {
            return Ok(false);
        }
        state.validate(&self.context, &self.launch_profile_digest()?)?;
        let session = self
            .session
            .as_mut()
            .expect("checked surviving ACPX session");
        if state.identity.as_ref() != Some(session.identity()) {
            return Ok(false);
        }
        let event_sequence = session.observed_event_sequence();
        let ready = session
            .host_park_ready(std::time::Instant::now() + Duration::from_millis(100))
            .map_err(|error| {
                DurableRunnerError::invalid(format!("ACPX parking observation failed: {error}"))
            })?;
        // Commit new provider observations through the ordinary event path.
        // A retained prefix must be delivered and ACKed before a later park.
        self.poll_provider(false)?;
        Ok(ready
            && self
                .session
                .as_ref()
                .is_some_and(|session| session.observed_event_sequence() == event_sequence)
            && self.state.as_ref().is_some_and(|state| {
                state.pending_events.is_empty()
                    && state.lifecycle == "session_open"
                    && state.active_turn_id.is_none()
                    && !state.provider_exit_unconfirmed
                    && (state.goal_projection.is_null() || goal_is_dormant(&state.goal_projection))
            }))
    }

    fn prepare_for_park(&mut self, deadline: Instant) -> Result<bool, DurableRunnerError> {
        self.prepare_session_for_park(deadline)
    }

    fn prepare_next_turn(&mut self) -> Result<(), DurableRunnerError> {
        self.restart_session_after_turn()
    }

    fn take_turn_end_restart_failure(&mut self) -> Option<String> {
        self.unreported_turn_end_restart_failure.take()
    }

    fn execute(&mut self, command: &Command) -> Result<CommandExecution, DurableRunnerError> {
        self.restore()?;
        if self
            .candidate_admission()
            .is_some_and(|admission| admission.agent == "antigravity")
            && command.command_type == "run.attach"
            && command.payload.get("paperclipNextAuthority").is_some()
        {
            return Err(DurableRunnerError::invalid(
                "ACPX candidate cannot rotate a live runner authority",
            ));
        }
        if command.command_type != "run.attach"
            && self
                .state
                .as_ref()
                .is_some_and(|state| state.descriptor.run_id != self.context.run_id)
        {
            return Err(DurableRunnerError::invalid(
                "ACPX durable session requires run.attach before commands from a new run",
            ));
        }
        match command.command_type.as_str() {
            "run.prepare" => self.prepare(&command.payload),
            "run.attach" => {
                let mut previous = None;
                let mut staged_warm_attach = false;
                if self.state.is_none() && command.payload.get("provider").is_some() {
                    self.prepare(&command.payload)?;
                } else {
                    previous = self.attachment_rollback();
                    self.attach_run(&command.payload)?;
                    staged_warm_attach = self.session.is_some();
                }
                let mut execution = match self.open_session() {
                    Ok(execution) => execution,
                    Err(error) => {
                        if let Some(previous) = previous {
                            self.abandon_attachment(previous);
                        }
                        if staged_warm_attach
                            && self
                                .state
                                .as_ref()
                                .is_some_and(|state| state.lifecycle == "suspended")
                        {
                            let _ = self.save_state();
                        }
                        return Err(error);
                    }
                };
                execution.events.push((
                    "run.attached".to_owned(),
                    EventPriority::P0,
                    json!({"provider": "acpx"}),
                ));
                Ok(execution)
            }
            "session.open" => self.open_session(),
            "session.goal.get" | "session.goal.set" | "session.goal.clear" => {
                self.goal_control(&command.command_type, &command.payload)
            }
            "turn.start" => self.start_turn(&command.payload),
            "turn.steer" => self.steer_turn(&command.command_id, &command.payload),
            "turn.interrupt" | "run.cancel" => self.interrupt_turn(&command.command_type),
            "turn.stop" => self.stop_turn_for_suspension(&command.command_type),
            "request.resolve" => self.resolve_request(&command.payload),
            "semantic_tool.result" => self.deliver_tool_result(&command.payload),
            "session.snapshot"
                if command
                    .payload
                    .get("includePendingRuntimeRequests")
                    .and_then(Value::as_bool)
                    == Some(true) =>
            {
                self.snapshot_live_requests()
            }
            "session.snapshot" => {
                if command.payload.get("quiesceForWarmAttach") == Some(&Value::Bool(true)) {
                    self.retain_buffered_provider_events()?;
                }
                self.snapshot()
            }
            "session.close" | "session.destroy" => self.close_session(&command.command_type),
            "runner.suspend" => self.suspend(),
            "runner.shutdown" => {
                if self.state.is_some() {
                    self.close_session("runner.shutdown")?;
                }
                Ok(CommandExecution::result(json!({"status": "completed"})))
            }
            "runner.drain" => Ok(CommandExecution::result(json!({"status": "completed"}))),
            _ => Ok(CommandExecution::result(json!({
                "status": "rejected",
                "code": "provider_command_unavailable",
                "message": "the ACPX provider does not implement this command",
            }))),
        }
    }

    fn rotate_authority(&mut self, config: &DurableRunnerConfig) {
        self.parked_relaunch = false;
        self.recovery_pending_effects = None;
        self.context.run_id = config.run_id.clone();
        self.context.normalized_session_id = config.normalized_session_id.clone();
        self.context.turn_id = config.turn_id.clone();
        self.context.item_id = config.item_id.clone();
        if self
            .candidate_admission()
            .is_some_and(|admission| admission.agent == "kimi")
        {
            self.launch_profile = config.acpx_launch_profile.clone();
        }
    }

    fn poll_events(&mut self) -> Result<Vec<PolledEvent>, DurableRunnerError> {
        self.restore()?;
        if self
            .state
            .as_ref()
            .is_some_and(|state| state.descriptor.run_id != self.context.run_id)
        {
            return Ok(Vec::new());
        }
        self.poll_provider(false)?;
        self.retained_events()
    }

    fn provider_poll_is_live(&self) -> bool {
        self.restore_checked
            && self.persistence_error.is_none()
            && self
                .session
                .as_ref()
                .is_some_and(|session| !session.awaits_next_turn())
            && self.state.as_ref().is_some_and(|state| {
                matches!(state.lifecycle.as_str(), "turn_starting" | "turn_active")
                    && state.active_turn_id.is_some()
                    && !state.provider_exit_unconfirmed
                    && state.descriptor.run_id == self.context.run_id
            })
    }

    fn poll_disconnected_events(&mut self) -> Result<Vec<PolledEvent>, DurableRunnerError> {
        self.ensure_persistence_healthy()?;
        if self.session.is_none()
            || self
                .state
                .as_ref()
                .is_none_or(|state| state.descriptor.run_id != self.context.run_id)
        {
            return Ok(Vec::new());
        }
        self.poll_provider(true)?;
        self.retained_events()
    }

    fn retained_events(&mut self) -> Result<Vec<PolledEvent>, DurableRunnerError> {
        self.ensure_persistence_healthy()?;
        // Explicit drain runs while control traffic suppresses provider polling.
        // Expose the already-retained suffix so runnerd can commit and ACK it
        // before suspension, without restoring or advancing the provider.
        Ok(self
            .state
            .as_ref()
            .into_iter()
            .flat_map(|state| state.pending_events.iter().take(MAX_EVENTS_PER_POLL))
            .cloned()
            .collect())
    }

    fn acknowledge_events(&mut self, count: usize) -> Result<(), DurableRunnerError> {
        self.ensure_persistence_healthy()?;
        if count == 0 {
            return Ok(());
        }
        let state = self
            .state
            .as_mut()
            .ok_or_else(|| DurableRunnerError::invalid("ACPX provider state is unavailable"))?;
        if count > state.pending_events.len() {
            return Err(DurableRunnerError::invalid(
                "ACPX event acknowledgement exceeded the pending prefix",
            ));
        }
        state.pending_events.drain(..count);
        self.save_state()
    }

    fn shutdown(&mut self) -> Result<(), DurableRunnerError> {
        self.discard_prefetched_sidecar();
        if let Some(error) = self.persistence_error.clone() {
            // Reap our owned process even when durable cleanup is uncertain,
            // but do not overwrite the last atomic snapshot or claim success.
            if let Some(mut session) = self.session.take() {
                session
                    .shutdown("ACPX provider state persistence failed")
                    .map_err(|cleanup| {
                        DurableRunnerError::invalid(format!(
                            "{error}; failed to stop ACPX provider: {cleanup}"
                        ))
                    })?;
            }
            return Err(error);
        }
        // A replacement durable runner may reach terminal reconciliation
        // before any provider command or event poll. Restore the persisted
        // session first so cleanup cannot succeed merely because this process
        // has no in-memory session yet.
        self.restore()?;
        let provider_exit_unconfirmed = self
            .state
            .as_ref()
            .is_some_and(|state| state.provider_exit_unconfirmed);
        // The prior provider, guardian, and sidecar inherit two listeners from
        // this exact three-port set. A replacement can bind any two only after
        // the original lifetime has lost quorum. Keep the acquired quorum live
        // through the durable state update so no successor can race the proof.
        let _provider_lifetime_fence = if self.session.is_none() && provider_exit_unconfirmed {
            let candidates = self
                .state
                .as_ref()
                .and_then(|state| state.identity.as_ref())
                .expect("provider cleanup state has a validated identity")
                .provider_lifetime_fence_candidates;
            Some(await_provider_lifetime_fence(candidates)?)
        } else {
            None
        };
        if let Some(session) = self.session.as_mut() {
            session
                .shutdown("runner process shutdown")
                .map_err(|error| {
                    DurableRunnerError::invalid(format!("failed to stop ACPX provider: {error}"))
                })?;
        }
        self.session = None;
        if provider_exit_unconfirmed {
            let state = self
                .state
                .as_mut()
                .expect("ACPX state exists for replacement cleanup");
            state.provider_exit_unconfirmed = false;
            if let Err(error) = self.save_state() {
                self.state
                    .as_mut()
                    .expect("ACPX state remains available after save failure")
                    .provider_exit_unconfirmed = true;
                return Err(error);
            }
        }
        Ok(())
    }
}

fn authorized_tool_set(payload: &Value) -> Result<AuthorizedToolSet, DurableRunnerError> {
    if let Some(value) = payload.get("authorizedTools") {
        return serde_json::from_value(value.clone()).map_err(|error| {
            DurableRunnerError::invalid(format!("run.prepare authorizedTools is invalid: {error}"))
        });
    }
    let operations = Vec::new();
    let catalog_digest = authorized_tool_catalog_digest(&operations).map_err(|error| {
        DurableRunnerError::invalid(format!("empty authorized tool set is invalid: {error}"))
    })?;
    Ok(AuthorizedToolSet {
        schema: TOOL_SET_SCHEMA.to_owned(),
        schema_version: 1,
        catalog_digest,
        operations,
    })
}

fn session_event_payload(
    descriptor: &AcpxProviderDescriptor,
    identity: &AcpxProviderSessionIdentity,
    process_id: u32,
    turn_controls: AcpxTurnControlCapabilities,
) -> Value {
    let mut public_descriptor = descriptor.public_descriptor(Some(identity));
    public_descriptor["turnControls"] = json!(turn_controls);
    json!({
        "provider": "acpx",
        "driver": "acpx_runtime",
        "providerDescriptor": public_descriptor,
        "runtimeIdentity": {
            "executionKind": "local_process",
            "processId": process_id,
            "providerSessionId": identity.agent_session_id,
        },
        "providerIdentity": identity,
        "threadId": identity.acpx_record_id,
        "providerSessionId": identity.acpx_record_id,
        "sessionId": identity.agent_session_id,
        "providerAccountSessionId": identity.agent_session_id,
        "processId": process_id,
    })
}

fn replacement_continuity_payload(
    identity: &AcpxProviderSessionIdentity,
    previous_process_id: u32,
    process_id: u32,
    active_turn_id: &str,
) -> Value {
    json!({
        "provider": "acpx",
        "driver": "acpx_runtime",
        "providerSessionId": identity.acpx_record_id,
        "sessionId": identity.agent_session_id,
        "previousProcessId": previous_process_id,
        "processId": process_id,
        "previousProviderTurnId": Value::Null,
        "activeProviderTurnId": active_turn_id,
        "sameProviderSession": true,
        "continuityDisposition": "qualified_provider_process_replacement",
        "reason": "turn_authority_rotation",
    })
}

pub(crate) fn secure_directory(path: &Path, label: &str) -> Result<(), DurableRunnerError> {
    let mut builder = DirBuilder::new();
    #[cfg(unix)]
    builder.mode(0o700);
    match builder.create(path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => {
            return Err(DurableRunnerError::invalid(format!(
                "failed to create {label} directory: {error}"
            )))
        }
    }
    verify_private_directory(path).map_err(|error| {
        DurableRunnerError::invalid(format!("{label} directory is not private: {error}"))
    })
}

#[cfg(all(test, unix))]
#[path = "tests/acpx_park_relaunch.rs"]
pub(crate) mod park_relaunch_tests;

#[cfg(all(test, unix))]
#[path = "tests/acpx_poll_state_saves.rs"]
mod poll_state_save_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    pub(super) fn temporary_directory(label: &str) -> PathBuf {
        static NEXT_DIRECTORY: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let sequence = NEXT_DIRECTORY.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let directory = std::env::temp_dir().join(format!(
            "paperclip-acpx-backend-{label}-{}-{nonce}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(&directory).unwrap();
        #[cfg(unix)]
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o700)).unwrap();
        directory
    }

    pub(super) fn write_artifact(path: &Path, contents: &[u8], executable: bool) {
        fs::write(path, contents).unwrap();
        #[cfg(unix)]
        fs::set_permissions(
            path,
            fs::Permissions::from_mode(if executable { 0o700 } else { 0o600 }),
        )
        .unwrap();
    }

    pub(super) fn artifact(path: &Path) -> QualifiedLaunchArtifact {
        QualifiedLaunchArtifact {
            path: path.to_owned(),
            sha256: format!("sha256:{:x}", Sha256::digest(fs::read(path).unwrap())),
        }
    }

    pub(super) fn test_config(
        state_dir: &Path,
        launch_profile: Option<AcpxLaunchProfile>,
    ) -> DurableRunnerConfig {
        DurableRunnerConfig {
            connect_url: "ws://127.0.0.1/runner".to_owned(),
            ca_bundle_path: None,
            state_dir: state_dir.to_owned(),
            runner_instance_id: "runner-1".to_owned(),
            environment_lease_id: "lease-1".to_owned(),
            run_id: "run-1".to_owned(),
            normalized_session_id: "session-1".to_owned(),
            turn_id: "turn-1".to_owned(),
            item_id: "item-1".to_owned(),
            runner_version: "0.0.0".to_owned(),
            runner_digest: "sha256:test".to_owned(),
            acpx_launch_profile: launch_profile,
            opencode_launch_profile: None,
            cursor_cloud_launch_profile: None,
            max_outbox_bytes: 1024 * 1024,
            p0_reserve_bytes: 64 * 1024,
            max_frame_bytes: 1024 * 1024,
            reconnect_delay: Duration::from_millis(1),
            reconnect_grace: None,
            max_runtime: Duration::from_secs(60),
            turn_scoped: false,
            controller_silence: crate::durable::DEFAULT_CONTROLLER_SILENCE,
        }
    }

    fn context() -> AcpxEventProjectionContext {
        AcpxEventProjectionContext {
            run_id: "run-1".to_owned(),
            normalized_session_id: "session-1".to_owned(),
            turn_id: "turn-1".to_owned(),
            provider_turn_id: None,
            item_id: "item-1".to_owned(),
        }
    }

    pub(super) fn descriptor(agent: &str) -> Value {
        let profile = acpx_release_profile(agent).unwrap();
        let mut value = json!({
            "kind": "acpx",
            "provider": "acpx",
            "driver": "acpx_runtime",
            "providerVersion": QUALIFIED_ACPX_VERSION,
            "agent": agent,
            "model": "explicit-test-model",
            "acpxVersion": QUALIFIED_ACPX_VERSION,
            "agentServerPackage": profile.agent_server_package,
            "agentServerVersion": profile.agent_server_version,
            "agentRuntimePackage": profile.agent_runtime_package,
            "agentRuntimeVersion": profile.agent_runtime_version,
            "commandDigest": profile.command_digest,
            "sidecarCommand": "/qualified/node",
            "sidecarArgs": ["/qualified/acpx-sidecar.js"],
            "runtimeDirectory": "/runtime/acpx",
            "normalizedSessionId": "session-1",
            "runId": "run-1",
            "cwd": "/workspace",
            "instructions": "Do the work.",
            "permissionMode": "approve-reads",
            "permissionModePinned": true,
            "runtimeContext": null,
        });
        if profile.requires_provider_policy {
            value["providerPolicy"] = json!({"readOnly": true});
        }
        if agent == "cursor" {
            value["mode"] = json!("agent");
        }
        if agent == "pi" {
            value["piThinkingLevel"] = json!("low");
        }
        value
    }

    fn pending_input_request(id: &str) -> Value {
        json!({"schema":"paperclip.runtime_request.v2","requestId":id,"requestKind":"runtime","type":"input","status":"pending",
            "turnId":"turn-1","itemId":"item-1","prompt":"Choose","input":{"schema":"paperclip.question_set.v1","questions":[{"id":"q","prompt":"Choose","answerMode":"text","required":true}]},
            "origin":{"adapter":"acpx-runtime-sidecar","provider":"cursor","method":"cursor/ask_question"}})
    }

    #[test]
    fn timing_receipt_drops_sidecar_contents_and_invalid_numeric_fields() {
        let receipt = bounded_turn_timing(
            &json!({"timing":{
                "statusMs":10, "statusOffsetMs":0, "promptMs":-1,
                "promptOffsetMs":"private", "sidecarMs":300001, "prompt":"secret"
            }}),
            Duration::from_millis(20),
        );
        assert_eq!(
            receipt,
            json!({"statusMs":10.0,"statusOffsetMs":0.0,"runnerMs":20.0})
        );
    }

    #[test]
    fn live_request_snapshot_preserves_durable_turn_and_provider_callback_bindings() {
        use crate::acpx_provider_state::AcpxProviderState;
        use crate::acpx_sidecar_transport::AcpxSidecarEvent;
        use crate::generated_acpx_sidecar_contract::GeneratedAcpxSidecarEventType;
        let mut provider = AcpxProviderState::new("run-1").unwrap();
        provider.begin_turn("provider-turn-1").unwrap();
        let mut projection = context();
        projection.turn_id = "durable-turn-1".into();
        projection.provider_turn_id = Some("provider-turn-1".into());
        let mut pending = BTreeMap::new();
        for (sequence, event_type, payload) in [
            (
                1,
                GeneratedAcpxSidecarEventType::RuntimeInputRequested,
                json!({"requestId":"raw input / 1","questionSet":pending_input_request("unused")["input"]}),
            ),
            (
                2,
                GeneratedAcpxSidecarEventType::RuntimePermissionRequested,
                json!({"requestId":"permission-1","kind":"execute","title":"Run?","choices":[{"key":"decline","label":"Decline"}]}),
            ),
        ] {
            let event = AcpxSidecarEvent {
                sequence,
                event_type,
                run_id: Some("run-1".into()),
                turn_id: Some("provider-turn-1".into()),
                payload,
            };
            for event in provider.accept_event(&event).unwrap() {
                for normalized in project_acpx_state_event(&projection, &event).unwrap() {
                    if normalized.event_type == "runtime_request.created" {
                        let request = normalized.payload["request"].clone();
                        pending.insert(request["requestId"].as_str().unwrap().to_owned(), request);
                    }
                }
            }
        }
        validate_pending_runtime_requests(&pending).unwrap();
        let live = BTreeMap::from([
            ("raw input / 1".into(), "input".into()),
            ("permission-1".into(), "permission".into()),
        ]);
        let requests =
            attested_pending_runtime_requests(&pending, &provider, &live, "durable-turn-1");
        assert_eq!(requests.len(), 2);
        assert!(requests
            .iter()
            .all(|request| request["turnId"] == "durable-turn-1"));
        assert!(requests
            .iter()
            .any(|request| request["requestId"] != "raw input / 1" && request["type"] == "input"));
        assert!(
            attested_pending_runtime_requests(&pending, &provider, &live, "provider-turn-1")
                .is_empty()
        );
        assert!(attested_pending_runtime_requests(
            &pending,
            &provider,
            &BTreeMap::new(),
            "durable-turn-1"
        )
        .is_empty());
        provider.complete_permission("permission-1").unwrap();
        let input_id = requests
            .iter()
            .find(|request| request["type"] == "input")
            .unwrap()["requestId"]
            .as_str()
            .unwrap();
        provider.complete_input(input_id).unwrap();
        assert!(
            attested_pending_runtime_requests(&pending, &provider, &live, "durable-turn-1")
                .is_empty()
        );
    }

    #[test]
    fn durable_runtime_ledger_retains_only_unsettled_requests_and_rejects_forged_types() {
        let operations = Vec::new();
        let tool_set = AuthorizedToolSet {
            schema: TOOL_SET_SCHEMA.into(),
            schema_version: 1,
            catalog_digest: authorized_tool_catalog_digest(&operations).unwrap(),
            operations,
        };
        let mut state = AcpxDurableState::new(
            serde_json::from_value(descriptor("codex")).unwrap(),
            tool_set,
            "test".into(),
        );
        state
            .push(NormalizedProviderEvent {
                event_type: "runtime_request.created".into(),
                priority: EventPriority::P0,
                payload: json!({"request":pending_input_request("input-1")}),
            })
            .unwrap();
        assert!(state
            .push(NormalizedProviderEvent {
                event_type: "runtime_request.created".into(),
                priority: EventPriority::P0,
                payload: json!({"request":pending_input_request("input-1")})
            })
            .is_err());
        let mut forged = pending_input_request("forged");
        forged["requestKind"] = json!("permission_approval");
        assert!(state
            .push(NormalizedProviderEvent {
                event_type: "runtime_request.created".into(),
                priority: EventPriority::P0,
                payload: json!({"request":forged})
            })
            .is_err());
        state.pending_events.clear();
        let mut restored: AcpxDurableState =
            serde_json::from_value(serde_json::to_value(&state).unwrap()).unwrap();
        restored
            .expire_runtime_requests("provider_process_lost", false)
            .unwrap();
        assert_eq!(restored.pending_events.len(), 1);
        assert_eq!(
            restored.pending_events[0].event_type,
            "runtime_request.expired"
        );
        assert_eq!(
            restored.pending_events[0].payload["request"],
            pending_input_request("input-1")
        );
        assert_eq!(restored.pending_events[0].payload["replayAllowed"], false);
        restored
            .expire_runtime_requests("provider_process_lost", false)
            .unwrap();
        assert_eq!(restored.pending_events.len(), 1);
        state
            .push(NormalizedProviderEvent {
                event_type: "runtime_request.resolved".into(),
                priority: EventPriority::P0,
                payload: json!({"requestId":"input-1"}),
            })
            .unwrap();
        assert!(state.pending_runtime_requests.is_empty());
        let mut old = serde_json::to_value(state).unwrap();
        old.as_object_mut()
            .unwrap()
            .remove("pendingRuntimeRequests");
        assert!(serde_json::from_value::<AcpxDurableState>(old)
            .unwrap()
            .pending_runtime_requests
            .is_empty());
    }

    #[test]
    fn rejected_runtime_settlement_preserves_the_pending_request() {
        for event_type in [
            "runtime_request.resolved",
            "runtime_request.expired",
            "runtime_request.cancelled",
        ] {
            for exhausted_sequence in [false, true] {
                let operations = Vec::new();
                let mut state = AcpxDurableState::new(
                    serde_json::from_value(descriptor("codex")).unwrap(),
                    AuthorizedToolSet {
                        schema: TOOL_SET_SCHEMA.into(),
                        schema_version: 1,
                        catalog_digest: authorized_tool_catalog_digest(&operations).unwrap(),
                        operations,
                    },
                    "test".into(),
                );
                state
                    .push(NormalizedProviderEvent {
                        event_type: "runtime_request.created".into(),
                        priority: EventPriority::P0,
                        payload: json!({"request":pending_input_request("input-1")}),
                    })
                    .unwrap();
                if exhausted_sequence {
                    state.next_event_sequence = u64::MAX;
                } else {
                    state
                        .pending_events
                        .resize(MAX_PENDING_EVENTS, state.pending_events[0].clone());
                }
                let before = state.clone();
                assert!(state
                    .push(NormalizedProviderEvent {
                        event_type: event_type.into(),
                        priority: EventPriority::P0,
                        payload: json!({"requestId":"input-1"}),
                    })
                    .is_err());
                assert_eq!(
                    state, before,
                    "{event_type} must not retire a request without its event"
                );
            }
        }
    }

    #[test]
    fn post_rename_failure_blocks_settlement_publication_until_fresh_recovery() {
        for event_type in [
            "runtime_request.resolved",
            "runtime_request.expired",
            "runtime_request.cancelled",
        ] {
            let directory = temporary_directory("post-rename-settlement");
            let marker = directory.join("must-not-start-provider");
            let command_path = directory.join("sidecar");
            write_artifact(
                &command_path,
                format!("#!/bin/sh\ntouch '{}'\n", marker.display()).as_bytes(),
                true,
            );
            let launch_profile = AcpxLaunchProfile {
                candidate_admission: None,
                authority_digest: format!("sha256:{}", "d".repeat(64)),
                command: command_path.clone(),
                args: Vec::new(),
                artifacts: vec![artifact(&command_path)],
            };
            let mut value = descriptor("codex");
            value["sidecarCommand"] = json!(command_path);
            value["sidecarArgs"] = json!([]);
            let descriptor: AcpxProviderDescriptor = serde_json::from_value(value).unwrap();
            let identity = AcpxProviderSessionIdentity {
                kind: "acpx".into(),
                normalized_session_id: "session-1".into(),
                acpx_record_id: "record-1".into(),
                backend_session_id: "backend-1".into(),
                agent_session_id: "agent-1".into(),
                profile_digest: descriptor.command_digest.clone(),
                workspace_digest: format!("sha256:{}", "a".repeat(64)),
                requested_model: descriptor.model.clone(),
                effective_model: descriptor.model.clone(),
                permission_mode: Some(descriptor.permission_mode),
                mode: descriptor.mode.clone(),
                pi_thinking_level: descriptor.pi_thinking_level,
                claude_effort: descriptor.claude_effort.clone(),
                grok_effort: descriptor.grok_effort.clone(),
                grok_disable_web_search: descriptor.grok_disable_web_search.clone(),
                provider_lifetime_fence_candidates: [60_001, 60_002, 60_003],
            };
            let operations = Vec::new();
            let mut state = AcpxDurableState::new(
                descriptor,
                AuthorizedToolSet {
                    schema: TOOL_SET_SCHEMA.into(),
                    schema_version: 1,
                    catalog_digest: authorized_tool_catalog_digest(&operations).unwrap(),
                    operations,
                },
                launch_profile.canonical_digest().unwrap(),
            );
            state.identity = Some(identity);
            state.lifecycle = "turn_active".into();
            state.active_turn_id = Some("turn-1".into());
            for request_id in ["input-1", "input-2"] {
                state
                    .push(NormalizedProviderEvent {
                        event_type: "runtime_request.created".into(),
                        priority: EventPriority::P0,
                        payload: json!({"request":pending_input_request(request_id)}),
                    })
                    .unwrap();
            }
            state.pending_events.clear();
            let config = test_config(&directory, Some(launch_profile));
            let mut original = AcpxCommandExecutor::with_runner_config(&directory, &config);
            original.restore_checked = true;
            original.state = Some(state.clone());
            original.save_state().unwrap();
            let mut staged = state.clone();
            staged
                .push(NormalizedProviderEvent {
                    event_type: event_type.into(),
                    priority: EventPriority::P0,
                    payload: json!({"requestId":"input-1"}),
                })
                .unwrap();
            original.fail_after_state_rename = true;
            let error = if event_type == "runtime_request.resolved" {
                let error = original.commit_staged_state(staged.clone()).unwrap_err();
                assert_eq!(original.state.as_ref(), Some(&state));
                error
            } else {
                // Existing cancellation/expiry paths mutate their working
                // state before save; the same latch must quarantine them.
                original.state = Some(staged.clone());
                original.save_state().unwrap_err()
            };
            assert!(error
                .to_string()
                .contains("injected post-rename sync failure"));
            original.fail_after_state_rename = false;
            let disk = fs::read(original.state_path()).unwrap();
            assert_eq!(
                serde_json::from_slice::<AcpxDurableState>(&disk).unwrap(),
                staged
            );
            for result in [
                original.retained_events().map(|_| ()),
                original.poll_events().map(|_| ()),
                original.acknowledge_events(0),
                original.acknowledge_events(1),
                original.restore(),
                original.save_state(),
                original.shutdown(),
            ] {
                assert_eq!(result.unwrap_err().to_string(), error.to_string());
            }
            for command_type in ["request.resolve", "runner.drain", "runner.suspend"] {
                let blocked = original.execute(&Command {
                    schema: "paperclip.prp.command.v1".into(),
                    command_id: "blocked-command".into(),
                    controller_seq: 1,
                    command_type: command_type.into(),
                    issued_at: "2026-09-01T00:00:00.000Z".into(),
                    deadline_at: None,
                    precondition: None,
                    payload: json!({"requestId":"input-1", "resolution":{"action":"submit"}}),
                });
                assert_eq!(blocked.unwrap_err().to_string(), error.to_string());
            }
            assert_eq!(fs::read(original.state_path()).unwrap(), disk);
            drop(original);

            let mut recovered = AcpxCommandExecutor::with_runner_config(&directory, &config);
            let events = recovered.poll_events().unwrap();
            let settlements: Vec<_> = events
                .iter()
                .filter(|event| event.event_type.starts_with("runtime_request."))
                .collect();
            assert_eq!(settlements.len(), 2);
            assert_eq!(settlements[0].event_type, event_type);
            assert_eq!(settlements[0].payload["requestId"], "input-1");
            assert_eq!(
                settlements[0].executor_event_id,
                staged.pending_events[0].executor_event_id
            );
            assert_eq!(settlements[1].event_type, "runtime_request.expired");
            assert_eq!(settlements[1].payload["requestId"], "input-2");
            assert_eq!(settlements[1].payload["replayAllowed"], false);
            assert!(
                event_sequence(&settlements[0].executor_event_id).unwrap()
                    < event_sequence(&settlements[1].executor_event_id).unwrap()
            );
            assert!(recovered
                .resolve_request(&json!({"requestId":"input-1", "resolution":{"action":"submit"}}))
                .is_err());
            assert_eq!(recovered.poll_events().unwrap(), events);
            recovered.acknowledge_events(events.len()).unwrap();
            drop(recovered);
            let mut recovered_again = AcpxCommandExecutor::with_runner_config(&directory, &config);
            assert!(recovered_again.poll_events().unwrap().is_empty());
            assert!(
                !marker.exists(),
                "recovery must not restart a provider or replay input"
            );
            fs::remove_dir_all(directory).unwrap();
        }
    }

    #[test]
    fn turn_control_rejects_nonstring_mode_before_provider_access() {
        let directory = temporary_directory("control-mode");
        let config = test_config(&directory, None);
        let mut executor = AcpxCommandExecutor::with_runner_config(&directory, &config);
        for mode in [Value::Null, json!(1), json!(false), json!({})] {
            let error = executor
                .steer_turn(
                    "command-1",
                    &json!({"text":"change direction", "turnId":"turn-1", "mode":mode}),
                )
                .err()
                .unwrap();
            assert!(error.to_string().contains("mode must be a string"));
        }
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn turn_control_uses_the_explicit_live_provider_binding() {
        let command = json!({"turnId":"durable-turn", "providerTurnId":"provider-turn"});
        assert_eq!(
            turn_control_provider_turn_id(&command).unwrap(),
            "provider-turn"
        );
        let legacy = json!({"turnId":"provider-turn"});
        assert_eq!(
            turn_control_provider_turn_id(&legacy).unwrap(),
            "provider-turn"
        );
        for malformed in [
            Value::Null,
            json!(false),
            json!(1),
            json!(""),
            json!("bad\0id"),
        ] {
            let command = json!({"turnId":"provider-turn", "providerTurnId":malformed});
            assert!(turn_control_provider_turn_id(&command).is_err());
        }
        assert!(turn_control_provider_turn_id(&json!({"providerTurnId":"provider-turn"})).is_err());
    }

    #[test]
    fn retained_events_exposes_terminal_suffix_without_restoring_provider() {
        let directory = temporary_directory("retained-terminal-suffix");
        let config = test_config(&directory, None);
        let mut executor = AcpxCommandExecutor::with_runner_config(&directory, &config);
        // Invalid on-disk state would fail restoration. Retained-only reads
        // must neither restore a provider nor inspect a different state owner.
        fs::write(executor.state_path(), b"not provider state").unwrap();
        assert!(executor.retained_events().unwrap().is_empty());

        let operations = Vec::new();
        let tool_set = AuthorizedToolSet {
            schema: TOOL_SET_SCHEMA.to_owned(),
            schema_version: 1,
            catalog_digest: authorized_tool_catalog_digest(&operations).unwrap(),
            operations,
        };
        let mut state = AcpxDurableState::new(
            serde_json::from_value(descriptor("claude")).unwrap(),
            tool_set,
            "retained-only-test".to_owned(),
        );
        state.lifecycle = "session_open".to_owned();
        for event_type in ["turn.completed", "run.usage", "run.completed"] {
            state
                .push(NormalizedProviderEvent {
                    event_type: event_type.to_owned(),
                    priority: EventPriority::P0,
                    payload: json!({}),
                })
                .unwrap();
        }
        executor.state = Some(state);
        let suffix = executor.retained_events().unwrap();
        assert_eq!(
            suffix
                .iter()
                .map(|event| event.event_type.as_str())
                .collect::<Vec<_>>(),
            vec!["turn.completed", "run.usage", "run.completed"],
        );
        // Reading is not acknowledgement: a retry sees the exact same FIFO.
        assert_eq!(executor.retained_events().unwrap(), suffix);
        assert!(executor.session.is_none());
        assert_eq!(
            fs::read(executor.state_path()).unwrap(),
            b"not provider state"
        );
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn admits_only_exact_qualified_claude_and_codex_descriptors() {
        for agent in ["claude", "codex"] {
            let descriptor: AcpxProviderDescriptor =
                serde_json::from_value(descriptor(agent)).unwrap();
            descriptor.validate(&context()).unwrap();
        }
        let mut drifted = descriptor("codex");
        drifted["commandDigest"] = json!(format!("sha256:{}", "a".repeat(64)));
        let drifted: AcpxProviderDescriptor = serde_json::from_value(drifted).unwrap();
        assert!(drifted.validate(&context()).is_err());
    }

    #[test]
    fn prepare_rejects_session_open_payload_exceeding_frame_limit() {
        let directory = temporary_directory("acpx-prepare-frame-budget");
        let profile = AcpxLaunchProfile {
            candidate_admission: None,
            authority_digest: format!("sha256:{}", "a".repeat(64)),
            command: PathBuf::from("/qualified/node"),
            args: vec!["/qualified/acpx-sidecar.js".to_owned()],
            artifacts: Vec::new(),
        };
        let config = test_config(&directory, Some(profile));
        let mut executor = AcpxCommandExecutor::with_runner_config(&directory, &config);
        let mut provider = descriptor("claude");
        provider["instructions"] = json!("x".repeat(950 * 1024));
        let skills = (0..300)
            .map(|index| {
                json!({
                    "key": format!("company/skill-{index:03}"),
                    "slug": format!("skill-{index:03}"),
                    "runtimeName": format!("skill-{index:03}"),
                    "bundle": {
                        "rootPath": format!("/var/lib/paperclip/runtime-assets/bundles/{index:064x}"),
                        "entryPath": "SKILL.md",
                        "digest": format!("sha256:{index:064x}"),
                        "fileCount": 4,
                        "byteSize": 2048
                    }
                })
            })
            .collect::<Vec<_>>();
        provider["runtimeContext"] = json!({
            "schema": "paperclip.native-runtime-context.v1",
            "skills": skills,
        });
        let error = executor
            .prepare(&json!({ "provider": provider }))
            .expect_err("run.prepare must reject payloads whose session.open frame exceeds 1 MiB")
            .to_string();
        assert!(
            error.contains("frame limit"),
            "expected frame limit error, got: {error}"
        );
        assert!(!executor.state_path().exists());
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn authoritative_clear_fences_queued_and_unsequenced_goal_notifications() {
        assert!(!goal_notification_is_newer(Some(3), Some(4)));
        assert!(!goal_notification_is_newer(Some(4), Some(4)));
        assert!(!goal_notification_is_newer(None, Some(4)));
        assert!(goal_notification_is_newer(Some(5), Some(4)));
        assert!(goal_notification_is_newer(Some(1), None));
    }

    #[test]
    fn goal_state_overrides_optimistic_prompt_disposition() {
        assert_eq!(
            goal_terminal_disposition(Some("blocked"), Some("done"), true),
            "blocked"
        );
        for status in ["paused", "limited", "usage_limited", "budget_limited"] {
            assert_eq!(
                goal_terminal_disposition(Some(status), Some("done"), true),
                "yielded"
            );
        }
        assert_eq!(
            goal_terminal_disposition(Some("complete"), Some("yielded"), true),
            "done"
        );
        assert_eq!(
            goal_terminal_disposition(None, Some("yielded"), true),
            "yielded"
        );
        assert_eq!(goal_terminal_disposition(None, None, false), "needs_review");
    }

    #[test]
    fn describes_process_replacement_as_same_session_continuity() {
        let identity = AcpxProviderSessionIdentity {
            kind: "acpx".to_owned(),
            normalized_session_id: "session-1".to_owned(),
            acpx_record_id: "record-1".to_owned(),
            backend_session_id: "backend-1".to_owned(),
            agent_session_id: "agent-1".to_owned(),
            profile_digest: format!("sha256:{}", "1".repeat(64)),
            workspace_digest: format!("sha256:{}", "2".repeat(64)),
            requested_model: "gpt-5.6-sol".to_owned(),
            effective_model: "gpt-5.6-sol".to_owned(),
            permission_mode: Some(AcpxPermissionMode::ApproveReads),
            mode: None,
            pi_thinking_level: None,
            claude_effort: None,
            grok_effort: None,
            grok_disable_web_search: None,
            provider_lifetime_fence_candidates: [60_001, 60_002, 60_003],
        };

        let payload = replacement_continuity_payload(&identity, 41, 42, "turn-2");
        assert_eq!(payload["providerSessionId"], "record-1");
        assert_eq!(payload["sessionId"], "agent-1");
        assert_eq!(payload["previousProcessId"], 41);
        assert_eq!(payload["processId"], 42);
        assert_eq!(payload["activeProviderTurnId"], "turn-2");
        assert_eq!(payload["sameProviderSession"], true);
        assert_eq!(
            payload["continuityDisposition"],
            "qualified_provider_process_replacement"
        );
    }

    #[test]
    fn model_admission_is_independent_of_qualification_examples() {
        for agent in ["claude", "grok", "cursor", "copilot", "codex", "pi"] {
            let original: AcpxProviderDescriptor =
                serde_json::from_value(descriptor(agent)).unwrap();
            original.validate_session(&context()).unwrap();
            let mut alternative = descriptor(agent);
            alternative["model"] = json!("explicit-model-not-in-a-catalog");
            let alternative: AcpxProviderDescriptor = serde_json::from_value(alternative).unwrap();
            alternative.validate_session(&context()).unwrap();
            for field in [
                "agentServerPackage",
                "agentServerVersion",
                "agentRuntimePackage",
                "agentRuntimeVersion",
                "commandDigest",
                "acpxVersion",
                "providerVersion",
            ] {
                let mut tampered = descriptor(agent);
                tampered[field] = json!("untrusted");
                let tampered: AcpxProviderDescriptor = serde_json::from_value(tampered).unwrap();
                assert!(
                    tampered.validate_session(&context()).is_err(),
                    "{agent}: {field}"
                );
            }
            let mut empty = descriptor(agent);
            empty["model"] = json!(" ");
            let empty: AcpxProviderDescriptor = serde_json::from_value(empty).unwrap();
            assert!(empty.validate_session(&context()).is_err());
        }
    }

    #[test]
    fn admits_candidate_descriptors_only_with_explicit_policy_and_exact_distribution() {
        for agent in ["cursor", "copilot", "pi"] {
            let mut value = descriptor(agent);
            let mut missing = value.clone();
            missing.as_object_mut().unwrap().remove("providerPolicy");
            let missing: AcpxProviderDescriptor = serde_json::from_value(missing).unwrap();
            assert!(missing.validate(&context()).is_err());
            let valid: AcpxProviderDescriptor = serde_json::from_value(value.clone()).unwrap();
            valid.validate(&context()).unwrap();
            if matches!(agent, "cursor" | "copilot") {
                let mut previous_v9 = value.clone();
                previous_v9["commandDigest"] = json!(match agent {
                    "cursor" =>
                        "sha256:a76ad26878a3b3328154901563cbda857e53583e4e01787f35a797992ef76162",
                    "copilot" =>
                        "sha256:98936d763497bd6f0e5605f52831a344f456357de58c457e440e69a1a468a2f4",
                    _ => unreachable!(),
                });
                let previous_v9: AcpxProviderDescriptor =
                    serde_json::from_value(previous_v9).unwrap();
                assert!(previous_v9.validate(&context()).is_err());
            }
            if agent == "cursor" {
                let mut previous_v8 = value.clone();
                previous_v8["commandDigest"] = json!(
                    "sha256:b9e94cbcdce2783665612c85caf019c4defe37d3d245a694de590ebdf5b1f1a3"
                );
                let previous_v8: AcpxProviderDescriptor =
                    serde_json::from_value(previous_v8).unwrap();
                assert!(previous_v8.validate(&context()).is_err());
            }
            let mut previous_identity = value.clone();
            previous_identity["commandDigest"] = json!(match agent {
                "cursor" =>
                    "sha256:f4c7af914738149cf868d071e53ac4917658fb055224715a2c89d3f59b335503",
                "copilot" =>
                    "sha256:b11721382293b39c1d6dd363eae547b5eae0ccca2cd5dcafc9127cc060ee9526",
                "pi" => "sha256:edf058835ee84de3869c4a8e8bdb71a934ffdb9f34daa37ae6faeb92371d1cdf",
                _ => unreachable!(),
            });
            let previous_identity: AcpxProviderDescriptor =
                serde_json::from_value(previous_identity).unwrap();
            assert!(previous_identity.validate(&context()).is_err());
            let mut previous_contract = value.clone();
            previous_contract["commandDigest"] = json!(match agent {
                "cursor" =>
                    "sha256:377dcea64a727ce799cc112458d4b40ba4bc6574cd6c6f7233b6efd5917a6c4b",
                "copilot" =>
                    "sha256:ece77e40876631a69a828b91813722001d71b6fc81be47ecd4b3dced84ff9473",
                "pi" => "sha256:843d30e419914529755c9827d9151a306da1b50b643be7eab1abe797641a37ce",
                _ => unreachable!(),
            });
            let previous_contract: AcpxProviderDescriptor =
                serde_json::from_value(previous_contract).unwrap();
            assert!(previous_contract.validate(&context()).is_err());
            if agent == "cursor" {
                assert_eq!(valid.public_descriptor(None)["mode"], json!("agent"));
                let mut previous_v4 = value.clone();
                previous_v4["commandDigest"] = json!(
                    "sha256:b1440d559ebc4eef5c7a582f1c81fc153270cfbafa1731a8ee76d83713bdf61b"
                );
                let previous_v4: AcpxProviderDescriptor =
                    serde_json::from_value(previous_v4).unwrap();
                assert!(previous_v4.validate(&context()).is_err());
                let mut missing = value.clone();
                missing.as_object_mut().unwrap().remove("mode");
                let missing: AcpxProviderDescriptor = serde_json::from_value(missing).unwrap();
                missing.validate(&context()).unwrap();
                let mut opaque = value.clone();
                opaque["mode"] = json!("architect");
                serde_json::from_value::<AcpxProviderDescriptor>(opaque)
                    .unwrap()
                    .validate(&context())
                    .unwrap();
                let mut invalid = value.clone();
                invalid["mode"] = json!("");
                assert!(serde_json::from_value::<AcpxProviderDescriptor>(invalid)
                    .unwrap()
                    .validate(&context())
                    .is_err());
            } else {
                assert!(valid.public_descriptor(None).get("mode").is_none());
                let mut wrong_agent = value.clone();
                wrong_agent["mode"] = json!("plan");
                let other_agent: AcpxProviderDescriptor =
                    serde_json::from_value(wrong_agent).unwrap();
                other_agent.validate(&context()).unwrap();
            }

            for field in ["model", "agentServerVersion", "commandDigest"] {
                let mut wrong = value.clone();
                wrong[field] = json!("");
                let invalid: AcpxProviderDescriptor = serde_json::from_value(wrong).unwrap();
                assert!(invalid.validate(&context()).is_err());
            }
            value["providerPolicy"] = json!({"readOnly":true, "protectedPaths":[]});
            assert!(serde_json::from_value::<AcpxProviderDescriptor>(value).is_err());
        }
    }

    #[test]
    fn pi_profile_admits_its_release_attestation_and_rejects_the_prior_digest() {
        let current_digest = crate::generated_acpx_profiles::acpx_release_profile("pi")
            .unwrap()
            .command_digest;
        let mut value = descriptor("codex");
        value["agent"] = json!("pi");
        value["model"] = json!("openrouter/deepseek/deepseek-v4-flash-0731");
        value["agentServerPackage"] = json!("pi-acp");
        value["agentServerVersion"] = json!("0.0.33");
        value["agentRuntimePackage"] = json!("@earendil-works/pi-coding-agent");
        value["agentRuntimeVersion"] = json!("1.7.0");
        value["piThinkingLevel"] = json!("low");
        value["providerPolicy"] = json!({"readOnly": true});
        value["commandDigest"] = json!(current_digest);
        let current: AcpxProviderDescriptor = serde_json::from_value(value.clone()).unwrap();
        current.validate(&context()).unwrap();

        // The last source-bound Pi identity is refused.
        value["commandDigest"] =
            json!("sha256:42e186b921f36accf3087cf64986a88346dcdb0bdf78c2ef44a2c4f8abd3453a");
        let rejected: AcpxProviderDescriptor = serde_json::from_value(value).unwrap();
        assert!(rejected.validate(&context()).is_err());
    }

    #[test]
    fn rejects_pi_with_another_profile_identity_before_process_launch() {
        let mut pi = descriptor("codex");
        pi["agent"] = json!("pi");
        let pi: AcpxProviderDescriptor = serde_json::from_value(pi).unwrap();
        assert!(pi.validate(&context()).is_err());
    }

    #[test]
    fn binds_sidecar_paths_arguments_and_contents_to_the_runner_profile() {
        let directory = temporary_directory("launch-binding");
        let command = directory.join("node");
        let sidecar = directory.join("sidecar.cjs");
        write_artifact(&command, b"qualified node", true);
        write_artifact(&sidecar, b"qualified sidecar", false);
        let args = vec![sidecar.to_string_lossy().into_owned()];
        let profile = AcpxLaunchProfile {
            candidate_admission: None,
            authority_digest: format!("sha256:{}", "d".repeat(64)),
            command: command.clone(),
            args: args.clone(),
            artifacts: vec![artifact(&command), artifact(&sidecar)],
        };
        let mut value = descriptor("codex");
        value["sidecarCommand"] = json!(command);
        value["sidecarArgs"] = json!(args);
        let descriptor: AcpxProviderDescriptor = serde_json::from_value(value).unwrap();
        let transport = descriptor.verified_transport(Some(&profile)).unwrap();
        assert_eq!(transport.command, profile.command);
        assert_eq!(transport.args[0], sidecar.to_string_lossy());
        let verified_launch = transport.verified_launch.as_ref().unwrap();
        assert!(matches!(
            verified_launch.arguments().first(),
            Some(VerifiedProcessArgument::CommonJsArtifact(_))
        ));

        let mut drifted_path = descriptor.clone();
        drifted_path.sidecar_command = directory.join("other-node");
        assert!(drifted_path.verified_transport(Some(&profile)).is_err());
        let mut drifted_args = descriptor.clone();
        drifted_args.sidecar_args.push("--untrusted".to_owned());
        assert!(drifted_args.verified_transport(Some(&profile)).is_err());

        write_artifact(&sidecar, b"modified sidecar", false);
        assert!(descriptor.verified_transport(Some(&profile)).is_err());
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    #[cfg(any(
        all(target_os = "macos", target_arch = "aarch64"),
        all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        )
    ))]
    fn candidate_authority_cannot_come_from_descriptor_or_recover_a_prior_runner() {
        let directory = temporary_directory("candidate-authority");
        let mut admission = crate::acpx_candidate_admission::test_admission("run-1", "session-1");
        admission.model = "explicit-test-model".to_owned();
        let profile = AcpxLaunchProfile {
            candidate_admission: Some(admission.clone()),
            authority_digest: format!("sha256:{}", "a".repeat(64)),
            command: PathBuf::from("/qualified/node"),
            args: vec!["/qualified/acpx-sidecar.js".to_owned()],
            artifacts: Vec::new(),
        };
        let mut injected = descriptor("antigravity");
        injected["candidateAdmission"] = json!(admission);
        assert!(serde_json::from_value::<AcpxProviderDescriptor>(injected).is_err());
        let config = test_config(&directory, Some(profile));
        let mut executor = AcpxCommandExecutor::with_runner_config(&directory, &config);
        let mut wrong = descriptor("antigravity");
        wrong["model"] = json!("another-model");
        assert!(executor.prepare(&json!({"provider":wrong})).is_err());
        assert!(!executor.state_path().exists());
        assert!(executor.attach_run(&json!({})).is_err());
        write_artifact(&executor.state_path(), b"{}", false);
        let error = executor.restore().unwrap_err().to_string();
        assert!(error.contains("cannot adopt a prior durable runner"));
        assert!(executor.session.is_none());
        fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(target_os = "macos")]
    mod darwin_named_transport_cleanup {
        use super::*;

        struct Fixture {
            directory: PathBuf,
            descriptor: AcpxProviderDescriptor,
            profile: AcpxLaunchProfile,
        }

        impl Fixture {
            fn new(label: &str) -> Self {
                let directory = temporary_directory(label);
                let command = directory.join("node");
                let sidecar = directory.join("sidecar.cjs");
                write_artifact(&command, b"qualified node", true);
                write_artifact(&sidecar, b"qualified sidecar", false);
                let args = vec![sidecar.to_string_lossy().into_owned()];
                let profile = AcpxLaunchProfile {
                    candidate_admission: None,
                    authority_digest: format!("sha256:{}", "d".repeat(64)),
                    command: command.clone(),
                    args: args.clone(),
                    artifacts: vec![artifact(&command), artifact(&sidecar)],
                };
                let mut value = descriptor("codex");
                value["sidecarCommand"] = json!(command);
                value["sidecarArgs"] = json!(args);
                Self {
                    directory,
                    descriptor: serde_json::from_value(value).unwrap(),
                    profile,
                }
            }

            fn named_images(&self) -> usize {
                fs::read_dir(&self.directory)
                    .unwrap()
                    .map(|entry| entry.unwrap())
                    .filter(|entry| {
                        entry
                            .file_name()
                            .to_string_lossy()
                            .starts_with(".paperclip-verified-executable-")
                    })
                    .count()
            }

            fn prove_transport_owns_image(&self) {
                assert_eq!(self.named_images(), 0);
                let transport = self
                    .descriptor
                    .verified_transport(Some(&self.profile))
                    .unwrap();
                assert_eq!(
                    self.named_images(),
                    1,
                    "verification must own one named Node image"
                );
                drop(transport);
                assert_eq!(
                    self.named_images(),
                    0,
                    "dropping unstarted transport must retire its image"
                );
            }
        }

        impl Drop for Fixture {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.directory);
            }
        }

        // File verification only: these tests never start a transport/process.
        #[test]
        fn second_artifact_failure_retires_named_executable() {
            let fixture = Fixture::new("darwin-second-artifact-cleanup");
            fixture.prove_transport_owns_image();
            // The command remains valid and first in the profile; the sidecar
            // fails only after the command's named snapshot has been admitted.
            write_artifact(
                &fixture.profile.artifacts[1].path,
                b"tampered sidecar",
                false,
            );
            let error = fixture
                .descriptor
                .verified_transport(Some(&fixture.profile))
                .err()
                .unwrap();
            assert!(error
                .to_string()
                .contains("verified process artifact digest mismatch"));
            assert_eq!(fixture.named_images(), 0);
            assert_eq!(
                fs::read(&fixture.profile.command).unwrap(),
                b"qualified node"
            );
        }

        #[test]
        fn argv_construction_failure_retires_named_executable() {
            let mut fixture = Fixture::new("darwin-argv-cleanup");
            fixture.prove_transport_owns_image();
            // Descriptor and profile agree, so this passes launch binding and
            // artifact verification, then fails the absolute-argument mapping.
            let unauthenticated = fixture
                .directory
                .join("unauthenticated.cjs")
                .to_string_lossy()
                .into_owned();
            fixture.profile.args.push(unauthenticated.clone());
            fixture.descriptor.sidecar_args.push(unauthenticated);
            let error = fixture
                .descriptor
                .verified_transport(Some(&fixture.profile))
                .err()
                .unwrap();
            assert!(error
                .to_string()
                .contains("does not authenticate an absolute argument"));
            assert_eq!(fixture.named_images(), 0);
            assert_eq!(
                fs::read(&fixture.profile.command).unwrap(),
                b"qualified node"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlinked_launch_artifacts() {
        use std::os::unix::fs::symlink;

        let directory = temporary_directory("launch-symlink");
        let command = directory.join("node");
        let command_link = directory.join("node-link");
        write_artifact(&command, b"qualified node", true);
        symlink(&command, &command_link).unwrap();
        let profile = AcpxLaunchProfile {
            candidate_admission: None,
            authority_digest: format!("sha256:{}", "d".repeat(64)),
            command: command_link.clone(),
            args: Vec::new(),
            artifacts: vec![QualifiedLaunchArtifact {
                path: command_link.clone(),
                sha256: artifact(&command).sha256,
            }],
        };
        let mut value = descriptor("codex");
        value["sidecarCommand"] = json!(command_link);
        value["sidecarArgs"] = json!([]);
        let descriptor: AcpxProviderDescriptor = serde_json::from_value(value).unwrap();
        assert!(descriptor.verified_transport(Some(&profile)).is_err());
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn attachment_asset_suffix_matches_typescript_composer() {
        let fixtures: Value = serde_json::from_str(include_str!(
            "../../../../test/fixtures/registered-asset-instructions.json"
        ))
        .unwrap();
        for fixture in fixtures.as_array().unwrap() {
            let suffix = registered_asset_suffix(&fixture["context"]).unwrap();
            assert_eq!(
                fixture["instructions"]
                    .as_str()
                    .unwrap()
                    .strip_suffix(&format!("\n\n{suffix}")),
                Some(
                    format!(
                        "Pinned prompt.\n\n{}\n\nPinned connection policy.",
                        fixture["entry"].as_str().unwrap()
                    )
                    .as_str()
                )
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn restores_settled_session_for_explicit_run_attachment_only() {
        let directory = temporary_directory("cross-run-attach");
        let runtime = directory.join("runtime");
        let workspace = directory.join("workspace");
        fs::create_dir_all(&runtime).unwrap();
        fs::create_dir_all(&workspace).unwrap();
        fs::set_permissions(&runtime, fs::Permissions::from_mode(0o700)).unwrap();
        fs::set_permissions(&workspace, fs::Permissions::from_mode(0o700)).unwrap();
        let marker = directory.join("provider-started");
        let command = directory.join("sidecar");
        write_artifact(
            &command,
            format!("#!/bin/sh\ntouch '{}'\n", marker.display()).as_bytes(),
            true,
        );
        let launch_profile = AcpxLaunchProfile {
            candidate_admission: None,
            authority_digest: format!("sha256:{}", "d".repeat(64)),
            command: command.clone(),
            args: Vec::new(),
            artifacts: vec![artifact(&command)],
        };
        let mut descriptor_value = descriptor("pi");
        descriptor_value["sidecarCommand"] = json!(command);
        descriptor_value["runtimeContext"] = json!({ "instructions": { "digest": "stable" }, "mcp": { "digest": "before" }, "aggregateDigest": "before" });
        descriptor_value["sidecarArgs"] = json!([]);
        descriptor_value["runtimeDirectory"] = json!(runtime);
        descriptor_value["cwd"] = json!(workspace);
        let prior_root = directory.join("old-registered-copy");
        let current_root = directory.join("new-registered-copy");
        fs::create_dir_all(&prior_root).unwrap();
        fs::create_dir_all(&current_root).unwrap();
        descriptor_value["instructions"] = json!(format!(
            "Current AGENT_HOME: {}. Custom entry.",
            prior_root.display()
        ));
        descriptor_value["runtimeContext"] = json!({
            "aggregateDigest": "a".repeat(64),
            "prompt": {"revision": "pinned", "digest": "b".repeat(64)},
            "instructions": {
                "entryPath": "AGENTS.md",
                "bundle": {"digest": "c".repeat(64), "rootPath": "/old-bundle"},
                "workingCopy": {"kind": "agent_files", "entryPath": "AGENTS.md", "rootPath": prior_root},
            },
            "skills": [{"key": "skill-1", "bundle": {"digest": "d".repeat(64), "rootPath": "/old-skill"}}],
            "mcp": {"assignmentSetId": "assignment-1", "digest": "e".repeat(64), "bindingId": "old-run-binding"},
            "futurePolicy": {"companyId": "company-1"},
        });
        let original_descriptor: AcpxProviderDescriptor =
            serde_json::from_value(descriptor_value.clone()).unwrap();
        let identity = AcpxProviderSessionIdentity {
            kind: "acpx".to_owned(),
            normalized_session_id: "session-1".to_owned(),
            acpx_record_id: "record-1".to_owned(),
            backend_session_id: "backend-1".to_owned(),
            agent_session_id: "agent-1".to_owned(),
            profile_digest: original_descriptor.command_digest.clone(),
            workspace_digest: format!("sha256:{}", "a".repeat(64)),
            requested_model: original_descriptor.model.clone(),
            effective_model: original_descriptor.model.clone(),
            permission_mode: Some(original_descriptor.permission_mode),
            mode: original_descriptor.mode.clone(),
            pi_thinking_level: original_descriptor.pi_thinking_level,
            claude_effort: original_descriptor.claude_effort.clone(),
            grok_effort: original_descriptor.grok_effort.clone(),
            grok_disable_web_search: original_descriptor.grok_disable_web_search.clone(),
            provider_lifetime_fence_candidates: [60_001, 60_002, 60_003],
        };
        let operations = Vec::new();
        let tool_set = AuthorizedToolSet {
            schema: TOOL_SET_SCHEMA.to_owned(),
            schema_version: 1,
            catalog_digest: authorized_tool_catalog_digest(&operations).unwrap(),
            operations,
        };
        let launch_profile_digest = launch_profile.canonical_digest().unwrap();
        let mut state = AcpxDurableState::new(original_descriptor, tool_set, launch_profile_digest);
        state.lifecycle = "suspended".to_owned();
        state.identity = Some(identity);
        let original_config = test_config(&directory, Some(launch_profile.clone()));
        let mut original = AcpxCommandExecutor::with_runner_config(&directory, &original_config);
        original.state = Some(state);
        let settled = original.state.clone().unwrap();
        let ready = original.snapshot().unwrap().result;
        assert_eq!(ready["warmAttachReady"], true);
        assert_eq!(ready["warmAttachBlockers"], json!([]));
        let blocked_states: [(&str, fn(&mut AcpxDurableState)); 4] = [
            ("durable_closed", |state| {
                state.lifecycle = "closed".to_owned()
            }),
            ("provider_exit_unconfirmed", |state| {
                state.lifecycle = "prepared".to_owned();
                state.provider_exit_unconfirmed = true;
            }),
            ("provider_identity_unavailable", |state| {
                state.lifecycle = "prepared".to_owned();
                state.identity = None;
            }),
            ("durable_active_turn", |state| {
                state.lifecycle = "turn_active".to_owned();
                state.active_turn_id = Some("turn-1".to_owned());
            }),
        ];
        for (blocker, mutate) in blocked_states {
            original.state = Some(settled.clone());
            mutate(original.state.as_mut().unwrap());
            let snapshot = original.snapshot().unwrap().result;
            assert_eq!(snapshot["warmAttachReady"], false, "{blocker}");
            assert_eq!(snapshot["warmAttachBlockers"], json!([blocker]));
        }
        // A readiness probe must retain the old authority's audit events until
        // the durable runner commits and acknowledges them, including recovery
        // notices that run.attach itself is allowed to consume.
        for event_type in ["session.resumed", "harness.diagnostic"] {
            original.state = Some(settled.clone());
            original
                .state
                .as_mut()
                .unwrap()
                .push(NormalizedProviderEvent {
                    event_type: event_type.to_owned(),
                    priority: EventPriority::P0,
                    payload: json!({}),
                })
                .unwrap();
            let snapshot = original.snapshot().unwrap().result;
            assert_eq!(snapshot["warmAttachReady"], false);
            assert_eq!(
                snapshot["warmAttachBlockers"],
                json!(["durable_pending_events"])
            );
            assert_eq!(original.retained_events().unwrap().len(), 1);
            original.acknowledge_events(1).unwrap();
            assert_eq!(original.snapshot().unwrap().result["warmAttachReady"], true);
        }
        original.state = Some(settled);
        assert!(!marker.exists(), "readiness must not start a provider");
        original.save_state().unwrap();

        let mut wrong_session_config = original_config.clone();
        wrong_session_config.run_id = "run-2".to_owned();
        wrong_session_config.normalized_session_id = "session-2".to_owned();
        let mut wrong_session =
            AcpxCommandExecutor::with_runner_config(&directory, &wrong_session_config);
        assert!(wrong_session.restore().is_err());

        let mut attached_config = original_config.clone();
        attached_config.run_id = "run-2".to_owned();
        let mut attached = AcpxCommandExecutor::with_runner_config(&directory, &attached_config);
        attached.restore().unwrap();
        assert!(!marker.exists());
        let non_attach_error = attached
            .execute(&Command {
                schema: "paperclip.prp.command.v1".to_owned(),
                command_id: "command-before-attach".to_owned(),
                controller_seq: 1,
                command_type: "session.snapshot".to_owned(),
                issued_at: "2026-09-01T00:00:00.000Z".to_owned(),
                deadline_at: None,
                precondition: None,
                payload: json!({}),
            })
            .unwrap_err();
        assert!(non_attach_error
            .to_string()
            .contains("requires run.attach before commands from a new run"));

        descriptor_value["runId"] = json!("run-2");
        fs::remove_dir_all(&prior_root).unwrap();
        descriptor_value["instructions"] = json!(format!(
            "Current AGENT_HOME: {}. Fresh custom entry.",
            current_root.display()
        ));
        descriptor_value["runtimeContext"]["instructions"]["workingCopy"]["rootPath"] =
            json!(current_root);
        descriptor_value["runtimeContext"]["instructions"]["bundle"]["rootPath"] =
            json!("/new-bundle");
        descriptor_value["runtimeContext"]["skills"][0]["bundle"]["rootPath"] = json!("/new-skill");
        descriptor_value["runtimeContext"]["mcp"]["bindingId"] = json!("new-run-binding");
        attached
            .attach_run(&json!({"provider": descriptor_value}))
            .unwrap();
        assert_eq!(attached.state.as_ref().unwrap().descriptor.run_id, "run-2");
        assert!(!marker.exists());
        let refreshed = &attached.state.as_ref().unwrap().descriptor;
        assert_eq!(
            refreshed.runtime_context,
            descriptor_value["runtimeContext"]
        );
        assert_eq!(refreshed.instructions, descriptor_value["instructions"]);
        let session_config = refreshed
            .session_config(
                attached.state.as_ref().unwrap().tool_set.clone(),
                attached.state.as_ref().unwrap().identity.clone(),
                Some(&launch_profile),
            )
            .unwrap();
        assert_eq!(
            session_config.runtime_context,
            descriptor_value["runtimeContext"]
        );
        assert_eq!(
            session_config.system_instructions,
            descriptor_value["instructions"]
        );
        // The note reaches the provider without changing the durable descriptor.
        let task_cgroup = directory.join("tasks").join("task-a");
        fs::create_dir_all(&task_cgroup).unwrap();
        fs::write(directory.join("tasks").join("memory.max"), "6442450944\n").unwrap();
        crate::task_memory::TEST_TASK_CGROUP.with(|path| *path.borrow_mut() = Some(task_cgroup));
        let session_config = refreshed
            .session_config(
                attached.state.as_ref().unwrap().tool_set.clone(),
                attached.state.as_ref().unwrap().identity.clone(),
                Some(&launch_profile),
            )
            .unwrap();
        crate::task_memory::TEST_TASK_CGROUP.with(|path| *path.borrow_mut() = None);
        assert!(session_config
            .system_instructions
            .starts_with(descriptor_value["instructions"].as_str().unwrap()));
        assert!(session_config
            .system_instructions
            .contains("6 GiB memory limit"));
        assert_eq!(refreshed.instructions, descriptor_value["instructions"]);
        // Both persistence and the sidecar launch config receive the new grant.
        let persisted: AcpxDurableState =
            serde_json::from_slice(&fs::read(attached.state_path()).unwrap()).unwrap();
        assert_eq!(
            persisted.descriptor.runtime_context,
            descriptor_value["runtimeContext"]
        );
        let mut same_run_mutation = descriptor_value.clone();
        same_run_mutation["instructions"] = json!("A different grant in the same run");
        assert!(attached
            .attach_run(&json!({"provider": same_run_mutation}))
            .unwrap_err()
            .to_string()
            .contains("changed runtime context outside a new authenticated run"));

        // In-place warm handoff executes under the old authority. Only the
        // authenticated next-authority boundary may admit the new descriptor;
        // event correlation stays on run-1 until durable activation completes.
        assert!(original
            .attach_run(&json!({"provider": descriptor_value}))
            .is_err());
        let warm_payload = json!({
            "provider": descriptor_value,
            "paperclipNextAuthority": {
                "identity": {
                    "runnerInstanceId": original_config.runner_instance_id,
                    "environmentLeaseId": original_config.environment_lease_id,
                    "runId": "run-2",
                    "normalizedSessionId": original_config.normalized_session_id,
                    "turnId": "turn-2",
                    "itemId": "item-2",
                },
                "connection": {"mode": "connect", "connectUrl": original_config.connect_url},
            },
        });
        let mut wrong_run = warm_payload.clone();
        wrong_run["paperclipNextAuthority"]["identity"]["runId"] = json!("run-3");
        assert!(original.attach_run(&wrong_run).is_err());
        let mut wrong_session = warm_payload.clone();
        wrong_session["paperclipNextAuthority"]["identity"]["normalizedSessionId"] =
            json!("other-session");
        assert!(original.attach_run(&wrong_session).is_err());
        let mut changed_profile = warm_payload.clone();
        changed_profile["provider"]["cwd"] = json!("/different-workspace");
        assert!(original.attach_run(&changed_profile).is_err());
        let mut refreshed = warm_payload.clone();
        refreshed["provider"]["runtimeContext"]["mcp"] = json!({ "digest": "after" });
        refreshed["provider"]["runtimeContext"]["aggregateDigest"] = json!("after");
        let mut changed_context = refreshed.clone();
        changed_context["provider"]["runtimeContext"]["instructions"] =
            json!({ "digest": "changed" });
        assert!(original.attach_run(&changed_context).is_err());
        original.attach_run(&refreshed).unwrap();
        assert_eq!(
            original.state.as_ref().unwrap().descriptor.runtime_context["mcp"]["digest"],
            "after"
        );
        assert_eq!(original.state.as_ref().unwrap().descriptor.run_id, "run-2");
        assert_eq!(original.context.run_id, "run-1");
        original.rotate_authority(&attached_config);
        assert_eq!(original.context.run_id, "run-2");
        assert!(!marker.exists());
        fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn next_claude_run_attach_offers_relayed_gateway_tools_to_a_direct_gateway_checkpoint() {
        next_run_attach_offers_relayed_gateway_tools("claude");
    }

    #[cfg(unix)]
    #[test]
    fn next_pi_run_attach_offers_relayed_gateway_tools_to_a_direct_gateway_checkpoint() {
        next_run_attach_offers_relayed_gateway_tools("pi");
    }

    #[cfg(unix)]
    fn next_run_attach_offers_relayed_gateway_tools(agent: &str) {
        let directory = temporary_directory(&format!("relayed-gateway-attach-{agent}"));
        let runtime = directory.join("runtime");
        let workspace = directory.join("workspace");
        fs::create_dir_all(&runtime).unwrap();
        fs::create_dir_all(&workspace).unwrap();
        fs::set_permissions(&runtime, fs::Permissions::from_mode(0o700)).unwrap();
        fs::set_permissions(&workspace, fs::Permissions::from_mode(0o700)).unwrap();
        let marker = directory.join("provider-started");
        let command = directory.join("sidecar");
        write_artifact(
            &command,
            format!("#!/bin/sh\ntouch '{}'\n", marker.display()).as_bytes(),
            true,
        );
        let launch_profile = AcpxLaunchProfile {
            candidate_admission: None,
            authority_digest: format!("sha256:{}", "d".repeat(64)),
            command: command.clone(),
            args: Vec::new(),
            artifacts: vec![artifact(&command)],
        };
        let mut descriptor_value = descriptor(agent);
        descriptor_value["sidecarCommand"] = json!(command);
        descriptor_value["sidecarArgs"] = json!([]);
        descriptor_value["runtimeDirectory"] = json!(runtime);
        descriptor_value["cwd"] = json!(workspace);
        descriptor_value["runtimeContext"] = json!({
            "aggregateDigest": "a".repeat(64),
            "prompt": {"revision": "pinned", "digest": "b".repeat(64)},
            "mcp": {"assignmentSetId": "assignment-1", "digest": "e".repeat(64), "bindingId": "old-run-binding"},
        });
        let saved_descriptor: AcpxProviderDescriptor =
            serde_json::from_value(descriptor_value.clone()).unwrap();
        let identity = AcpxProviderSessionIdentity {
            kind: "acpx".to_owned(),
            normalized_session_id: "session-1".to_owned(),
            acpx_record_id: "record-1".to_owned(),
            backend_session_id: "backend-1".to_owned(),
            agent_session_id: "agent-1".to_owned(),
            profile_digest: saved_descriptor.command_digest.clone(),
            workspace_digest: format!("sha256:{}", "a".repeat(64)),
            requested_model: saved_descriptor.model.clone(),
            effective_model: saved_descriptor.model.clone(),
            permission_mode: Some(saved_descriptor.permission_mode),
            mode: saved_descriptor.mode.clone(),
            pi_thinking_level: saved_descriptor.pi_thinking_level,
            claude_effort: saved_descriptor.claude_effort.clone(),
            grok_effort: saved_descriptor.grok_effort.clone(),
            grok_disable_web_search: saved_descriptor.grok_disable_web_search.clone(),
            provider_lifetime_fence_candidates: [60_001, 60_002, 60_003],
        };
        let tool = |operation_id: &str| crate::provider_bridge::AuthorizedTool {
            operation_id: operation_id.to_owned(),
            version: 1,
            description: format!("{operation_id} fixture"),
            input_schema: json!({"type": "object"}),
            response_schema: json!({"type": "object"}),
        };
        let tool_set =
            |operations: Vec<crate::provider_bridge::AuthorizedTool>| AuthorizedToolSet {
                schema: TOOL_SET_SCHEMA.to_owned(),
                schema_version: 1,
                catalog_digest: authorized_tool_catalog_digest(&operations).unwrap(),
                operations,
            };
        let direct_gateway_tools = tool_set(vec![tool("get_task_context")]);
        let relayed_tools = tool_set(vec![
            tool("app_linear_create_issue_0123456789ab"),
            tool("get_task_context"),
        ]);
        let mut state = AcpxDurableState::new(
            saved_descriptor,
            direct_gateway_tools,
            launch_profile.canonical_digest().unwrap(),
        );
        state.lifecycle = "session_open".to_owned();
        state.identity = Some(identity);
        let saved_config = test_config(&directory, Some(launch_profile.clone()));
        let mut saved = AcpxCommandExecutor::with_runner_config(&directory, &saved_config);
        saved.state = Some(state);
        saved.save_state().unwrap();

        let mut next_config = saved_config.clone();
        next_config.run_id = "run-2".to_owned();
        let mut next = AcpxCommandExecutor::with_runner_config(&directory, &next_config);
        next.restore().unwrap();
        descriptor_value["runId"] = json!("run-2");
        descriptor_value["runtimeContext"]["mcp"]["bindingId"] = json!("new-run-binding");
        next.attach_run(&json!({
            "provider": descriptor_value,
            "authorizedTools": relayed_tools,
        }))
        .unwrap();
        assert!(!marker.exists());
        let attached = next.state.as_ref().unwrap();
        assert_eq!(attached.descriptor.run_id, "run-2");
        assert_eq!(attached.lifecycle, "suspended");
        assert_eq!(attached.tool_set, relayed_tools);
        let persisted: AcpxDurableState =
            serde_json::from_slice(&fs::read(next.state_path()).unwrap()).unwrap();
        assert_eq!(persisted.tool_set, relayed_tools);
        let session_config = attached
            .descriptor
            .session_config(
                attached.tool_set.clone(),
                attached.identity.clone(),
                Some(&launch_profile),
            )
            .unwrap();
        assert!(session_config
            .tool_set
            .operations
            .iter()
            .any(|operation| operation.operation_id == "app_linear_create_issue_0123456789ab"));
        fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn cursor_attachment_rotates_only_authenticated_run_grants() {
        authenticated_run_grant_attachment("cursor");
    }

    #[cfg(unix)]
    #[test]
    fn claude_attachment_rotates_only_authenticated_asset_paths() {
        authenticated_run_grant_attachment("claude");
    }

    #[cfg(unix)]
    #[test]
    fn grok_attachment_rotates_only_authenticated_asset_paths() {
        authenticated_run_grant_attachment("grok");
    }

    #[cfg(unix)]
    #[test]
    fn codex_attachment_rotates_only_authenticated_asset_paths() {
        authenticated_run_grant_attachment("codex");
    }

    #[cfg(unix)]
    #[test]
    fn antigravity_attachment_rotates_only_authenticated_asset_paths() {
        authenticated_run_grant_attachment("antigravity");
    }

    #[cfg(unix)]
    fn authenticated_run_grant_attachment(agent: &str) {
        let directory = temporary_directory(&format!("{agent}-cross-run-attach"));
        let runtime = directory.join("runtime");
        let workspace = directory.join("workspace");
        fs::create_dir_all(&runtime).unwrap();
        fs::create_dir_all(&workspace).unwrap();
        fs::set_permissions(&runtime, fs::Permissions::from_mode(0o700)).unwrap();
        fs::set_permissions(&workspace, fs::Permissions::from_mode(0o700)).unwrap();
        let marker = directory.join("provider-started");
        let command = directory.join("sidecar");
        write_artifact(
            &command,
            format!("#!/bin/sh\ntouch '{}'\n", marker.display()).as_bytes(),
            true,
        );
        let launch_profile = AcpxLaunchProfile {
            candidate_admission: None,
            authority_digest: format!("sha256:{}", "d".repeat(64)),
            command: command.clone(),
            args: Vec::new(),
            artifacts: vec![artifact(&command)],
        };
        let mut descriptor_value = descriptor(agent);
        descriptor_value["sidecarCommand"] = json!(command);
        descriptor_value["runtimeContext"] = json!({ "instructions": { "digest": "stable" }, "mcp": { "digest": "before" }, "aggregateDigest": "before" });
        descriptor_value["sidecarArgs"] = json!([]);
        descriptor_value["runtimeDirectory"] = json!(runtime);
        descriptor_value["cwd"] = json!(workspace);
        let prior_root = directory.join("old-registered-copy");
        let current_root = directory.join("new-registered-copy");
        fs::create_dir_all(&prior_root).unwrap();
        fs::create_dir_all(&current_root).unwrap();
        descriptor_value["instructions"] = json!(format!(
            "Current AGENT_HOME: {}. Custom entry.",
            prior_root.display()
        ));
        descriptor_value["runtimeContext"] = json!({
            "aggregateDigest": "a".repeat(64),
            "prompt": {"revision": "pinned", "digest": "b".repeat(64)},
            "instructions": {
                "entryPath": "AGENTS.md",
                "bundle": {"digest": "c".repeat(64), "rootPath": "/old-bundle"},
                "workingCopy": {"kind": "agent_files", "entryPath": "AGENTS.md", "rootPath": prior_root},
            },
            "skills": [{"key": "skill-1", "bundle": {"digest": "d".repeat(64), "rootPath": "/old-skill"}}],
            "mcp": {"assignmentSetId": "assignment-1", "digest": "e".repeat(64), "bindingId": "old-run-binding"},
            "futurePolicy": {"companyId": "company-1"},
        });
        if matches!(agent, "claude" | "grok" | "codex" | "antigravity") {
            descriptor_value["instructions"] = json!(format!(
                "Pinned prompt. Custom entry mentioning /old-bundle.\n\n{}",
                registered_asset_suffix(&descriptor_value["runtimeContext"]).unwrap()
            ));
        }
        let original_descriptor: AcpxProviderDescriptor =
            serde_json::from_value(descriptor_value.clone()).unwrap();
        let identity = AcpxProviderSessionIdentity {
            kind: "acpx".to_owned(),
            normalized_session_id: "session-1".to_owned(),
            acpx_record_id: "record-1".to_owned(),
            backend_session_id: "backend-1".to_owned(),
            agent_session_id: "agent-1".to_owned(),
            profile_digest: original_descriptor.command_digest.clone(),
            workspace_digest: format!("sha256:{}", "a".repeat(64)),
            requested_model: original_descriptor.model.clone(),
            effective_model: original_descriptor.model.clone(),
            permission_mode: Some(original_descriptor.permission_mode),
            mode: original_descriptor.mode.clone(),
            pi_thinking_level: original_descriptor.pi_thinking_level,
            claude_effort: original_descriptor.claude_effort.clone(),
            grok_effort: original_descriptor.grok_effort.clone(),
            grok_disable_web_search: original_descriptor.grok_disable_web_search.clone(),
            provider_lifetime_fence_candidates: [60_001, 60_002, 60_003],
        };
        let operations = Vec::new();
        let tool_set = AuthorizedToolSet {
            schema: TOOL_SET_SCHEMA.to_owned(),
            schema_version: 1,
            catalog_digest: authorized_tool_catalog_digest(&operations).unwrap(),
            operations,
        };
        let launch_profile_digest = launch_profile.canonical_digest().unwrap();
        let mut state = AcpxDurableState::new(original_descriptor, tool_set, launch_profile_digest);
        state.lifecycle = "suspended".to_owned();
        state.identity = Some(identity);
        let original_config = test_config(&directory, Some(launch_profile.clone()));
        let mut original = AcpxCommandExecutor::with_runner_config(&directory, &original_config);
        original.state = Some(state);
        let settled = original.state.clone().unwrap();
        let ready = original.snapshot().unwrap().result;
        assert_eq!(ready["warmAttachReady"], true);
        assert_eq!(ready["warmAttachBlockers"], json!([]));
        let blocked_states: [(&str, fn(&mut AcpxDurableState)); 4] = [
            ("durable_closed", |state| {
                state.lifecycle = "closed".to_owned()
            }),
            ("provider_exit_unconfirmed", |state| {
                state.lifecycle = "prepared".to_owned();
                state.provider_exit_unconfirmed = true;
            }),
            ("provider_identity_unavailable", |state| {
                state.lifecycle = "prepared".to_owned();
                state.identity = None;
            }),
            ("durable_active_turn", |state| {
                state.lifecycle = "turn_active".to_owned();
                state.active_turn_id = Some("turn-1".to_owned());
            }),
        ];
        for (blocker, mutate) in blocked_states {
            original.state = Some(settled.clone());
            mutate(original.state.as_mut().unwrap());
            let snapshot = original.snapshot().unwrap().result;
            assert_eq!(snapshot["warmAttachReady"], false, "{blocker}");
            assert_eq!(snapshot["warmAttachBlockers"], json!([blocker]));
        }
        // A readiness probe must retain the old authority's audit events until
        // the durable runner commits and acknowledges them, including recovery
        // notices that run.attach itself is allowed to consume.
        for event_type in ["session.resumed", "harness.diagnostic"] {
            original.state = Some(settled.clone());
            original
                .state
                .as_mut()
                .unwrap()
                .push(NormalizedProviderEvent {
                    event_type: event_type.to_owned(),
                    priority: EventPriority::P0,
                    payload: json!({}),
                })
                .unwrap();
            let snapshot = original.snapshot().unwrap().result;
            assert_eq!(snapshot["warmAttachReady"], false);
            assert_eq!(
                snapshot["warmAttachBlockers"],
                json!(["durable_pending_events"])
            );
            assert_eq!(original.retained_events().unwrap().len(), 1);
            original.acknowledge_events(1).unwrap();
            assert_eq!(original.snapshot().unwrap().result["warmAttachReady"], true);
        }
        original.state = Some(settled);
        assert!(!marker.exists(), "readiness must not start a provider");
        original.save_state().unwrap();

        let mut wrong_session_config = original_config.clone();
        wrong_session_config.run_id = "run-2".to_owned();
        wrong_session_config.normalized_session_id = "session-2".to_owned();
        let mut wrong_session =
            AcpxCommandExecutor::with_runner_config(&directory, &wrong_session_config);
        assert!(wrong_session.restore().is_err());

        let mut attached_config = original_config.clone();
        attached_config.run_id = "run-2".to_owned();
        let mut attached = AcpxCommandExecutor::with_runner_config(&directory, &attached_config);
        attached.restore().unwrap();
        assert!(!marker.exists());
        let non_attach_error = attached
            .execute(&Command {
                schema: "paperclip.prp.command.v1".to_owned(),
                command_id: "command-before-attach".to_owned(),
                controller_seq: 1,
                command_type: "session.snapshot".to_owned(),
                issued_at: "2026-09-01T00:00:00.000Z".to_owned(),
                deadline_at: None,
                precondition: None,
                payload: json!({}),
            })
            .unwrap_err();
        assert!(non_attach_error
            .to_string()
            .contains("requires run.attach before commands from a new run"));

        descriptor_value["runId"] = json!("run-2");
        fs::remove_dir_all(&prior_root).unwrap();
        descriptor_value["instructions"] = json!(format!(
            "Current AGENT_HOME: {}. Fresh custom entry.",
            current_root.display()
        ));
        descriptor_value["runtimeContext"]["instructions"]["workingCopy"]["rootPath"] =
            json!(current_root);
        descriptor_value["runtimeContext"]["instructions"]["bundle"]["rootPath"] =
            json!("/new-bundle");
        descriptor_value["runtimeContext"]["skills"][0]["bundle"]["rootPath"] = json!("/new-skill");
        descriptor_value["runtimeContext"]["mcp"]["bindingId"] = json!("new-run-binding");
        if matches!(agent, "claude" | "grok" | "codex" | "antigravity") {
            descriptor_value["instructions"] = json!(format!(
                "Pinned prompt. Custom entry mentioning /old-bundle.\n\n{}",
                registered_asset_suffix(&descriptor_value["runtimeContext"]).unwrap()
            ));
            let mut stale_text = descriptor_value.clone();
            stale_text["instructions"] =
                json!(original.state.as_ref().unwrap().descriptor.instructions);
            assert!(attached
                .attach_run(&json!({"provider": stale_text}))
                .is_err());
            let mut changed_text = descriptor_value.clone();
            changed_text["instructions"] = json!(descriptor_value["instructions"]
                .as_str()
                .unwrap()
                .replace("Custom entry", "Changed entry"));
            assert!(attached
                .attach_run(&json!({"provider": changed_text}))
                .is_err());
            // A path inside the custom entry is content, not a relocatable grant.
            let mut changed_example = descriptor_value.clone();
            changed_example["instructions"] = json!(descriptor_value["instructions"]
                .as_str()
                .unwrap()
                .replace("mentioning /old-bundle", "mentioning /new-bundle"));
            assert!(attached
                .attach_run(&json!({"provider": changed_example}))
                .is_err());
            for pointer in [
                "/prompt/digest",
                "/instructions/bundle/digest",
                "/skills/0/bundle/digest",
                "/futurePolicy/companyId",
            ] {
                let mut changed_identity = descriptor_value.clone();
                *changed_identity["runtimeContext"]
                    .pointer_mut(pointer)
                    .unwrap() = json!("changed");
                assert!(
                    attached
                        .attach_run(&json!({"provider": changed_identity}))
                        .is_err(),
                    "{pointer}"
                );
            }
        }
        attached
            .attach_run(&json!({"provider": descriptor_value}))
            .unwrap();
        assert_eq!(attached.state.as_ref().unwrap().descriptor.run_id, "run-2");
        assert!(!marker.exists());
        let refreshed = &attached.state.as_ref().unwrap().descriptor;
        assert_eq!(
            refreshed.runtime_context,
            descriptor_value["runtimeContext"]
        );
        assert_eq!(refreshed.instructions, descriptor_value["instructions"]);
        let session_config = refreshed
            .session_config(
                attached.state.as_ref().unwrap().tool_set.clone(),
                attached.state.as_ref().unwrap().identity.clone(),
                Some(&launch_profile),
            )
            .unwrap();
        assert_eq!(
            session_config.runtime_context,
            descriptor_value["runtimeContext"]
        );
        assert_eq!(
            session_config.system_instructions,
            descriptor_value["instructions"]
        );
        // Both persistence and the sidecar launch config receive the new grant.
        let persisted: AcpxDurableState =
            serde_json::from_slice(&fs::read(attached.state_path()).unwrap()).unwrap();
        assert_eq!(
            persisted.descriptor.runtime_context,
            descriptor_value["runtimeContext"]
        );
        let mut same_run_mutation = descriptor_value.clone();
        same_run_mutation["instructions"] = json!("A different grant in the same run");
        assert!(attached
            .attach_run(&json!({"provider": same_run_mutation}))
            .unwrap_err()
            .to_string()
            .contains("new authenticated run"));

        // In-place warm handoff executes under the old authority. Only the
        // authenticated next-authority boundary may admit the new descriptor;
        // event correlation stays on run-1 until durable activation completes.
        assert!(original
            .attach_run(&json!({"provider": descriptor_value}))
            .is_err());
        let warm_payload = json!({
            "provider": descriptor_value,
            "paperclipNextAuthority": {
                "identity": {
                    "runnerInstanceId": original_config.runner_instance_id,
                    "environmentLeaseId": original_config.environment_lease_id,
                    "runId": "run-2",
                    "normalizedSessionId": original_config.normalized_session_id,
                    "turnId": "turn-2",
                    "itemId": "item-2",
                },
                "connection": {"mode": "connect", "connectUrl": original_config.connect_url},
            },
        });
        let mut wrong_run = warm_payload.clone();
        wrong_run["paperclipNextAuthority"]["identity"]["runId"] = json!("run-3");
        assert!(original.attach_run(&wrong_run).is_err());
        let mut wrong_session = warm_payload.clone();
        wrong_session["paperclipNextAuthority"]["identity"]["normalizedSessionId"] =
            json!("other-session");
        assert!(original.attach_run(&wrong_session).is_err());
        let mut changed_profile = warm_payload.clone();
        changed_profile["provider"]["cwd"] = json!("/different-workspace");
        assert!(original.attach_run(&changed_profile).is_err());
        let mut refreshed = warm_payload.clone();
        refreshed["provider"]["runtimeContext"]["mcp"] = json!({ "digest": "after" });
        refreshed["provider"]["runtimeContext"]["aggregateDigest"] = json!("after");
        let mut changed_context = refreshed.clone();
        changed_context["provider"]["runtimeContext"]["instructions"] =
            json!({ "digest": "changed" });
        assert!(original.attach_run(&changed_context).is_err());
        original.attach_run(&refreshed).unwrap();
        assert_eq!(
            original.state.as_ref().unwrap().descriptor.runtime_context["mcp"]["digest"],
            "after"
        );
        assert_eq!(original.state.as_ref().unwrap().descriptor.run_id, "run-2");
        assert_eq!(original.context.run_id, "run-1");
        original.rotate_authority(&attached_config);
        assert_eq!(original.context.run_id, "run-2");
        assert!(!marker.exists());
        fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn copilot_attachment_refreshes_current_grant_without_changing_profile() {
        let directory = temporary_directory("cross-run-attach");
        let runtime = directory.join("runtime");
        let workspace = directory.join("workspace");
        fs::create_dir_all(&runtime).unwrap();
        fs::create_dir_all(&workspace).unwrap();
        fs::set_permissions(&runtime, fs::Permissions::from_mode(0o700)).unwrap();
        fs::set_permissions(&workspace, fs::Permissions::from_mode(0o700)).unwrap();
        let marker = directory.join("provider-started");
        let command = directory.join("sidecar");
        write_artifact(
            &command,
            format!("#!/bin/sh\ntouch '{}'\n", marker.display()).as_bytes(),
            true,
        );
        let launch_profile = AcpxLaunchProfile {
            candidate_admission: None,
            authority_digest: format!("sha256:{}", "d".repeat(64)),
            command: command.clone(),
            args: Vec::new(),
            artifacts: vec![artifact(&command)],
        };
        let mut descriptor_value = descriptor("copilot");
        // The fixture factory uses the generated current release identity.
        // Overwriting it with a historical digest prevents restore before the
        // instruction-refresh behavior under test can run.
        descriptor_value["providerPolicy"] = json!({ "readOnly": true });
        descriptor_value["sidecarCommand"] = json!(command);
        descriptor_value["runtimeContext"] = json!({ "instructions": { "digest": "stable" }, "mcp": { "digest": "before" }, "aggregateDigest": "before" });
        descriptor_value["sidecarArgs"] = json!([]);
        descriptor_value["runtimeDirectory"] = json!(runtime);
        descriptor_value["cwd"] = json!(workspace);
        let prior_root = directory.join("old-registered-copy");
        let current_root = directory.join("new-registered-copy");
        fs::create_dir_all(&prior_root).unwrap();
        fs::create_dir_all(&current_root).unwrap();
        descriptor_value["instructions"] = json!(format!(
            "Current AGENT_HOME: {}. Custom entry.",
            prior_root.display()
        ));
        descriptor_value["runtimeContext"] = json!({
            "aggregateDigest": "a".repeat(64),
            "prompt": {"revision": "pinned", "digest": "b".repeat(64)},
            "instructions": {
                "entryPath": "AGENTS.md",
                "bundle": {"digest": "c".repeat(64), "rootPath": "/old-bundle"},
                "workingCopy": {"kind": "agent_files", "entryPath": "AGENTS.md", "rootPath": prior_root},
            },
            "skills": [{"key": "skill-1", "bundle": {"digest": "d".repeat(64), "rootPath": "/old-skill"}}],
            "mcp": {"assignmentSetId": "assignment-1", "digest": "e".repeat(64), "bindingId": "old-run-binding"},
            "futurePolicy": {"companyId": "company-1"},
        });
        let original_descriptor: AcpxProviderDescriptor =
            serde_json::from_value(descriptor_value.clone()).unwrap();
        let identity = AcpxProviderSessionIdentity {
            kind: "acpx".to_owned(),
            normalized_session_id: "session-1".to_owned(),
            acpx_record_id: "record-1".to_owned(),
            backend_session_id: "backend-1".to_owned(),
            agent_session_id: "agent-1".to_owned(),
            profile_digest: original_descriptor.command_digest.clone(),
            workspace_digest: format!("sha256:{}", "a".repeat(64)),
            requested_model: original_descriptor.model.clone(),
            effective_model: original_descriptor.model.clone(),
            permission_mode: Some(original_descriptor.permission_mode),
            mode: original_descriptor.mode.clone(),
            pi_thinking_level: None,
            claude_effort: None,
            grok_effort: None,
            grok_disable_web_search: None,
            provider_lifetime_fence_candidates: [60_001, 60_002, 60_003],
        };
        let operations = Vec::new();
        let tool_set = AuthorizedToolSet {
            schema: TOOL_SET_SCHEMA.to_owned(),
            schema_version: 1,
            catalog_digest: authorized_tool_catalog_digest(&operations).unwrap(),
            operations,
        };
        let launch_profile_digest = launch_profile.canonical_digest().unwrap();
        let mut state = AcpxDurableState::new(original_descriptor, tool_set, launch_profile_digest);
        state.lifecycle = "suspended".to_owned();
        state.identity = Some(identity);
        let original_config = test_config(&directory, Some(launch_profile.clone()));
        let mut original = AcpxCommandExecutor::with_runner_config(&directory, &original_config);
        original.state = Some(state);
        let settled = original.state.clone().unwrap();
        let ready = original.snapshot().unwrap().result;
        assert_eq!(ready["warmAttachReady"], true);
        assert_eq!(ready["warmAttachBlockers"], json!([]));
        let blocked_states: [(&str, fn(&mut AcpxDurableState)); 4] = [
            ("durable_closed", |state| {
                state.lifecycle = "closed".to_owned()
            }),
            ("provider_exit_unconfirmed", |state| {
                state.lifecycle = "prepared".to_owned();
                state.provider_exit_unconfirmed = true;
            }),
            ("provider_identity_unavailable", |state| {
                state.lifecycle = "prepared".to_owned();
                state.identity = None;
            }),
            ("durable_active_turn", |state| {
                state.lifecycle = "turn_active".to_owned();
                state.active_turn_id = Some("turn-1".to_owned());
            }),
        ];
        for (blocker, mutate) in blocked_states {
            original.state = Some(settled.clone());
            mutate(original.state.as_mut().unwrap());
            let snapshot = original.snapshot().unwrap().result;
            assert_eq!(snapshot["warmAttachReady"], false, "{blocker}");
            assert_eq!(snapshot["warmAttachBlockers"], json!([blocker]));
        }
        // A readiness probe must retain the old authority's audit events until
        // the durable runner commits and acknowledges them, including recovery
        // notices that run.attach itself is allowed to consume.
        for event_type in ["session.resumed", "harness.diagnostic"] {
            original.state = Some(settled.clone());
            original
                .state
                .as_mut()
                .unwrap()
                .push(NormalizedProviderEvent {
                    event_type: event_type.to_owned(),
                    priority: EventPriority::P0,
                    payload: json!({}),
                })
                .unwrap();
            let snapshot = original.snapshot().unwrap().result;
            assert_eq!(snapshot["warmAttachReady"], false);
            assert_eq!(
                snapshot["warmAttachBlockers"],
                json!(["durable_pending_events"])
            );
            assert_eq!(original.retained_events().unwrap().len(), 1);
            original.acknowledge_events(1).unwrap();
            assert_eq!(original.snapshot().unwrap().result["warmAttachReady"], true);
        }
        original.state = Some(settled);
        assert!(!marker.exists(), "readiness must not start a provider");
        original.save_state().unwrap();

        let mut wrong_session_config = original_config.clone();
        wrong_session_config.run_id = "run-2".to_owned();
        wrong_session_config.normalized_session_id = "session-2".to_owned();
        let mut wrong_session =
            AcpxCommandExecutor::with_runner_config(&directory, &wrong_session_config);
        assert!(wrong_session.restore().is_err());

        let mut attached_config = original_config.clone();
        attached_config.run_id = "run-2".to_owned();
        let mut attached = AcpxCommandExecutor::with_runner_config(&directory, &attached_config);
        attached.restore().unwrap();
        assert!(!marker.exists());
        let non_attach_error = attached
            .execute(&Command {
                schema: "paperclip.prp.command.v1".to_owned(),
                command_id: "command-before-attach".to_owned(),
                controller_seq: 1,
                command_type: "session.snapshot".to_owned(),
                issued_at: "2026-09-01T00:00:00.000Z".to_owned(),
                deadline_at: None,
                precondition: None,
                payload: json!({}),
            })
            .unwrap_err();
        assert!(non_attach_error
            .to_string()
            .contains("requires run.attach before commands from a new run"));

        descriptor_value["runId"] = json!("run-2");
        fs::remove_dir_all(&prior_root).unwrap();
        descriptor_value["instructions"] = json!(format!(
            "Current AGENT_HOME: {}. Fresh custom entry.",
            current_root.display()
        ));
        descriptor_value["runtimeContext"]["instructions"]["workingCopy"]["rootPath"] =
            json!(current_root);
        descriptor_value["runtimeContext"]["instructions"]["bundle"]["rootPath"] =
            json!("/new-bundle");
        descriptor_value["runtimeContext"]["skills"][0]["bundle"]["rootPath"] = json!("/new-skill");
        descriptor_value["runtimeContext"]["mcp"]["bindingId"] = json!("new-run-binding");
        attached
            .attach_run(&json!({"provider": descriptor_value}))
            .unwrap();
        assert_eq!(attached.state.as_ref().unwrap().descriptor.run_id, "run-2");
        assert!(!marker.exists());
        let refreshed = &attached.state.as_ref().unwrap().descriptor;
        assert_eq!(
            refreshed.runtime_context,
            descriptor_value["runtimeContext"]
        );
        assert_eq!(refreshed.instructions, descriptor_value["instructions"]);
        let session_config = refreshed
            .session_config(
                attached.state.as_ref().unwrap().tool_set.clone(),
                attached.state.as_ref().unwrap().identity.clone(),
                Some(&launch_profile),
            )
            .unwrap();
        assert_eq!(
            session_config.runtime_context,
            descriptor_value["runtimeContext"]
        );
        assert_eq!(
            session_config.system_instructions,
            descriptor_value["instructions"]
        );
        // Both persistence and the sidecar launch config receive the new grant.
        let persisted: AcpxDurableState =
            serde_json::from_slice(&fs::read(attached.state_path()).unwrap()).unwrap();
        assert_eq!(
            persisted.descriptor.runtime_context,
            descriptor_value["runtimeContext"]
        );
        let mut same_run_mutation = descriptor_value.clone();
        same_run_mutation["instructions"] = json!("A different grant in the same run");
        assert!(attached
            .attach_run(&json!({"provider": same_run_mutation}))
            .unwrap_err()
            .to_string()
            .contains("new authenticated run"));

        // In-place warm handoff executes under the old authority. Only the
        // authenticated next-authority boundary may admit the new descriptor;
        // event correlation stays on run-1 until durable activation completes.
        assert!(original
            .attach_run(&json!({"provider": descriptor_value}))
            .is_err());
        let warm_payload = json!({
            "provider": descriptor_value,
            "paperclipNextAuthority": {
                "identity": {
                    "runnerInstanceId": original_config.runner_instance_id,
                    "environmentLeaseId": original_config.environment_lease_id,
                    "runId": "run-2",
                    "normalizedSessionId": original_config.normalized_session_id,
                    "turnId": "turn-2",
                    "itemId": "item-2",
                },
                "connection": {"mode": "connect", "connectUrl": original_config.connect_url},
            },
        });
        let mut wrong_run = warm_payload.clone();
        wrong_run["paperclipNextAuthority"]["identity"]["runId"] = json!("run-3");
        assert!(original.attach_run(&wrong_run).is_err());
        let mut wrong_session = warm_payload.clone();
        wrong_session["paperclipNextAuthority"]["identity"]["normalizedSessionId"] =
            json!("other-session");
        assert!(original.attach_run(&wrong_session).is_err());
        let mut changed_profile = warm_payload.clone();
        changed_profile["provider"]["cwd"] = json!("/different-workspace");
        assert!(original.attach_run(&changed_profile).is_err());
        let mut refreshed = warm_payload.clone();
        refreshed["provider"]["runtimeContext"]["mcp"] = json!({ "digest": "after" });
        refreshed["provider"]["runtimeContext"]["aggregateDigest"] = json!("after");
        let mut changed_context = refreshed.clone();
        changed_context["provider"]["runtimeContext"]["instructions"] =
            json!({ "digest": "changed" });
        assert!(original.attach_run(&changed_context).is_err());
        original.attach_run(&refreshed).unwrap();
        assert_eq!(
            original.state.as_ref().unwrap().descriptor.runtime_context["mcp"]["digest"],
            "after"
        );
        assert_eq!(original.state.as_ref().unwrap().descriptor.run_id, "run-2");
        assert_eq!(original.context.run_id, "run-1");
        original.rotate_authority(&attached_config);
        assert_eq!(original.context.run_id, "run-2");
        assert!(!marker.exists());
        fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn active_turn_recovery_closes_without_starting_the_provider() {
        let directory = temporary_directory("active-recovery");
        let runtime = directory.join("runtime");
        let workspace = directory.join("workspace");
        fs::create_dir_all(&runtime).unwrap();
        fs::create_dir_all(&workspace).unwrap();
        fs::set_permissions(&runtime, fs::Permissions::from_mode(0o700)).unwrap();
        fs::set_permissions(&workspace, fs::Permissions::from_mode(0o700)).unwrap();
        let marker = directory.join("provider-started");
        let command = directory.join("sidecar");
        write_artifact(
            &command,
            format!("#!/bin/sh\ntouch '{}'\n", marker.display()).as_bytes(),
            true,
        );
        let launch_profile = AcpxLaunchProfile {
            candidate_admission: None,
            authority_digest: format!("sha256:{}", "d".repeat(64)),
            command: command.clone(),
            args: Vec::new(),
            artifacts: vec![artifact(&command)],
        };
        let mut value = descriptor("codex");
        value["sidecarCommand"] = json!(command);
        value["sidecarArgs"] = json!([]);
        value["runtimeDirectory"] = json!(runtime);
        value["cwd"] = json!(workspace);
        let descriptor: AcpxProviderDescriptor = serde_json::from_value(value).unwrap();
        let (provider_lifetime_fence_candidates, original_lifetime_fence) =
            reserve_provider_lifetime_fence();
        let identity = AcpxProviderSessionIdentity {
            kind: "acpx".to_owned(),
            normalized_session_id: "session-1".to_owned(),
            acpx_record_id: "record-1".to_owned(),
            backend_session_id: "backend-1".to_owned(),
            agent_session_id: "agent-1".to_owned(),
            profile_digest: descriptor.command_digest.clone(),
            workspace_digest: format!("sha256:{}", "a".repeat(64)),
            requested_model: descriptor.model.clone(),
            effective_model: descriptor.model.clone(),
            permission_mode: Some(descriptor.permission_mode),
            mode: descriptor.mode.clone(),
            pi_thinking_level: descriptor.pi_thinking_level,
            claude_effort: descriptor.claude_effort.clone(),
            grok_effort: descriptor.grok_effort.clone(),
            grok_disable_web_search: descriptor.grok_disable_web_search.clone(),
            provider_lifetime_fence_candidates,
        };
        let operations = Vec::new();
        let tool_set = AuthorizedToolSet {
            schema: TOOL_SET_SCHEMA.to_owned(),
            schema_version: 1,
            catalog_digest: authorized_tool_catalog_digest(&operations).unwrap(),
            operations,
        };
        let launch_profile_digest = launch_profile.canonical_digest().unwrap();
        let mut state = AcpxDurableState::new(descriptor, tool_set, launch_profile_digest);
        state.lifecycle = "turn_active".to_owned();
        state.identity = Some(identity);
        state.active_turn_id = Some("turn-1".to_owned());
        state
            .push(NormalizedProviderEvent {
                event_type: "runtime_request.created".into(),
                priority: EventPriority::P0,
                payload: json!({"request":pending_input_request("restart-input")}),
            })
            .unwrap();
        state.pending_events.clear(); // The controller already acknowledged creation.

        let config = test_config(&directory, Some(launch_profile));
        let mut original = AcpxCommandExecutor::with_runner_config(&directory, &config);
        original.state = Some(state);
        original.save_state().unwrap();
        drop(original);

        let mut drifted_config = config.clone();
        drifted_config
            .acpx_launch_profile
            .as_mut()
            .unwrap()
            .authority_digest = format!("sha256:{}", "e".repeat(64));
        let mut drifted = AcpxCommandExecutor::with_runner_config(&directory, &drifted_config);
        let drift_error = drifted
            .execute(&Command {
                schema: "paperclip.prp.command.v1".to_owned(),
                command_id: "command-drift".to_owned(),
                controller_seq: 1,
                command_type: "session.snapshot".to_owned(),
                issued_at: "2026-09-01T00:00:00.000Z".to_owned(),
                deadline_at: None,
                precondition: None,
                payload: json!({}),
            })
            .unwrap_err();
        assert!(drift_error
            .to_string()
            .contains("launch profile digest does not match runner startup"));
        let retry_error = drifted
            .execute(&Command {
                schema: "paperclip.prp.command.v1".to_owned(),
                command_id: "command-drift-retry".to_owned(),
                controller_seq: 2,
                command_type: "session.snapshot".to_owned(),
                issued_at: "2026-09-01T00:00:01.000Z".to_owned(),
                deadline_at: None,
                precondition: None,
                payload: json!({}),
            })
            .unwrap_err();
        assert!(retry_error
            .to_string()
            .contains("launch profile digest does not match runner startup"));
        assert!(!marker.exists());

        let mut recovered = AcpxCommandExecutor::with_runner_config(&directory, &config);
        let snapshot = recovered
            .execute(&Command {
                schema: "paperclip.prp.command.v1".to_owned(),
                command_id: "command-1".to_owned(),
                controller_seq: 1,
                command_type: "session.snapshot".to_owned(),
                issued_at: "2026-09-01T00:00:00.000Z".to_owned(),
                deadline_at: None,
                precondition: None,
                payload: json!({}),
            })
            .unwrap();
        assert_eq!(snapshot.result["status"], "closed");
        assert!(!marker.exists());
        let events = recovered.poll_events().unwrap();
        assert_eq!(events[0].event_type, "runtime_request.expired");
        assert_eq!(events[0].payload["requestId"], "restart-input");
        assert_eq!(events[0].payload["replayAllowed"], false);
        assert_eq!(events[1].event_type, "turn.failed");
        assert_eq!(events[1].payload["providerShutdownFailed"], true);
        // An unanswered runtime request (and an unproven original lifetime)
        // keeps the close path. Its cause survives the controller facade and
        // is not offered for the restart continuation.
        assert_eq!(
            events[1].payload["error"]["code"],
            "acpx_active_turn_recovery_closed"
        );
        assert_eq!(events[1].payload["error"]["recoverable"], false);
        assert_eq!(events[2].event_type, "run.terminal");
        assert_eq!(events[2].payload["schema"], "paperclip.prp.terminal.v1");
        assert_eq!(events[2].payload["turnTerminalState"], "failed");
        assert_eq!(events[2].payload["reportedWorkDisposition"], "needs_review");
        assert_eq!(recovered.poll_events().unwrap(), events);
        let cleanup_error = recovered
            .shutdown()
            .expect_err("cleanup must not succeed while the original lifetime remains active");
        assert!(cleanup_error
            .to_string()
            .contains("original provider lifetime remains active"));
        let persisted: AcpxDurableState = serde_json::from_slice(
            &fs::read(recovered.state_path()).expect("read retained ACPX state"),
        )
        .expect("parse retained ACPX state");
        assert!(persisted.provider_exit_unconfirmed);
        assert!(!marker.exists());

        drop(original_lifetime_fence);
        recovered.shutdown().unwrap();
        let persisted: AcpxDurableState = serde_json::from_slice(
            &fs::read(recovered.state_path()).expect("read cleared ACPX state"),
        )
        .expect("parse cleared ACPX state");
        assert!(!persisted.provider_exit_unconfirmed);
        assert!(!marker.exists());
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn lost_turn_restoration_refuses_unreconciled_state_before_touching_the_provider() {
        let directory = temporary_directory("lost-turn-guards");
        let provider_descriptor: AcpxProviderDescriptor =
            serde_json::from_value(descriptor("claude")).unwrap();
        let operations = Vec::new();
        let tool_set = AuthorizedToolSet {
            schema: TOOL_SET_SCHEMA.to_owned(),
            schema_version: 1,
            catalog_digest: authorized_tool_catalog_digest(&operations).unwrap(),
            operations,
        };
        let identity = AcpxProviderSessionIdentity {
            kind: "acpx".to_owned(),
            normalized_session_id: "session-1".to_owned(),
            acpx_record_id: "record-1".to_owned(),
            backend_session_id: "backend-1".to_owned(),
            agent_session_id: "agent-1".to_owned(),
            profile_digest: provider_descriptor.command_digest.clone(),
            workspace_digest: format!("sha256:{}", "a".repeat(64)),
            requested_model: provider_descriptor.model.clone(),
            effective_model: provider_descriptor.model.clone(),
            permission_mode: Some(provider_descriptor.permission_mode),
            mode: provider_descriptor.mode.clone(),
            pi_thinking_level: provider_descriptor.pi_thinking_level,
            claude_effort: provider_descriptor.claude_effort.clone(),
            grok_effort: provider_descriptor.grok_effort.clone(),
            grok_disable_web_search: provider_descriptor.grok_disable_web_search.clone(),
            provider_lifetime_fence_candidates: [60_001, 60_002, 60_003],
        };
        let guards: [(&str, fn(&mut AcpxDurableState)); 4] = [
            ("provider_exit_unconfirmed", |state| {
                state.provider_exit_unconfirmed = true
            }),
            ("accepted_semantic_result", |state| {
                state.semantic_result = Some(json!({"reportedWorkDisposition": "done"}))
            }),
            ("unanswered_runtime_request", |state| {
                state
                    .pending_runtime_requests
                    .insert("input-1".to_owned(), pending_input_request("input-1"));
            }),
            ("active_goal", |state| {
                state.goal_projection = json!({"goal": {"status": "active"}})
            }),
        ];
        for (label, seed) in guards {
            let mut state =
                AcpxDurableState::new(provider_descriptor.clone(), tool_set.clone(), "d".into());
            state.lifecycle = "turn_active".to_owned();
            state.identity = Some(identity.clone());
            state.active_turn_id = Some("turn-1".to_owned());
            seed(&mut state);
            let mut executor =
                AcpxCommandExecutor::with_runner_config(&directory, &test_config(&directory, None));
            executor.state = Some(state.clone());
            assert!(
                !executor
                    .restore_conversation_after_lost_turn(Some("turn-1".to_owned()))
                    .unwrap(),
                "{label} must keep the close path"
            );
            assert!(executor.session.is_none(), "{label} started a provider");
            assert_eq!(executor.state, Some(state), "{label} changed saved state");
        }
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn suspension_waits_for_the_original_provider_lifetime_quorum() {
        let (candidates, original_lifetime_fence) = reserve_provider_lifetime_fence();
        let releaser = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(25));
            drop(original_lifetime_fence);
        });

        let confirmed = await_provider_lifetime_fence(candidates)
            .expect("suspension must wait until the original lifetime loses quorum");
        assert_eq!(confirmed.len(), 2);
        releaser.join().unwrap();
    }

    #[test]
    fn unconfirmed_suspension_state_becomes_recoverable_only_after_cleanup_and_suspend() {
        let directory = temporary_directory("suspension-fence-pending");
        let (provider_lifetime_fence_candidates, original_lifetime_fence) =
            reserve_provider_lifetime_fence();
        let sidecar = directory.join("sidecar");
        write_artifact(&sidecar, b"qualified sidecar", true);
        let launch_profile = AcpxLaunchProfile {
            candidate_admission: None,
            authority_digest: format!("sha256:{}", "d".repeat(64)),
            command: sidecar.clone(),
            args: Vec::new(),
            artifacts: vec![artifact(&sidecar)],
        };
        let provider_descriptor: AcpxProviderDescriptor =
            serde_json::from_value(descriptor("codex")).unwrap();
        let operations = Vec::new();
        let tool_set = AuthorizedToolSet {
            schema: TOOL_SET_SCHEMA.to_owned(),
            schema_version: 1,
            catalog_digest: authorized_tool_catalog_digest(&operations).unwrap(),
            operations,
        };
        let launch_profile_digest = launch_profile.canonical_digest().unwrap();
        let mut state = AcpxDurableState::new(
            provider_descriptor.clone(),
            tool_set,
            launch_profile_digest.clone(),
        );
        state.lifecycle = "prepared".to_owned();
        state.identity = Some(AcpxProviderSessionIdentity {
            kind: "acpx".to_owned(),
            normalized_session_id: "session-1".to_owned(),
            acpx_record_id: "record-1".to_owned(),
            backend_session_id: "backend-1".to_owned(),
            agent_session_id: "agent-1".to_owned(),
            profile_digest: provider_descriptor.command_digest.clone(),
            workspace_digest: format!("sha256:{}", "a".repeat(64)),
            requested_model: provider_descriptor.model.clone(),
            effective_model: provider_descriptor.model.clone(),
            permission_mode: Some(provider_descriptor.permission_mode),
            mode: provider_descriptor.mode.clone(),
            pi_thinking_level: provider_descriptor.pi_thinking_level,
            claude_effort: provider_descriptor.claude_effort.clone(),
            grok_effort: provider_descriptor.grok_effort.clone(),
            grok_disable_web_search: provider_descriptor.grok_disable_web_search.clone(),
            provider_lifetime_fence_candidates,
        });
        state.provider_exit_unconfirmed = true;
        state.validate(&context(), &launch_profile_digest).unwrap();

        let config = test_config(&directory, Some(launch_profile));
        let mut executor = AcpxCommandExecutor::with_runner_config(&directory, &config);
        executor.state = Some(state);
        executor.recovery_pending_effects = Some(0);
        executor.restore_session_if_needed().unwrap();
        assert!(executor.session.is_none());
        let open_error = executor.open_session().unwrap_err();
        assert!(open_error
            .to_string()
            .contains("provider lifetime cleanup is not yet proven"));
        let attach_error = executor
            .attach_run(&json!({"provider": descriptor("codex")}))
            .unwrap_err();
        assert!(attach_error
            .to_string()
            .contains("requires the same settled ACPX provider profile and session"));
        // An unconfirmed provider exit may still own work; the controller must
        // not replace this conversation automatically.
        assert_eq!(attach_error.classification(), None);
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (shutdown_tx, shutdown_rx) = std::sync::mpsc::channel();
        let cleanup = std::thread::spawn(move || {
            started_tx.send(()).unwrap();
            let result = executor.shutdown();
            shutdown_tx.send((executor, result)).unwrap();
        });
        started_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        assert!(
            matches!(
                shutdown_rx.recv_timeout(Duration::from_millis(100)),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout)
            ),
            "shutdown must wait while the original lifetime still holds a quorum"
        );
        drop(original_lifetime_fence);
        let (mut executor, result) = shutdown_rx
            .recv_timeout(PROVIDER_LIFETIME_CONFIRMATION_TIMEOUT + Duration::from_secs(1))
            .unwrap();
        cleanup.join().unwrap();
        result.unwrap();
        assert!(executor.session.is_none());
        let recovered = executor.state.as_ref().unwrap();
        assert_eq!(recovered.lifecycle, "prepared");
        assert!(!recovered.provider_exit_unconfirmed);

        executor.suspend().unwrap();
        let suspended: AcpxDurableState = serde_json::from_slice(
            &fs::read(executor.state_path()).expect("read suspended ACPX state"),
        )
        .expect("parse suspended ACPX state");
        assert_eq!(suspended.lifecycle, "suspended");
        assert!(!suspended.provider_exit_unconfirmed);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn lifetime_fence_fixtures_do_not_reuse_a_retired_provider_quorum() {
        let (original_candidates, original_lifetime_fence) = reserve_provider_lifetime_fence();
        drop(original_lifetime_fence);
        let (other_candidates, _other_lifetime_fence) = reserve_provider_lifetime_fence();

        assert!(
            original_candidates
                .iter()
                .all(|candidate| !other_candidates.contains(candidate)),
            "another fixture must not impersonate a retired provider lifetime"
        );
        assert_eq!(
            await_provider_lifetime_fence(original_candidates)
                .expect("unrelated live fixture must not block the original cleanup proof")
                .len(),
            2
        );
    }

    fn reserve_provider_lifetime_fence() -> ([u16; 3], Vec<TcpListener>) {
        use std::sync::atomic::{AtomicU32, Ordering};

        // A fixture releases its original listeners before proving cleanup.
        // Never give those candidate ports to another parallel fixture in that
        // gap: its listeners would impersonate the original provider lifetime.
        static NEXT_CANDIDATE_PORT: AtomicU32 = AtomicU32::new(49_152);
        let mut listeners = Vec::new();
        loop {
            let Ok(port) = u16::try_from(NEXT_CANDIDATE_PORT.fetch_add(1, Ordering::Relaxed))
            else {
                break;
            };
            if let Ok(listener) = TcpListener::bind(("127.0.0.1", port)) {
                listeners.push(listener);
                if listeners.len() == 3 {
                    break;
                }
            }
        }
        assert_eq!(listeners.len(), 3, "reserve provider lifetime ports");
        let candidates = [
            listeners[0].local_addr().unwrap().port(),
            listeners[1].local_addr().unwrap().port(),
            listeners[2].local_addr().unwrap().port(),
        ];
        drop(listeners.pop());
        (candidates, listeners)
    }
    /// An Antigravity session saved by `run-1` under an ordinary launch
    /// profile (no candidate grant), and a runner for `context_run`. Its
    /// sidecar records any launch and exits, so no test reaches a provider.
    #[cfg(unix)]
    fn ordinary_antigravity_fixture(
        label: &str,
        context_run: &str,
    ) -> (PathBuf, DurableRunnerConfig, Value, PathBuf) {
        let directory = temporary_directory(label);
        let command = directory.join("owned-sidecar");
        let sentinel = directory.join("provider-opened");
        write_artifact(
            &command,
            format!("#!/bin/sh\ntouch '{}'\nexit 1\n", sentinel.display()).as_bytes(),
            true,
        );
        let profile = AcpxLaunchProfile {
            candidate_admission: None,
            authority_digest: format!("sha256:{}", "d".repeat(64)),
            command: command.clone(),
            args: vec![],
            artifacts: vec![artifact(&command)],
        };
        let runtime = directory.join("runtime");
        let workspace = directory.join("workspace");
        fs::create_dir_all(&runtime).unwrap();
        fs::create_dir_all(&workspace).unwrap();
        fs::set_permissions(&runtime, fs::Permissions::from_mode(0o700)).unwrap();
        fs::set_permissions(&workspace, fs::Permissions::from_mode(0o700)).unwrap();
        let mut value = descriptor("antigravity");
        value["runtimeDirectory"] = json!(runtime);
        value["cwd"] = json!(workspace);
        value["sidecarCommand"] = json!(command);
        value["sidecarArgs"] = json!([]);
        let desc: AcpxProviderDescriptor = serde_json::from_value(value.clone()).unwrap();
        let identity = AcpxProviderSessionIdentity {
            kind: "acpx".to_owned(),
            normalized_session_id: "session-1".to_owned(),
            acpx_record_id: "record-1".to_owned(),
            backend_session_id: "backend-1".to_owned(),
            agent_session_id: "agent-1".to_owned(),
            profile_digest: desc.command_digest.clone(),
            workspace_digest: format!("sha256:{}", "a".repeat(64)),
            requested_model: desc.model.clone(),
            effective_model: desc.model.clone(),
            permission_mode: Some(desc.permission_mode),
            mode: None,
            pi_thinking_level: None,
            claude_effort: None,
            grok_effort: None,
            grok_disable_web_search: None,
            provider_lifetime_fence_candidates: [60_001, 60_002, 60_003],
        };
        let operations = Vec::new();
        let tools = AuthorizedToolSet {
            schema: TOOL_SET_SCHEMA.to_owned(),
            schema_version: 1,
            catalog_digest: authorized_tool_catalog_digest(&operations).unwrap(),
            operations,
        };
        let mut state = AcpxDurableState::new(desc, tools, profile.canonical_digest().unwrap());
        state.lifecycle = "suspended".to_owned();
        state.identity = Some(identity);
        let saving = test_config(&directory, Some(profile));
        let mut executor = AcpxCommandExecutor::with_runner_config(&directory, &saving);
        executor.state = Some(state);
        executor.save_state().unwrap();
        let mut config = saving;
        if context_run != "run-1" {
            config.run_id = context_run.to_owned();
            config.turn_id = "turn-2".to_owned();
            config.item_id = "item-2".to_owned();
        }
        config.validate().unwrap();
        (directory, config, value, sentinel)
    }

    /// The candidate grant the pending Antigravity profile admits for `run_id`.
    fn antigravity_grant(run_id: &str) -> crate::acpx_candidate_admission::AcpxCandidateAdmission {
        let mut grant = crate::acpx_candidate_admission::test_admission(run_id, "session-1");
        grant.model = "explicit-test-model".to_owned();
        grant
    }

    // At qualification the Antigravity profile becomes released. Only the
    // declaration changes: the candidate-only refusals key on a candidate
    // grant, a released profile admits no grant, and the ordinary qualified
    // path applies to the provider launch, recovery and attachment.
    #[test]
    #[cfg(any(
        all(target_os = "macos", target_arch = "aarch64"),
        all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        )
    ))]
    fn released_antigravity_launches_without_grant_and_rejects_any_candidate_grant() {
        let (directory, config, _, _) = ordinary_antigravity_fixture("antigravity-flip", "run-1");
        let executor = AcpxCommandExecutor::with_runner_config(&directory, &config);
        let saved: AcpxDurableState =
            serde_json::from_slice(&fs::read(executor.state_path()).unwrap()).unwrap();
        let profile = config.acpx_launch_profile.as_ref().unwrap();
        // The launch configuration exactly as AcpxProviderSession::start
        // validates it before spawning the sidecar.
        let launch = |profile: &AcpxLaunchProfile| {
            let config = saved
                .descriptor
                .session_config(
                    saved.tool_set.clone(),
                    saved.identity.clone(),
                    Some(profile),
                )
                .map_err(|error| error.to_string())?;
            config.validate().map_err(|error| error.to_string())?;
            Ok::<_, String>(config)
        };
        assert!(
            !crate::generated_acpx_profiles::acpx_release_profile("antigravity")
                .unwrap()
                .qualification_pending
        );
        let mut granted = profile.clone();
        granted.candidate_admission = Some(antigravity_grant("run-1"));
        let mut candidate_config = config.clone();
        candidate_config.acpx_launch_profile = Some(granted.clone());

        // Released: the ordinary launch needs no grant ...
        let ordinary = launch(profile).unwrap();
        assert!(ordinary.candidate_admission.is_none());
        // ... and every candidate grant is refused at startup and at launch.
        assert!(candidate_config.validate().is_err());
        assert!(launch(&granted).is_err());
        let mut injected = descriptor("antigravity");
        injected["candidateAdmission"] = json!(antigravity_grant("run-1"));
        assert!(serde_json::from_value::<AcpxProviderDescriptor>(injected).is_err());
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    #[cfg(unix)]
    fn released_antigravity_without_grant_restores_suspends_and_attaches_a_prior_activation() {
        let (directory, config, value, sentinel) =
            ordinary_antigravity_fixture("antigravity-released-cold", "run-2");
        let mut recovered = AcpxCommandExecutor::with_runner_config(&directory, &config);
        // load_state_without_session: an ordinary runner adopts the prior
        // durable activation that a candidate would refuse.
        recovered
            .restore()
            .expect("a released Antigravity runner adopts the prior activation");
        assert!(recovered.state.is_some());
        // runner.suspend keeps the recoverable session instead of retiring it.
        let suspended = recovered.suspend().unwrap();
        assert_eq!(suspended.result["status"], "completed");
        assert_eq!(recovered.state.as_ref().unwrap().lifecycle, "suspended");
        // run.attach: the next run attaches to the saved conversation and
        // reaches the ordinary provider launch (the fixture sidecar exits).
        let mut provider = value;
        provider["runId"] = json!("run-2");
        let error = recovered
            .execute(&cold_attach_command(json!({"provider": provider})))
            .unwrap_err()
            .to_string();
        assert!(error.contains("failed to start ACPX provider"), "{error}");
        assert!(sentinel.exists(), "the ordinary launch ran the sidecar");
        let saved: AcpxDurableState =
            serde_json::from_slice(&fs::read(recovered.state_path()).unwrap()).unwrap();
        assert_eq!(saved.descriptor.run_id, "run-2");
        assert_ne!(saved.lifecycle, "closed");
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    #[cfg(unix)]
    fn released_antigravity_without_grant_rotates_a_live_runner_authority() {
        let (directory, config, value, sentinel) =
            ordinary_antigravity_fixture("antigravity-released-warm", "run-1");
        let mut executor = AcpxCommandExecutor::with_runner_config(&directory, &config);
        executor.load_state_for_test();
        let mut provider = value;
        provider["runId"] = json!("run-2");
        let attach = cold_attach_command(json!({"provider": provider, "paperclipNextAuthority": {
            "identity": {"runId": "run-2", "normalizedSessionId": "session-1"}
        }}));
        // The rotation passes both candidate refusals and reaches the
        // ordinary provider launch (the fixture sidecar exits).
        let error = executor.execute(&attach).unwrap_err().to_string();
        assert!(error.contains("failed to start ACPX provider"), "{error}");
        assert!(sentinel.exists(), "the ordinary launch ran the sidecar");
        let updated = executor.state.as_ref().unwrap();
        assert_eq!(updated.descriptor.run_id, "run-1");
        assert_eq!(updated.lifecycle, "suspended");
        assert_eq!(executor.context.run_id, "run-1");
        assert!(executor
            .launch_profile
            .as_ref()
            .unwrap()
            .candidate_admission
            .is_none());
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    #[cfg(any(
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "linux", target_arch = "x86_64")
    ))]
    fn released_kimi_attachment_preserves_ordinary_profile_without_candidate_admission() {
        assert!(!acpx_release_profile("kimi").unwrap().qualification_pending);
        let directory = temporary_directory("kimi-candidate-attachment");
        let mut grant = crate::acpx_candidate_admission::test_admission("run-1", "session-1");
        grant.agent = "kimi".to_owned();
        grant.model = "explicit-test-model".to_owned();
        grant.profile_digest = acpx_release_profile("kimi")
            .unwrap()
            .command_digest
            .to_owned();
        grant.platform = if cfg!(target_os = "macos") {
            "darwin"
        } else {
            "linux"
        }
        .to_owned();
        grant.architecture = if cfg!(target_os = "macos") {
            "arm64"
        } else {
            "x64"
        }
        .to_owned();
        grant.native_closure_digest = format!(
            "sha256:{}",
            crate::generated_acpx_profiles::kimi_native_closure(
                &grant.platform,
                &grant.architecture
            )
            .unwrap()
        );
        let command = directory.join("owned-sidecar");
        write_artifact(&command, b"#!/bin/sh\nexit 1\n", true);
        let profile = AcpxLaunchProfile {
            candidate_admission: None,
            authority_digest: format!("sha256:{}", "d".repeat(64)),
            command: command.clone(),
            args: vec![],
            artifacts: vec![artifact(&command)],
        };
        let runtime = directory.join("runtime");
        let workspace = directory.join("workspace");
        fs::create_dir_all(&runtime).unwrap();
        fs::create_dir_all(&workspace).unwrap();
        fs::set_permissions(&runtime, fs::Permissions::from_mode(0o700)).unwrap();
        fs::set_permissions(&workspace, fs::Permissions::from_mode(0o700)).unwrap();
        let mut value = descriptor("kimi");
        value["runtimeDirectory"] = json!(runtime);
        value["cwd"] = json!(workspace);
        value["sidecarCommand"] = json!(command);
        value["sidecarArgs"] = json!([]);
        let desc: AcpxProviderDescriptor = serde_json::from_value(value.clone()).unwrap();
        let identity = AcpxProviderSessionIdentity {
            kind: "acpx".to_owned(),
            normalized_session_id: "session-1".to_owned(),
            acpx_record_id: "record-1".to_owned(),
            backend_session_id: "backend-1".to_owned(),
            agent_session_id: "agent-1".to_owned(),
            profile_digest: desc.command_digest.clone(),
            workspace_digest: format!("sha256:{}", "a".repeat(64)),
            requested_model: desc.model.clone(),
            effective_model: desc.model.clone(),
            permission_mode: Some(desc.permission_mode),
            mode: None,
            pi_thinking_level: None,
            claude_effort: None,
            grok_effort: None,
            grok_disable_web_search: None,
            provider_lifetime_fence_candidates: [60_001, 60_002, 60_003],
        };
        let operations = Vec::new();
        let tools = AuthorizedToolSet {
            schema: TOOL_SET_SCHEMA.to_owned(),
            schema_version: 1,
            catalog_digest: authorized_tool_catalog_digest(&operations).unwrap(),
            operations,
        };
        let previous_digest = profile.canonical_digest().unwrap();
        let mut state = AcpxDurableState::new(desc, tools, previous_digest.clone());
        state.lifecycle = "suspended".to_owned();
        state.identity = Some(identity);
        let config = test_config(&directory, Some(profile));
        let mut executor = AcpxCommandExecutor::with_runner_config(&directory, &config);
        executor.state = Some(state);
        executor.save_state().unwrap();
        let before = fs::read(executor.state_path()).unwrap();
        let mut provider = value;
        provider["runId"] = json!("run-2");
        let payload = json!({"provider":provider,"paperclipNextAuthority":{
            "identity":{"runId":"run-2","normalizedSessionId":"session-1"}
        }});
        let mut injected_profile = executor.launch_profile.as_ref().unwrap().clone();
        injected_profile.candidate_admission = Some(grant.clone());
        let injected_config = test_config(&directory, Some(injected_profile.clone()));
        assert!(injected_config.validate().is_err());
        let prior = executor.state.as_ref().unwrap();
        assert!(prior
            .descriptor
            .session_config(
                prior.tool_set.clone(),
                prior.identity.clone(),
                Some(&injected_profile),
            )
            .is_err());
        assert_eq!(fs::read(executor.state_path()).unwrap(), before);
        for (field, changed) in [
            ("normalizedSessionId", json!("foreign-session")),
            ("runId", json!("run-1")),
        ] {
            let mut invalid = payload.clone();
            invalid["paperclipNextAuthority"]["identity"][field] = changed;
            assert!(executor.attach_run(&invalid).is_err(), "{field}");
            assert_eq!(fs::read(executor.state_path()).unwrap(), before);
        }
        assert!(executor.attach_run(&json!({"provider":provider})).is_err());
        executor.attach_run(&payload).unwrap();
        let updated = executor.state.as_ref().unwrap();
        assert_eq!(updated.descriptor.run_id, "run-2");
        assert_eq!(executor.context.run_id, "run-1");
        let profile = executor.launch_profile.as_ref().unwrap();
        assert!(profile.candidate_admission.is_none());
        assert_eq!(updated.launch_profile_digest, previous_digest);
        assert_eq!(
            updated.launch_profile_digest,
            profile.canonical_digest().unwrap()
        );
        let launch = updated
            .descriptor
            .session_config(
                updated.tool_set.clone(),
                updated.identity.clone(),
                Some(profile),
            )
            .unwrap();
        assert!(launch.candidate_admission.is_none());
        let saved: AcpxDurableState =
            serde_json::from_slice(&fs::read(executor.state_path()).unwrap()).unwrap();
        assert_eq!(saved.descriptor.run_id, "run-2");
        assert_eq!(saved.launch_profile_digest, updated.launch_profile_digest);
        assert!(executor.session.is_none());
        fs::remove_dir_all(directory).unwrap();
    }
    #[cfg(any(
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "linux", target_arch = "x86_64")
    ))]
    fn kimi_cold_restore_fixture(
        label: &str,
    ) -> (
        PathBuf,
        DurableRunnerConfig,
        Value,
        Vec<u8>,
        PathBuf,
        crate::acpx_candidate_admission::AcpxCandidateAdmission,
    ) {
        assert!(!acpx_release_profile("kimi").unwrap().qualification_pending);
        let directory = temporary_directory(label);
        let mut grant = crate::acpx_candidate_admission::test_admission("run-1", "session-1");
        grant.agent = "kimi".to_owned();
        grant.model = "explicit-test-model".to_owned();
        grant.profile_digest = acpx_release_profile("kimi")
            .unwrap()
            .command_digest
            .to_owned();
        grant.platform = if cfg!(target_os = "macos") {
            "darwin"
        } else {
            "linux"
        }
        .to_owned();
        grant.architecture = if cfg!(target_os = "macos") {
            "arm64"
        } else {
            "x64"
        }
        .to_owned();
        grant.native_closure_digest = format!(
            "sha256:{}",
            crate::generated_acpx_profiles::kimi_native_closure(
                &grant.platform,
                &grant.architecture
            )
            .unwrap()
        );
        let command = directory.join("owned-sidecar");
        let sentinel = directory.join("provider-opened");
        write_artifact(
            &command,
            format!("#!/bin/sh\ntouch '{}'\nexit 1\n", sentinel.display()).as_bytes(),
            true,
        );
        let profile = AcpxLaunchProfile {
            candidate_admission: None,
            authority_digest: format!("sha256:{}", "d".repeat(64)),
            command: command.clone(),
            args: vec![],
            artifacts: vec![artifact(&command)],
        };
        let runtime = directory.join("runtime");
        let workspace = directory.join("workspace");
        fs::create_dir_all(&runtime).unwrap();
        fs::create_dir_all(&workspace).unwrap();
        fs::set_permissions(&runtime, fs::Permissions::from_mode(0o700)).unwrap();
        fs::set_permissions(&workspace, fs::Permissions::from_mode(0o700)).unwrap();
        let mut value = descriptor("kimi");
        value["runtimeDirectory"] = json!(runtime);
        value["cwd"] = json!(workspace);
        value["sidecarCommand"] = json!(command);
        value["sidecarArgs"] = json!([]);
        let desc: AcpxProviderDescriptor = serde_json::from_value(value.clone()).unwrap();
        let identity = AcpxProviderSessionIdentity {
            kind: "acpx".to_owned(),
            normalized_session_id: "session-1".to_owned(),
            acpx_record_id: "record-1".to_owned(),
            backend_session_id: "backend-1".to_owned(),
            agent_session_id: "agent-1".to_owned(),
            profile_digest: desc.command_digest.clone(),
            workspace_digest: format!("sha256:{}", "a".repeat(64)),
            requested_model: desc.model.clone(),
            effective_model: desc.model.clone(),
            permission_mode: Some(desc.permission_mode),
            mode: None,
            pi_thinking_level: None,
            claude_effort: None,
            grok_effort: None,
            grok_disable_web_search: None,
            provider_lifetime_fence_candidates: [60_001, 60_002, 60_003],
        };
        let operations = Vec::new();
        let tools = AuthorizedToolSet {
            schema: TOOL_SET_SCHEMA.to_owned(),
            schema_version: 1,
            catalog_digest: authorized_tool_catalog_digest(&operations).unwrap(),
            operations,
        };
        let previous_digest = profile.canonical_digest().unwrap();
        let mut state = AcpxDurableState::new(desc, tools, previous_digest.clone());
        state.lifecycle = "suspended".to_owned();
        state.identity = Some(identity);
        let config = test_config(&directory, Some(profile));
        let mut executor = AcpxCommandExecutor::with_runner_config(&directory, &config);
        executor.state = Some(state);
        executor.save_state().unwrap();
        let before = fs::read(executor.state_path()).unwrap();
        let mut next_config = config.clone();
        next_config.run_id = "run-2".to_owned();
        next_config.turn_id = "turn-2".to_owned();
        next_config.item_id = "item-2".to_owned();
        grant.run_id = "run-2".to_owned();
        next_config.validate().unwrap();
        let mut next_provider = value;
        next_provider["runId"] = json!("run-2");
        (
            directory,
            next_config,
            json!({"provider": next_provider}),
            before,
            sentinel,
            grant,
        )
    }

    impl AcpxCommandExecutor {
        /// Loads the saved state as an already-restored runner holds it, so a
        /// test reaches command dispatch without launching the provider.
        fn load_state_for_test(&mut self) {
            self.load_state_without_session().unwrap();
            self.restore_checked = true;
        }
    }

    pub(super) fn cold_attach_command(payload: Value) -> Command {
        Command {
            schema: "paperclip.prp.command.v1".into(),
            command_id: "cold-attach".into(),
            controller_seq: 1,
            command_type: "run.attach".into(),
            issued_at: "2026-10-30T00:00:00.000Z".into(),
            deadline_at: None,
            precondition: None,
            payload,
        }
    }

    #[test]
    #[cfg(any(
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "linux", target_arch = "x86_64")
    ))]
    fn released_kimi_governed_wait_cold_restore_uses_ordinary_startup_without_grant() {
        let (directory, next_config, payload, before, sentinel, _) =
            kimi_cold_restore_fixture("kimi-candidate-cold-governed-wait");
        let mut recovered = AcpxCommandExecutor::with_runner_config(&directory, &next_config);
        recovered.restore().expect("released cold Kimi restore retains its settled prior session under the same full ordinary profile");
        assert!(recovered.session.is_none());
        assert!(recovered.poll_events().unwrap().is_empty());
        assert!(!sentinel.exists());
        recovered.attach_run(&payload)
            .expect("released cold replacement attaches with the ordinary current startup and no candidate record");
        let saved: AcpxDurableState =
            serde_json::from_slice(&fs::read(recovered.state_path()).unwrap()).unwrap();
        assert_eq!(saved.descriptor.run_id, "run-2");
        assert_eq!(
            saved.launch_profile_digest,
            next_config
                .acpx_launch_profile
                .as_ref()
                .unwrap()
                .canonical_digest()
                .unwrap()
        );
        assert!(recovered.session.is_none());
        assert!(!sentinel.exists());
        assert_ne!(fs::read(recovered.state_path()).unwrap(), before);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    #[cfg(any(
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "linux", target_arch = "x86_64")
    ))]
    fn released_kimi_cold_restore_rejects_candidate_injection_and_changed_full_profile() {
        for field in [
            "company",
            "model",
            "expiry",
            "expired",
            "profile",
            "closure",
            "platform",
            "architecture",
            "session",
            "grant_run",
            "injected_candidate",
            "context_run",
            "command",
            "args",
            "missing_profile",
        ] {
            let (directory, mut config, payload, _, sentinel, candidate) =
                kimi_cold_restore_fixture("kimi-released-cold-reject");
            assert!(config
                .acpx_launch_profile
                .as_ref()
                .unwrap()
                .candidate_admission
                .is_none());
            match field {
                "context_run" => config.run_id = "foreign-run".into(),
                "missing_profile" => config.acpx_launch_profile = None,
                _ => {
                    let profile = config.acpx_launch_profile.as_mut().unwrap();
                    match field {
                        "command" => profile.command = directory.join("foreign-command"),
                        "args" => profile.args.push("foreign-argument".into()),
                        _ => {
                            let mut grant = candidate;
                            match field {
                                "company" => grant.company_id = "foreign-company".into(),
                                "model" => grant.model = "foreign-model".into(),
                                "expiry" => grant.expires_at += 1,
                                "expired" => grant.expires_at = 1,
                                "profile" => {
                                    grant.profile_digest = format!("sha256:{}", "0".repeat(64))
                                }
                                "closure" => {
                                    grant.native_closure_digest =
                                        format!("sha256:{}", "0".repeat(64))
                                }
                                "platform" => grant.platform = "foreign-platform".into(),
                                "architecture" => {
                                    grant.architecture = "foreign-architecture".into()
                                }
                                "session" => grant.normalized_session_id = "foreign-session".into(),
                                "grant_run" => grant.run_id = "foreign-run".into(),
                                "injected_candidate" => {}
                                _ => unreachable!(),
                            }
                            profile.candidate_admission = Some(grant);
                            assert!(config.validate().is_err(), "{field}");
                        }
                    }
                }
            }
            let mut recovered = AcpxCommandExecutor::with_runner_config(&directory, &config);
            let retained = fs::read(recovered.state_path()).unwrap();
            assert!(
                recovered.execute(&cold_attach_command(payload)).is_err(),
                "{field}"
            );
            assert!(recovered.session.is_none(), "{field}");
            assert!(!sentinel.exists(), "{field}");
            assert_eq!(
                fs::read(recovered.state_path()).unwrap(),
                retained,
                "{field}"
            );
            fs::remove_dir_all(directory).unwrap();
        }
    }

    #[test]
    #[cfg(any(
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "linux", target_arch = "x86_64")
    ))]
    fn released_kimi_cold_restore_rebinds_a_settled_session_to_new_launch_content() {
        // An ordinary startup re-binds a settled session after a provider-pack
        // or artifact change at the same launch paths. The checks above for
        // candidate grants, command, arguments and run binding still apply.
        for field in ["authority", "artifact", "saved_digest"] {
            let (directory, mut config, payload, before, sentinel, _) =
                kimi_cold_restore_fixture("kimi-released-cold-rebind");
            let profile = config.acpx_launch_profile.as_mut().unwrap();
            match field {
                "authority" => profile.authority_digest = format!("sha256:{}", "0".repeat(64)),
                "artifact" => {
                    let command = profile.command.clone();
                    write_artifact(&command, b"#!/bin/sh\nexit 2\n", true);
                    profile.artifacts[0] = artifact(&command);
                }
                "saved_digest" => {
                    let mut state: AcpxDurableState = serde_json::from_slice(&before).unwrap();
                    state.launch_profile_digest = format!("sha256:{}", "0".repeat(64));
                    fs::write(
                        directory.join(ACPX_PROVIDER_STATE_FILE),
                        serde_json::to_vec(&state).unwrap(),
                    )
                    .unwrap();
                }
                _ => unreachable!(),
            }
            config.validate().unwrap();
            let mut recovered = AcpxCommandExecutor::with_runner_config(&directory, &config);
            recovered.restore().expect(field);
            recovered.attach_run(&payload).expect(field);
            let saved: AcpxDurableState =
                serde_json::from_slice(&fs::read(recovered.state_path()).unwrap()).unwrap();
            assert_eq!(saved.descriptor.run_id, "run-2", "{field}");
            assert_eq!(
                saved.launch_profile_digest,
                config
                    .acpx_launch_profile
                    .as_ref()
                    .unwrap()
                    .canonical_digest()
                    .unwrap(),
                "{field}"
            );
            assert!(recovered.session.is_none(), "{field}");
            assert!(!sentinel.exists(), "{field}");
            fs::remove_dir_all(directory).unwrap();
        }
    }

    #[test]
    #[cfg(any(
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "linux", target_arch = "x86_64")
    ))]
    fn released_kimi_cold_attach_rejects_unsettled_or_changed_session_before_provider_open() {
        for field in [
            "run",
            "session",
            "model",
            "workspace",
            "active_turn",
            "pending_event",
            "exit_unconfirmed",
            "identity",
            "closed",
        ] {
            let (directory, config, mut payload, before, sentinel, _) =
                kimi_cold_restore_fixture("kimi-candidate-cold-binding");
            let mut recovered = AcpxCommandExecutor::with_runner_config(&directory, &config);
            match field {
                "run" => payload["provider"]["runId"] = json!("foreign-run"),
                "session" => payload["provider"]["normalizedSessionId"] = json!("foreign-session"),
                "model" => payload["provider"]["model"] = json!("foreign-model"),
                "workspace" => {
                    payload["provider"]["cwd"] = json!(directory.join("foreign-workspace"))
                }
                _ => {
                    let mut state: AcpxDurableState = serde_json::from_slice(&before).unwrap();
                    match field {
                        "active_turn" => state.active_turn_id = Some("active-turn".into()),
                        "pending_event" => {
                            state
                                .push(NormalizedProviderEvent {
                                    event_type: "runtime_request.created".into(),
                                    priority: EventPriority::P0,
                                    payload: json!({"request":pending_input_request("input-1")}),
                                })
                                .unwrap();
                        }
                        "exit_unconfirmed" => state.provider_exit_unconfirmed = true,
                        "identity" => state.identity = None,
                        "closed" => state.lifecycle = "closed".into(),
                        _ => unreachable!(),
                    }
                    fs::write(recovered.state_path(), serde_json::to_vec(&state).unwrap()).unwrap();
                }
            }
            let retained = fs::read(recovered.state_path()).unwrap();
            assert!(
                recovered.execute(&cold_attach_command(payload)).is_err(),
                "{field}"
            );
            assert!(recovered.session.is_none(), "{field}");
            assert!(!sentinel.exists(), "{field}");
            assert_eq!(
                fs::read(recovered.state_path()).unwrap(),
                retained,
                "{field}"
            );
            fs::remove_dir_all(directory).unwrap();
        }
    }

    #[test]
    #[cfg(any(
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "linux", target_arch = "x86_64")
    ))]
    fn released_kimi_cold_attach_post_rename_failure_quarantines_public_execution() {
        let (directory, config, payload, before, sentinel, _) =
            kimi_cold_restore_fixture("kimi-candidate-cold-write-failure");
        let mut recovered = AcpxCommandExecutor::with_runner_config(&directory, &config);
        recovered.restore().unwrap();
        let previous_state = recovered.state.clone();
        recovered.fail_after_state_rename = true;
        let command = cold_attach_command(payload);
        let error = recovered.execute(&command).unwrap_err();
        assert!(error
            .to_string()
            .contains("injected post-rename sync failure"));
        assert_ne!(recovered.state, previous_state);
        assert!(recovered.session.is_none());
        assert!(!sentinel.exists());
        let disk = fs::read(recovered.state_path()).unwrap();
        assert_ne!(disk, before);
        let saved: AcpxDurableState = serde_json::from_slice(&disk).unwrap();
        assert_eq!(saved.descriptor.run_id, "run-2");
        assert_eq!(
            saved.launch_profile_digest,
            config
                .acpx_launch_profile
                .as_ref()
                .unwrap()
                .canonical_digest()
                .unwrap()
        );
        recovered.fail_after_state_rename = false;
        for result in [
            recovered.retained_events().map(|_| ()),
            recovered.poll_events().map(|_| ()),
            recovered.acknowledge_events(0),
            recovered.restore(),
            recovered.save_state(),
            recovered.shutdown(),
        ] {
            assert_eq!(result.unwrap_err().to_string(), error.to_string());
        }
        assert_eq!(
            recovered.execute(&command).unwrap_err().to_string(),
            error.to_string()
        );
        assert_eq!(fs::read(recovered.state_path()).unwrap(), disk);
        assert!(!sentinel.exists());
        fs::remove_dir_all(directory).unwrap();
    }

    // A settled ACPX session saved by one runner build. The next deploy
    // ships a new sidecar build and provider-pack authority at the same
    // qualified launch paths, and the next run cold-attaches in a new runner.
    #[cfg(unix)]
    pub(super) fn settled_session_after_runner_upgrade(
        label: &str,
        agent: &str,
    ) -> (PathBuf, DurableRunnerConfig, Value, Vec<u8>) {
        let directory = temporary_directory(label);
        let command = directory.join("node");
        let sidecar = directory.join("acpx-runtime-sidecar.cjs");
        write_artifact(&command, b"#!/bin/sh\nexit 1\n", true);
        write_artifact(&sidecar, b"// sidecar build 1\n", false);
        let profile = AcpxLaunchProfile {
            candidate_admission: None,
            authority_digest: format!("sha256:{}", "d".repeat(64)),
            command: command.clone(),
            args: vec![sidecar.to_string_lossy().into_owned()],
            artifacts: vec![artifact(&command), artifact(&sidecar)],
        };
        let runtime = directory.join("runtime");
        let workspace = directory.join("workspace");
        fs::create_dir_all(&runtime).unwrap();
        fs::create_dir_all(&workspace).unwrap();
        fs::set_permissions(&runtime, fs::Permissions::from_mode(0o700)).unwrap();
        fs::set_permissions(&workspace, fs::Permissions::from_mode(0o700)).unwrap();
        let mut value = descriptor(agent);
        value["runtimeDirectory"] = json!(runtime);
        value["cwd"] = json!(workspace);
        value["sidecarCommand"] = json!(command);
        value["sidecarArgs"] = json!([sidecar]);
        let desc: AcpxProviderDescriptor = serde_json::from_value(value.clone()).unwrap();
        let identity = AcpxProviderSessionIdentity {
            kind: "acpx".to_owned(),
            normalized_session_id: "session-1".to_owned(),
            acpx_record_id: "record-1".to_owned(),
            backend_session_id: "backend-1".to_owned(),
            agent_session_id: "agent-1".to_owned(),
            profile_digest: desc.command_digest.clone(),
            workspace_digest: format!("sha256:{}", "a".repeat(64)),
            requested_model: desc.model.clone(),
            effective_model: desc.model.clone(),
            permission_mode: Some(desc.permission_mode),
            mode: None,
            pi_thinking_level: None,
            claude_effort: None,
            grok_effort: None,
            grok_disable_web_search: None,
            provider_lifetime_fence_candidates: [60_001, 60_002, 60_003],
        };
        let operations = Vec::new();
        let tools = AuthorizedToolSet {
            schema: TOOL_SET_SCHEMA.to_owned(),
            schema_version: 1,
            catalog_digest: authorized_tool_catalog_digest(&operations).unwrap(),
            operations,
        };
        let mut state = AcpxDurableState::new(desc, tools, profile.canonical_digest().unwrap());
        state.lifecycle = "suspended".to_owned();
        state.identity = Some(identity);
        let config = test_config(&directory, Some(profile));
        let mut executor = AcpxCommandExecutor::with_runner_config(&directory, &config);
        executor.state = Some(state);
        executor.save_state().unwrap();
        let saved = fs::read(executor.state_path()).unwrap();

        write_artifact(&sidecar, b"// sidecar build 2\n", false);
        let mut next_config = config;
        next_config.run_id = "run-2".to_owned();
        next_config.turn_id = "turn-2".to_owned();
        next_config.item_id = "item-2".to_owned();
        let next_profile = next_config.acpx_launch_profile.as_mut().unwrap();
        next_profile.authority_digest = format!("sha256:{}", "e".repeat(64));
        next_profile.artifacts = vec![artifact(&command), artifact(&sidecar)];
        next_config.validate().unwrap();
        let mut provider = value;
        provider["runId"] = json!("run-2");
        (
            directory,
            next_config,
            json!({ "provider": provider }),
            saved,
        )
    }

    #[cfg(unix)]
    #[test]
    fn settled_session_rebinds_to_the_upgraded_runner_launch_profile() {
        let (directory, config, payload, saved) =
            settled_session_after_runner_upgrade("upgrade-rebind", "claude");
        let prior: AcpxDurableState = serde_json::from_slice(&saved).unwrap();
        let current_digest = config
            .acpx_launch_profile
            .as_ref()
            .unwrap()
            .canonical_digest()
            .unwrap();
        assert_ne!(prior.launch_profile_digest, current_digest);

        let mut recovered = AcpxCommandExecutor::with_runner_config(&directory, &config);
        recovered
            .restore()
            .expect("a settled session survives a new qualified sidecar build");
        assert!(recovered.session.is_none());
        assert!(recovered.poll_events().unwrap().is_empty());
        assert_eq!(fs::read(recovered.state_path()).unwrap(), saved);
        recovered
            .attach_run(&payload)
            .expect("the next run cold-attaches the same conversation");
        assert!(recovered.session.is_none());

        let attached: AcpxDurableState =
            serde_json::from_slice(&fs::read(recovered.state_path()).unwrap()).unwrap();
        assert_eq!(attached.launch_profile_digest, current_digest);
        assert_eq!(attached.descriptor.run_id, "run-2");
        assert_eq!(attached.lifecycle, "suspended");
        assert_eq!(attached.identity, prior.identity);
        assert_eq!(
            attached.descriptor.command_digest,
            prior.descriptor.command_digest
        );
        fs::remove_dir_all(directory).unwrap();
    }

    /// A retired or parked Runner stops without `runner.suspend`, so the
    /// settled checkpoint it leaves is often not `suspended`: an open session
    /// whose turn proposed a result, a session saved idle as `prepared`, or one
    /// with an undelivered restore notice. A follow-up from the next run on an
    /// upgraded build re-binds each one, as `run.attach` admits each one.
    #[cfg(unix)]
    #[test]
    fn settled_checkpoints_of_a_retired_runner_rebind_for_the_next_run_after_an_upgrade() {
        let settled: [(&str, fn(&mut AcpxDurableState)); 3] = [
            ("session_open_with_result", |state| {
                state.lifecycle = "session_open".into();
                state.semantic_result = Some(json!({"reportedWorkDisposition": "done"}));
            }),
            ("prepared_with_identity", |state| {
                state.lifecycle = "prepared".into()
            }),
            ("pending_resume_notice", |state| {
                state.lifecycle = "session_open".into();
                state
                    .push(NormalizedProviderEvent {
                        event_type: "session.resumed".into(),
                        priority: EventPriority::P0,
                        payload: json!({}),
                    })
                    .unwrap();
            }),
        ];
        for (label, seed) in settled {
            let (directory, config, payload, saved) =
                settled_session_after_runner_upgrade("upgrade-retired-settled", "claude");
            let state_path = directory.join(ACPX_PROVIDER_STATE_FILE);
            let mut prior: AcpxDurableState = serde_json::from_slice(&saved).unwrap();
            seed(&mut prior);
            fs::write(&state_path, serde_json::to_vec(&prior).unwrap()).unwrap();
            let retained = fs::read(&state_path).unwrap();
            let current_digest = config
                .acpx_launch_profile
                .as_ref()
                .unwrap()
                .canonical_digest()
                .unwrap();
            assert_ne!(prior.launch_profile_digest, current_digest, "{label}");

            let mut recovered = AcpxCommandExecutor::with_runner_config(&directory, &config);
            recovered
                .restore()
                .unwrap_or_else(|error| panic!("{label}: {error}"));
            // The next run's Runner waits for run.attach before it starts a
            // provider or rewrites the checkpoint.
            assert!(recovered.session.is_none(), "{label}");
            assert_eq!(fs::read(&state_path).unwrap(), retained, "{label}");
            recovered
                .attach_run(&payload)
                .unwrap_or_else(|error| panic!("{label}: {error}"));
            let attached: AcpxDurableState =
                serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
            assert_eq!(attached.launch_profile_digest, current_digest, "{label}");
            assert_eq!(attached.descriptor.run_id, "run-2", "{label}");
            assert_eq!(attached.lifecycle, "suspended", "{label}");
            assert_eq!(attached.identity, prior.identity, "{label}");
            assert!(attached.semantic_result.is_none(), "{label}");
            assert!(attached.pending_events.is_empty(), "{label}");
            fs::remove_dir_all(directory).unwrap();
        }
    }

    /// The same heartbeat run resumes after a deploy restarted its runner
    /// mid-turn (K14 upgrade mid-run). The old build saved an interrupted turn
    /// under its launch profile digest.
    #[cfg(unix)]
    fn interrupted_turn_after_runner_upgrade(
        label: &str,
    ) -> (PathBuf, DurableRunnerConfig, PathBuf) {
        let (directory, mut config, _, saved) =
            settled_session_after_runner_upgrade(label, "claude");
        config.run_id = "run-1".to_owned();
        config.turn_id = "turn-1".to_owned();
        config.item_id = "item-1".to_owned();
        config.validate().unwrap();
        let mut state: AcpxDurableState = serde_json::from_slice(&saved).unwrap();
        state.lifecycle = "turn_active".into();
        state.active_turn_id = Some("turn-1".into());
        let state_path = directory.join(ACPX_PROVIDER_STATE_FILE);
        fs::write(&state_path, serde_json::to_vec(&state).unwrap()).unwrap();
        (directory, config, state_path)
    }

    #[cfg(unix)]
    #[test]
    fn interrupted_turn_of_the_same_run_rebinds_to_the_upgraded_runner_launch_profile() {
        let (directory, config, state_path) =
            interrupted_turn_after_runner_upgrade("upgrade-lost-turn");
        let prior: AcpxDurableState =
            serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
        let current_digest = config
            .acpx_launch_profile
            .as_ref()
            .unwrap()
            .canonical_digest()
            .unwrap();
        assert_ne!(prior.launch_profile_digest, current_digest);

        let mut recovered = AcpxCommandExecutor::with_runner_config(&directory, &config);
        recovered
            .restore()
            .expect("an interrupted turn saved by the previous build takes the same lost-turn recovery as a same-build restart");
        let restored: AcpxDurableState =
            serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
        assert_eq!(restored.launch_profile_digest, current_digest);
        assert_eq!(restored.identity, prior.identity);
        assert_eq!(
            restored.descriptor.command_digest,
            prior.descriptor.command_digest
        );
        // The fixture's provider cannot start, so recovery takes the ordinary
        // close path of a lost turn instead of failing the restore.
        assert!(restored.active_turn_id.is_none());
        fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn open_session_of_the_same_run_rebinds_to_the_upgraded_runner_launch_profile() {
        let (directory, config, state_path) =
            interrupted_turn_after_runner_upgrade("upgrade-open-session");
        let mut state: AcpxDurableState =
            serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
        // A lost-turn restore leaves the session open with undelivered events.
        state.lifecycle = "session_open".into();
        state.active_turn_id = None;
        state
            .push(NormalizedProviderEvent {
                event_type: "session.resumed".into(),
                priority: EventPriority::P0,
                payload: json!({}),
            })
            .unwrap();
        fs::write(&state_path, serde_json::to_vec(&state).unwrap()).unwrap();

        let mut recovered = AcpxCommandExecutor::with_runner_config(&directory, &config);
        // The fixture's provider cannot start; the restore must get that far
        // instead of refusing the saved state.
        let error = recovered.restore().unwrap_err();
        assert!(
            error.to_string().contains("failed to start ACPX provider"),
            "{error}"
        );
        assert_ne!(
            error.classification(),
            Some(crate::durable::PROVIDER_STATE_INCOMPATIBLE)
        );
        fs::remove_dir_all(directory).unwrap();
    }

    /// Moves the upgraded build's launch files to a new install directory with
    /// the same file names, as an `npx` versioned cache, a new image layout or a
    /// new checkout does (K14 upgraded between two worktrees).
    #[cfg(unix)]
    fn relocate_upgraded_install(
        directory: &Path,
        config: &mut DurableRunnerConfig,
    ) -> (PathBuf, Vec<String>) {
        let install = directory.join("build-2");
        fs::create_dir_all(&install).unwrap();
        let profile = config.acpx_launch_profile.as_mut().unwrap();
        let command = install.join(profile.command.file_name().unwrap());
        fs::copy(&profile.command, &command).unwrap();
        let old_sidecar = PathBuf::from(&profile.args[0]);
        let sidecar = install.join(old_sidecar.file_name().unwrap());
        fs::copy(&old_sidecar, &sidecar).unwrap();
        profile.command = command.clone();
        profile.args = vec![sidecar.to_string_lossy().into_owned()];
        profile.artifacts = vec![artifact(&command), artifact(&sidecar)];
        let args = profile.args.clone();
        config.validate().unwrap();
        (command, args)
    }

    #[cfg(unix)]
    #[test]
    fn saved_sessions_rebind_to_an_upgraded_build_installed_at_a_new_path() {
        // Interrupted turn of the same run (the K14 failure) and a settled
        // session attached by the next run.
        let (directory, mut config, state_path) =
            interrupted_turn_after_runner_upgrade("upgrade-relocated-turn");
        let (command, args) = relocate_upgraded_install(&directory, &mut config);
        let current_digest = config
            .acpx_launch_profile
            .as_ref()
            .unwrap()
            .canonical_digest()
            .unwrap();
        let mut recovered = AcpxCommandExecutor::with_runner_config(&directory, &config);
        recovered
            .restore()
            .expect("a relocated install of the upgraded build restores the interrupted turn");
        let restored: AcpxDurableState =
            serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
        assert_eq!(restored.launch_profile_digest, current_digest);
        assert_eq!(restored.descriptor.sidecar_command, command);
        assert_eq!(restored.descriptor.sidecar_args, args);
        fs::remove_dir_all(directory).unwrap();

        let (directory, mut config, payload, _) =
            settled_session_after_runner_upgrade("upgrade-relocated-settled", "claude");
        let (command, args) = relocate_upgraded_install(&directory, &mut config);
        // The controller attaches with the payload it saved, which still names
        // the old install's paths.
        let mut recovered = AcpxCommandExecutor::with_runner_config(&directory, &config);
        recovered
            .restore()
            .expect("a relocated install of the upgraded build restores a settled session");
        recovered
            .attach_run(&payload)
            .expect("the next run attaches the same conversation");
        let attached: AcpxDurableState =
            serde_json::from_slice(&fs::read(recovered.state_path()).unwrap()).unwrap();
        assert_eq!(attached.descriptor.sidecar_command, command);
        assert_eq!(attached.descriptor.sidecar_args, args);
        assert_eq!(attached.lifecycle, "suspended");
        fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn interrupted_turn_after_upgrade_stays_strict_when_lost_turn_recovery_is_unsafe() {
        let guards: [(&str, fn(&mut AcpxDurableState)); 4] = [
            ("provider_exit_unconfirmed", |state| {
                state.provider_exit_unconfirmed = true
            }),
            ("accepted_semantic_result", |state| {
                state.semantic_result = Some(json!({"reportedWorkDisposition": "done"}))
            }),
            ("unanswered_runtime_request", |state| {
                state
                    .pending_runtime_requests
                    .insert("input-1".to_owned(), pending_input_request("input-1"));
            }),
            ("active_goal", |state| {
                state.goal_projection = json!({"goal": {"status": "active"}})
            }),
        ];
        for (label, seed) in guards {
            let (directory, config, state_path) =
                interrupted_turn_after_runner_upgrade("upgrade-lost-turn-strict");
            let mut state: AcpxDurableState =
                serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
            seed(&mut state);
            fs::write(&state_path, serde_json::to_vec(&state).unwrap()).unwrap();
            let retained = fs::read(&state_path).unwrap();
            let mut recovered = AcpxCommandExecutor::with_runner_config(&directory, &config);
            let error = recovered.restore().unwrap_err();
            assert_eq!(
                error.classification(),
                Some(crate::durable::PROVIDER_STATE_INCOMPATIBLE),
                "{label}: {error}"
            );
            assert!(recovered.session.is_none(), "{label}");
            assert_eq!(fs::read(&state_path).unwrap(), retained, "{label}");
            fs::remove_dir_all(directory).unwrap();
        }
    }

    #[cfg(unix)]
    #[test]
    fn unrestorable_saved_sessions_keep_strict_bindings_and_name_their_class() {
        // Each case names why restore did not re-bind the saved digest; a
        // release this build does not qualify fails its own check instead.
        for (field, not_rebound) in [
            ("active_turn", "durable_active_turn"),
            (
                "pending_request",
                "pending_runtime_requests, durable_active_turn",
            ),
            ("pending_event", "durable_pending_events"),
            (
                "exit_unconfirmed",
                "durable_closed, provider_exit_unconfirmed",
            ),
            ("no_identity", "provider_identity_unavailable"),
            ("command_moved", "launch_shape_changed"),
            ("args_changed", "launch_shape_changed"),
            ("agent_server_release", ""),
            ("agent_runtime_release", ""),
            ("acpx_release", ""),
        ] {
            let (directory, mut config, _, saved) =
                settled_session_after_runner_upgrade("upgrade-strict", "claude");
            let state_path = directory.join(ACPX_PROVIDER_STATE_FILE);
            let mut state: AcpxDurableState = serde_json::from_slice(&saved).unwrap();
            let profile = config.acpx_launch_profile.as_mut().unwrap();
            match field {
                "active_turn" => {
                    state.lifecycle = "turn_active".into();
                    state.active_turn_id = Some("turn-1".into());
                }
                "pending_request" => {
                    state.lifecycle = "turn_active".into();
                    state.active_turn_id = Some("turn-1".into());
                    state
                        .push(NormalizedProviderEvent {
                            event_type: "runtime_request.created".into(),
                            priority: EventPriority::P0,
                            payload: json!({"request":pending_input_request("input-1")}),
                        })
                        .unwrap();
                    state.pending_events.clear();
                }
                "pending_event" => state
                    .push(NormalizedProviderEvent {
                        event_type: "session.updated".into(),
                        priority: EventPriority::P1,
                        payload: json!({}),
                    })
                    .unwrap(),
                "exit_unconfirmed" => {
                    state.lifecycle = "closed".into();
                    state.provider_exit_unconfirmed = true;
                }
                "no_identity" => {
                    state.lifecycle = "prepared".into();
                    state.identity = None;
                }
                "command_moved" => {
                    let moved = directory.join("relocated-node");
                    write_artifact(&moved, b"#!/bin/sh\nexit 1\n", true);
                    profile.command = moved.clone();
                    profile.artifacts[0] = artifact(&moved);
                }
                "args_changed" => profile.args.push("--changed".into()),
                "agent_server_release" => state.descriptor.agent_server_version = "0.0.1".into(),
                "agent_runtime_release" => {
                    state.descriptor.agent_runtime_version = Some("0.3.286".into())
                }
                "acpx_release" => {
                    state.descriptor.acpx_version = "0.0.1".into();
                    state.descriptor.provider_version = "0.0.1".into();
                }
                _ => unreachable!(),
            }
            config.validate().unwrap();
            fs::write(&state_path, serde_json::to_vec(&state).unwrap()).unwrap();
            let retained = fs::read(&state_path).unwrap();

            let mut recovered = AcpxCommandExecutor::with_runner_config(&directory, &config);
            let error = recovered.restore().unwrap_err();
            let expected = if field.ends_with("_release") {
                "does not match a qualified immutable profile".to_owned()
            } else {
                format!(
                    "launch profile digest does not match runner startup (not re-bound: {not_rebound})"
                )
            };
            assert!(error.to_string().contains(&expected), "{field}: {error}");
            assert_eq!(
                error.classification(),
                Some(crate::durable::PROVIDER_STATE_INCOMPATIBLE),
                "{field}"
            );
            assert!(recovered.session.is_none(), "{field}");
            assert_eq!(fs::read(&state_path).unwrap(), retained, "{field}");
            fs::remove_dir_all(directory).unwrap();
        }
    }

    // The previous release pinned ACPX 0.13.1. A session it saved continues:
    // the next run attaches to a settled session, and a deploy that lands
    // mid-turn takes the ordinary lost-turn recovery.
    #[cfg(unix)]
    #[test]
    fn a_settled_session_saved_by_the_previous_acpx_release_continues() {
        let (directory, config, payload, saved) =
            settled_session_after_runner_upgrade("previous-acpx-settled", "claude");
        let state_path = directory.join(ACPX_PROVIDER_STATE_FILE);
        let mut prior: AcpxDurableState = serde_json::from_slice(&saved).unwrap();
        prior.descriptor.acpx_version = "0.13.1".into();
        prior.descriptor.provider_version = "0.13.1".into();
        fs::write(&state_path, serde_json::to_vec(&prior).unwrap()).unwrap();

        let mut recovered = AcpxCommandExecutor::with_runner_config(&directory, &config);
        recovered
            .restore()
            .expect("a settled 0.13.1 session survives the ACPX upgrade");
        recovered
            .attach_run(&payload)
            .expect("the next run attaches the same conversation");
        let attached: AcpxDurableState =
            serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
        assert_eq!(attached.descriptor.acpx_version, QUALIFIED_ACPX_VERSION);
        assert_eq!(attached.descriptor.provider_version, QUALIFIED_ACPX_VERSION);
        assert_eq!(attached.descriptor.run_id, "run-2");
        assert_eq!(attached.lifecycle, "suspended");
        assert_eq!(attached.identity, prior.identity);
        fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_turn_interrupted_by_the_acpx_upgrade_takes_lost_turn_recovery() {
        let (directory, config, state_path) =
            interrupted_turn_after_runner_upgrade("previous-acpx-mid-turn");
        let mut prior: AcpxDurableState =
            serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
        prior.descriptor.acpx_version = "0.13.1".into();
        prior.descriptor.provider_version = "0.13.1".into();
        fs::write(&state_path, serde_json::to_vec(&prior).unwrap()).unwrap();

        let mut recovered = AcpxCommandExecutor::with_runner_config(&directory, &config);
        recovered
            .restore()
            .expect("a 0.13.1 turn takes the same lost-turn recovery as a same-release restart");
        let restored: AcpxDurableState =
            serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
        assert_eq!(restored.descriptor.acpx_version, QUALIFIED_ACPX_VERSION);
        assert_eq!(restored.identity, prior.identity);
        // The fixture's provider cannot start, so recovery takes the ordinary
        // close path of a lost turn instead of failing the restore.
        assert!(restored.active_turn_id.is_none());
        fs::remove_dir_all(directory).unwrap();
    }

    // The previous release bundled Agent SDK 0.3.328 and Codex 0.160.0 behind
    // the same bridge command digests. A runner that bundles a newer runtime
    // cannot restore a session that runtime saved, whether the session was
    // settled or a deploy landed mid-turn. Restore refuses it by name, opens no
    // provider and keeps the saved bytes; the server then continues the task in
    // a fresh provider session in the same workspace.
    #[cfg(unix)]
    #[test]
    fn a_session_saved_by_the_previous_agent_runtime_is_refused_by_name() {
        let mut cases = Vec::new();
        for (agent, runtime) in [("claude", "0.3.328"), ("codex", "0.160.0")] {
            let (directory, config, _, _) =
                settled_session_after_runner_upgrade(&format!("previous-runtime-{agent}"), agent);
            cases.push((agent, runtime, directory, config));
        }
        let (directory, config, _) =
            interrupted_turn_after_runner_upgrade("previous-runtime-mid-turn");
        cases.push(("claude mid-turn", "0.3.328", directory, config));
        for (label, runtime, directory, config) in cases {
            let state_path = directory.join(ACPX_PROVIDER_STATE_FILE);
            let mut prior: AcpxDurableState =
                serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
            prior.descriptor.agent_runtime_version = Some(runtime.into());
            fs::write(&state_path, serde_json::to_vec(&prior).unwrap()).unwrap();
            let retained = fs::read(&state_path).unwrap();

            let mut recovered = AcpxCommandExecutor::with_runner_config(&directory, &config);
            let error = recovered.restore().unwrap_err();
            assert!(
                error
                    .to_string()
                    .contains("does not match a qualified immutable profile"),
                "{label}: {error}"
            );
            assert_eq!(
                error.classification(),
                Some(crate::durable::PROVIDER_STATE_INCOMPATIBLE),
                "{label}"
            );
            assert!(recovered.session.is_none(), "{label}");
            assert_eq!(fs::read(&state_path).unwrap(), retained, "{label}");
            fs::remove_dir_all(directory).unwrap();
        }
    }
}
