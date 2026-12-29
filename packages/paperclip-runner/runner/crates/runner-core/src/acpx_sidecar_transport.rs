use std::collections::{BTreeSet, VecDeque};
use std::ffi::OsStr;
use std::path::PathBuf;
use std::sync::mpsc::RecvTimeoutError;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};

use crate::credential_write_back::ACPX_AUTH_JSON_FILE_ENV;
use crate::generated_acpx_sidecar_contract::{
    GeneratedAcpxSidecarCommand, GeneratedAcpxSidecarEventType,
    GENERATED_ACPX_SIDECAR_PROTOCOL_VERSION,
};
use crate::local_runner::{CommandRejection, LocalRunnerError};
use crate::process_supervisor::{
    BoundedLogBuffer, ProcessOutput, SupervisedProcess, VerifiedProcessLaunch,
};
use crate::provider_failure::validated_provider_failure;
use crate::stable_identity::{is_stable_id, DURABLE_STABLE_ID_CHARS, SHORT_STABLE_ID_CHARS};

pub const ACPX_SIDECAR_MAX_FRAME_BYTES: usize = 1024 * 1024;
const SIDECAR_MAX_UNFLUSHED_OUTPUT_BYTES: usize = 4 * ACPX_SIDECAR_MAX_FRAME_BYTES;
const MAX_BUFFERED_EVENT_BYTES: usize = 4 * SIDECAR_MAX_UNFLUSHED_OUTPUT_BYTES;
const MAX_BUFFERED_EVENTS: usize = MAX_BUFFERED_EVENT_BYTES / 256;
const MAX_EVENT_POLL_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_JSON_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
/// A response wait blocks in slices of at most this long.
const RESPONSE_WAIT_SLICE: Duration = Duration::from_secs(1);
/// A slice that returns this much later than it asked was not waiting: this
/// process was stopped (SIGSTOP, a frozen container, a whole-process stall).
const STOPPED_TIME_THRESHOLD: Duration = Duration::from_secs(2);
/// After a stop, the thawed sidecar keeps at least this long to answer.
const POST_STOP_GRACE: Duration = Duration::from_secs(5);
/// One request never credits more stopped time than this in total.
const MAX_STOPPED_CREDIT: Duration = Duration::from_secs(15 * 60);

/// Moves `deadline` later after a wait slice that this process spent stopped.
///
/// The sidecar is a child of this process and is normally stopped with it, so
/// it could not answer either. Without this, a thaw found the deadline already
/// past and failed the request before either process ran (chaos t05: a 61 s
/// freeze failed a turn start against its 30 s bound). The slice overshoot is
/// credited, and the deadline is at least `POST_STOP_GRACE` after the thaw, so
/// a stop in the last slice still leaves the sidecar time to answer. Total
/// credit is capped, so a process that never runs normally still times out.
/// `credited` carries the request's total credit between slices.
pub(crate) fn credit_stopped_time(
    deadline: Instant,
    slice: Duration,
    slice_ended: Instant,
    elapsed: Duration,
    credited: &mut Duration,
) -> Instant {
    let Some(stopped) = elapsed.checked_sub(slice) else {
        return deadline;
    };
    if stopped <= STOPPED_TIME_THRESHOLD || *credited >= MAX_STOPPED_CREDIT {
        return deadline;
    }
    let extended = (deadline + stopped).max(slice_ended + POST_STOP_GRACE);
    let credit = extended
        .saturating_duration_since(deadline)
        .min(MAX_STOPPED_CREDIT - *credited);
    *credited += credit;
    deadline + credit
}

#[derive(Clone, Debug)]
pub struct AcpxSidecarTransportConfig {
    pub command: PathBuf,
    pub args: Vec<String>,
    pub verified_launch: Option<VerifiedProcessLaunch>,
    pub request_timeout: Duration,
    pub shutdown_grace: Duration,
}

impl AcpxSidecarTransportConfig {
    pub fn validate(&self) -> Result<(), LocalRunnerError> {
        if !self.command.is_absolute()
            || (self.verified_launch.is_none() && !self.command.is_file())
        {
            return Err(LocalRunnerError::invalid(
                "ACPX sidecar command must be an existing absolute file",
            ));
        }
        if self.args.len() > 64
            || self.args.iter().any(|argument| {
                argument.len() > 4_096 || argument.chars().any(|character| character == '\0')
            })
        {
            return Err(LocalRunnerError::invalid(
                "ACPX sidecar arguments exceed the bounded launch contract",
            ));
        }
        if self.request_timeout < Duration::from_millis(1)
            || self.request_timeout > Duration::from_secs(120)
        {
            return Err(LocalRunnerError::invalid(
                "ACPX sidecar request timeout must be in the range 1 ms through 120 s",
            ));
        }
        if self.shutdown_grace < Duration::from_millis(1)
            || self.shutdown_grace > Duration::from_secs(30)
        {
            return Err(LocalRunnerError::invalid(
                "ACPX sidecar shutdown grace must be in the range 1 ms through 30 s",
            ));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct AcpxSidecarEvent {
    pub sequence: u64,
    pub event_type: GeneratedAcpxSidecarEventType,
    pub run_id: Option<String>,
    pub turn_id: Option<String>,
    pub payload: Value,
}

pub(crate) struct AcpxTurnStartFailure {
    pub error: LocalRunnerError,
    pub resume_required: bool,
}

pub struct AcpxSidecarTransport {
    process: SupervisedProcess,
    request_timeout: Duration,
    session_open_timeout: Duration,
    request_deadline: Option<Instant>,
    next_request_id: u64,
    last_event_sequence: u64,
    buffered_events: VecDeque<(AcpxSidecarEvent, usize)>,
    buffered_event_bytes: usize,
    last_polled_event_bytes: usize,
    stderr_tail: BoundedLogBuffer,
    stderr_categories: BTreeSet<&'static str>,
    poisoned: bool,
    abandoned_observation: Option<u64>,
    abandoned_cancellation: Option<u64>,
}

// A fresh Pi process verifies and copies its native closure before ACP admission.
// Reopen/recovery uses the same path. Ordinary sidecar requests retain their bound.
// Cold Claude and Antigravity session.open handshakes exceeded 30 s on loaded hosts;
// they share Pi's 60 s bound, matching the controller's cold admission budget.
fn session_open_timeout(agent: &str, ordinary: Duration) -> Duration {
    if agent == "pi" || agent == "claude" || agent == "antigravity" {
        Duration::from_secs(60)
    } else {
        ordinary
    }
}

// Pi's provider catalog is caller-selected. The authenticated controller binds
// credential names (including custom models.json references); a Rust provider
// roster would silently drop credentials before the sidecar can validate them.
fn pi_credential_environment_keys(binding: Option<&str>) -> Result<Vec<String>, LocalRunnerError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Binding {
        schema: String,
        agent: String,
        session_id: String,
        names: Vec<String>,
    }
    let invalid = || LocalRunnerError::invalid("Pi credentials require a valid controller binding");
    let Some(raw) = binding else {
        return Ok(Vec::new());
    };
    if raw.len() > 4_096 {
        return Err(invalid());
    }
    let value: Binding = serde_json::from_str(raw).map_err(|_| invalid())?;
    if value.schema != "paperclip.acpx_credential_binding.v1"
        || value.agent != "pi"
        || !is_stable_id(&value.session_id, SHORT_STABLE_ID_CHARS)
        || value.names.len() > 128
    {
        return Err(invalid());
    }
    let mut seen = BTreeSet::new();
    for name in &value.names {
        let valid_name = name.len() <= 128
            && name.as_bytes().first().is_some_and(u8::is_ascii_uppercase)
            && name
                .bytes()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == b'_');
        // Match pi-provider-config.ts: prefixes such as LD_API_KEY are valid
        // credentials; only the reserved process controls are rejected.
        let protected_name = (name.starts_with("PAPERCLIP_") && name != "PAPERCLIP_PI_PROVIDERS")
            || name.starts_with("NODE_")
            || name.starts_with("NPM_")
            || matches!(
                name.as_str(),
                "PATH"
                    | "HOME"
                    | "SHELL"
                    | "TMPDIR"
                    | "BASH_ENV"
                    | "ENV"
                    | "ZDOTDIR"
                    | "LD_AUDIT"
                    | "LD_LIBRARY_PATH"
                    | "LD_PRELOAD"
                    | "LD_DEBUG"
                    | "LD_DEBUG_OUTPUT"
                    | "LD_PROFILE"
                    | "LD_PROFILE_OUTPUT"
                    | "LD_TRACE_LOADED_OBJECTS"
                    | "LD_ORIGIN_PATH"
                    | "LD_BIND_NOW"
                    | "LD_BIND_NOT"
                    | "LD_DYNAMIC_WEAK"
                    | "LD_HWCAP_MASK"
                    | "LD_SHOW_AUXV"
                    | "LD_USE_LOAD_BIAS"
                    | "LD_VERBOSE"
                    | "LD_WARN"
                    | "LD_ASSUME_KERNEL"
                    | "LD_PREFER_MAP_32BIT_EXEC"
                    | "DYLD_INSERT_LIBRARIES"
                    | "DYLD_LIBRARY_PATH"
                    | "DYLD_FRAMEWORK_PATH"
                    | "DYLD_FALLBACK_LIBRARY_PATH"
                    | "DYLD_FALLBACK_FRAMEWORK_PATH"
                    | "DYLD_VERSIONED_LIBRARY_PATH"
                    | "DYLD_VERSIONED_FRAMEWORK_PATH"
                    | "DYLD_ROOT_PATH"
                    | "DYLD_IMAGE_SUFFIX"
                    | "DYLD_SHARED_CACHE_DIR"
                    | "GLIBC_TUNABLES"
                    | "GCONV_PATH"
                    | "LOCPATH"
                    | "NLSPATH"
                    | "AWS_ACCESS_KEY_ID"
                    | "AWS_SECRET_ACCESS_KEY"
                    | "AWS_SESSION_TOKEN"
            );
        if !valid_name || protected_name || !seen.insert(name) {
            return Err(invalid());
        }
    }
    // The sidecar still checks every name against Pi's pinned SDK/custom
    // configuration and the exact session.open identity before provider launch.
    Ok(value.names)
}

fn validate_antigravity_provider_pack_path(value: &OsStr) -> Result<bool, LocalRunnerError> {
    let invalid = || {
        LocalRunnerError::invalid(
            "Antigravity provider pack root must be a normalized absolute path",
        )
    };
    let text = value.to_str().ok_or_else(invalid)?;
    if text.contains('\0') {
        return Err(invalid());
    }
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Ok(false);
    }
    let stripped = trimmed.trim_end_matches('/');
    let root = if stripped.is_empty() { "/" } else { stripped };
    if !root.starts_with('/') {
        return Err(invalid());
    }
    if root != "/"
        && root
            .split('/')
            .skip(1)
            .any(|segment| segment.is_empty() || segment == "." || segment == "..")
    {
        return Err(invalid());
    }
    Ok(true)
}

impl AcpxSidecarTransport {
    pub fn start(config: &AcpxSidecarTransportConfig) -> Result<Self, LocalRunnerError> {
        Self::start_with_environment_keys(config, &[])
    }

    pub fn start_for_agent(
        config: &AcpxSidecarTransportConfig,
        agent: &str,
    ) -> Result<Self, LocalRunnerError> {
        let credential_keys: &[&str] = match agent {
            "claude" => &[
                "ANTHROPIC_API_KEY",
                "CLAUDE_CODE_OAUTH_TOKEN",
                "ANTHROPIC_AUTH_TOKEN",
                "AWS_BEARER_TOKEN_BEDROCK",
            ],
            "codex" => &[
                "OPENAI_API_KEY",
                "CODEX_API_KEY",
                "PAPERCLIP_AI_PROVIDER_KEY",
            ],
            "grok" => &["XAI_API_KEY", "PAPERCLIP_ACPX_GROK_AUTH_JSON_SECRET"],
            "pi" => &[],
            "cursor" => &["CURSOR_API_KEY", "CURSOR_AUTH_TOKEN"],
            "copilot" => &["COPILOT_GITHUB_TOKEN"],
            "kimi" => &["KIMI_API_KEY"],
            "antigravity" => &[
                "GEMINI_API_KEY",
                "PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET",
            ],
            _ => {
                return Err(LocalRunnerError::invalid(
                    "ACPX sidecar credentials require a known agent profile",
                ))
            }
        };
        let mut keys = vec![
            "PAPERCLIP_AGENT_KEY_ID",
            "PAPERCLIP_AGENT_PUBLIC_KEY",
            "PAPERCLIP_AGENT_PRIVATE_KEY",
            "LANGUAGE",
            "SSL_CERT_FILE",
            "SSL_CERT_DIR",
            "NODE_EXTRA_CA_CERTS",
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "NO_PROXY",
            "ALL_PROXY",
            "http_proxy",
            "https_proxy",
            "no_proxy",
            "all_proxy",
            "RUST_BACKTRACE",
            "PAPERCLIP_NATIVE_MCP_STDIO",
            "PAPERCLIP_NATIVE_MCP_PROXY",
            "PAPERCLIP_ACPX_BUILTIN_ROOT",
            "PAPERCLIP_ACPX_PROVIDER_PACKAGE_ROOT",
            "PAPERCLIP_ACPX_PROVIDER_PACKAGE_MANIFEST",
        ];
        if matches!(agent, "pi" | "cursor" | "copilot" | "kimi" | "antigravity") {
            // Credential values alone are not proof of an explicit task binding.
            // The sidecar checks this controller-minted provider/session marker.
            keys.push("PAPERCLIP_ACPX_CREDENTIAL_BINDING");
        }
        if agent == "antigravity" {
            if let Some(value) = std::env::var_os("PAPERCLIP_RUNNER_REMOTE_PROVIDER_PACK_PATH") {
                if validate_antigravity_provider_pack_path(&value)? {
                    keys.push("PAPERCLIP_RUNNER_REMOTE_PROVIDER_PACK_PATH");
                }
            }
        }
        if agent == "claude" {
            if std::env::var("PAPERCLIP_GITHUB_LAUNCHER_DIR")
                .is_ok_and(|directory| !directory.trim().is_empty())
            {
                keys.extend_from_slice(&[
                    "PAPERCLIP_GITHUB_BROKER_URL",
                    "PAPERCLIP_GITHUB_BROKER_TOKEN",
                    "PAPERCLIP_GITHUB_BRIDGE_TOKEN",
                ]);
            }
            keys.extend_from_slice(&[
                // Launcher/controller-owned helper paths; credentials stay behind the broker.
                "BASH_ENV",
                "ZDOTDIR",
                "GH_CONFIG_DIR",
                "PAPERCLIP_GITHUB_LAUNCHER_DIR",
                "ANTHROPIC_BASE_URL",
                "CLAUDE_CODE_ENABLE_TELEMETRY",
                "CLAUDE_CODE_ENHANCED_TELEMETRY_BETA",
                "ENABLE_ENHANCED_TELEMETRY_BETA",
                "OTEL_LOGS_EXPORTER",
                "OTEL_TRACES_EXPORTER",
                "OTEL_METRICS_EXPORTER",
                "OTEL_RESOURCE_ATTRIBUTES",
                "OTEL_EXPORTER_OTLP_ENDPOINT",
                "OTEL_EXPORTER_OTLP_PROTOCOL",
                "OTEL_EXPORTER_OTLP_HEADERS",
                "OTEL_EXPORTER_OTLP_TIMEOUT",
                "OTEL_EXPORTER_OTLP_LOGS_PROTOCOL",
                "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL",
                "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
                "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
                "OTEL_EXPORTER_OTLP_LOGS_HEADERS",
                "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
                "OTEL_EXPORTER_OTLP_LOGS_TIMEOUT",
                "OTEL_EXPORTER_OTLP_TRACES_TIMEOUT",
                "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
                "OTEL_EXPORTER_OTLP_METRICS_HEADERS",
                "OTEL_EXPORTER_OTLP_METRICS_PROTOCOL",
                "OTEL_LOG_USER_PROMPTS",
                "OTEL_LOG_ASSISTANT_RESPONSES",
                "OTEL_LOG_TOOL_DETAILS",
                "OTEL_LOG_TOOL_CONTENT",
                "OTEL_LOG_RAW_API_BODIES",
                "CLAUDE_CODE_USE_BEDROCK",
                "AWS_REGION",
                "AWS_DEFAULT_REGION",
                "AWS_EC2_METADATA_DISABLED",
                "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
                "CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT",
                "ANTHROPIC_MODEL",
                "ANTHROPIC_DEFAULT_OPUS_MODEL",
                "ANTHROPIC_DEFAULT_SONNET_MODEL",
                "ANTHROPIC_DEFAULT_HAIKU_MODEL",
                "CLAUDE_CODE_SUBAGENT_MODEL",
            ]);
        }
        if agent == "codex" {
            keys.extend_from_slice(&[
                "PAPERCLIP_OBSERVABILITY_CODEX_CONFIG",
                "OTEL_EXPORTER_OTLP_LOGS_TIMEOUT",
                "OTEL_EXPORTER_OTLP_TRACES_TIMEOUT",
                "OTEL_EXPORTER_OTLP_LOGS_HEADERS",
                "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
            ]);
        }
        let pi_keys = if agent == "pi" {
            pi_credential_environment_keys(
                std::env::var("PAPERCLIP_ACPX_CREDENTIAL_BINDING")
                    .ok()
                    .as_deref(),
            )?
        } else {
            Vec::new()
        };
        keys.extend(pi_keys.iter().map(String::as_str));
        if std::env::var("PAPERCLIP_RUNNER_HOME_MODE").as_deref() == Ok("preconfigured") {
            keys.extend_from_slice(&[
                "PAPERCLIP_RUNNER_HOME_MODE",
                "ACPX_CLAUDE_INCLUDE_USER_SETTINGS",
                "CODEX_HOME",
                "CLAUDE_CONFIG_DIR",
                "XDG_CONFIG_HOME",
                "XDG_DATA_HOME",
                "XDG_CACHE_HOME",
                "USER",
                "LOGNAME",
            ]);
        }
        if agent == "claude" && std::env::var_os("PAPERCLIP_RUNNER_PREPARED_HARNESS_HOME").is_some()
        {
            keys.extend_from_slice(&["PAPERCLIP_RUNNER_PREPARED_HARNESS_HOME", "USER", "LOGNAME"]);
        }
        if std::env::var_os(ACPX_AUTH_JSON_FILE_ENV).is_some_and(|value| !value.is_empty()) {
            let conflicting: &[&str] = match agent {
                "codex" => &[
                    "PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET",
                    "OPENAI_API_KEY",
                    "CODEX_API_KEY",
                ],
                "antigravity" => &[
                    "PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET",
                    "GEMINI_API_KEY",
                ],
                "grok" => &["PAPERCLIP_ACPX_GROK_AUTH_JSON_SECRET", "XAI_API_KEY"],
                _ => {
                    return Err(LocalRunnerError::invalid(
                        "Managed credential files require a supported ACPX profile",
                    ))
                }
            };
            if conflicting
                .iter()
                .any(|name| std::env::var_os(name).is_some_and(|value| !value.is_empty()))
            {
                return Err(LocalRunnerError::invalid(
                    "Managed credential file source is ambiguous",
                ));
            }
            keys.push(ACPX_AUTH_JSON_FILE_ENV);
        }
        keys.extend_from_slice(credential_keys);
        // Pi owns a native distribution copy, including a pending refresh at
        // suspension. Allow its bounded cleanup to settle before group KILL;
        // the ordinary two-second grace can cut off deletion mid-tree.
        config.validate()?;
        let mut launch_config = config.clone();
        if agent == "pi" {
            launch_config.shutdown_grace = Duration::from_secs(30);
        }
        let mut transport = Self::start_with_environment_keys(&launch_config, &keys)?;
        transport.session_open_timeout = session_open_timeout(agent, config.request_timeout);
        Ok(transport)
    }

    fn start_with_environment_keys(
        config: &AcpxSidecarTransportConfig,
        environment_keys: &[&str],
    ) -> Result<Self, LocalRunnerError> {
        config.validate()?;
        let process = if let Some(launch) = config.verified_launch.as_ref() {
            SupervisedProcess::spawn_verified_with_environment_keys(
                launch,
                config.shutdown_grace,
                ACPX_SIDECAR_MAX_FRAME_BYTES,
                environment_keys,
            )?
        } else {
            SupervisedProcess::spawn_with_environment_keys(
                &config.command,
                &config.args,
                config.shutdown_grace,
                ACPX_SIDECAR_MAX_FRAME_BYTES,
                environment_keys,
            )?
        };
        Ok(Self {
            process,
            request_timeout: config.request_timeout,
            session_open_timeout: config.request_timeout,
            request_deadline: None,
            next_request_id: 1,
            last_event_sequence: 0,
            buffered_events: VecDeque::new(),
            buffered_event_bytes: 0,
            last_polled_event_bytes: 0,
            stderr_tail: BoundedLogBuffer::new(32, 8 * 1024),
            stderr_categories: BTreeSet::new(),
            poisoned: false,
            abandoned_observation: None,
            abandoned_cancellation: None,
        })
    }

    fn command_timeout(&self, command: GeneratedAcpxSidecarCommand) -> Duration {
        if command == GeneratedAcpxSidecarCommand::SessionOpen {
            self.session_open_timeout
        } else {
            self.request_timeout
        }
    }

    pub(crate) fn bound_requests_by(&mut self, deadline: Option<Instant>) -> Option<Instant> {
        std::mem::replace(&mut self.request_deadline, deadline)
    }

    pub(crate) fn request_deadline(&self) -> Option<Instant> {
        self.request_deadline
    }

    pub fn process_id(&self) -> u32 {
        self.process.id()
    }

    pub(crate) fn buffered_events(&self) -> impl ExactSizeIterator<Item = &AcpxSidecarEvent> {
        self.buffered_events.iter().map(|(event, _)| event)
    }

    #[cfg(test)]
    pub(crate) fn buffer_events_for_test(&mut self, count: usize) -> Result<(), LocalRunnerError> {
        let deadline = Instant::now() + Duration::from_secs(10);
        while self.buffered_events.len() < count {
            let line = self
                .receive_stdout_line(
                    deadline.saturating_duration_since(Instant::now()),
                    "test event readiness",
                )?
                .ok_or_else(|| {
                    LocalRunnerError::invalid("test sidecar frames were not received")
                })?;
            match parse_frame(&line)? {
                ParsedFrame::Event(event) => self.buffer_event(event, line.len())?,
                ParsedFrame::Response(_) => {
                    return Err(LocalRunnerError::invalid(
                        "test sidecar responded before its first request",
                    ));
                }
            }
        }
        Ok(())
    }

    pub fn request(
        &mut self,
        command: GeneratedAcpxSidecarCommand,
        params: Value,
    ) -> Result<Value, LocalRunnerError> {
        match self.request_outcome(command, params)? {
            CommandOutcome::Success(value) => Ok(value),
            CommandOutcome::Rejected { error, .. } => Err(error),
        }
    }

    pub(crate) fn request_by(
        &mut self,
        command: GeneratedAcpxSidecarCommand,
        params: Value,
        deadline: Instant,
    ) -> Result<Result<Value, LocalRunnerError>, LocalRunnerError> {
        let bound = self.request_deadline;
        self.request_deadline = Some(bound.map_or(deadline, |bound| bound.min(deadline)));
        let outcome = self.request_outcome(command, params);
        self.request_deadline = bound;
        match outcome? {
            CommandOutcome::Success(value) => Ok(Ok(value)),
            CommandOutcome::Rejected { error, .. } => Ok(Err(error)),
        }
    }

    pub(crate) fn request_turn_start(
        &mut self,
        params: Value,
    ) -> Result<Value, AcpxTurnStartFailure> {
        match self.request_outcome(GeneratedAcpxSidecarCommand::TurnStart, params) {
            Ok(CommandOutcome::Success(value)) => Ok(value),
            Ok(CommandOutcome::Rejected {
                error,
                resume_required,
                ..
            }) => Err(AcpxTurnStartFailure {
                error,
                resume_required,
            }),
            Err(error) => Err(AcpxTurnStartFailure {
                error,
                resume_required: false,
            }),
        }
    }

    /// Returns `Err((error, retired))`, where `retired` is true only when the
    /// sidecar rejected the result because it no longer tracks that tool call.
    pub(crate) fn request_tool_resolve(
        &mut self,
        params: Value,
    ) -> Result<Value, (LocalRunnerError, bool)> {
        match self.request_outcome(GeneratedAcpxSidecarCommand::ToolResolve, params) {
            Ok(CommandOutcome::Success(value)) => Ok(value),
            Ok(CommandOutcome::Rejected {
                error,
                tool_call_retired,
                ..
            }) => Err((error, tool_call_retired)),
            Err(error) => Err((error, false)),
        }
    }

    fn request_outcome(
        &mut self,
        command: GeneratedAcpxSidecarCommand,
        params: Value,
    ) -> Result<CommandOutcome, LocalRunnerError> {
        if self.poisoned {
            return Err(LocalRunnerError::invalid(
                "ACPX sidecar transport is unavailable after a protocol failure",
            ));
        }
        let result = self.request_inner(command, params);
        match result {
            Ok(outcome) => Ok(outcome),
            Err(error) => {
                self.poison();
                Err(error)
            }
        }
    }

    pub fn poll_event(
        &mut self,
        timeout: Duration,
    ) -> Result<Option<AcpxSidecarEvent>, LocalRunnerError> {
        if self.poisoned {
            return Err(LocalRunnerError::invalid(
                "ACPX sidecar transport is unavailable after a protocol failure",
            ));
        }
        if timeout > MAX_EVENT_POLL_TIMEOUT {
            return Err(LocalRunnerError::invalid(
                "ACPX sidecar event poll timeout must not exceed 120 s",
            ));
        }
        self.last_polled_event_bytes = 0;
        if let Some((event, bytes)) = self.buffered_events.pop_front() {
            self.buffered_event_bytes -= bytes;
            self.last_polled_event_bytes = bytes;
            return Ok(Some(event));
        }
        if timeout.is_zero() {
            return Ok(None);
        }
        match self.poll_event_inner(timeout) {
            Ok(Some((event, bytes))) => {
                self.last_polled_event_bytes = bytes;
                Ok(Some(event))
            }
            Ok(None) => Ok(None),
            Err(error) => {
                self.poison();
                Err(error)
            }
        }
    }

    pub(crate) fn defer_polled_event(&mut self, event: AcpxSidecarEvent) {
        // poll_event already validated its sequence and freed its FIFO slot.
        let bytes = std::mem::take(&mut self.last_polled_event_bytes);
        self.buffered_event_bytes += bytes;
        self.buffered_events.push_front((event, bytes));
    }

    pub fn shutdown(&mut self) -> Result<(), LocalRunnerError> {
        self.poisoned = true;
        self.process.terminate_group().map(|_| ())
    }

    fn request_inner(
        &mut self,
        command: GeneratedAcpxSidecarCommand,
        params: Value,
    ) -> Result<CommandOutcome, LocalRunnerError> {
        let timeout_at = Instant::now() + self.command_timeout(command);
        let deadline = self
            .request_deadline
            .map_or(timeout_at, |bound| bound.min(timeout_at));
        let request_id = self.send_request(command, params)?;
        self.receive_response(command, request_id, deadline)?
            .ok_or_else(|| self.request_timeout_error(command))
    }

    /// A park observation may expire without revoking a healthy provider.
    /// Retain one ID so its late reply cannot masquerade as an ordinary reply.
    pub(crate) fn observe(
        &mut self,
        command: GeneratedAcpxSidecarCommand,
        deadline: Instant,
    ) -> Result<Option<Value>, LocalRunnerError> {
        match self.observe_outcome(command, deadline, false)? {
            ObservationOutcome::Success(value) => Ok(Some(value)),
            ObservationOutcome::Rejected(_) | ObservationOutcome::TimedOut(_) => Ok(None),
        }
    }

    /// Sends a read-only observation bounded by `deadline`, settling any
    /// earlier abandoned observation within the same budget without poisoning
    /// a healthy transport when `deadline` expires.
    pub(crate) fn observe_within(
        &mut self,
        command: GeneratedAcpxSidecarCommand,
        deadline: Instant,
    ) -> Result<ObservationOutcome, LocalRunnerError> {
        self.observe_outcome(command, deadline, true)
    }

    fn observe_outcome(
        &mut self,
        command: GeneratedAcpxSidecarCommand,
        deadline: Instant,
        settle_abandoned: bool,
    ) -> Result<ObservationOutcome, LocalRunnerError> {
        if self.poisoned {
            return Err(LocalRunnerError::invalid(
                "ACPX sidecar transport is unavailable",
            ));
        }
        if !matches!(
            command,
            GeneratedAcpxSidecarCommand::SessionGoalGet
                | GeneratedAcpxSidecarCommand::SessionSnapshot
        ) {
            return Err(LocalRunnerError::invalid(
                "ACPX observation must be read-only",
            ));
        }
        let deadline = self
            .request_deadline
            .map_or(deadline, |bound| bound.min(deadline));
        if settle_abandoned {
            if let Some(request_id) = self.abandoned_observation.take() {
                match self.receive_response(
                    GeneratedAcpxSidecarCommand::SessionSnapshot,
                    request_id,
                    deadline,
                ) {
                    Ok(Some(_)) => {}
                    Ok(None) => {
                        self.abandoned_observation = Some(request_id);
                        return Ok(ObservationOutcome::TimedOut(
                            self.request_timeout_error(command),
                        ));
                    }
                    Err(error) => {
                        self.poison();
                        return Err(error);
                    }
                }
            }
        } else if self.abandoned_observation.is_some() {
            return Ok(ObservationOutcome::TimedOut(
                self.request_timeout_error(command),
            ));
        }
        if Instant::now() >= deadline {
            return Ok(ObservationOutcome::TimedOut(
                self.request_timeout_error(command),
            ));
        }
        let result = self
            .send_request(command, json!({}))
            .and_then(|request_id| {
                let result = self.receive_response(command, request_id, deadline)?;
                if result.is_none() {
                    self.abandoned_observation = Some(request_id);
                }
                Ok(result)
            });
        match result {
            Ok(Some(CommandOutcome::Success(value))) => Ok(ObservationOutcome::Success(value)),
            Ok(Some(CommandOutcome::Rejected { error, .. })) => {
                Ok(ObservationOutcome::Rejected(error))
            }
            Ok(None) => Ok(ObservationOutcome::TimedOut(
                self.request_timeout_error(command),
            )),
            Err(error) => {
                self.poison();
                Err(error)
            }
        }
    }

    /// Sends `turn.cancel` and waits for its reply only until `deadline`.
    ///
    /// The provider's turn terminal settles a cancelled turn, not this reply,
    /// and the runner cannot service `turn.stop` while it blocks here. A reply
    /// lost past the bound therefore leaves the transport usable (polling still
    /// owns every buffered and later frame) and retains the request ID, so a
    /// late reply cannot masquerade as the answer to another request.
    pub(crate) fn request_turn_cancel(
        &mut self,
        params: Value,
        deadline: Instant,
    ) -> Result<Option<Value>, LocalRunnerError> {
        if self.poisoned {
            return Err(LocalRunnerError::invalid(
                "ACPX sidecar transport is unavailable after a protocol failure",
            ));
        }
        if self.abandoned_cancellation.is_some() {
            // The earlier cancel is still delivered and unanswered. Its runtime
            // was retired, so no later turn exists; another cancel adds nothing
            // and must not block the runner again.
            return Ok(None);
        }
        let command = GeneratedAcpxSidecarCommand::TurnCancel;
        let deadline = self
            .request_deadline
            .map_or(deadline, |bound| bound.min(deadline));
        let result = self.send_request(command, params).and_then(|request_id| {
            let result = self.receive_response(command, request_id, deadline)?;
            if result.is_none() {
                self.abandoned_cancellation = Some(request_id);
            }
            Ok(result)
        });
        match result {
            Ok(Some(CommandOutcome::Success(value))) => Ok(Some(value)),
            Ok(Some(CommandOutcome::Rejected { error, .. })) => Err(error),
            Ok(None) => Ok(None),
            Err(error) => {
                self.poison();
                Err(error)
            }
        }
    }

    pub(crate) fn observed_event_sequence(&self) -> u64 {
        self.last_event_sequence
    }

    /// Ordinary turn admission drains an expired read before replacing its sidecar.
    pub(crate) fn settle_observation(&mut self) -> Result<(), LocalRunnerError> {
        let Some(request_id) = self.abandoned_observation.take() else {
            return Ok(());
        };
        let command = GeneratedAcpxSidecarCommand::SessionSnapshot;
        let timeout_at = Instant::now() + self.request_timeout;
        let deadline = self
            .request_deadline
            .map_or(timeout_at, |bound| bound.min(timeout_at));
        match self.receive_response(command, request_id, deadline) {
            Ok(Some(_)) => Ok(()),
            result => {
                self.poison();
                Err(match result {
                    Err(error) => error,
                    _ => self.request_timeout_error(command),
                })
            }
        }
    }

    fn send_request(
        &mut self,
        command: GeneratedAcpxSidecarCommand,
        params: Value,
    ) -> Result<u64, LocalRunnerError> {
        if !params.is_object() {
            return Err(LocalRunnerError::invalid(
                "ACPX sidecar command params must be an object",
            ));
        }
        let request_id = self.next_request_id;
        if request_id > MAX_JSON_SAFE_INTEGER {
            return Err(LocalRunnerError::invalid(
                "ACPX sidecar request sequence is exhausted",
            ));
        }
        let frame = json!({
            "protocolVersion": GENERATED_ACPX_SIDECAR_PROTOCOL_VERSION,
            "id": request_id,
            "command": command.as_str(),
            "params": params,
        });
        let frame_bytes = serde_json::to_vec(&frame).map_err(|error| {
            LocalRunnerError::invalid(format!("ACPX sidecar request is not serializable: {error}"))
        })?;
        if frame_bytes.len() > ACPX_SIDECAR_MAX_FRAME_BYTES {
            return Err(LocalRunnerError::invalid(
                "ACPX sidecar request exceeds the frame limit",
            ));
        }
        self.process.send(&frame).map_err(|error| {
            LocalRunnerError::invalid(format!(
                "ACPX sidecar request transport failed at {}: {error}",
                command.as_str()
            ))
        })?;
        self.next_request_id = request_id + 1;

        Ok(request_id)
    }

    fn receive_response(
        &mut self,
        command: GeneratedAcpxSidecarCommand,
        request_id: u64,
        deadline: Instant,
    ) -> Result<Option<CommandOutcome>, LocalRunnerError> {
        let mut deadline = deadline;
        let mut credited = Duration::ZERO;
        loop {
            let slice_started = Instant::now();
            let remaining = deadline.saturating_duration_since(slice_started);
            if remaining.is_zero() {
                return Ok(None);
            }
            let slice = remaining.min(RESPONSE_WAIT_SLICE);
            let received = self.receive_stdout_line(slice, command.as_str())?;
            let slice_ended = Instant::now();
            deadline = credit_stopped_time(
                deadline,
                slice,
                slice_ended,
                slice_ended.saturating_duration_since(slice_started),
                &mut credited,
            );
            let Some(line) = received else {
                continue;
            };
            match parse_frame(&line)? {
                ParsedFrame::Event(event) => self.buffer_event(event, line.len())?,
                ParsedFrame::Response(response) => {
                    if self.abandoned_observation == Some(response.id) {
                        self.abandoned_observation = None;
                        continue;
                    }
                    if self.abandoned_cancellation == Some(response.id) {
                        self.abandoned_cancellation = None;
                        continue;
                    }
                    if response.id != request_id {
                        return Err(LocalRunnerError::invalid(format!(
                            "ACPX sidecar response id mismatch: expected {request_id}, received {}",
                            response.id
                        )));
                    }
                    if response.ok {
                        return Ok(Some(CommandOutcome::Success(
                            response.result.unwrap_or_else(|| json!({})),
                        )));
                    }
                    let error = response.error.expect("failed response has validated error");
                    let provider_failure = error.provider_failure.clone();
                    let resume_required = command == GeneratedAcpxSidecarCommand::TurnStart
                        && error.retryable
                        && error.code == "SESSION_RESUME_REQUIRED";
                    let tool_call_retired = command == GeneratedAcpxSidecarCommand::ToolResolve
                        && error.code == "ACPX_TOOL_CALL_STALE";
                    let classification = response_error_classification(&error);
                    let sidecar_rejection = sidecar_rejection_detail(command.as_str(), &error);
                    return Ok(Some(CommandOutcome::Rejected { tool_call_retired, error: LocalRunnerError::invalid(
                        format!(
                            "ACPX sidecar command {} was rejected (retryable={}, classification={})",
                            command.as_str(),
                            error.retryable,
                            classification,
                        ),
                    ).with_provider_failure(provider_failure)
                    .with_command_rejection(Some(CommandRejection {
                        command: command.as_str(),
                        classification,
                    }))
                    .with_sidecar_rejection(Some(sidecar_rejection)), resume_required }));
                }
            }
        }
    }

    fn poll_event_inner(
        &mut self,
        timeout: Duration,
    ) -> Result<Option<(AcpxSidecarEvent, usize)>, LocalRunnerError> {
        let deadline = Instant::now() + timeout;
        loop {
            let Some(line) = self.receive_stdout_line(
                deadline.saturating_duration_since(Instant::now()),
                "event.poll",
            )?
            else {
                return Ok(None);
            };
            match parse_frame(&line)? {
                ParsedFrame::Event(event) => {
                    self.validate_event_sequence(event.sequence)?;
                    return Ok(Some((event, line.len())));
                }
                ParsedFrame::Response(response)
                    if self.abandoned_observation == Some(response.id) =>
                {
                    self.abandoned_observation = None;
                }
                ParsedFrame::Response(response)
                    if self.abandoned_cancellation == Some(response.id) =>
                {
                    self.abandoned_cancellation = None;
                }
                ParsedFrame::Response(response) => {
                    return Err(LocalRunnerError::invalid(format!(
                        "ACPX sidecar emitted response {} without a pending request",
                        response.id
                    )))
                }
            }
        }
    }

    fn receive_stdout_line(
        &mut self,
        timeout: Duration,
        stage: &str,
    ) -> Result<Option<String>, LocalRunnerError> {
        let deadline = Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Ok(None);
            }
            match self.process.recv_timeout(remaining) {
                Ok(ProcessOutput::Stdout(line)) => return Ok(Some(line)),
                Ok(ProcessOutput::Stderr(line)) => {
                    self.record_stderr(&line);
                }
                Ok(ProcessOutput::StdoutError(message)) => {
                    return Err(LocalRunnerError::invalid(format!(
                        "ACPX sidecar stdout failed at {stage}: {}{}",
                        message,
                        self.diagnostic_suffix()
                    )));
                }
                Ok(ProcessOutput::StdoutClosed) => return Err(self.closed_error(stage)),
                Ok(ProcessOutput::StderrClosed) => {}
                Err(RecvTimeoutError::Timeout) => return Ok(None),
                Err(RecvTimeoutError::Disconnected) => {
                    return Err(LocalRunnerError::invalid(format!(
                        "ACPX sidecar output channel closed at {stage}{}",
                        self.diagnostic_suffix()
                    )));
                }
            }
        }
    }

    fn buffer_event(
        &mut self,
        event: AcpxSidecarEvent,
        bytes: usize,
    ) -> Result<(), LocalRunnerError> {
        if self.buffered_events.len() >= MAX_BUFFERED_EVENTS
            || self.buffered_event_bytes.saturating_add(bytes) > MAX_BUFFERED_EVENT_BYTES
        {
            return Err(LocalRunnerError::invalid(
                "ACPX sidecar exceeded the buffered event limit",
            ));
        }
        self.validate_event_sequence(event.sequence)?;
        self.buffered_event_bytes += bytes;
        self.buffered_events.push_back((event, bytes));
        Ok(())
    }

    fn validate_event_sequence(&mut self, sequence: u64) -> Result<(), LocalRunnerError> {
        let expected = self.last_event_sequence + 1;
        if sequence != expected {
            let disposition = if sequence <= self.last_event_sequence {
                "replayed"
            } else {
                "has a gap"
            };
            return Err(LocalRunnerError::invalid(format!(
                "ACPX sidecar event sequence {disposition}: expected {expected}, received {sequence}"
            )));
        }
        self.last_event_sequence = sequence;
        Ok(())
    }

    fn request_timeout_error(&self, command: GeneratedAcpxSidecarCommand) -> LocalRunnerError {
        LocalRunnerError::invalid(format!(
            "ACPX sidecar request timed out at {}{}",
            command.as_str(),
            self.diagnostic_suffix()
        ))
    }

    pub(crate) fn exited_error(&mut self, stage: &str) -> Option<LocalRunnerError> {
        match self.process.try_wait() {
            Ok(None) => None,
            Ok(Some(_)) | Err(_) => {
                let error = self.closed_error(stage);
                self.poison();
                Some(error)
            }
        }
    }

    pub(crate) fn is_usable(&mut self) -> bool {
        !self.poisoned && self.exited_error("session check").is_none()
    }

    fn closed_error(&mut self, stage: &str) -> LocalRunnerError {
        self.drain_diagnostics(Duration::from_millis(20));
        let suffix = self.diagnostic_suffix();
        match self.process.try_wait() {
            Ok(Some(exit)) => LocalRunnerError::invalid(format!(
                "ACPX sidecar exited at {stage}: exitCode={:?} signal={:?}{suffix}",
                exit.exit_code, exit.signal
            )),
            Ok(None) => {
                LocalRunnerError::invalid(format!("ACPX sidecar closed stdout at {stage}{suffix}"))
            }
            Err(error) => LocalRunnerError::invalid(format!(
                "ACPX sidecar status failed at {stage}: {error}{suffix}"
            )),
        }
    }

    fn drain_diagnostics(&mut self, max_wait: Duration) {
        let deadline = Instant::now() + max_wait;
        loop {
            let output = if max_wait.is_zero() {
                self.process.try_recv().ok()
            } else {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    None
                } else {
                    self.process.recv_timeout(remaining).ok()
                }
            };
            match output {
                Some(ProcessOutput::Stderr(line)) => {
                    self.record_stderr(&line);
                }
                Some(ProcessOutput::StderrClosed) | None => break,
                Some(ProcessOutput::Stdout(_))
                | Some(ProcessOutput::StdoutError(_))
                | Some(ProcessOutput::StdoutClosed) => {}
            }
        }
    }

    fn diagnostic_suffix(&self) -> String {
        let diagnostics = self.stderr_tail.snapshot().lines.join("\n");
        let categories = if self.stderr_categories.is_empty() {
            String::new()
        } else {
            format!(
                " stderrCategories={}",
                self.stderr_categories
                    .iter()
                    .copied()
                    .collect::<Vec<_>>()
                    .join(",")
            )
        };
        if diagnostics.is_empty() {
            categories
        } else {
            format!("{categories} stderrTail={diagnostics:?}")
        }
    }

    fn record_stderr(&mut self, line: &str) {
        // Only fixed categories cross this boundary. Raw errors, stack paths,
        // identifiers, and credential-bearing strings remain fully redacted.
        self.stderr_categories
            .extend(stderr_diagnostic_categories(line));
        self.stderr_tail.push(redact_diagnostic(line));
    }

    fn poison(&mut self) {
        if self.poisoned {
            return;
        }
        self.poisoned = true;
        self.buffered_events.clear();
        self.buffered_event_bytes = 0;
        let _ = self.process.terminate_group();
    }
}

pub(crate) enum ObservationOutcome {
    Success(Value),
    Rejected(LocalRunnerError),
    TimedOut(LocalRunnerError),
}

enum CommandOutcome {
    Success(Value),
    Rejected {
        error: LocalRunnerError,
        resume_required: bool,
        tool_call_retired: bool,
    },
}

enum ParsedFrame {
    Response(ResponseFrame),
    Event(AcpxSidecarEvent),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ResponseFrame {
    protocol_version: u64,
    id: u64,
    ok: bool,
    #[serde(default)]
    result: Option<Value>,
    #[serde(default)]
    error: Option<ResponseError>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ResponseError {
    code: String,
    message: String,
    retryable: bool,
    #[serde(default)]
    provider_failure: Option<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EventFrame {
    protocol_version: u64,
    sequence: u64,
    event_type: GeneratedAcpxSidecarEventType,
    run_id: Value,
    turn_id: Value,
    payload: Value,
}

fn parse_frame(line: &str) -> Result<ParsedFrame, LocalRunnerError> {
    let value: Value = serde_json::from_str(line)
        .map_err(|_| LocalRunnerError::invalid("ACPX sidecar emitted invalid JSON"))?;
    let object = value
        .as_object()
        .ok_or_else(|| LocalRunnerError::invalid("ACPX sidecar frame must be an object"))?;
    if object.contains_key("eventType") {
        let frame: EventFrame = serde_json::from_value(value)
            .map_err(|_| LocalRunnerError::invalid("ACPX sidecar event frame is invalid"))?;
        if frame.protocol_version != GENERATED_ACPX_SIDECAR_PROTOCOL_VERSION {
            return Err(LocalRunnerError::invalid(
                "ACPX sidecar event protocol version mismatch",
            ));
        }
        if frame.sequence == 0 || frame.sequence > MAX_JSON_SAFE_INTEGER {
            return Err(LocalRunnerError::invalid(
                "ACPX sidecar event sequence is invalid",
            ));
        }
        let run_id = nullable_identifier(frame.run_id, "event runId", SHORT_STABLE_ID_CHARS)?;
        let turn_id = nullable_identifier(frame.turn_id, "event turnId", DURABLE_STABLE_ID_CHARS)?;
        if !frame.payload.is_object() {
            return Err(LocalRunnerError::invalid(
                "ACPX sidecar event payload must be an object",
            ));
        }
        return Ok(ParsedFrame::Event(AcpxSidecarEvent {
            sequence: frame.sequence,
            event_type: frame.event_type,
            run_id,
            turn_id,
            payload: frame.payload,
        }));
    }

    let result_is_present = object.contains_key("result");
    let error_is_present = object.contains_key("error");
    if result_is_present && !object.get("result").is_some_and(Value::is_object) {
        return Err(LocalRunnerError::invalid(
            "ACPX sidecar response result must be an object",
        ));
    }
    if error_is_present && !object.get("error").is_some_and(Value::is_object) {
        return Err(LocalRunnerError::invalid(
            "ACPX sidecar response error must be an object",
        ));
    }
    let frame: ResponseFrame = serde_json::from_value(value)
        .map_err(|_| LocalRunnerError::invalid("ACPX sidecar response frame is invalid"))?;
    if frame.protocol_version != GENERATED_ACPX_SIDECAR_PROTOCOL_VERSION {
        return Err(LocalRunnerError::invalid(
            "ACPX sidecar response protocol version mismatch",
        ));
    }
    if frame.id == 0 || frame.id > MAX_JSON_SAFE_INTEGER {
        return Err(LocalRunnerError::invalid(
            "ACPX sidecar response id is invalid",
        ));
    }
    if frame.ok {
        if error_is_present {
            return Err(LocalRunnerError::invalid(
                "successful ACPX sidecar response contains an error",
            ));
        }
    } else if result_is_present || !error_is_present || frame.error.is_none() {
        return Err(LocalRunnerError::invalid(
            "failed ACPX sidecar response has an invalid result/error shape",
        ));
    }
    if let Some(error) = frame.error.as_ref() {
        if error.code.is_empty()
            || error.code.chars().count() > 160
            || !error
                .code
                .chars()
                .all(|character| character.is_ascii_alphanumeric() || "._:-".contains(character))
            || error.message.chars().count() > 8_192
        {
            return Err(LocalRunnerError::invalid(
                "ACPX sidecar response error exceeds its contract bounds",
            ));
        }
    }
    Ok(ParsedFrame::Response(frame))
}

fn nullable_identifier(
    value: Value,
    field: &str,
    max_chars: usize,
) -> Result<Option<String>, LocalRunnerError> {
    if value.is_null() {
        return Ok(None);
    }
    let Some(value) = value.as_str() else {
        return Err(LocalRunnerError::invalid(format!(
            "ACPX sidecar {field} must be a string or null"
        )));
    };
    if !is_stable_id(value, max_chars) {
        return Err(LocalRunnerError::invalid(format!(
            "ACPX sidecar {field} is invalid"
        )));
    }
    Ok(Some(value.to_owned()))
}

fn redact_diagnostic(value: &str) -> String {
    if value.is_empty() {
        String::new()
    } else {
        "[REDACTED]".to_owned()
    }
}

fn stderr_diagnostic_categories(value: &str) -> BTreeSet<&'static str> {
    const CATEGORIES: &[(&str, &str)] = &[
        ("TypeError", "javascript_type_error"),
        ("ReferenceError", "javascript_reference_error"),
        ("SyntaxError", "javascript_syntax_error"),
        ("RangeError", "javascript_range_error"),
        ("AssertionError", "javascript_assertion_error"),
        ("UnhandledPromiseRejection", "unhandled_rejection"),
        ("ERR_UNHANDLED_REJECTION", "unhandled_rejection"),
        ("ERR_UNHANDLED_ERROR", "unhandled_event_error"),
        ("ERR_INVALID_ARG_TYPE", "invalid_argument_type"),
        ("ERR_INVALID_ARG_VALUE", "invalid_argument_value"),
        ("ERR_STREAM_WRITE_AFTER_END", "stream_write_after_end"),
        ("ERR_STREAM_DESTROYED", "stream_destroyed"),
        ("ERR_IPC_CHANNEL_CLOSED", "ipc_channel_closed"),
        ("ERR_SOCKET_CLOSED", "socket_closed"),
        ("ERR_MODULE_NOT_FOUND", "module_not_found"),
        ("MODULE_NOT_FOUND", "module_not_found"),
        ("EPIPE", "broken_pipe"),
        ("ECONNRESET", "connection_reset"),
        ("EADDRINUSE", "address_in_use"),
        ("ENOENT", "file_not_found"),
        ("EACCES", "permission_denied"),
        ("EPERM", "permission_denied"),
        (
            "ACPX_PERSISTED_SESSION_IDENTITY_MISMATCH",
            "persisted_session_identity_mismatch",
        ),
        ("SESSION_RESUME_REQUIRED", "session_resume_required"),
    ];
    let mut categories: BTreeSet<&'static str> = value
        .split(|character: char| !character.is_ascii_alphanumeric() && character != '_')
        .filter_map(|token| {
            CATEGORIES
                .iter()
                .find_map(|(known, category)| (token == *known).then_some(*category))
        })
        .collect();
    if value.contains("triggerUncaughtException") && value.contains("fromPromise") {
        categories.insert("unhandled_rejection");
    }
    if value.contains("ACPX provider spawned after ownership admission was sealed") {
        categories.insert("provider_spawn_after_ownership_seal");
    }
    categories
}

// A typed ensure rejection names its provider-failure category, so a limit at
// session start is distinguishable from other startup failures. Only the
// schema-validated enum crosses here, never the cause's text.
fn typed_provider_classification(error: &ResponseError) -> Option<&'static str> {
    let failure = validated_provider_failure(error.provider_failure.clone())?;
    Some(match failure.get("category")?.as_str()? {
        "rate_limit" => "provider_rate_limit",
        "quota_exhausted" => "provider_quota_exhausted",
        "authentication" => "provider_authentication",
        "permission" => "provider_permission",
        "model_unavailable" => "provider_model_unavailable",
        "invalid_request" => "provider_invalid_request",
        "overloaded" => "provider_overloaded",
        "timeout" => "provider_timeout",
        _ => return None,
    })
}

/// The sidecar refused to reload an Antigravity conversation in a new process:
/// its native admission receipt is missing or mismatched, or the managed
/// reload was refused. Retrying the same reload cannot succeed.
pub(crate) const ANTIGRAVITY_SAVED_STATE_INCOMPATIBLE: &str =
    "antigravity_saved_state_incompatible";

const SIDECAR_REJECTION_MESSAGE_CHARS: usize = 512;

/// The sidecar's own code and its (sidecar-redacted) message, for operators
/// reading the failed command. The rejection text itself stays closed; a
/// provider cause travels only in `providerFailure`, so its message is never
/// copied here. A sidecar message that differs from that cause is operator
/// detail (for example the models a provider offered) and is kept.
fn sidecar_rejection_detail(command: &str, error: &ResponseError) -> Value {
    let code = if !error.code.is_empty()
        && error.code.len() <= 96
        && error
            .code
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
    {
        error.code.as_str()
    } else {
        "invalid_code"
    };
    let mut detail = json!({ "command": command, "code": code });
    let cause_message =
        validated_provider_failure(error.provider_failure.clone()).and_then(|cause| {
            cause
                .get("message")
                .and_then(Value::as_str)
                .map(str::to_owned)
        });
    if cause_message.as_deref() != Some(error.message.as_str()) {
        let message: String = crate::durable::redact_sensitive_text_values(&error.message)
            .chars()
            .filter(|character| {
                !character.is_control()
                    && !matches!(character, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
            })
            .take(SIDECAR_REJECTION_MESSAGE_CHARS)
            .collect();
        let message = message.trim();
        if !message.is_empty() {
            detail["message"] = json!(message);
        }
    }
    detail
}

fn response_error_classification(error: &ResponseError) -> &'static str {
    match error.code.as_str() {
        "GROK_EFFORT_ACKNOWLEDGEMENT_MISSING" => return "grok_effort_acknowledgement_missing",
        "GROK_EFFORT_MISMATCH" => return "grok_effort_mismatch",
        "GROK_MODEL_MISMATCH" => return "grok_model_mismatch",
        "GROK_SESSION_MISMATCH" => return "grok_session_mismatch",
        "GROK_CONFIGURATION_CONFLICT" => return "grok_configuration_conflict",
        "GROK_CONFIGURATION_DRIFT" => return "grok_configuration_drift",
        "GROK_ADMISSION_PROTOCOL_VIOLATION" => return "grok_admission_protocol_violation",
        "ACPX_ADMISSION_BINDING" => return "admission_binding",
        "ACPX_ADMISSION_INSTALLATION" => return "admission_installation",
        "ACPX_ADMISSION_SANDBOX" => return "admission_sandbox",
        "ACPX_ADMISSION_CREDENTIAL" => return "admission_credential",
        "ACPX_ADMISSION_CONFIGURATION" => return "admission_configuration",
        "ACPX_ADMISSION_SKILLS" => return "admission_skills",
        "ACPX_ADMISSION_COMMAND" => return "admission_command",
        "ACPX_ADMISSION_TOOL_BRIDGE" => return "admission_tool_bridge",
        "ACPX_ADMISSION_RUNTIME" => return "admission_runtime",
        "ACPX_ADMISSION_IDENTITY" => return "admission_identity",
        "ACPX_ADMISSION_INSTRUCTIONS" => return "admission_instructions",
        "ACPX_RUNTIME_PACKAGE_MISSING" => return "runtime_package_missing",
        "ACP_MODEL_UNSUPPORTED" => return "requested_model_unsupported",
        "AGENT_STARTUP_FAILED" => return "agent_startup_failed",
        "AGENT_STARTUP_FAILED.UNVERIFIED_MODULE" => return "agent_startup_unverified_module",
        "AGENT_STARTUP_FAILED.MODULE_NOT_FOUND" => return "agent_startup_module_not_found",
        "AGENT_STARTUP_FAILED.PERMISSION_DENIED" => return "agent_startup_permission_denied",
        "AGENT_STARTUP_FAILED.FILE_NOT_FOUND" => return "agent_startup_file_not_found",
        "AGENT_STARTUP_FAILED.SYNTAX_ERROR" => return "agent_startup_syntax_error",
        "AGENT_STARTUP_FAILED.INVALID_ARGUMENT" => return "agent_startup_invalid_argument",
        "AGENT_STARTUP_FAILED.NO_STDERR" => return "agent_startup_no_stderr",
        "AGENT_STARTUP_FAILED.SIGNAL" => return "agent_startup_signal",
        "AGENT_STARTUP_FAILED.EXIT_NONZERO" => return "agent_startup_exit_nonzero",
        "AGENT_STARTUP_FAILED.OTHER" => return "agent_startup_other",
        "AGENT_DISCONNECTED" => return "agent_disconnected",
        "ACPX_TOOL_CALL_STALE" => return "provider_tool_call_retired",
        "ACPX_TURN_SETTLED" => return "active_turn_settled",
        "AUTH_REQUIRED" => return "authentication_required",
        "COPILOT_AUTH_REQUIRED" => return "authentication_required",
        "COPILOT_INSTALLATION_INVALID" => return "agent_installation_invalid",
        "COPILOT_POLICY_VIOLATION" => return "copilot_policy_violation",
        "COPILOT_DETACHED_WORK_UNSUPPORTED" => return "copilot_detached_work_unsupported",
        "COPILOT_ENTITLEMENT_DENIED" => return "provider_entitlement_denied",
        "COPILOT_MODEL_UNAVAILABLE" => return "requested_model_unsupported",
        "SESSION_RESUME_REQUIRED" => return "session_resume_required",
        "SESSION_MODE_REPLAY_FAILED" => return "session_mode_replay_failed",
        "SESSION_MODEL_REPLAY_FAILED" => return "session_model_replay_failed",
        "SESSION_CONFIG_OPTION_REPLAY_FAILED" => return "session_config_option_replay_failed",
        "CLAUDE_ACP_SESSION_CREATE_TIMEOUT" => return "claude_session_create_timeout",
        "ACPX_SESSION_HANDSHAKE_TIMEOUT" => return "session_handshake_timeout",
        "ACPX_SESSION_ENSURE_FAILED" => {
            return typed_provider_classification(error).unwrap_or("session_ensure_failed")
        }
        "ACPX_SESSION_ENSURE_TYPE_ERROR" => return "session_ensure_type_error",
        "ACPX_SESSION_ENSURE_NON_ERROR" => return "session_ensure_non_error",
        "ACP_SESSION_INIT_FAILED" => return "acp_session_init_failed",
        "NO_SESSION" => return "acpx_no_session",
        "TIMEOUT" => return "acpx_timeout",
        "PERMISSION_DENIED" => return "acpx_permission_denied",
        "PERMISSION_PROMPT_UNAVAILABLE" => return "acpx_permission_prompt_unavailable",
        "RUNTIME" => return "acpx_runtime_failure",
        "USAGE" => return "acpx_usage_failure",
        "ACPX_RUNTIME_ADMISSION_VERIFICATION_TIMEOUT" => {
            return "runtime_admission_verification_timeout"
        }
        "ACPX_SIDECAR_STATUS_READ_TIMEOUT" => return "session_status_read_timeout",
        "ACPX_PERSISTED_SESSION_MISSING" => return "persisted_session_missing",
        "ACPX_PERSISTED_SESSION_IDENTITY_MISMATCH" => return "persisted_session_identity_mismatch",
        "ACPX_MODEL_STATUS_UNAVAILABLE" => return "model_status_unavailable",
        "ACPX_MODEL_SELECTION_UNAVAILABLE" => return "model_selection_unavailable",
        "ACPX_EFFECTIVE_MODEL_MISMATCH" => return "effective_model_mismatch",
        "ANTIGRAVITY_SAVED_STATE_INCOMPATIBLE" => return ANTIGRAVITY_SAVED_STATE_INCOMPATIBLE,
        // A typed /swarm refusal: the request cannot run as sent, so it waits for the user.
        "ANTIGRAVITY_SWARM_UNAVAILABLE" => return "antigravity_swarm_unavailable",
        "ANTIGRAVITY_SWARM_SIGN_IN_REQUIRED" => return "antigravity_swarm_sign_in_required",
        "ANTIGRAVITY_SWARM_RECEIPT_MISMATCH" => return "antigravity_swarm_receipt_mismatch",
        "ANTIGRAVITY_SWARM_WORKSPACE_ESCAPE" => return "antigravity_swarm_workspace_escape",
        "ANTIGRAVITY_SWARM_HELPERS_TIMEOUT" => return "antigravity_swarm_helpers_timeout",
        "ACPX_CANDIDATE_ADMISSION_INVALID" => return "candidate_admission_invalid",
        // Runner and sidecar disagree on the request contract (a version skew or a missing field).
        "ACPX_SIDECAR_REQUEST_INVALID" => return "sidecar_request_invalid",
        _ => {}
    }
    match error.message.as_str() {
        "ACPX provider spawned after ownership admission was sealed" => {
            "provider_spawn_after_ownership_seal"
        }
        "ACPX recovery identity conflicts with the immutable session configuration" => {
            "recovery_configuration_mismatch"
        }
        "ACPX recovery identity does not match the persisted runtime record" => {
            "recovery_identity_mismatch"
        }
        "ACPX provider lifetime lease is unavailable" => "provider_lifetime_unavailable",
        "Managed Codex credential home already has an active lease" => "provider_lifetime_owned",
        "ACPX session handshake exceeded its admission deadline" => "session_handshake_timeout",
        "ACPX provider lifetime guardian exited before ownership transfer" => {
            "provider_guardian_exit"
        }
        "ACPX provider lifetime guardian ownership timed out" => "provider_guardian_timeout",
        "ACPX session handshake and runtime cleanup failed" => "session_handshake_cleanup_failed",
        "ACPX runtime initialization and cleanup failed" => "runtime_initialization_cleanup_failed",
        _ if error
            .message
            .starts_with("ACP agent exited before initialize completed") =>
        {
            "agent_startup_failed"
        }
        _ if error.message.starts_with("Failed to spawn agent command:") => "agent_spawn_failed",
        _ if error
            .message
            .starts_with("ACP agent disconnected during request") =>
        {
            "agent_disconnected"
        }
        _ if error.message.starts_with("Authentication required") => "authentication_required",
        _ => "unclassified",
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn credits_a_stop_and_leaves_the_sidecar_time_to_answer() {
        let start = Instant::now();
        let deadline = start + Duration::from_secs(30);
        let slice = Duration::from_secs(1);
        let mut credited = Duration::ZERO;
        // A slice that returned on time, or a little late on a loaded host.
        for elapsed in [Duration::from_millis(400), Duration::from_millis(2_900)] {
            assert_eq!(
                credit_stopped_time(deadline, slice, start + elapsed, elapsed, &mut credited),
                deadline
            );
        }
        assert_eq!(credited, Duration::ZERO);
        // A 61 s freeze inside a 1 s slice early in the wait: 60 s are credited.
        let ended = start + Duration::from_secs(61);
        assert_eq!(
            credit_stopped_time(
                deadline,
                slice,
                ended,
                Duration::from_secs(61),
                &mut credited
            ),
            deadline + Duration::from_secs(60)
        );
        // A freeze in the last 0.5 s slice still leaves the grace after thaw.
        let mut credited = Duration::ZERO;
        let last = start + Duration::from_millis(29_500);
        let half = Duration::from_millis(500);
        let ended = last + Duration::from_secs(60);
        assert_eq!(
            credit_stopped_time(
                deadline,
                half,
                ended,
                Duration::from_secs(60),
                &mut credited
            ),
            ended + POST_STOP_GRACE
        );
        // Total credit is capped.
        let mut credited = MAX_STOPPED_CREDIT;
        assert_eq!(
            credit_stopped_time(
                deadline,
                slice,
                ended,
                Duration::from_secs(61),
                &mut credited
            ),
            deadline
        );
    }

    #[test]
    #[cfg(unix)]
    fn a_timed_out_turn_start_never_establishes_a_resumable_rejection() {
        // Shutdown can orphan the `sleep` for a moment after its shell dies.
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        let _orphans = crate::process_lineage::host_orphans::may_orphan();
        let mut transport = AcpxSidecarTransport::start(&AcpxSidecarTransportConfig {
            command: "/bin/sh".into(),
            args: vec!["-c".to_owned(), "read request; sleep 10".to_owned()],
            verified_launch: None,
            request_timeout: Duration::from_millis(30),
            shutdown_grace: Duration::from_millis(20),
        })
        .unwrap();
        let failure = transport
            .request_turn_start(json!({"turnId":"turn-1"}))
            .unwrap_err();
        assert!(!failure.resume_required);
        assert!(failure.error.to_string().contains("timed out"));
        let reuse = transport
            .request_turn_start(json!({"turnId":"turn-2"}))
            .unwrap_err();
        assert!(!reuse.resume_required);
        assert!(reuse.error.to_string().contains("unavailable"));
        transport.shutdown().unwrap();
    }

    #[test]
    fn pi_credentials_require_a_bounded_binding_without_process_control_variables() {
        assert!(pi_credential_environment_keys(None).unwrap().is_empty());
        for name in [
            "NODE_OPTIONS",
            "PATH",
            "HOME",
            "LD_PRELOAD",
            "DYLD_INSERT_LIBRARIES",
            "PAPERCLIP_NATIVE_MCP_TOKEN",
            "INVALID-NAME",
        ] {
            let binding = json!({"schema":"paperclip.acpx_credential_binding.v1", "agent":"pi", "sessionId":"session-1", "names":[name]});
            assert!(pi_credential_environment_keys(Some(&binding.to_string())).is_err());
        }
        for binding in [
            json!({"schema":"other", "agent":"pi", "sessionId":"session-1", "names":[]}),
            json!({"schema":"paperclip.acpx_credential_binding.v1", "agent":"cursor", "sessionId":"session-1", "names":[]}),
            json!({"schema":"paperclip.acpx_credential_binding.v1", "agent":"pi", "sessionId":"session-1", "names":["MY_PI_KEY", "MY_PI_KEY"]}),
            json!({"schema":"paperclip.acpx_credential_binding.v1", "agent":"pi", "sessionId":"session-1", "names":[], "extra":true}),
        ] {
            assert!(pi_credential_environment_keys(Some(&binding.to_string())).is_err());
        }
        assert!(pi_credential_environment_keys(Some(&"x".repeat(4_097))).is_err());
    }

    #[test]
    fn pi_loader_and_shell_controls_match_the_controller_reservations() {
        let names: Vec<String> = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../test-fixtures/pi-acp/reserved-credential-names.json"
        )))
        .unwrap();
        for name in names {
            let binding = json!({"schema":"paperclip.acpx_credential_binding.v1", "agent":"pi", "sessionId":"session-1", "names":[name]});
            assert!(pi_credential_environment_keys(Some(&binding.to_string())).is_err());
        }
    }

    #[test]
    fn pi_custom_credential_names_follow_the_controller_contract() {
        let names = vec!["LD_API_KEY", "DYLD_API_KEY", "MY_PI_SERVICE_KEY"];
        let binding = json!({"schema":"paperclip.acpx_credential_binding.v1", "agent":"pi", "sessionId":"session-1", "names":names});
        assert_eq!(
            pi_credential_environment_keys(Some(&binding.to_string())).unwrap(),
            names
        );
    }

    #[test]
    fn only_pi_claude_and_antigravity_cold_open_get_the_longer_admission_budget() {
        let ordinary = Duration::from_secs(30);
        for agent in ["pi", "claude", "antigravity"] {
            assert_eq!(
                session_open_timeout(agent, ordinary),
                Duration::from_secs(60)
            );
        }
        for agent in ["codex", "grok", "cursor", "copilot"] {
            assert_eq!(session_open_timeout(agent, ordinary), ordinary);
        }
    }

    use super::*;

    #[test]
    fn parse_frame_does_not_echo_untrusted_deserialization_details() {
        let cases = [
            (
                json!({
                    "protocolVersion": GENERATED_ACPX_SIDECAR_PROTOCOL_VERSION,
                    "id": 1,
                    "ok": true,
                    "result": {},
                    "opaque_field_canary_Q7Z9": true,
                })
                .to_string(),
                "ACPX sidecar response frame is invalid",
            ),
            (
                json!({
                    "protocolVersion": GENERATED_ACPX_SIDECAR_PROTOCOL_VERSION,
                    "sequence": 1,
                    "eventType": "opaque_variant_canary_Q7Z9",
                    "runId": null,
                    "turnId": null,
                    "payload": {},
                })
                .to_string(),
                "ACPX sidecar event frame is invalid",
            ),
            (
                r#"{"opaque_json_canary_Q7Z9":"#.to_owned(),
                "ACPX sidecar emitted invalid JSON",
            ),
        ];

        for (input, expected) in cases {
            let message = match parse_frame(&input) {
                Ok(_) => panic!("untrusted frame must be rejected"),
                Err(error) => error.to_string(),
            };
            assert!(message.contains(expected), "unexpected error: {message}");
            assert!(!message.contains("Q7Z9"), "error leaked input: {message}");
        }
    }

    #[test]
    fn candidate_auth_diagnostics_use_only_closed_codes_and_never_provider_text() {
        for (code, expected) in [
            ("ACPX_RUNTIME_PACKAGE_MISSING", "runtime_package_missing"),
            ("ACPX_TOOL_CALL_STALE", "provider_tool_call_retired"),
            ("ACPX_TOOL_CALL_STALE_EXTRA", "unclassified"),
            ("ACPX_TURN_SETTLED", "active_turn_settled"),
            ("COPILOT_AUTH_REQUIRED", "authentication_required"),
            ("COPILOT_ENTITLEMENT_DENIED", "provider_entitlement_denied"),
            ("COPILOT_MODEL_UNAVAILABLE", "requested_model_unsupported"),
            ("COPILOT_AUTH_REQUIRED_EXTRA", "unclassified"),
            ("COPILOT_REQUEST_FAILED", "unclassified"),
            ("UNKNOWN_CANDIDATE_FAILURE", "unclassified"),
        ] {
            let error = ResponseError {
                code: code.to_owned(),
                message:
                    "private-token-canary COPILOT_AUTH_REQUIRED https://user:secret@example.invalid"
                        .to_owned(),
                retryable: false,
                provider_failure: None,
            };
            let classification = response_error_classification(&error);
            assert_eq!(classification, expected);
            assert!(!classification.contains("canary"));
            assert!(!classification.contains("secret"));
        }
    }

    #[test]
    fn session_ensure_names_only_a_typed_provider_category() {
        let ensure = |provider_failure: Option<Value>| ResponseError {
            code: "ACPX_SESSION_ENSURE_FAILED".to_owned(),
            message: "private-token-canary".to_owned(),
            retryable: false,
            provider_failure,
        };
        let cause = |category: &str| {
            json!({ "schema": "paperclip.provider-failure.v1", "provider": "anthropic", "phase": "startup",
                "category": category, "message": "private-token-canary", "retryability": "unknown" })
        };
        for (category, expected) in [
            ("quota_exhausted", "provider_quota_exhausted"),
            ("rate_limit", "provider_rate_limit"),
            ("authentication", "provider_authentication"),
            ("unknown", "session_ensure_failed"),
        ] {
            assert_eq!(
                response_error_classification(&ensure(Some(cause(category)))),
                expected
            );
        }
        assert_eq!(
            response_error_classification(&ensure(None)),
            "session_ensure_failed"
        );
        // A cause outside the schema cannot select a classification.
        let mut invented = cause("quota_exhausted");
        invented["category"] = json!("private-token-canary");
        assert_eq!(
            response_error_classification(&ensure(Some(invented))),
            "session_ensure_failed"
        );
        let mut extra = cause("quota_exhausted");
        extra["headers"] = json!({ "authorization": "private-token-canary" });
        assert_eq!(
            response_error_classification(&ensure(Some(extra))),
            "session_ensure_failed"
        );
        // Other closed codes keep their own classification.
        let mut admission = ensure(Some(cause("quota_exhausted")));
        admission.code = "ACPX_ADMISSION_CREDENTIAL".to_owned();
        assert_eq!(
            response_error_classification(&admission),
            "admission_credential"
        );
    }

    #[test]
    fn classifies_only_allowlisted_internal_sidecar_failures() {
        let error = |code: &str, message: &str| ResponseError {
            code: code.to_owned(),
            message: message.to_owned(),
            retryable: false,
            provider_failure: None,
        };
        for (code, expected) in [
            ("ACPX_ADMISSION_SANDBOX", "admission_sandbox"),
            ("ACPX_ADMISSION_CREDENTIAL", "admission_credential"),
            ("ACPX_ADMISSION_RUNTIME", "admission_runtime"),
            ("ACPX_ADMISSION_INSTRUCTIONS", "admission_instructions"),
            (
                "GROK_EFFORT_ACKNOWLEDGEMENT_MISSING",
                "grok_effort_acknowledgement_missing",
            ),
        ] {
            assert_eq!(
                response_error_classification(&error(code, "private-token-canary")),
                expected
            );
        }
        assert_eq!(
            response_error_classification(&error(
                "acpx_sidecar_command_failed",
                "ACPX session handshake exceeded its admission deadline",
            )),
            "session_handshake_timeout"
        );
        assert_eq!(
            response_error_classification(&error(
                "ACPX_SESSION_HANDSHAKE_TIMEOUT",
                "bounded provider admission failed",
            )),
            "session_handshake_timeout"
        );
        for (message, classification) in [
            (
                "ACPX recovery identity conflicts with the immutable session configuration",
                "recovery_configuration_mismatch",
            ),
            (
                "ACPX recovery identity does not match the persisted runtime record",
                "recovery_identity_mismatch",
            ),
            (
                "ACPX provider lifetime lease is unavailable",
                "provider_lifetime_unavailable",
            ),
        ] {
            assert_eq!(
                response_error_classification(&error("acpx_sidecar_command_failed", message)),
                classification
            );
            assert_eq!(
                response_error_classification(&error(
                    "acpx_sidecar_command_failed",
                    &format!("{message}: private-provider-detail")
                )),
                "unclassified"
            );
        }
        assert_eq!(
            response_error_classification(&error(
                "acpx_sidecar_command_failed",
                "Managed Codex credential home already has an active lease"
            )),
            "provider_lifetime_owned"
        );
        let admission_failures = [
            ("COPILOT_POLICY_VIOLATION", "copilot_policy_violation"),
            (
                "COPILOT_DETACHED_WORK_UNSUPPORTED",
                "copilot_detached_work_unsupported",
            ),
            (
                "ACPX_RUNTIME_ADMISSION_VERIFICATION_TIMEOUT",
                "runtime_admission_verification_timeout",
            ),
            ("ACPX_SESSION_ENSURE_FAILED", "session_ensure_failed"),
            (
                "ACPX_SESSION_ENSURE_TYPE_ERROR",
                "session_ensure_type_error",
            ),
            ("ACPX_SESSION_ENSURE_NON_ERROR", "session_ensure_non_error"),
            ("ACP_SESSION_INIT_FAILED", "acp_session_init_failed"),
            ("NO_SESSION", "acpx_no_session"),
            ("TIMEOUT", "acpx_timeout"),
            ("PERMISSION_DENIED", "acpx_permission_denied"),
            (
                "PERMISSION_PROMPT_UNAVAILABLE",
                "acpx_permission_prompt_unavailable",
            ),
            ("RUNTIME", "acpx_runtime_failure"),
            ("USAGE", "acpx_usage_failure"),
            (
                "ACPX_SIDECAR_STATUS_READ_TIMEOUT",
                "session_status_read_timeout",
            ),
            (
                "ACPX_PERSISTED_SESSION_MISSING",
                "persisted_session_missing",
            ),
            (
                "ACPX_PERSISTED_SESSION_IDENTITY_MISMATCH",
                "persisted_session_identity_mismatch",
            ),
            ("ACPX_MODEL_STATUS_UNAVAILABLE", "model_status_unavailable"),
            (
                "ACPX_MODEL_SELECTION_UNAVAILABLE",
                "model_selection_unavailable",
            ),
            ("ACPX_EFFECTIVE_MODEL_MISMATCH", "effective_model_mismatch"),
        ];
        for (code, classification) in admission_failures {
            assert_eq!(
                response_error_classification(&error(code, "violet-circuit-4821")),
                classification,
            );
        }
        assert_eq!(
            response_error_classification(&error("ACP_MODEL_UNSUPPORTED", "violet-circuit-4821",)),
            "requested_model_unsupported"
        );
        assert_eq!(
            response_error_classification(&error(
                "acpx_sidecar_command_failed",
                "ACP agent exited before initialize completed (exit=1, signal=null): violet-circuit-4821",
            )),
            "agent_startup_failed"
        );
        assert_eq!(
            response_error_classification(&error("VIOLET_CIRCUIT", "violet-circuit-4821")),
            "unclassified"
        );
    }

    #[test]
    fn antigravity_provider_pack_path_validator_accepts_only_normalized_absolute_paths() {
        for valid in [
            "/opt/paperclip-runner/provider-pack",
            " /opt/paperclip-runner/provider-pack/ ",
            "/",
        ] {
            assert_eq!(
                validate_antigravity_provider_pack_path(OsStr::new(valid)).unwrap(),
                true
            );
        }
        for empty in ["", "   "] {
            assert_eq!(
                validate_antigravity_provider_pack_path(OsStr::new(empty)).unwrap(),
                false
            );
        }
        for invalid in [
            "provider-pack",
            "./provider-pack",
            "/opt/paperclip-runner/../etc",
            "/opt/paperclip-runner/./pack",
            "/opt//paperclip-runner/pack",
            "/opt/pack\0evil",
        ] {
            assert!(
                validate_antigravity_provider_pack_path(OsStr::new(invalid)).is_err(),
                "expected rejection for {invalid:?}"
            );
        }
    }

    #[test]
    #[cfg(unix)]
    fn start_for_agent_propagates_validated_provider_pack_path_only_to_antigravity() {
        use std::sync::Mutex;

        static ENV_LOCK: Mutex<()> = Mutex::new(());
        struct EnvGuard {
            previous: Option<std::ffi::OsString>,
        }
        impl Drop for EnvGuard {
            fn drop(&mut self) {
                match &self.previous {
                    Some(value) => {
                        std::env::set_var("PAPERCLIP_RUNNER_REMOTE_PROVIDER_PACK_PATH", value);
                    }
                    None => std::env::remove_var("PAPERCLIP_RUNNER_REMOTE_PROVIDER_PACK_PATH"),
                }
            }
        }

        let _lock = ENV_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
        let _guard = EnvGuard {
            previous: std::env::var_os("PAPERCLIP_RUNNER_REMOTE_PROVIDER_PACK_PATH"),
        };
        let version = serde_json::to_string(&GENERATED_ACPX_SIDECAR_PROTOCOL_VERSION).unwrap();
        let script = format!(
            r#"read req; printf '{{"protocolVersion":{version},"id":1,"ok":true,"result":{{"pack":"%s"}}}}\n' "$PAPERCLIP_RUNNER_REMOTE_PROVIDER_PACK_PATH""#,
        );
        let config = AcpxSidecarTransportConfig {
            command: "/bin/sh".into(),
            args: vec!["-c".to_owned(), script],
            verified_launch: None,
            request_timeout: Duration::from_secs(5),
            shutdown_grace: Duration::from_millis(100),
        };

        std::env::set_var(
            "PAPERCLIP_RUNNER_REMOTE_PROVIDER_PACK_PATH",
            "/opt/paperclip-runner/provider-pack",
        );
        let mut agy = AcpxSidecarTransport::start_for_agent(&config, "antigravity").unwrap();
        let agy_reply = agy
            .request(GeneratedAcpxSidecarCommand::Initialize, json!({}))
            .unwrap();
        assert_eq!(agy_reply["pack"], "/opt/paperclip-runner/provider-pack");
        agy.shutdown().unwrap();

        let mut codex = AcpxSidecarTransport::start_for_agent(&config, "codex").unwrap();
        let codex_reply = codex
            .request(GeneratedAcpxSidecarCommand::Initialize, json!({}))
            .unwrap();
        assert_eq!(codex_reply["pack"], "");
        codex.shutdown().unwrap();

        std::env::set_var(
            "PAPERCLIP_RUNNER_REMOTE_PROVIDER_PACK_PATH",
            "/opt/paperclip-runner/../etc",
        );
        let rejected = AcpxSidecarTransport::start_for_agent(&config, "antigravity");
        assert!(rejected.is_err());
    }
}

#[cfg(all(test, unix))]
#[path = "tests/acpx_park_observation.rs"]
mod park_observation_tests;
