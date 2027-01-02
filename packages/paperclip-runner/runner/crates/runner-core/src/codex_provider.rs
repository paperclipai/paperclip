use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

#[cfg(test)]
use crate::durable::QualifiedLaunchArtifact;
use crate::durable::{redact_text, CursorCloudLaunchProfile, OpenCodeLaunchProfile};
use crate::local_runner::LocalRunnerError;
use crate::process_supervisor::{
    is_node_interpreter, BoundedLogBuffer, ProcessExitFact, ProcessOutput, SupervisedProcess,
    VerifiedProcessArgument, VerifiedProcessLaunch,
};
use crate::provider_bridge::{AuthorizedTool, DurableReplayFilter, PendingToolCall, ToolResult};
use crate::provider_events::normalized_codex_terminal_event_type;
use crate::qualified_launch::verify_launch_artifact;
use crate::question_response::validate_question_response;

pub(crate) const MAX_CODEX_LAUNCH_ARG_BYTES: usize = 65_536;

pub(crate) fn validate_codex_launch_arg_bytes(args: &[String]) -> Result<(), LocalRunnerError> {
    if args.iter().any(|argument| {
        argument.len() > MAX_CODEX_LAUNCH_ARG_BYTES
            || argument.chars().any(|character| character == '\0')
    }) {
        return Err(LocalRunnerError::invalid(
            "Codex arguments exceed the bounded launch contract",
        ));
    }
    Ok(())
}

pub(crate) fn merge_codex_filesystem_grants(
    args: &mut [String],
    profile: &str,
    grants: &[(&str, &str)],
) -> bool {
    let prefix = format!("permissions.{profile}.filesystem=");
    let Some(index) = args.iter().rposition(|arg| arg.starts_with(&prefix)) else {
        return false;
    };
    let value = &args[index][prefix.len()..];
    let Ok(mut config) = format!("filesystem={value}").parse::<toml_edit::DocumentMut>() else {
        return false;
    };
    let Some(filesystem) = config["filesystem"].as_inline_table_mut() else {
        return false;
    };
    for &(path, mode) in grants {
        let mut toml_value: toml_edit::Value = mode.into();
        toml_value.decor_mut().set_prefix("");
        toml_value.decor_mut().set_suffix("");
        filesystem.insert(path, toml_value);
    }
    // Keep the serialized inline table compact (`"k"="v"`) so merging post-prepare
    // grants never inflates a large skill-list arg with unnecessary whitespace.
    // Note: in `toml_edit`, `clear()` resets decor to `None` (default spaces),
    // whereas setting explicit empty strings suppresses spaces around `=` and `,`.
    filesystem.decor_mut().set_prefix("");
    filesystem.decor_mut().set_suffix("");
    filesystem.set_preamble("");
    for (mut key, value) in filesystem.iter_mut() {
        key.leaf_decor_mut().set_prefix("");
        key.leaf_decor_mut().set_suffix("");
        key.dotted_decor_mut().set_prefix("");
        key.dotted_decor_mut().set_suffix("");
        value.decor_mut().set_prefix("");
        value.decor_mut().set_suffix("");
    }
    args[index] = format!("{prefix}{filesystem}");
    true
}

#[cfg(unix)]
pub(crate) fn merge_runtime_notification_codex_args(
    args: &mut Vec<String>,
    profile: &str,
    paths: &[PathBuf; 4],
) {
    let include_only_prefix = "shell_environment_policy.include_only=";
    if let Some(index) = args
        .iter()
        .rposition(|arg| arg.starts_with(include_only_prefix))
    {
        let raw = &args[index][include_only_prefix.len()..];
        let Ok(mut keys) = serde_json::from_str::<Vec<String>>(raw) else {
            return;
        };
        for key in [
            crate::runtime_notifications::CONTEXT_ENV,
            crate::runtime_notifications::HELPER_ENV,
        ] {
            if !keys.iter().any(|existing| existing == key) {
                keys.push(key.into());
            }
        }
        args[index] = format!(
            "{include_only_prefix}{}",
            serde_json::to_string(&keys).unwrap()
        );
        let inherit_prefix = "shell_environment_policy.inherit=";
        if let Some(inherit_index) = args.iter().rposition(|arg| arg.starts_with(inherit_prefix)) {
            args[inherit_index] = "shell_environment_policy.inherit=\"all\"".into();
        } else {
            let position = args
                .iter()
                .position(|arg| arg == "app-server")
                .unwrap_or(args.len());
            args.splice(
                position..position,
                [
                    "-c".into(),
                    "shell_environment_policy.inherit=\"all\"".into(),
                ],
            );
        }
    }
    let Some(channel_directory) = paths[3].parent().filter(|path| path.parent().is_some()) else {
        return;
    };
    let channel = channel_directory.to_string_lossy();
    let path0 = paths[0].to_string_lossy();
    let path1 = paths[1].to_string_lossy();
    let path2 = paths[2].to_string_lossy();
    let grants = [
        (channel.as_ref(), "write"),
        (path0.as_ref(), "read"),
        (path1.as_ref(), "read"),
        (path2.as_ref(), "read"),
    ];
    for profile in BTreeSet::from([profile, "paperclip-runner-workspace-read-only"]) {
        merge_codex_filesystem_grants(args, profile, &grants);
    }
}

pub const CODEX_APP_SERVER_MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;
const QUALIFIED_OPENCODE_VERSION: &str = "1.18.34";
const CURSOR_CLOUD_PROXY_VERSION: &str = "cursor-cloud-v1";
const DEFAULT_PROVIDER_TRACE_MAX_BYTES: usize = 64 * 1024 * 1024;
const MAX_BUFFERED_MESSAGES: usize = 1_024;
const MAX_BUFFERED_MESSAGE_BYTES: usize = 16 * 1024 * 1024;
const WARM_ATTACHMENT_TAIL_DRAIN_LIMIT: usize = 256;
const WARM_ATTACHMENT_QUIET_WINDOW: Duration = Duration::from_millis(10);
const WARM_ATTACHMENT_DRAIN_DEADLINE: Duration = Duration::from_millis(100);
const OPENCODE_PROVIDER_ENVIRONMENT_KEYS: &[&str] = &[
    "PAPERCLIP_OBSERVABILITY_OPENCODE",
    "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
    "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
    "OTEL_RESOURCE_ATTRIBUTES",
    "OTEL_LOG_USER_PROMPTS",
    "OTEL_LOG_ASSISTANT_RESPONSES",
    "OTEL_LOG_TOOL_DETAILS",
    "OTEL_LOG_TOOL_CONTENT",
    "PAPERCLIP_AI_PROVIDER_KEY",
    "PAPERCLIP_AI_PROVIDER_URL",
    "PAPERCLIP_AI_PROVIDER_CONTEXT_WINDOW",
    "PAPERCLIP_AI_PROVIDER_OUTPUT_LIMIT",
    "PAPERCLIP_AI_PROXY_BASE_URL",
    "PAPERCLIP_AI_PROXY_TOKEN",
    "PAPERCLIP_OPENROUTER_PROXY_URL",
    "PAPERCLIP_OPENROUTER_PROXY_TOKEN",
    "PAPERCLIP_RUNNER_OPENROUTER_IGNORED_HOSTS",
    "PAPERCLIP_AGENT_KEY_ID",
    "PAPERCLIP_AGENT_PUBLIC_KEY",
    "PAPERCLIP_AGENT_PRIVATE_KEY",
    "OPENROUTER_API_KEY",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_GENERATIVE_AI_API_KEY",
    "XAI_API_KEY",
    "GROQ_API_KEY",
    "OPENCODE_API_KEY",
    "PAPERCLIP_OPENCODE_PERMISSION_MODE",
    "PAPERCLIP_OPENCODE_RUNTIME_DIR",
    "PAPERCLIP_RUNNER_HARNESS_STATE_DIR",
    "PAPERCLIP_OPENCODE_PERFORMANCE_DIAGNOSTICS",
    "PAPERCLIP_RUNNER_INSTANCE_ID",
    "PAPERCLIP_RUN_ID",
    "PAPERCLIP_NORMALIZED_SESSION_ID",
    "PAPERCLIP_NATIVE_RUNTIME_CONTEXT_PATH",
];
const CURSOR_CLOUD_PROVIDER_ENVIRONMENT_KEYS: &[&str] = &[
    "CURSOR_API_KEY",
    "PAPERCLIP_CURSOR_CLOUD_CONFIG_PATH",
    "PAPERCLIP_CURSOR_CLOUD_ARTIFACT_ROOT",
    "PAPERCLIP_CURSOR_CLOUD_RELAY_SOCKET_PATH",
    "PAPERCLIP_CURSOR_CLOUD_RELAY_TOKEN",
    "PAPERCLIP_CURSOR_CLOUD_RELAY_URL",
    "PAPERCLIP_CURSOR_CLOUD_RELAY_EXPIRES_AT",
    "PAPERCLIP_RUNNER_INSTANCE_ID",
    "PAPERCLIP_RUN_ID",
    "PAPERCLIP_NORMALIZED_SESSION_ID",
    "PAPERCLIP_NATIVE_RUNTIME_CONTEXT_PATH",
];
const TRUSTED_OPENCODE_EXECUTABLE_ARG: &str = "--paperclip-trusted-opencode-executable";
const MAX_PROVIDER_STDERR_LINES: usize = 32;
const MAX_PROVIDER_STDERR_BYTES: usize = 8 * 1024;
const MAX_INSTRUCTIONS_BYTES: usize = 1024 * 1024;
const MAX_PENDING_TOOL_REQUESTS: usize = 4_096;
const MAX_DEFERRED_TOOL_REQUESTS: usize = 8;
const MAX_PENDING_TOOL_REQUEST_BYTES: usize = 16 * 1024 * 1024;
const MAX_COMPLETED_TOOL_CALL_IDS: usize = 4_096;
const MAX_PENDING_RUNTIME_REQUESTS: usize = 128;
const MAX_PENDING_RUNTIME_REQUEST_BYTES: usize = 4 * 1024 * 1024;
const OPENCODE_RUNTIME_REQUEST_METHOD: &str = "paperclip/runtimeRequest";
pub(crate) const MAX_SETTLED_PROVIDER_TURN_IDS: usize = 4_096;
pub(crate) const MAX_DESCENDANT_THREAD_IDS: usize = 4_096;

fn remember_descendant_thread(ids: &mut BTreeSet<String>, id: &str) -> Result<bool, &'static str> {
    if ids.contains(id) {
        return Ok(false);
    }
    if ids.len() >= MAX_DESCENDANT_THREAD_IDS {
        return Err("provider_descendant_capacity_exhausted");
    }
    Ok(ids.insert(id.to_owned()))
}
// Call only after validating the outer notification against the active root turn.
fn remember_spawned_descendants(
    ids: &mut BTreeSet<String>,
    root: &str,
    method: &str,
    params: &Value,
) -> Result<(), &'static str> {
    let item = &params["item"];
    if matches!(method, "item/started" | "item/updated" | "item/completed")
        && item["type"] == "subAgentActivity"
    {
        if params["threadId"] != root {
            return Err("invalid_spawn_lineage");
        }
        let agent_thread_id = item["agentThreadId"]
            .as_str()
            .ok_or("invalid_spawn_lineage")?;
        if agent_thread_id.is_empty() || agent_thread_id.len() > 240 || agent_thread_id == root {
            return Err("invalid_spawn_lineage");
        }
        if item.get("displayOnly").and_then(Value::as_bool) == Some(true) {
            return Ok(());
        }
        remember_descendant_thread(ids, agent_thread_id)?;
        return Ok(());
    }
    if method != "item/completed"
        || item["type"] != "collabAgentToolCall"
        || item["tool"] != "spawnAgent"
        || item["status"] != "completed"
    {
        return Ok(());
    }
    if params["threadId"] != root || item["senderThreadId"] != root {
        return Err("invalid_spawn_lineage");
    }
    let receivers = item["receiverThreadIds"]
        .as_array()
        .ok_or("invalid_spawn_lineage")?;
    if receivers.iter().any(|id| {
        id.as_str()
            .is_none_or(|id| id.is_empty() || id.len() > 240 || id == root)
    }) {
        return Err("invalid_spawn_lineage");
    }
    for id in receivers {
        remember_descendant_thread(ids, id.as_str().expect("validated receiver"))?;
    }
    Ok(())
}

type QuestionOptionLabels = BTreeMap<String, BTreeMap<String, String>>;
type QuestionSetMapping = (String, Value, QuestionOptionLabels);

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ProviderStartupStage {
    Spawn,
    SpawnReceipt,
    Initialize,
    ThreadOpen,
    ThreadRead,
    Admission,
}

pub(crate) enum ProviderStartupObservation {
    /// Launch checks passed and the process spawn is about to begin. Until
    /// this is durable, a startup intent provably owns no process.
    SpawnStarting,
    Spawned {
        process_id: u32,
        process_group_id: u32,
    },
    Failed {
        stage: ProviderStartupStage,
        child_exit: Option<ProcessExitFact>,
        /// The provider gave no reply within the request deadline: a stalled
        /// or frozen host, not a provider that rejected the request or exited.
        no_reply: bool,
    },
}

#[derive(Clone, PartialEq)]
struct ProviderCompletionContract {
    revision: String,
    criterion_ids: Vec<String>,
}

/// Whether a warm run attachment may keep the live provider process.
///
/// The completion contract is run-scoped and changes with each follow-up.
/// Codex app-server never receives it (runnerd validates the claim), and the
/// OpenCode proxy receives the current contract with each turn/start, so a
/// replaced contract needs no cold resume for them. Other providers, a changed
/// tool set, and adding or removing a contract keep the cold-resume boundary.
fn warm_attachment_keeps_provider(
    provider: &str,
    tools_unchanged: bool,
    current: Option<&ProviderCompletionContract>,
    next: Option<&ProviderCompletionContract>,
) -> bool {
    if provider == "cursor_cloud" || !tools_unchanged {
        return false;
    }
    current == next
        || (current.is_some() && next.is_some() && matches!(provider, "codex" | "opencode"))
}

/// Run-scoped identity a retained OpenCode proxy needs on each turn/start: its
/// launch parameters belong to the first run it served.
fn opencode_turn_identity_params(
    run_id: Option<&str>,
    contract: Option<&ProviderCompletionContract>,
) -> Vec<(&'static str, Value)> {
    let mut params = Vec::new();
    if let Some(run_id) = run_id {
        params.push(("paperclipRunId", json!(run_id)));
    }
    if let Some(contract) = contract {
        params.push((
            "paperclipCompletionContract",
            json!({"revision": contract.revision, "criterionIds": contract.criterion_ids}),
        ));
    }
    params
}

fn base64_encode(input: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut encoded = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let first = chunk[0];
        let second = chunk.get(1).copied().unwrap_or(0);
        let third = chunk.get(2).copied().unwrap_or(0);
        encoded.push(ALPHABET[(first >> 2) as usize] as char);
        encoded.push(ALPHABET[(((first & 0x03) << 4) | (second >> 4)) as usize] as char);
        encoded.push(if chunk.len() > 1 {
            ALPHABET[(((second & 0x0f) << 2) | (third >> 6)) as usize] as char
        } else {
            '='
        });
        encoded.push(if chunk.len() > 2 {
            ALPHABET[(third & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    encoded
}

struct ProviderTraceSink {
    sender: Option<mpsc::SyncSender<String>>,
    writer: Option<thread::JoinHandle<()>>,
    writer_error: Arc<Mutex<Option<String>>>,
    next_frame_id: u64,
    next_debug_sequence: u64,
    captured_bytes: usize,
    max_bytes: usize,
    truncated: bool,
    incomplete_reason: Option<String>,
}

impl ProviderTraceSink {
    fn from_environment() -> Option<Self> {
        let trace_path = std::env::var_os("PAPERCLIP_PROVIDER_TRACE_PATH")?;
        let max_bytes = std::env::var("PAPERCLIP_PROVIDER_TRACE_MAX_BYTES")
            .ok()
            .and_then(|value| value.parse::<usize>().ok())
            .filter(|value| *value > 0)
            .unwrap_or(DEFAULT_PROVIDER_TRACE_MAX_BYTES);
        Some(Self::at_path(trace_path.into(), max_bytes))
    }

    fn at_path(trace_path: PathBuf, max_bytes: usize) -> Self {
        // Trace delivery is deliberately bounded and lossy. A full spool or a
        // failed debug writer can mark evidence incomplete, but can never
        // backpressure provider execution or the durable PRP channel.
        let (sender, receiver) = mpsc::sync_channel::<String>(1_024);
        let writer_error = Arc::new(Mutex::new(None));
        let thread_error = Arc::clone(&writer_error);
        let writer = thread::spawn(move || {
            let result = (|| -> std::io::Result<()> {
                let mut file = OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&trace_path)?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let mut permissions = file.metadata()?.permissions();
                    permissions.set_mode(0o600);
                    fs::set_permissions(&trace_path, permissions)?;
                }
                for line in receiver {
                    file.write_all(line.as_bytes())?;
                    file.write_all(b"\n")?;
                }
                file.flush()
            })();
            if let Err(error) = result {
                if let Ok(mut slot) = thread_error.lock() {
                    *slot = Some(format!("trace_sidecar_write_failed:{error}"));
                }
            }
        });
        Self {
            sender: Some(sender),
            writer: Some(writer),
            writer_error,
            next_frame_id: 1,
            next_debug_sequence: 1,
            captured_bytes: 0,
            max_bytes,
            truncated: false,
            incomplete_reason: None,
        }
    }

    fn send_record(&mut self, mut value: Value) {
        let Some(sender) = self.sender.as_ref().cloned() else {
            return;
        };
        if let Some(object) = value.as_object_mut() {
            object.insert("debugChannel".to_owned(), json!("rust_native"));
            object.insert("debugSequence".to_owned(), json!(self.next_debug_sequence));
            self.next_debug_sequence += 1;
        }
        match sender.try_send(value.to_string()) {
            Ok(()) => {}
            Err(mpsc::TrySendError::Full(_)) => {
                self.incomplete_reason = Some("trace_sidecar_spool_full".to_owned());
            }
            Err(mpsc::TrySendError::Disconnected(_)) => {
                self.incomplete_reason = Some("trace_sidecar_channel_closed".to_owned());
                self.sender = None;
            }
        }
    }

    fn frame(&mut self, direction: &str, raw: &[u8]) -> Option<u64> {
        // Raw protocol frames can contain arbitrary private-key fragments.
        // Preserve trace metadata without retaining raw content for identity runs.
        let redacted =
            if std::env::var("PAPERCLIP_AGENT_PRIVATE_KEY").is_ok_and(|key| !key.is_empty()) {
                "[REDACTED: agent identity runtime]".to_owned()
            } else {
                String::from_utf8_lossy(raw).into_owned()
            };
        let raw = redacted.as_bytes();
        if self.captured_bytes.saturating_add(raw.len()) > self.max_bytes {
            self.truncated = true;
            return None;
        }
        let frame_id = self.next_frame_id;
        self.next_frame_id += 1;
        self.captured_bytes += raw.len();
        let timestamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
            .to_string();
        self.send_record(json!({
            "kind": "frame",
            "schema": "paperclip.provider_trace_frame.v1",
            "frameId": frame_id,
            "timestamp": timestamp,
            "direction": direction,
            "transport": "stdio_jsonl",
            "provider": "codex",
            "byteLength": raw.len(),
            "digest": format!("sha256:{:x}", Sha256::digest(raw)),
            "rawBase64": base64_encode(raw),
        }));
        Some(frame_id)
    }

    fn interpretation(
        &mut self,
        frame_id: u64,
        stage: &str,
        rule_id: &str,
        disposition: &str,
        emitted_event_ids: Vec<String>,
        reason: &str,
    ) {
        self.send_record(json!({
            "kind": "interpretation",
            "schema": "paperclip.provider_trace_interpretation.v1",
            "frameId": frame_id,
            "stage": stage,
            "ruleId": rule_id,
            "disposition": disposition,
            "emittedEventIds": emitted_event_ids,
            "droppedFields": [],
            "fieldMappings": [],
            "reason": reason,
        }));
    }

    fn finish(&mut self) {
        if self.sender.is_none() && self.writer.is_none() {
            return;
        }
        let writer_reason = self
            .writer_error
            .lock()
            .ok()
            .and_then(|value| value.clone());
        let reason = self.incomplete_reason.clone().or(writer_reason);
        let status = if reason.is_some() {
            "incomplete"
        } else if self.truncated {
            "truncated"
        } else {
            "complete"
        };
        let acknowledged_debug_sequence = self.next_debug_sequence.saturating_sub(1);
        self.send_record(json!({
            "kind": "trace_status",
            "status": status,
            "acknowledgedDebugSequence": acknowledged_debug_sequence,
            "reason": reason.or_else(|| self.truncated.then(|| "provider_trace_max_bytes_exceeded".to_owned())),
        }));
        self.sender.take();
        if let Some(writer) = self.writer.take() {
            let _ = writer.join();
        }
    }
}

impl Drop for ProviderTraceSink {
    fn drop(&mut self) {
        self.finish();
    }
}

fn default_approval_policy() -> String {
    "never".to_owned()
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CodexProviderConfig {
    pub provider: String,
    pub driver: String,
    pub provider_version: String,
    pub command: PathBuf,
    #[serde(default)]
    pub args: Vec<String>,
    pub cwd: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub provider_session_id: Option<String>,
    #[serde(default)]
    pub instructions: String,
    #[serde(default = "default_approval_policy")]
    pub approval_policy: String,
    #[serde(default)]
    pub externally_sandboxed: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub read_only: bool,
    // Older persisted configurations deliberately retain the provider default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_skill_instructions: Option<bool>,
    // Older sessions retain their standalone task envelope.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_mode: Option<String>,
}

/// Codex's native plan collaboration mode for a read-only Codex run. The
/// preset keeps Codex's built-in plan-mode instructions (`developer_instructions`
/// null) and the run's own model and effort.
fn codex_plan_collaboration_mode(
    config: &CodexProviderConfig,
    observed_model: Option<&str>,
    effort: Option<&Value>,
) -> Result<Option<Value>, LocalRunnerError> {
    if config.provider != "codex" || !config.read_only {
        return Ok(None);
    }
    // A model-less launch uses the model Codex reported for the thread. A
    // planning run must never silently fall back to default mode.
    let model = config
        .model
        .as_deref()
        .or(observed_model)
        .map(str::trim)
        .filter(|model| !model.is_empty())
        .ok_or_else(|| {
            LocalRunnerError::invalid(
                "planning_mode_unsupported: Codex reported no model for native plan collaboration mode",
            )
        })?;
    Ok(Some(json!({
        "mode": "plan",
        "settings": {
            "model": model,
            "reasoning_effort": effort.cloned().unwrap_or(Value::Null),
            "developer_instructions": Value::Null,
        },
    })))
}

/// Explicit per-turn skill selection. The controller resolves assigned skill
/// names to paths on the provider filesystem before submitting the command.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct CodexSkillInput {
    #[serde(rename = "type")]
    pub input_type: String,
    pub name: String,
    pub path: String,
}

/// Optional inputs for one turn; omitted fields preserve provider defaults.
#[derive(Clone, Copy, Debug, Default)]
pub struct CodexTurnOptions<'a> {
    pub skills: &'a [CodexSkillInput],
    pub reasoning_mode: Option<&'a str>,
}

impl CodexSkillInput {
    pub fn validate(&self) -> Result<(), LocalRunnerError> {
        if self.input_type != "skill"
            || self.name.is_empty()
            || self.name.len() > 256
            || !self
                .name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            || self.path.contains('\0')
            || self.path.len() > 4096
            || !std::path::Path::new(&self.path).is_absolute()
        {
            return Err(LocalRunnerError::invalid(
                "invalid explicit Codex skill input",
            ));
        }
        Ok(())
    }
}

impl CodexProviderConfig {
    fn skill_instructions_config(&self) -> Option<Value> {
        (self.provider == "codex")
            .then_some(self.include_skill_instructions)
            .flatten()
            .map(|include| json!({"skills.include_instructions": include}))
    }

    pub fn validate(&self) -> Result<(), LocalRunnerError> {
        if !matches!(
            self.conversation_mode.as_deref(),
            None | Some("task" | "prepared")
        ) {
            return Err(LocalRunnerError::invalid(
                "unsupported provider context mode",
            ));
        }
        if !matches!(
            (self.provider.as_str(), self.driver.as_str()),
            ("codex", "codex_app_server")
                | ("opencode", "opencode_server")
                | ("cursor_cloud", "cursor_cloud_api")
        ) {
            return Err(LocalRunnerError::invalid(
                "runner facade provider/driver pair must be codex/codex_app_server, opencode/opencode_server, or cursor_cloud/cursor_cloud_api",
            ));
        }
        if self.provider_version.trim().is_empty() || self.provider_version.len() > 120 {
            return Err(LocalRunnerError::invalid(
                "Codex providerVersion is empty or oversized",
            ));
        }
        if self.provider == "opencode" && self.provider_version != QUALIFIED_OPENCODE_VERSION {
            return Err(LocalRunnerError::invalid(format!(
                "OpenCode providerVersion must equal the qualified {QUALIFIED_OPENCODE_VERSION} release",
            )));
        }
        if self.provider == "cursor_cloud"
            && (self.provider_version != CURSOR_CLOUD_PROXY_VERSION
                || self.model.as_ref().is_none_or(|model| {
                    model.trim().is_empty() || model.chars().any(char::is_control)
                })
                || self.approval_policy != "never"
                || self.read_only)
        {
            return Err(LocalRunnerError::invalid(
                "Cursor Cloud requires cursor-cloud-v1, an exact model, provider-managed permissions, and no local read-only claim",
            ));
        }
        if self.externally_sandboxed && self.provider != "codex" {
            return Err(LocalRunnerError::invalid(
                "external sandbox delegation is only supported by the Codex provider",
            ));
        }
        if self.command.as_os_str().is_empty() {
            return Err(LocalRunnerError::invalid("Codex command is required"));
        }
        let cwd = Path::new(&self.cwd);
        if !cwd.is_absolute() || !cwd.is_dir() {
            return Err(LocalRunnerError::invalid(
                "Codex cwd must be an existing absolute directory",
            ));
        }
        if self.args.len() > 64 {
            return Err(LocalRunnerError::invalid(
                "Codex arguments exceed the bounded launch contract",
            ));
        }
        validate_codex_launch_arg_bytes(&self.args)?;
        if self
            .model
            .as_ref()
            .is_some_and(|model| model.is_empty() || model.len() > 240)
        {
            return Err(LocalRunnerError::invalid("Codex model is invalid"));
        }
        if self.provider == "opencode"
            && self
                .model
                .as_ref()
                .is_none_or(|model| !model.contains('/') || model.chars().any(char::is_control))
        {
            return Err(LocalRunnerError::invalid(
                "OpenCode model must be a qualified provider/model identifier",
            ));
        }
        if self.provider_session_id.as_ref().is_some_and(|session_id| {
            session_id.is_empty()
                || session_id.len() > 240
                || session_id.chars().any(char::is_control)
        }) {
            return Err(LocalRunnerError::invalid(
                "Codex providerSessionId is invalid",
            ));
        }
        if self.instructions.len() > MAX_INSTRUCTIONS_BYTES {
            return Err(LocalRunnerError::invalid(
                "Codex instructions exceed the 1 MiB limit",
            ));
        }
        if self.approval_policy != "never" {
            return Err(LocalRunnerError::invalid(
                "the initial Codex runner requires approvalPolicy=never; governed actions use PRP",
            ));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum CodexProviderEvent {
    ToolCall {
        call_id: String,
        operation_id: String,
        input: Value,
    },
    Notification {
        method: String,
        params: Value,
    },
    /// Provider-confirmed child progress has no root terminal or tool authority.
    DescendantNotification {
        method: String,
        params: Value,
    },
    /// An invalid authoritative event must retain its failure meaning across PRP.
    ProtocolFailure {
        diagnostic: Value,
    },
    /// A bounded provider resource was exhausted; this is not identity corruption.
    ResourceLimit {
        diagnostic: Value,
    },
    RuntimeRequest {
        request_id: String,
        question_set: Value,
    },
    McpPermissionRequest {
        request_id: String,
        params: Value,
    },
    PermissionRequest {
        request_id: String,
        request: Value,
    },
    Exited {
        exit_code: Option<i32>,
        success: bool,
        completed_turn_authoritative: bool,
        completed_turn_observed_by_process: bool,
        completion_reconciles_exit: bool,
        process_generation: u64,
        completed_turn_process_generation: Option<u64>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct CompletedTurnAuthority {
    process_generation: u64,
    provider_turn_id: String,
}

#[derive(Default)]
struct SettledProviderTurnIds {
    ids: BTreeSet<String>,
    filter: DurableReplayFilter,
}

impl SettledProviderTurnIds {
    fn insert(&mut self, provider_turn_id: String) -> bool {
        if self.contains(&provider_turn_id) {
            return true;
        }
        if self.ids.len() >= MAX_SETTLED_PROVIDER_TURN_IDS {
            return false;
        }
        self.ids.insert(provider_turn_id)
    }

    fn contains(&self, provider_turn_id: &str) -> bool {
        self.ids.contains(provider_turn_id)
    }

    fn at_capacity(&self) -> bool {
        self.ids.len() >= MAX_SETTLED_PROVIDER_TURN_IDS || !self.filter.is_empty()
    }

    fn restore(&mut self, provider_turn_id: String) -> Result<(), LocalRunnerError> {
        if !self.insert(provider_turn_id) {
            return Err(LocalRunnerError::invalid(
                "Codex restored provider turn identity epoch exceeded its exact capacity",
            ));
        }
        Ok(())
    }

    fn restore_all(
        &mut self,
        provider_turn_ids: impl IntoIterator<Item = String>,
        replay_filter: DurableReplayFilter,
    ) -> Result<(), LocalRunnerError> {
        replay_filter
            .validate()
            .map_err(|error| LocalRunnerError::invalid(error.to_string()))?;
        self.filter = replay_filter;
        for provider_turn_id in provider_turn_ids {
            if !self.insert(provider_turn_id) {
                return Err(LocalRunnerError::invalid(
                    "Codex restored provider turn identity epoch exceeded its exact capacity",
                ));
            }
        }
        Ok(())
    }
}

enum ProviderRequestError {
    Rejected(LocalRunnerError),
    Ambiguous(LocalRunnerError),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum RejectedAcceptedTurn {
    ReusedIdentity(String),
    InvalidIdentity,
}

impl ProviderRequestError {
    fn into_inner(self) -> LocalRunnerError {
        match self {
            Self::Rejected(error) | Self::Ambiguous(error) => error,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
struct PendingToolRequest {
    rpc_id: Value,
    operation_id: String,
    input: Value,
    retained_bytes: usize,
}

#[derive(Clone, Debug, PartialEq)]
struct PendingRuntimeRequest {
    rpc_id: Value,
    turn_id: String,
    method: String,
    params: Value,
    question_set: Value,
    option_labels: QuestionOptionLabels,
    retained_bytes: usize,
}

struct BufferedProviderMessage {
    value: Value,
    trace_frame_id: Option<u64>,
}

enum AmbiguousTurnMessage {
    Ready,
    Deferred,
    ReconciledWithStart,
    ReconciledNeedsStart { provider_turn_id: String },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct CodexBootstrapTiming {
    pub spawn_ms: u64,
    pub initialize_ms: u64,
    pub thread_open_ms: u64,
    pub thread_read_ms: u64,
    pub total_ms: u64,
}

pub struct CodexProvider {
    process: SupervisedProcess,
    _stdio_mcp: Option<crate::stdio_mcp::StdioMcpSession>,
    stderr_tail: BoundedLogBuffer,
    config: CodexProviderConfig,
    authorized_tools: Vec<AuthorizedTool>,
    next_request_id: u64,
    thread_id: String,
    provider_session_id: Option<String>,
    observed_model: Option<String>,
    active_provider_turn_id: Option<String>,
    pending_messages: VecDeque<BufferedProviderMessage>,
    deferred_ambiguous_messages: VecDeque<BufferedProviderMessage>,
    pending_message_bytes: usize,
    authorized_tool_ids: BTreeSet<String>,
    pending_tool_requests: BTreeMap<String, PendingToolRequest>,
    deferred_tool_requests: VecDeque<String>,
    deferred_tool_wake: bool,
    completed_tool_call_ids: BTreeSet<String>,
    durable_tool_call_replays: bool,
    pending_tool_request_bytes: usize,
    pending_runtime_requests: BTreeMap<String, PendingRuntimeRequest>,
    pending_runtime_request_bytes: usize,
    runtime_request_scope: [u8; 16],
    next_runtime_request_sequence: u64,
    expected_shutdown: bool,
    process_generation: u64,
    completed_turn_authority: Option<CompletedTurnAuthority>,
    observed_completed_turn_authority: Option<CompletedTurnAuthority>,
    active_turn_result_authoritative: bool,
    completion_reconciliation_pending: bool,
    goal_allows_autonomous_turns: bool,
    ambiguous_turn_start_pending: bool,
    settled_provider_turn_ids: SettledProviderTurnIds,
    descendant_thread_ids: BTreeSet<String>,
    notification_identity_diagnostics: usize,
    unauthorized_tool_diagnostics: usize,
    rejected_accepted_turn: Option<RejectedAcceptedTurn>,
    quarantined: bool,
    trace: Option<ProviderTraceSink>,
    last_trace_frame_id: Option<u64>,
    held_courtesy_responses: Option<Vec<Value>>,
    #[cfg(test)]
    pub(crate) sent_frame_observer: Option<Box<dyn FnMut(&Value) + Send>>,
    #[cfg(test)]
    pub(crate) interpretation_observer: Option<Box<dyn FnMut(&[String]) + Send>>,
    opencode_launch_profile: Option<OpenCodeLaunchProfile>,
    cursor_cloud_launch_profile: Option<CursorCloudLaunchProfile>,
    provider_termination_receipt: Option<Value>,
    completion_contract: Option<ProviderCompletionContract>,
    permission_profile: &'static str,
    exit_drain: Option<ProviderExitDrain>,
    /// The latest synchronous request ended because its deadline passed with
    /// the provider still running and silent (no reply, no exit).
    last_request_got_no_reply: bool,
    /// The latest stdout receive returned nothing because its own timeout
    /// passed, not because stdout closed or the reader disconnected.
    last_receive_timed_out: bool,
    bootstrap_timing: Option<CodexBootstrapTiming>,
}

#[derive(Debug)]
pub(crate) struct FencedProviderOutput {
    pub stdout_drained: bool,
    pub output_empty: bool,
    pub next_drain_deadline: Option<std::time::Instant>,
}

struct ProviderExitDrain {
    process_generation: u64,
    deadline: std::time::Instant,
    timed_out: bool,
    warning_emitted: bool,
}

// The controller accepts at most 32 process-scoped Git config entries and
// projects only these exact GitHub credential names into runnerd. Keep the
// provider child boundary equally explicit: runnerd may inherit a configured
// entry from this static ceiling, but cannot introduce another environment
// variable by changing GIT_CONFIG_COUNT.
const GITHUB_CREDENTIAL_ENVIRONMENT_KEYS: &[&str] = &[
    "PAPERCLIP_RUNNER_NETWORK_ACCESS",
    "PAPERCLIP_RUNNER_NETWORK_ROOTS",
    "PAPERCLIP_GITHUB_AUTH_MODE",
    "PAPERCLIP_GITHUB_HOST_HOME",
    "PAPERCLIP_GIT_METADATA_ROOTS",
    "GIT_SSH",
    "ZDOTDIR",
    "BASH_ENV",
    "PAPERCLIP_GITHUB_BROKER_URL",
    "PAPERCLIP_GITHUB_BROKER_TOKEN",
    "PAPERCLIP_GITHUB_LAUNCHER_DIR",
    "GH_CONFIG_DIR",
    "GH_ENTERPRISE_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
    "GIT_CONFIG_NOSYSTEM",
    "GIT_ASKPASS",
    "SSH_ASKPASS",
    "SSH_AUTH_SOCK",
    "GIT_SSH_COMMAND",
    "PAPERCLIP_GITHUB_BRIDGE_TOKEN",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "PAPERCLIP_GIT_TOKEN",
    "GIT_TERMINAL_PROMPT",
    "GIT_CONFIG_COUNT",
    "GIT_AUTHOR_NAME",
    "GIT_AUTHOR_EMAIL",
    "GIT_COMMITTER_NAME",
    "GIT_COMMITTER_EMAIL",
    "GIT_CONFIG_KEY_0",
    "GIT_CONFIG_VALUE_0",
    "GIT_CONFIG_KEY_1",
    "GIT_CONFIG_VALUE_1",
    "GIT_CONFIG_KEY_2",
    "GIT_CONFIG_VALUE_2",
    "GIT_CONFIG_KEY_3",
    "GIT_CONFIG_VALUE_3",
    "GIT_CONFIG_KEY_4",
    "GIT_CONFIG_VALUE_4",
    "GIT_CONFIG_KEY_5",
    "GIT_CONFIG_VALUE_5",
    "GIT_CONFIG_KEY_6",
    "GIT_CONFIG_VALUE_6",
    "GIT_CONFIG_KEY_7",
    "GIT_CONFIG_VALUE_7",
    "GIT_CONFIG_KEY_8",
    "GIT_CONFIG_VALUE_8",
    "GIT_CONFIG_KEY_9",
    "GIT_CONFIG_VALUE_9",
    "GIT_CONFIG_KEY_10",
    "GIT_CONFIG_VALUE_10",
    "GIT_CONFIG_KEY_11",
    "GIT_CONFIG_VALUE_11",
    "GIT_CONFIG_KEY_12",
    "GIT_CONFIG_VALUE_12",
    "GIT_CONFIG_KEY_13",
    "GIT_CONFIG_VALUE_13",
    "GIT_CONFIG_KEY_14",
    "GIT_CONFIG_VALUE_14",
    "GIT_CONFIG_KEY_15",
    "GIT_CONFIG_VALUE_15",
    "GIT_CONFIG_KEY_16",
    "GIT_CONFIG_VALUE_16",
    "GIT_CONFIG_KEY_17",
    "GIT_CONFIG_VALUE_17",
    "GIT_CONFIG_KEY_18",
    "GIT_CONFIG_VALUE_18",
    "GIT_CONFIG_KEY_19",
    "GIT_CONFIG_VALUE_19",
    "GIT_CONFIG_KEY_20",
    "GIT_CONFIG_VALUE_20",
    "GIT_CONFIG_KEY_21",
    "GIT_CONFIG_VALUE_21",
    "GIT_CONFIG_KEY_22",
    "GIT_CONFIG_VALUE_22",
    "GIT_CONFIG_KEY_23",
    "GIT_CONFIG_VALUE_23",
    "GIT_CONFIG_KEY_24",
    "GIT_CONFIG_VALUE_24",
    "GIT_CONFIG_KEY_25",
    "GIT_CONFIG_VALUE_25",
    "GIT_CONFIG_KEY_26",
    "GIT_CONFIG_VALUE_26",
    "GIT_CONFIG_KEY_27",
    "GIT_CONFIG_VALUE_27",
    "GIT_CONFIG_KEY_28",
    "GIT_CONFIG_VALUE_28",
    "GIT_CONFIG_KEY_29",
    "GIT_CONFIG_VALUE_29",
    "GIT_CONFIG_KEY_30",
    "GIT_CONFIG_VALUE_30",
    "GIT_CONFIG_KEY_31",
    "GIT_CONFIG_VALUE_31",
];

const CODEX_PROVIDER_ENVIRONMENT_KEYS: &[&str] = &[
    "OTEL_EXPORTER_OTLP_LOGS_TIMEOUT",
    "OTEL_EXPORTER_OTLP_TRACES_TIMEOUT",
    "OTEL_EXPORTER_OTLP_LOGS_HEADERS",
    "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
    "PAPERCLIP_AI_PROVIDER_KEY",
    "PAPERCLIP_AGENT_KEY_ID",
    "PAPERCLIP_AGENT_PUBLIC_KEY",
    "PAPERCLIP_AGENT_PRIVATE_KEY",
    "PAPERCLIP_RUNNER_HOME_MODE",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "CODEX_HOME",
    "OPENAI_API_KEY",
    "CODEX_API_KEY",
    "PAPERCLIP_RUNNER_EXTERNAL_SANDBOX",
];

fn codex_permission_profile(provider: &str, external_sandbox: bool) -> &'static str {
    if provider == "cursor_cloud" {
        "paperclip-runner-provider-managed"
    } else if provider == "codex" && external_sandbox {
        "paperclip-runner-external-sandbox"
    } else {
        "paperclip-runner-workspace-only"
    }
}

fn is_false(value: &bool) -> bool {
    !*value
}

impl CodexProvider {
    pub fn start(
        config: &CodexProviderConfig,
        resume_thread_id: Option<&str>,
    ) -> Result<Self, LocalRunnerError> {
        Self::start_with_tools_for_generation(
            config,
            std::iter::empty(),
            resume_thread_id,
            1,
            None,
            None,
            None,
        )
    }

    pub fn start_with_tools(
        config: &CodexProviderConfig,
        authorized_tools: impl IntoIterator<Item = AuthorizedTool>,
        resume_thread_id: Option<&str>,
    ) -> Result<Self, LocalRunnerError> {
        Self::start_with_tools_for_generation(
            config,
            authorized_tools,
            resume_thread_id,
            1,
            None,
            None,
            None,
        )
    }

    pub(crate) fn start_with_tools_for_generation(
        config: &CodexProviderConfig,
        authorized_tools: impl IntoIterator<Item = AuthorizedTool>,
        resume_thread_id: Option<&str>,
        process_generation: u64,
        opencode_launch_profile: Option<&OpenCodeLaunchProfile>,
        cursor_cloud_launch_profile: Option<&CursorCloudLaunchProfile>,
        completion_contract: Option<(&str, &[String])>,
    ) -> Result<Self, LocalRunnerError> {
        Self::start_with_tools_observed(
            config,
            authorized_tools,
            resume_thread_id,
            process_generation,
            opencode_launch_profile,
            cursor_cloud_launch_profile,
            completion_contract,
            &mut |_| Ok(()),
        )
    }

    pub(crate) fn start_with_tools_observed(
        config: &CodexProviderConfig,
        authorized_tools: impl IntoIterator<Item = AuthorizedTool>,
        resume_thread_id: Option<&str>,
        process_generation: u64,
        opencode_launch_profile: Option<&OpenCodeLaunchProfile>,
        cursor_cloud_launch_profile: Option<&CursorCloudLaunchProfile>,
        completion_contract: Option<(&str, &[String])>,
        observe: &mut dyn FnMut(ProviderStartupObservation) -> Result<(), LocalRunnerError>,
    ) -> Result<Self, LocalRunnerError> {
        config.validate()?;
        let mut codex_extra_environment: Vec<(&'static str, String)> = Vec::new();
        if config.provider == "codex" {
            let preconfigured_home =
                std::env::var("PAPERCLIP_RUNNER_HOME_MODE").as_deref() == Ok("preconfigured");
            if let Some(home) = std::env::var_os("CODEX_HOME") {
                let home_path = Path::new(&home);
                if preconfigured_home {
                    crate::codex_startup_trust::reconcile_codex_routed_provider_home(
                        home_path,
                        true,
                        |key| std::env::var(key).ok(),
                    )?;
                } else {
                    crate::codex_startup_trust::prepare_codex_startup_home(
                        home_path,
                        Path::new(&config.cwd),
                        |key| std::env::var(key).ok(),
                    )?;
                }
                if let Some(provider_key) =
                    crate::codex_startup_trust::resolve_codex_routed_provider_key_override(
                        home_path,
                        preconfigured_home,
                        |key| std::env::var(key).ok(),
                    )?
                {
                    codex_extra_environment.push(("PAPERCLIP_AI_PROVIDER_KEY", provider_key));
                }
            }
        }
        if process_generation == 0 {
            return Err(LocalRunnerError::invalid(
                "Codex process generation must be positive",
            ));
        }
        let authorized_tools = authorized_tools.into_iter().collect::<Vec<_>>();
        let permission_profile = if config.read_only {
            "paperclip-runner-workspace-read-only"
        } else {
            codex_permission_profile(
                &config.provider,
                config.externally_sandboxed
                    || std::env::var("PAPERCLIP_RUNNER_EXTERNAL_SANDBOX").as_deref() == Ok("1"),
            )
        };
        let (dynamic_tools, authorized_tool_ids) =
            codex_dynamic_tools(authorized_tools.iter().cloned())?;
        let common_environment_keys = [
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
        ];
        let provider_environment_keys = match config.provider.as_str() {
            "opencode" => OPENCODE_PROVIDER_ENVIRONMENT_KEYS,
            "cursor_cloud" => CURSOR_CLOUD_PROVIDER_ENVIRONMENT_KEYS,
            _ => CODEX_PROVIDER_ENVIRONMENT_KEYS,
        };
        let github_environment_keys = if config.provider == "cursor_cloud" {
            &[][..]
        } else {
            GITHUB_CREDENTIAL_ENVIRONMENT_KEYS
        };
        let environment_keys = common_environment_keys
            .iter()
            .copied()
            .chain(provider_environment_keys.iter().copied())
            .chain(github_environment_keys.iter().copied())
            .collect::<Vec<_>>();
        let runtime_request_scope = new_runtime_request_scope()?;
        let stdio_mcp = if config.provider == "codex" && !config.read_only {
            crate::stdio_mcp::StdioMcpSession::create()
                .map_err(|e| LocalRunnerError::invalid(e.to_string()))?
        } else {
            None
        };
        let mut launch_args = config.args.clone();
        if let Some(session) = &stdio_mcp {
            let position = launch_args
                .iter()
                .position(|arg| arg == "app-server")
                .unwrap_or(launch_args.len());
            launch_args.splice(
                position..position,
                session
                    .codex_args()
                    .map_err(|e| LocalRunnerError::invalid(e.to_string()))?,
            );
        }
        #[cfg(unix)]
        if config.provider == "codex" {
            if let Some(paths) = crate::runtime_notifications::access_paths() {
                merge_runtime_notification_codex_args(
                    &mut launch_args,
                    &permission_profile,
                    &paths,
                );
            }
        }
        if config.provider == "codex" {
            validate_codex_launch_arg_bytes(&launch_args)?;
        }
        let bootstrap_started_at = std::time::Instant::now();
        let spawn = (|| {
            if config.provider == "cursor_cloud" {
                let profile = cursor_cloud_launch_profile.ok_or_else(|| {
                    LocalRunnerError::invalid(
                        "Cursor Cloud runner startup omitted its qualified launch profile",
                    )
                })?;
                let proxy_script = profile.proxy_script.path.to_string_lossy();
                if config.command != profile.command.path
                    || config.args.as_slice() != [proxy_script.as_ref()]
                {
                    return Err(LocalRunnerError::invalid(
                        "Cursor Cloud launch does not match the runner-owned qualified profile",
                    ));
                }
                let launch = verified_cursor_cloud_launch(profile)?;
                observe(ProviderStartupObservation::SpawnStarting)?;
                SupervisedProcess::spawn_verified_with_environment_keys(
                    &launch,
                    Duration::from_secs(2),
                    CODEX_APP_SERVER_MAX_FRAME_BYTES,
                    &environment_keys,
                )
            } else if config.provider == "opencode" {
                let profile = opencode_launch_profile.ok_or_else(|| {
                    LocalRunnerError::invalid(
                        "OpenCode runner startup omitted its qualified launch profile",
                    )
                })?;
                let proxy_script = profile.proxy_script.path.to_string_lossy();
                if config.command != profile.command.path
                    || config.args.as_slice() != [proxy_script.as_ref()]
                {
                    return Err(LocalRunnerError::invalid(
                        "OpenCode launch does not match the runner-owned qualified profile",
                    ));
                }
                let launch = verified_opencode_launch(profile)?;
                observe(ProviderStartupObservation::SpawnStarting)?;
                SupervisedProcess::spawn_verified_with_environment_keys(
                    &launch,
                    Duration::from_secs(2),
                    CODEX_APP_SERVER_MAX_FRAME_BYTES,
                    &environment_keys,
                )
            } else {
                let extra_environment_refs = codex_extra_environment
                    .iter()
                    .map(|(key, value)| (*key, value.as_str()))
                    .collect::<Vec<_>>();
                observe(ProviderStartupObservation::SpawnStarting)?;
                SupervisedProcess::spawn_in_directory_with_environment_overrides(
                    &config.command,
                    &launch_args,
                    Duration::from_secs(2),
                    CODEX_APP_SERVER_MAX_FRAME_BYTES,
                    &environment_keys,
                    &extra_environment_refs,
                    Path::new(&config.cwd),
                )
            }
        })();
        let mut process = match spawn {
            Ok(process) => process,
            Err(error) => {
                let _ = observe(ProviderStartupObservation::Failed {
                    stage: ProviderStartupStage::Spawn,
                    child_exit: None,
                    no_reply: false,
                });
                return Err(error);
            }
        };
        let spawn_ms = bootstrap_started_at.elapsed().as_millis() as u64;
        if let Err(error) = observe(ProviderStartupObservation::Spawned {
            process_id: process.id(),
            process_group_id: process.process_group_id(),
        }) {
            let child_exit = process.terminate_group().ok();
            let _ = observe(ProviderStartupObservation::Failed {
                stage: ProviderStartupStage::SpawnReceipt,
                child_exit,
                no_reply: false,
            });
            return Err(error);
        }
        let mut provider = Self {
            process,
            _stdio_mcp: stdio_mcp,
            stderr_tail: BoundedLogBuffer::new(
                MAX_PROVIDER_STDERR_LINES,
                MAX_PROVIDER_STDERR_BYTES,
            ),
            config: config.clone(),
            authorized_tools,
            next_request_id: 1,
            thread_id: String::new(),
            provider_session_id: None,
            observed_model: None,
            active_provider_turn_id: None,
            pending_messages: VecDeque::new(),
            deferred_ambiguous_messages: VecDeque::new(),
            pending_message_bytes: 0,
            authorized_tool_ids,
            pending_tool_requests: BTreeMap::new(),
            deferred_tool_requests: VecDeque::new(),
            deferred_tool_wake: false,
            completed_tool_call_ids: BTreeSet::new(),
            durable_tool_call_replays: false,
            pending_tool_request_bytes: 0,
            pending_runtime_requests: BTreeMap::new(),
            pending_runtime_request_bytes: 0,
            runtime_request_scope,
            next_runtime_request_sequence: 1,
            expected_shutdown: false,
            process_generation,
            completed_turn_authority: None,
            observed_completed_turn_authority: None,
            active_turn_result_authoritative: false,
            completion_reconciliation_pending: false,
            goal_allows_autonomous_turns: false,
            ambiguous_turn_start_pending: false,
            settled_provider_turn_ids: SettledProviderTurnIds::default(),
            descendant_thread_ids: BTreeSet::new(),
            notification_identity_diagnostics: 0,
            unauthorized_tool_diagnostics: 0,
            rejected_accepted_turn: None,
            quarantined: false,
            trace: ProviderTraceSink::from_environment(),
            last_trace_frame_id: None,
            held_courtesy_responses: None,
            #[cfg(test)]
            sent_frame_observer: None,
            #[cfg(test)]
            interpretation_observer: None,
            opencode_launch_profile: opencode_launch_profile.cloned(),
            cursor_cloud_launch_profile: cursor_cloud_launch_profile.cloned(),
            provider_termination_receipt: None,
            completion_contract: completion_contract.map(|(revision, criterion_ids)| {
                ProviderCompletionContract {
                    revision: revision.to_owned(),
                    criterion_ids: criterion_ids.to_vec(),
                }
            }),
            permission_profile,
            exit_drain: None,
            last_request_got_no_reply: false,
            last_receive_timed_out: false,
            bootstrap_timing: None,
        };
        let mut stage = ProviderStartupStage::Initialize;
        let initialized_result = (|| -> Result<(), LocalRunnerError> {
            let initialize_started_at = std::time::Instant::now();
            let initialized = provider.request(
                "initialize",
                json!({
                    "clientInfo": {
                        "name": "paperclip-runnerd",
                        "title": "Paperclip Runner",
                        "version": "1",
                    },
                    "capabilities": {
                        "experimentalApi": true,
                        "requestAttestation": false,
                    },
                }),
            )?;
            provider.send_frame(&json!({"method": "initialized"}))?;
            let initialize_ms = initialize_started_at.elapsed().as_millis() as u64;

            let mut params = json!({
                "cwd": config.cwd,
                "model": config.model,
                "approvalPolicy": if provider._stdio_mcp.is_some() { crate::stdio_mcp::codex_approval_policy() } else { json!(config.approval_policy) },
                "runtimeWorkspaceRoots": [config.cwd],
                "dynamicTools": dynamic_tools,
            });
            let params_object = params
                .as_object_mut()
                .expect("Codex thread parameters are an object");
            // Codex's baseInstructions replaces its stock prompt. OpenCode
            // uses the same protocol facade but keeps its existing contract.
            let instruction_field = if config.provider == "codex" {
                "developerInstructions"
            } else {
                "baseInstructions"
            };
            params_object.insert(
                instruction_field.to_owned(),
                json!(crate::task_memory::instructions_with_memory_note(
                    &config.instructions,
                    MAX_INSTRUCTIONS_BYTES,
                )),
            );
            if provider.permission_profile == "paperclip-runner-external-sandbox" {
                // The execution target (for example Daytona) is the OS sandbox.
                // Codex must not try to create nested user/network namespaces,
                // which correctly fail inside an unprivileged container.
                params_object.insert("sandbox".to_owned(), json!("danger-full-access"));
            } else {
                params_object.insert("permissions".to_owned(), json!(provider.permission_profile));
            }
            if matches!(config.provider.as_str(), "opencode" | "cursor_cloud") {
                if let Some(mode) = &config.conversation_mode {
                    params_object.insert("conversationMode".to_owned(), json!(mode));
                }
                if let Some(contract) = provider.completion_contract.as_ref() {
                    params_object.insert(
                        "completionContract".to_owned(),
                        json!({
                            "revision": contract.revision,
                            "criterionIds": contract.criterion_ids,
                        }),
                    );
                }
            }
            if let Some(skill_config) = config.skill_instructions_config() {
                params_object.insert("config".to_owned(), skill_config);
            }
            let method = if let Some(thread_id) = resume_thread_id {
                params_object.insert("threadId".to_owned(), json!(thread_id));
                if config.provider == "codex" {
                    params_object.insert("excludeTurns".to_owned(), json!(true));
                }
                "thread/resume"
            } else {
                params_object.insert("experimentalRawEvents".to_owned(), json!(false));
                "thread/start"
            };
            stage = ProviderStartupStage::ThreadOpen;
            let thread_open_started_at = std::time::Instant::now();
            let opened = provider.request(method, params)?;
            let thread_open_ms = thread_open_started_at.elapsed().as_millis() as u64;
            provider.thread_id = opened
                .pointer("/thread/id")
                .or_else(|| opened.get("threadId"))
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| {
                    LocalRunnerError::invalid(format!("Codex {method} omitted thread.id"))
                })?
                .to_owned();
            if resume_thread_id.is_some_and(|expected| expected != provider.thread_id) {
                return Err(LocalRunnerError::invalid(
                    "Codex resumed a different provider thread",
                ));
            }
            provider.provider_session_id = opened
                .pointer("/thread/sessionId")
                .or_else(|| initialized.pointer("/user/sessionId"))
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .map(str::to_owned);
            provider.observed_model = opened
                .get("model")
                .or_else(|| opened.pointer("/thread/model"))
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty() && value.len() <= 240)
                .map(str::to_owned);

            let mut thread_read_ms = 0u64;
            if resume_thread_id.is_some() {
                stage = ProviderStartupStage::ThreadRead;
                let thread_read_started_at = std::time::Instant::now();
                let snapshot = provider.read_thread()?;
                thread_read_ms = thread_read_started_at.elapsed().as_millis() as u64;
                provider.active_provider_turn_id = latest_active_turn_id(&snapshot)
                    .map(|provider_turn_id| bounded_provider_turn_id(Some(&provider_turn_id)))
                    .transpose()?;
            }
            provider.bootstrap_timing = Some(CodexBootstrapTiming {
                spawn_ms,
                initialize_ms,
                thread_open_ms,
                thread_read_ms,
                total_ms: bootstrap_started_at.elapsed().as_millis() as u64,
            });
            Ok(())
        })();
        if let Err(error) = initialized_result {
            let no_reply = provider.last_request_got_no_reply;
            let child_exit = provider.retire_failed_startup();
            let _ = observe(ProviderStartupObservation::Failed {
                stage,
                child_exit,
                no_reply,
            });
            return Err(error);
        }
        Ok(provider)
    }

    pub(crate) fn retire_failed_startup(&mut self) -> Option<ProcessExitFact> {
        // Initialization has not admitted any work. Do not issue another RPC
        // on the failed channel; await only this owned direct child. A process
        // group signal is not evidence that escaped descendants are retired.
        self.expected_shutdown = true;
        self.process.terminate_group().ok()
    }

    pub fn process_id(&self) -> u32 {
        self.process.id()
    }

    pub(crate) fn process_generation(&self) -> u64 {
        self.process_generation
    }

    pub fn thread_id(&self) -> &str {
        &self.thread_id
    }

    pub fn provider_session_id(&self) -> Option<&str> {
        self.provider_session_id.as_deref()
    }

    pub fn observed_model(&self) -> Option<&str> {
        self.observed_model.as_deref()
    }

    pub(crate) fn take_bootstrap_timing(&mut self) -> Option<CodexBootstrapTiming> {
        self.bootstrap_timing.take()
    }

    pub(crate) fn take_provider_trace_frame_id(&mut self) -> Option<u64> {
        self.last_trace_frame_id.take()
    }

    #[cfg(test)]
    pub(crate) fn enable_trace_for_test(&mut self, trace_path: PathBuf) {
        self.trace = Some(ProviderTraceSink::at_path(trace_path, 64 * 1024 * 1024));
    }

    pub(crate) fn record_provider_trace_interpretation(
        &mut self,
        frame_id: u64,
        rule_id: &str,
        disposition: &str,
        emitted_event_ids: Vec<String>,
        reason: &str,
    ) {
        #[cfg(test)]
        if let Some(observer) = self.interpretation_observer.as_mut() {
            observer(&emitted_event_ids);
        }
        if let Some(trace) = self.trace.as_mut() {
            trace.interpretation(
                frame_id,
                "rust_durable_normalization",
                rule_id,
                disposition,
                emitted_event_ids,
                reason,
            );
        }
    }

    pub fn active_provider_turn_id(&self) -> Option<&str> {
        self.active_provider_turn_id.as_deref()
    }

    pub(crate) fn ambiguous_turn_start_pending(&self) -> bool {
        self.ambiguous_turn_start_pending
    }

    pub(crate) fn enable_durable_tool_call_replays(&mut self) {
        // The durable backend validates the call id, operation, and input
        // against its persisted receipt before returning a stored result.
        // Direct provider consumers retain the stricter one-shot behavior.
        self.durable_tool_call_replays = true;
    }

    pub(crate) fn attach_run_in_place(
        &mut self,
        authorized_tools: impl IntoIterator<Item = AuthorizedTool>,
        completion_contract: Option<(&str, &[String])>,
        accounting: &mut Vec<(String, Value)>,
    ) -> Result<bool, LocalRunnerError> {
        let authorized_tools = authorized_tools.into_iter().collect::<Vec<_>>();
        let completion_contract =
            completion_contract.map(|(revision, criterion_ids)| ProviderCompletionContract {
                revision: revision.to_owned(),
                criterion_ids: criterion_ids.to_vec(),
            });
        if !warm_attachment_keeps_provider(
            &self.config.provider,
            authorized_tools == self.authorized_tools,
            self.completion_contract.as_ref(),
            completion_contract.as_ref(),
        ) {
            return Ok(false);
        }
        let (tail, result) = self.drain_completed_turn_tail_for_warm_attachment();
        accounting.extend(tail);
        result?;
        if !accounting.is_empty() {
            return Err(LocalRunnerError::invalid(
                "Codex warm run attachment requires pending accounting reconciliation",
            ));
        }
        let blockers = self.warm_run_attachment_blockers()?;
        if !blockers.is_empty() {
            return Err(LocalRunnerError::invalid(
                format!(
                    "Codex warm run attachment requires an idle live provider with no pending work ({})",
                    blockers.join(",")
                ),
            ));
        }
        // The provider process and its thread remain authoritative. Exact
        // settled-turn identities stay in memory so delayed output from an
        // earlier run cannot be accepted as the next turn. A changed semantic
        // tool set (or a changed contract for other providers) returned false
        // above so the caller preserves the cold-resume boundary.
        self.completed_turn_authority = None;
        self.active_turn_result_authoritative = false;
        self.completion_reconciliation_pending = false;
        self.expected_shutdown = false;
        self.unauthorized_tool_diagnostics = 0;
        self.completion_contract = completion_contract;
        Ok(true)
    }

    pub(crate) fn drain_completed_turn_tail_for_warm_attachment(
        &mut self,
    ) -> (Vec<(String, Value)>, Result<(), LocalRunnerError>) {
        let mut accounting = Vec::new();
        let result = (|| {
            let Some(completed_turn_id) = self
                .completed_turn_authority
                .as_ref()
                .map(|authority| authority.provider_turn_id.clone())
            else {
                return Ok(());
            };
            if self.active_provider_turn_id.is_some() {
                return Ok(());
            }

            // Readiness probes run over the PRP command channel while provider
            // stdout is drained by runnerd's adjacent control-loop iteration. A
            // final usage/warning/item frame can therefore land after the last
            // successful probe but before run.attach executes. Close that race in
            // the same critical section as authority rotation. Only bounded tail
            // notifications for the already-settled turn may be discarded: a new
            // turn, provider request, process exit, or mismatched turn remains a
            // fail-closed attachment error.
            let deadline = std::time::Instant::now() + WARM_ATTACHMENT_DRAIN_DEADLINE;
            let mut quiet_since: Option<std::time::Instant> = None;
            let mut drained = 0usize;
            loop {
                if std::time::Instant::now() >= deadline {
                    return Err(LocalRunnerError::invalid(
                        "Codex warm run attachment tail did not become quiescent",
                    ));
                }
                match self.poll()? {
                    Some(CodexProviderEvent::Notification { method, params }) => {
                        quiet_since = None;
                        drained = drained.saturating_add(1);
                        if drained > WARM_ATTACHMENT_TAIL_DRAIN_LIMIT {
                            return Err(LocalRunnerError::invalid(
                                "Codex warm run attachment tail exceeded its bounded frame limit",
                            ));
                        }
                        let names_other_turn = notification_turn_id(&params)
                            .is_some_and(|turn_id| turn_id != completed_turn_id);
                        // A notification about the settled turn is history. Only
                        // a new turn means something is live; a provider request
                        // or process exit has its own fail-closed arm below.
                        if names_other_turn || method == "turn/started" {
                            return Err(LocalRunnerError::invalid(format!(
                                "Codex warm run attachment observed unsafe post-terminal provider method {}",
                                bounded_method(&method)
                            )));
                        }
                        if matches!(
                            method.as_str(),
                            "thread/tokenUsage/updated"
                                | "paperclip/resumeUsageSnapshot"
                                | "thread/goal/updated"
                                | "thread/goal/cleared"
                        ) {
                            accounting.push((method, params));
                            continue;
                        }
                        if let Some(frame_id) = self.take_provider_trace_frame_id() {
                            self.record_provider_trace_interpretation(
                            frame_id,
                            "codex.warm_attachment.completed_turn_tail",
                            "ignored",
                            Vec::new(),
                            "Provider emitted a bounded tail notification after the prior turn terminal and before run attachment",
                        );
                        }
                    }
                    Some(CodexProviderEvent::ResourceLimit { .. }) => {
                        return Err(LocalRunnerError::invalid("Codex descendant capacity requires reconciliation before fresh-session continuation"));
                    }
                    Some(CodexProviderEvent::ProtocolFailure { .. }) => {
                        return Err(LocalRunnerError::invalid(
                            "Codex protocol integrity failed during warm attachment",
                        ));
                    }
                    Some(CodexProviderEvent::DescendantNotification { .. }) => {
                        // Child output cannot certify a quiescent root attachment.
                        return Err(LocalRunnerError::invalid(
                            "Codex descendant remains active during warm run attachment",
                        ));
                    }
                    Some(CodexProviderEvent::ToolCall { .. })
                    | Some(CodexProviderEvent::RuntimeRequest { .. })
                    | Some(CodexProviderEvent::McpPermissionRequest { .. })
                    | Some(CodexProviderEvent::PermissionRequest { .. }) => {
                        return Err(LocalRunnerError::invalid(
                            "Codex warm run attachment observed a post-terminal provider request",
                        ));
                    }
                    Some(CodexProviderEvent::Exited {
                        completed_turn_authoritative,
                        completion_reconciles_exit,
                        ..
                    }) if completion_reconciles_exit
                        || (completed_turn_authoritative && self.process.stdout_drained()) =>
                    {
                        return Ok(())
                    }
                    Some(CodexProviderEvent::Exited { .. }) => {
                        return Err(LocalRunnerError::invalid(
                            "Codex exited while quiescing for warm run attachment",
                        ));
                    }
                    None => {
                        let now = std::time::Instant::now();
                        let quiet_start = quiet_since.get_or_insert(now);
                        if now.duration_since(*quiet_start) >= WARM_ATTACHMENT_QUIET_WINDOW {
                            return Ok(());
                        }
                        std::thread::sleep(Duration::from_millis(1));
                    }
                }
            }
        })();
        (accounting, result)
    }

    /// Provider work that is live or waiting for an answer. Attaching a run now
    /// could put two actors on one thread or misdirect an answer.
    pub(crate) fn run_attachment_live_work(&self) -> Vec<&'static str> {
        let mut blockers = Vec::new();
        if self.active_provider_turn_id.is_some() {
            blockers.push("active_turn");
        }
        if self.ambiguous_turn_start_pending {
            blockers.push("ambiguous_turn_start");
        }
        if !self.deferred_ambiguous_messages.is_empty() {
            blockers.push("deferred_messages");
        }
        if !self.pending_tool_requests.is_empty() {
            blockers.push("pending_tool_requests");
        }
        if !self.pending_runtime_requests.is_empty() {
            blockers.push("pending_runtime_requests");
        }
        blockers
    }

    pub(crate) fn warm_run_attachment_blockers(
        &mut self,
    ) -> Result<Vec<&'static str>, LocalRunnerError> {
        let mut blockers = Vec::new();
        if self.process.try_wait()?.is_some() {
            blockers.push("process_exited");
        }
        if self.quarantined {
            blockers.push("quarantined");
        }
        if self.active_provider_turn_id.is_some() {
            blockers.push("active_turn");
        }
        if self.ambiguous_turn_start_pending {
            blockers.push("ambiguous_turn_start");
        }
        if !self.pending_messages.is_empty() {
            blockers.push(
                if self.pending_messages.iter().any(|message| {
                    matches!(
                        message.value.get("method").and_then(Value::as_str),
                        Some("paperclip/resumeUsageSnapshot" | "thread/tokenUsage/updated")
                    )
                }) {
                    "pending_accounting_reconciliation"
                } else {
                    "pending_messages"
                },
            );
        }
        if !self.deferred_ambiguous_messages.is_empty() {
            blockers.push("deferred_messages");
        }
        if !self.pending_tool_requests.is_empty() {
            blockers.push("pending_tool_requests");
        }
        if !self.pending_runtime_requests.is_empty() {
            blockers.push("pending_runtime_requests");
        }
        Ok(blockers)
    }

    pub(crate) fn restore_completed_turn_authority(
        &mut self,
        authoritative: bool,
        process_generation: Option<u64>,
        provider_turn_id: Option<&str>,
    ) -> Result<(), LocalRunnerError> {
        self.completed_turn_authority = authoritative.then(|| CompletedTurnAuthority {
            // Legacy state did not record the generation. Generation zero is
            // deliberately older than every supervised process generation.
            process_generation: process_generation.unwrap_or(0),
            provider_turn_id: provider_turn_id
                .unwrap_or("durable-completed-turn")
                .to_owned(),
        });
        self.active_turn_result_authoritative = false;
        if let Some(authority) = self.completed_turn_authority.as_ref() {
            self.settled_provider_turn_ids
                .restore(authority.provider_turn_id.clone())?;
        }
        // Resuming a completed durable thread and reading its provider state
        // is recovery, not new turn work. Keep the prior terminal authoritative
        // until start_turn explicitly revokes it.
        self.expected_shutdown = authoritative;
        // Completion authority is durable across provider generations. Output,
        // probes, and process restarts are session-liveness observations; none
        // of them supersedes a completed result. Only accepting a replacement
        // turn identity revokes this authority.
        self.completion_reconciliation_pending = false;
        Ok(())
    }

    pub(crate) fn restore_descendant_thread_identities(&mut self, identities: &BTreeSet<String>) {
        // Exact provider-confirmed lineage lives as long as the root session.
        // Evicting it would turn later child progress into a root integrity fault.
        self.descendant_thread_ids
            .extend(identities.iter().cloned());
    }

    pub(crate) fn restore_settled_turn_identities(
        &mut self,
        provider_turn_ids: impl IntoIterator<Item = String>,
        replay_filter: DurableReplayFilter,
    ) -> Result<(), LocalRunnerError> {
        self.settled_provider_turn_ids
            .restore_all(provider_turn_ids, replay_filter)
    }

    pub(crate) fn completed_turn_authority(&self) -> Option<(u64, &str)> {
        self.completed_turn_authority.as_ref().map(|authority| {
            (
                authority.process_generation,
                authority.provider_turn_id.as_str(),
            )
        })
    }

    pub(crate) fn observed_completed_turn_authority(&self) -> Option<(u64, &str)> {
        self.observed_completed_turn_authority
            .as_ref()
            .map(|authority| {
                (
                    authority.process_generation,
                    authority.provider_turn_id.as_str(),
                )
            })
    }

    pub(crate) fn has_known_descendants(&self) -> bool {
        !self.descendant_thread_ids.is_empty()
    }

    pub(crate) fn mark_active_turn_result_authoritative(&mut self) -> Result<(), LocalRunnerError> {
        if self.active_provider_turn_id.is_none() || self.ambiguous_turn_start_pending {
            return Err(LocalRunnerError::invalid(
                "Codex semantic result cannot authorize a turn without exact active provider identity",
            ));
        }
        self.active_turn_result_authoritative = true;
        Ok(())
    }

    pub(crate) fn take_rejected_accepted_turn(&mut self) -> Option<RejectedAcceptedTurn> {
        self.rejected_accepted_turn.take()
    }

    pub(crate) fn restart_idle_identity_epoch(&mut self) -> Result<(), LocalRunnerError> {
        if self.durable_tool_call_replays {
            return Err(LocalRunnerError::invalid(
                "durable provider rollover requires its startup ownership observer",
            ));
        }
        self.restart_idle_identity_epoch_observed(&mut |_| Ok(()))
    }

    pub(crate) fn restart_idle_identity_epoch_observed(
        &mut self,
        observe: &mut dyn FnMut(ProviderStartupObservation) -> Result<(), LocalRunnerError>,
    ) -> Result<(), LocalRunnerError> {
        if self.active_provider_turn_id.is_some() || self.ambiguous_turn_start_pending {
            return Err(LocalRunnerError::invalid(
                "Codex provider identity epoch cannot rotate while work is active",
            ));
        }

        let next_generation = self.process_generation.checked_add(1).ok_or_else(|| {
            LocalRunnerError::invalid("Codex process generation exhausted during epoch rollover")
        })?;
        let config = self.config.clone();
        let authorized_tools = self.authorized_tools.clone();
        let thread_id = self.thread_id.clone();
        let completed_turn_authority = self.completed_turn_authority.clone();
        let completion_reconciliation_pending = self.completion_reconciliation_pending;
        let durable_tool_call_replays = self.durable_tool_call_replays;
        let completion_contract = self.completion_contract.clone();

        // Exact turn identities may be forgotten only after the provider
        // process that could emit them is gone. Resume the same thread in a
        // fresh process generation, then preserve prior completion authority
        // until a replacement turn identity is actually accepted.
        self.shutdown()?;
        let mut replacement = Self::start_with_tools_observed(
            &config,
            authorized_tools,
            Some(&thread_id),
            next_generation,
            self.opencode_launch_profile.as_ref(),
            self.cursor_cloud_launch_profile.as_ref(),
            completion_contract.as_ref().map(|contract| {
                (
                    contract.revision.as_str(),
                    contract.criterion_ids.as_slice(),
                )
            }),
            observe,
        )?;
        replacement.durable_tool_call_replays = durable_tool_call_replays;
        if replacement.active_provider_turn_id.is_some() {
            // A terminal can race the provider's own durable idle-state write.
            // This process has work Paperclip never dispatched in the new
            // epoch, so revoke its request authority and reap it. Retain the
            // exact ledger for diagnostics, but never expose the unexpected
            // turn as ordinary active work or admit a replacement.
            replacement.settled_provider_turn_ids =
                std::mem::take(&mut self.settled_provider_turn_ids);
            replacement.active_provider_turn_id = None;
            replacement.ambiguous_turn_start_pending = true;
            replacement.rejected_accepted_turn = Some(RejectedAcceptedTurn::InvalidIdentity);
            replacement.quarantined = true;
            replacement.pending_messages.clear();
            replacement.deferred_ambiguous_messages.clear();
            replacement.pending_message_bytes = 0;
            let child_exit = replacement.retire_failed_startup();
            let _ = observe(ProviderStartupObservation::Failed {
                stage: ProviderStartupStage::Admission,
                child_exit,
                no_reply: false,
            });
            replacement.expected_shutdown = false;
            *self = replacement;
            return Err(LocalRunnerError::invalid(
                "Codex provider epoch rollover resumed unowned active work; the provider was terminated",
            ));
        }
        if let Some(authority) = completed_turn_authority.as_ref() {
            if let Err(error) = replacement.restore_completed_turn_authority(
                true,
                Some(authority.process_generation),
                Some(&authority.provider_turn_id),
            ) {
                let child_exit = replacement.retire_failed_startup();
                let _ = observe(ProviderStartupObservation::Failed {
                    stage: ProviderStartupStage::Admission,
                    child_exit,
                    no_reply: false,
                });
                return Err(error);
            }
        }
        replacement.completion_reconciliation_pending = completion_reconciliation_pending;
        *self = replacement;
        Ok(())
    }

    fn rollover_settled_turn_epoch_if_needed(&mut self) -> Result<(), LocalRunnerError> {
        if !self.settled_provider_turn_ids.at_capacity() {
            return Ok(());
        }
        self.restart_idle_identity_epoch()
    }

    pub(crate) fn has_active_goal(&self) -> bool {
        self.goal_allows_autonomous_turns
    }

    pub fn get_goal(&mut self) -> Result<Value, LocalRunnerError> {
        let result = self.request("thread/goal/get", json!({"threadId": self.thread_id}))?;
        self.goal_allows_autonomous_turns =
            result.pointer("/goal/status").and_then(Value::as_str) == Some("active");
        Ok(result)
    }

    pub fn set_goal(
        &mut self,
        objective: Option<&str>,
        status: Option<&str>,
        token_budget: Option<Option<u64>>,
    ) -> Result<Value, LocalRunnerError> {
        let starts_idle_turn = self.active_provider_turn_id.is_none()
            && (status == Some("active") || (status.is_none() && objective.is_some()));
        let prior_reconciliation_pending = self.completion_reconciliation_pending;
        let prior_buffered_message_count = self.pending_messages.len();
        if starts_idle_turn {
            if self.quarantined {
                return Err(LocalRunnerError::invalid(
                    "Codex provider is quarantined after unsafe recovered work",
                ));
            }
            if self.ambiguous_turn_start_pending {
                return Err(LocalRunnerError::invalid(
                    "Codex has an unresolved ambiguous provider turn start",
                ));
            }
            self.rollover_settled_turn_epoch_if_needed()?;
            // Activating an idle Codex goal starts a provider turn without a
            // turn/start response. Arm the same identity reconciliation used
            // by an ambiguous turn/start before sending the request because
            // turn/started may be buffered ahead of the goal response.
            self.completion_reconciliation_pending = false;
            self.ambiguous_turn_start_pending = true;
        }
        let mut params = json!({"threadId": self.thread_id});
        let params = params
            .as_object_mut()
            .expect("Codex goal parameters are an object");
        if let Some(objective) = objective {
            params.insert("objective".to_owned(), json!(objective));
        }
        if let Some(status) = status {
            params.insert("status".to_owned(), json!(status));
        }
        if let Some(token_budget) = token_budget {
            params.insert("tokenBudget".to_owned(), json!(token_budget));
        }
        match self.request_classified("thread/goal/set", Value::Object(params.clone())) {
            Ok(result) => {
                let effective_status = result
                    .pointer("/goal/status")
                    .or_else(|| result.get("status"))
                    .and_then(Value::as_str);
                self.goal_allows_autonomous_turns = effective_status == Some("active");
                if starts_idle_turn && effective_status.is_some_and(|value| value != "active") {
                    // Objective-only updates preserve the provider's current
                    // goal status. If that status is paused or otherwise
                    // inactive, no autonomous turn starts. Restore the prior
                    // reconciliation state unless the response raced with
                    // contradictory provider-work evidence.
                    let no_turn_evidence = self
                        .pending_messages
                        .iter()
                        .skip(prior_buffered_message_count)
                        .all(|buffered| is_non_active_goal_set_diagnostic(&buffered.value));
                    if no_turn_evidence {
                        self.ambiguous_turn_start_pending = false;
                        self.completion_reconciliation_pending = prior_reconciliation_pending;
                    }
                }
                Ok(result)
            }
            Err(ProviderRequestError::Rejected(error)) => {
                if starts_idle_turn {
                    let definite_rejection = self
                        .pending_messages
                        .iter()
                        .skip(prior_buffered_message_count)
                        .all(|buffered| is_unbound_rejected_turn_diagnostic(&buffered.value));
                    if definite_rejection {
                        self.ambiguous_turn_start_pending = false;
                        self.completion_reconciliation_pending = prior_reconciliation_pending;
                    }
                }
                Err(error)
            }
            Err(ProviderRequestError::Ambiguous(error)) => Err(error),
        }
    }

    pub fn clear_goal(&mut self) -> Result<Value, LocalRunnerError> {
        let result = self.request("thread/goal/clear", json!({"threadId": self.thread_id}))?;
        self.goal_allows_autonomous_turns = false;
        Ok(result)
    }

    pub fn start_turn(&mut self, message: &str, cwd: &str) -> Result<Value, LocalRunnerError> {
        self.start_turn_with_options(message, cwd, CodexTurnOptions::default())
    }

    pub fn start_turn_with_options(
        &mut self,
        message: &str,
        cwd: &str,
        options: CodexTurnOptions<'_>,
    ) -> Result<Value, LocalRunnerError> {
        self.start_turn_with_options_and_effort(message, cwd, options, None, None)
    }

    pub(crate) fn start_turn_with_options_and_effort(
        &mut self,
        message: &str,
        cwd: &str,
        options: CodexTurnOptions<'_>,
        effort: Option<&Value>,
        run_id: Option<&str>,
    ) -> Result<Value, LocalRunnerError> {
        let CodexTurnOptions {
            skills,
            reasoning_mode,
        } = options;
        if reasoning_mode.is_some_and(|mode| {
            self.config.provider != "opencode" || !matches!(mode, "default" | "disabled")
        }) {
            return Err(LocalRunnerError::invalid(
                "turn.reasoningMode requires OpenCode and must be default or disabled",
            ));
        }
        if skills.len() > 64 || (self.config.provider != "codex" && !skills.is_empty()) {
            return Err(LocalRunnerError::invalid(
                "explicit skills require Codex and at most 64 selections",
            ));
        }
        for skill in skills {
            skill.validate()?;
        }
        let effort = effort.filter(|value| !value.is_null());
        if effort.is_some_and(|value| {
            !matches!(
                value.as_str(),
                Some("minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra")
            )
        }) {
            return Err(LocalRunnerError::invalid(
                "unsupported native Codex reasoning effort",
            ));
        }
        if self.quarantined {
            return Err(LocalRunnerError::invalid(
                "Codex provider is quarantined after unsafe recovered work",
            ));
        }
        if self.active_provider_turn_id.is_some() {
            return Err(LocalRunnerError::invalid(
                "Codex already has an active provider turn",
            ));
        }
        if self.ambiguous_turn_start_pending {
            return Err(LocalRunnerError::invalid(
                "Codex has an unresolved ambiguous provider turn start",
            ));
        }
        if message.is_empty() || message.len() > MAX_INSTRUCTIONS_BYTES {
            return Err(LocalRunnerError::invalid(
                "Codex turn text is empty or exceeds the 1 MiB limit",
            ));
        }
        // Resolve the planning preset before any turn state changes, so a
        // local planning error never leaves an ambiguous turn start behind.
        let collaboration_mode =
            codex_plan_collaboration_mode(&self.config, self.observed_model.as_deref(), effort)?;
        self.rollover_settled_turn_epoch_if_needed()?;
        // Preserve the prior durable result until a replacement turn identity
        // is accepted. A rejected, ambiguous, or transport-failed attempt does
        // not prove that replacement work superseded the completed turn.
        let prior_reconciliation_pending = self.completion_reconciliation_pending;
        self.completion_reconciliation_pending = false;
        let prior_buffered_message_count = self.pending_messages.len();
        self.ambiguous_turn_start_pending = true;
        let runtime_request_scope = new_runtime_request_scope()?;
        let mut input = vec![json!({"type": "text", "text": message, "text_elements": []})];
        input.extend(skills.iter().map(|skill| json!(skill)));
        let mut turn_params = json!({
            "threadId": self.thread_id,
            "cwd": cwd,
            "runtimeWorkspaceRoots": [cwd],
            "input": input,
        });
        let turn_params_object = turn_params
            .as_object_mut()
            .expect("Codex turn parameters are an object");
        // The retained proxy's launch environment belongs to its first run.
        // Only runnerd's rotated authority supplies the current run identity.
        if self.config.provider == "opencode" {
            for (key, value) in
                opencode_turn_identity_params(run_id, self.completion_contract.as_ref())
            {
                turn_params_object.insert(key.to_owned(), value);
            }
        }
        if let Some(effort) = effort {
            turn_params_object.insert("effort".to_owned(), effort.clone());
        }
        // Codex resolves an unset summary from the model, and current models
        // resolve it to "none", so reasoning items carry no text. Request the
        // provider's own reasoning summaries for every Codex turn.
        if self.config.provider == "codex" {
            turn_params_object.insert("summary".to_owned(), json!("auto"));
        }
        if let Some(mode) = reasoning_mode {
            turn_params_object.insert("reasoningMode".to_owned(), json!(mode));
        }
        if self.permission_profile == "paperclip-runner-external-sandbox" {
            turn_params_object.insert(
                "sandboxPolicy".to_owned(),
                json!({"type": "externalSandbox", "networkAccess": "enabled"}),
            );
        } else {
            turn_params_object.insert("permissions".to_owned(), json!(self.permission_profile));
        }
        // A read-only (Planning) Codex run uses Codex's native plan
        // collaboration mode, so a finished proposal arrives as Codex's own
        // `plan` item for Paperclip's Plan document and approval gate.
        if let Some(collaboration_mode) = collaboration_mode {
            turn_params_object.insert("collaborationMode".to_owned(), collaboration_mode);
        }
        let result = match self.request_classified("turn/start", turn_params) {
            Ok(result) => result,
            Err(ProviderRequestError::Rejected(error)) => {
                // A definite rejection proves no replacement work began.
                // Only diagnostics without provider-work identity belong to
                // that rejected request. Contradictory turn/item evidence or a
                // server request leaves the start ambiguous until a validated
                // replacement identity is observed.
                let definite_rejection = self
                    .pending_messages
                    .iter()
                    .skip(prior_buffered_message_count)
                    .all(|buffered| is_unbound_rejected_turn_diagnostic(&buffered.value));
                if definite_rejection {
                    self.ambiguous_turn_start_pending = false;
                    self.completion_reconciliation_pending = prior_reconciliation_pending;
                }
                return Err(error);
            }
            Err(ProviderRequestError::Ambiguous(error)) => return Err(error),
        };
        let provider_turn_id = result
            .pointer("/turn/id")
            .or_else(|| result.get("turnId"))
            .and_then(Value::as_str);
        let provider_turn_id = match bounded_provider_turn_id(provider_turn_id) {
            Ok(provider_turn_id) => provider_turn_id,
            Err(error) => {
                // A successful turn/start response means the provider may
                // already be executing the work. Without a bounded identity,
                // runnerd cannot durably bind, interrupt, or reconcile it.
                // Terminate the process and let the durable backend close the
                // run before returning the protocol error.
                self.rejected_accepted_turn = Some(RejectedAcceptedTurn::InvalidIdentity);
                self.expected_shutdown = true;
                self.completed_turn_authority = None;
                let _ = self.cancel_pending_requests();
                let _ = self.process.terminate_group();
                return Err(error);
            }
        };
        if self.settled_provider_turn_ids.contains(&provider_turn_id) {
            return Err(self.reject_accepted_reused_turn_identity(provider_turn_id));
        }
        // Only a validated provider turn identity proves that replacement
        // work exists and supersedes the prior completed result.
        self.accept_replacement_turn(provider_turn_id, runtime_request_scope);
        Ok(result)
    }

    fn classify_ambiguous_turn_message(
        &mut self,
        message: &Value,
    ) -> Result<AmbiguousTurnMessage, LocalRunnerError> {
        if !self.ambiguous_turn_start_pending {
            return Ok(AmbiguousTurnMessage::Ready);
        }

        let Some(method) = message.get("method").and_then(Value::as_str) else {
            return Ok(AmbiguousTurnMessage::Deferred);
        };
        let params = message.get("params").cloned().unwrap_or(Value::Null);
        let provider_turn_id = notification_turn_id(&params);
        let identity_required = matches!(method, "turn/started" | "turn/completed");
        if provider_turn_id.is_none() && !identity_required {
            return Ok(AmbiguousTurnMessage::Deferred);
        }
        validate_notification_binding(&self.thread_id, None, &params)?;
        let provider_turn_id =
            bounded_identifier(provider_turn_id, "Codex turn id").map_err(|_| {
                LocalRunnerError::invalid(format!(
                    "Codex {method} cannot resolve an ambiguous turn start without a valid turn id"
                ))
            })?;

        if self.settled_provider_turn_ids.contains(&provider_turn_id) {
            return Err(self.reject_accepted_reused_turn_identity(provider_turn_id));
        }

        let runtime_request_scope = new_runtime_request_scope()?;
        self.accept_replacement_turn(provider_turn_id.clone(), runtime_request_scope);
        if method == "turn/started" && message.get("id").is_none() {
            Ok(AmbiguousTurnMessage::ReconciledWithStart)
        } else {
            Ok(AmbiguousTurnMessage::ReconciledNeedsStart { provider_turn_id })
        }
    }

    fn accept_replacement_turn(
        &mut self,
        provider_turn_id: String,
        runtime_request_scope: [u8; 16],
    ) {
        self.ambiguous_turn_start_pending = false;
        self.expected_shutdown = false;
        self.completed_turn_authority = None;
        self.active_turn_result_authoritative = false;
        self.completion_reconciliation_pending = false;
        self.completed_tool_call_ids.clear();
        self.unauthorized_tool_diagnostics = 0;
        // Retain the prior settled identity while the next turn runs. Besides
        // recognizing delayed prior-turn requests, this fails closed if a
        // provider ambiguously reuses the same turn id for fresh work.
        self.provider_termination_receipt = None;
        self.active_provider_turn_id = Some(provider_turn_id);
        self.runtime_request_scope = runtime_request_scope;
    }

    fn reject_accepted_reused_turn_identity(
        &mut self,
        provider_turn_id: String,
    ) -> LocalRunnerError {
        // Both a successful response and identity-bearing evidence after an
        // ambiguous response prove the provider accepted work. A settled
        // identity cannot durably own that work, so terminate its process
        // before returning instead of leaving an untracked turn alive.
        self.rejected_accepted_turn = Some(RejectedAcceptedTurn::ReusedIdentity(provider_turn_id));
        self.expected_shutdown = true;
        self.completed_turn_authority = None;
        let _ = self.cancel_pending_requests();
        let _ = self.process.terminate_group();
        LocalRunnerError::invalid(
            "Codex reused a settled provider turn identity after accepting work; the provider was terminated",
        )
    }

    /// Starts Codex's on-demand context compaction. Codex runs compaction as
    /// its own turn, but `thread/compact/start` answers `{}`, so the turn
    /// identity is bound from the `turn/started` notification that follows.
    /// Messages read while waiting stay buffered for normal event delivery.
    pub fn start_compaction_turn(&mut self) -> Result<Value, LocalRunnerError> {
        if self.config.provider != "codex" {
            return Err(LocalRunnerError::invalid(
                "on-demand context compaction requires Codex",
            ));
        }
        if self.quarantined {
            return Err(LocalRunnerError::invalid(
                "Codex provider is quarantined after unsafe recovered work",
            ));
        }
        if self.active_provider_turn_id.is_some() {
            return Err(LocalRunnerError::invalid(
                "Codex already has an active provider turn",
            ));
        }
        if self.ambiguous_turn_start_pending {
            return Err(LocalRunnerError::invalid(
                "Codex has an unresolved ambiguous provider turn start",
            ));
        }
        self.rollover_settled_turn_epoch_if_needed()?;
        let prior_reconciliation_pending = self.completion_reconciliation_pending;
        self.completion_reconciliation_pending = false;
        let prior_buffered_message_count = self.pending_messages.len();
        self.ambiguous_turn_start_pending = true;
        let runtime_request_scope = new_runtime_request_scope()?;
        match self.request_classified("thread/compact/start", json!({"threadId": self.thread_id})) {
            Ok(_) => {}
            Err(ProviderRequestError::Rejected(error)) => {
                let definite_rejection = self
                    .pending_messages
                    .iter()
                    .skip(prior_buffered_message_count)
                    .all(|buffered| is_unbound_rejected_turn_diagnostic(&buffered.value));
                if definite_rejection {
                    self.ambiguous_turn_start_pending = false;
                    self.completion_reconciliation_pending = prior_reconciliation_pending;
                }
                return Err(error);
            }
            Err(ProviderRequestError::Ambiguous(error)) => return Err(error),
        }
        let deadline = std::time::Instant::now() + Duration::from_secs(30);
        let mut scanned = prior_buffered_message_count;
        loop {
            while scanned < self.pending_messages.len() {
                let message = &self.pending_messages[scanned].value;
                scanned += 1;
                if message.get("method").and_then(Value::as_str) != Some("turn/started")
                    || message.get("id").is_some()
                {
                    continue;
                }
                let params = message.get("params").cloned().unwrap_or(Value::Null);
                validate_notification_binding(&self.thread_id, None, &params)?;
                let provider_turn_id = match bounded_provider_turn_id(notification_turn_id(&params))
                {
                    Ok(provider_turn_id) => provider_turn_id,
                    Err(error) => {
                        // Codex accepted the compaction without a usable
                        // identity. It cannot be bound or interrupted, so
                        // terminate it like an invalid turn/start response.
                        self.rejected_accepted_turn = Some(RejectedAcceptedTurn::InvalidIdentity);
                        self.expected_shutdown = true;
                        self.completed_turn_authority = None;
                        let _ = self.cancel_pending_requests();
                        let _ = self.process.terminate_group();
                        return Err(error);
                    }
                };
                if self.settled_provider_turn_ids.contains(&provider_turn_id) {
                    return Err(self.reject_accepted_reused_turn_identity(provider_turn_id));
                }
                self.accept_replacement_turn(provider_turn_id.clone(), runtime_request_scope);
                return Ok(json!({"turn": {"id": provider_turn_id}}));
            }
            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            if remaining.is_zero() {
                // The start stays ambiguous: a late turn/started is still
                // adopted by the ambiguous-start validator.
                return Err(LocalRunnerError::invalid(
                    "Codex thread/compact/start did not report its turn within 30 seconds",
                ));
            }
            let Some(line) = self.receive_provider_stdout_line(remaining)? else {
                if let Some(exit) = self.process.try_wait()? {
                    self.drain_provider_diagnostics(Duration::from_millis(50));
                    let diagnostic_suffix = self.provider_diagnostic_suffix();
                    return Err(LocalRunnerError::invalid(format!(
                        "Codex exited before its compaction turn started (exitCode={:?}, signal={:?}){diagnostic_suffix}",
                        exit.exit_code, exit.signal
                    )));
                }
                continue;
            };
            let trace_frame_id = self.trace_inbound(&line);
            let message = parse_provider_message(&line)?;
            if self
                .pending_messages
                .len()
                .saturating_add(self.deferred_ambiguous_messages.len())
                >= MAX_BUFFERED_MESSAGES
            {
                return Err(LocalRunnerError::invalid(
                    "Codex emitted too many messages before its compaction turn started",
                ));
            }
            let retained_bytes = json_size(&message, "buffered Codex provider message")?;
            self.pending_message_bytes =
                retain_buffered_message_bytes(self.pending_message_bytes, retained_bytes)
                    .ok_or_else(|| {
                        LocalRunnerError::invalid(
                            "Codex buffered messages exceed the 16 MiB aggregate limit",
                        )
                    })?;
            self.pending_messages.push_back(BufferedProviderMessage {
                value: message,
                trace_frame_id,
            });
        }
    }

    pub fn steer_turn(&mut self, message: &str) -> Result<Value, LocalRunnerError> {
        let turn_id = self
            .active_provider_turn_id
            .clone()
            .ok_or_else(|| LocalRunnerError::invalid("Codex has no active provider turn"))?;
        if message.is_empty() || message.len() > MAX_INSTRUCTIONS_BYTES {
            return Err(LocalRunnerError::invalid(
                "Codex steering text is empty or oversized",
            ));
        }
        self.request(
            "turn/steer",
            json!({
                "threadId": self.thread_id,
                "expectedTurnId": turn_id,
                "input": [{"type": "text", "text": message, "text_elements": []}],
            }),
        )
    }

    pub fn interrupt_turn(&mut self) -> Result<Value, LocalRunnerError> {
        let turn_id = self
            .active_provider_turn_id
            .clone()
            .ok_or_else(|| LocalRunnerError::invalid("Codex has no active provider turn"))?;
        self.cancel_pending_requests()?;
        self.request(
            "turn/interrupt",
            json!({"threadId": self.thread_id, "turnId": turn_id}),
        )
    }

    pub(crate) fn cursor_cloud_terminal_delivery(
        &mut self,
    ) -> Result<Option<crate::cursor_cloud_proxy::TerminalDelivery>, LocalRunnerError> {
        if self.config.provider != "cursor_cloud" {
            return Ok(None);
        }
        let snapshot = self.read_thread()?;
        if snapshot.pointer("/thread/id").and_then(Value::as_str) != Some(self.thread_id.as_str()) {
            return Err(LocalRunnerError::invalid(
                "Cursor Cloud terminal snapshot changed its thread",
            ));
        }
        let Some(value) = snapshot
            .get("cursorCloudTerminalDelivery")
            .filter(|value| !value.is_null())
        else {
            return Ok(None);
        };
        if latest_active_turn_id(&snapshot).is_some() {
            return Err(LocalRunnerError::invalid(
                "Cursor Cloud terminal snapshot also reports active work",
            ));
        }
        let delivery = crate::cursor_cloud_proxy::TerminalDelivery::parse(value, &self.thread_id)?;
        self.active_provider_turn_id = None;
        Ok(Some(delivery))
    }

    pub(crate) fn acknowledge_cursor_cloud_terminal(
        &mut self,
        delivery: &crate::cursor_cloud_proxy::TerminalDelivery,
    ) -> Result<(), LocalRunnerError> {
        if self.config.provider != "cursor_cloud" || delivery.thread_id != self.thread_id {
            return Err(LocalRunnerError::invalid(
                "Cursor Cloud terminal receipt changed its provider",
            ));
        }
        let response = self.request(
            "paperclip/ackTerminal",
            json!({"turnId":delivery.turn_id,"receiptId":delivery.receipt_id}),
        )?;
        if response.get("acknowledged") != Some(&Value::Bool(true))
            || response.get("turnId").and_then(Value::as_str) != Some(delivery.turn_id.as_str())
            || response.get("receiptId").and_then(Value::as_str)
                != Some(delivery.receipt_id.as_str())
        {
            return Err(LocalRunnerError::invalid(
                "Cursor Cloud terminal receipt was not acknowledged",
            ));
        }
        Ok(())
    }

    /// Provider evidence for a `turn/start` whose outcome a process loss or a
    /// transport timeout hid. Returns `true` only when this resumed thread has
    /// no active turn and its newest recorded turn is absent or one Paperclip
    /// already settled: the provider records a turn before it runs anything,
    /// so the ambiguous start never created one. Codex lists its thread turns.
    /// The OpenCode proxy answers from the session's stored messages: OpenCode
    /// stores the user message of a prompt before it runs the prompt, so a
    /// session with no message never received it. Any other history, an
    /// incomplete page, or another provider returns `false` and keeps the
    /// start ambiguous.
    pub(crate) fn ambiguous_turn_start_never_created_a_turn(
        &mut self,
        settled_provider_turn_ids: &BTreeSet<String>,
    ) -> Result<bool, LocalRunnerError> {
        if !matches!(self.config.provider.as_str(), "codex" | "opencode")
            || self.active_provider_turn_id.is_some()
        {
            return Ok(false);
        }
        let page = self.request("thread/turns/list", self.newest_turn_page_params())?;
        Ok(newest_turn_page_proves_no_new_turn(
            &page,
            settled_provider_turn_ids,
        ))
    }

    /// The first `thread/turns/list` page `read_thread` requests, narrowed to
    /// the newest turn's metadata.
    fn newest_turn_page_params(&self) -> Value {
        let mut params = serde_json::Map::new();
        params.insert("threadId".to_owned(), Value::String(self.thread_id.clone()));
        params.insert("cursor".to_owned(), Value::Null);
        params.insert("limit".to_owned(), Value::from(1));
        params.insert("sortDirection".to_owned(), Value::from("desc"));
        params.insert("itemsView".to_owned(), Value::from("notLoaded"));
        Value::Object(params)
    }

    pub(crate) fn read_thread_after_recovery_goal(
        &mut self,
        goal_is_dormant: fn(&Value) -> bool,
    ) -> Result<Value, LocalRunnerError> {
        // The preceding goal reply supersedes earlier notifications. Inspect only
        // frames received by this read, and leave them queued for normal delivery.
        let first = self.pending_messages.len();
        let snapshot = self.read_thread()?;
        for message in self.pending_messages.iter().skip(first) {
            if message.value["method"] == "thread/goal/updated" {
                let params = &message.value["params"];
                validate_notification_binding(&self.thread_id, None, params)?;
                if !params["goal"].is_object() || !goal_is_dormant(params) {
                    return Err(LocalRunnerError::invalid(
                        "saved dormant Codex session resumed an active or unknown goal",
                    ));
                }
            }
        }
        Ok(snapshot)
    }

    pub fn read_thread(&mut self) -> Result<Value, LocalRunnerError> {
        // Probing provider state does not supersede an authoritative terminal.
        // A later replacement turn must still establish its own identity.
        // It does prove the provider remained live after that terminal, so a
        // subsequent nonzero exit is a separate idle-session failure.
        self.completion_reconciliation_pending = false;
        if self.config.provider != "codex" {
            return self.request(
                "thread/read",
                json!({"threadId": self.thread_id, "includeTurns": true}),
            );
        }
        let mut snapshot = self.request(
            "thread/read",
            json!({"threadId": self.thread_id, "includeTurns": false}),
        )?;
        if snapshot.pointer("/thread/id").and_then(Value::as_str) != Some(self.thread_id.as_str()) {
            return Err(LocalRunnerError::invalid(
                "Codex thread/read returned a different thread",
            ));
        }
        // Only metadata is needed to establish live authority. Never hydrate
        // message contents just to decide whether this thread has an active turn.
        match snapshot
            .pointer("/thread/status/type")
            .and_then(Value::as_str)
        {
            Some("idle") => {
                snapshot["thread"]["turns"] = json!([]);
                return Ok(snapshot);
            }
            Some("active") => {}
            _ => {
                return Err(LocalRunnerError::invalid(
                    "codex_history_incomplete: unavailable thread status",
                ))
            }
        };
        let mut cursor = Value::Null;
        let mut cursors = BTreeSet::new();
        let mut turns = BTreeMap::new();
        for _ in 0..10_000 {
            let page = self
                .request(
                    "thread/turns/list",
                    json!({
                        "threadId": self.thread_id, "cursor": cursor, "limit": 100,
                        "sortDirection": "desc", "itemsView": "notLoaded",
                    }),
                )
                .map_err(|error| {
                    LocalRunnerError::invalid(format!(
                "codex_history_read_failed: supported thread/turns/list is required: {error}"
            ))
                })?;
            let data = page.get("data").and_then(Value::as_array).ok_or_else(|| {
                LocalRunnerError::invalid("codex_history_incomplete: turn page omitted data")
            })?;
            for turn in data {
                let id = bounded_provider_turn_id(turn.get("id").and_then(Value::as_str))?;
                if !matches!(
                    turn.get("status").and_then(Value::as_str),
                    Some("inProgress" | "completed" | "failed" | "interrupted" | "cancelled")
                ) {
                    return Err(LocalRunnerError::invalid(
                        "codex_history_incomplete: invalid turn status",
                    ));
                }
                turns.insert(id, turn.clone());
            }
            let found_active = turns
                .values()
                .any(|turn| turn.get("status").and_then(Value::as_str) == Some("inProgress"));
            let next = page.get("nextCursor").cloned().unwrap_or(Value::Null);
            if next.is_null() || found_active {
                if !found_active {
                    return Err(LocalRunnerError::invalid(
                        "codex_history_incomplete: active thread has no active turn",
                    ));
                }
                snapshot["thread"]["turns"] = Value::Array(turns.into_values().collect());
                return Ok(snapshot);
            }
            let next_text = next
                .as_str()
                .filter(|value| !value.is_empty())
                .ok_or_else(|| {
                    LocalRunnerError::invalid("codex_history_incomplete: invalid turn cursor")
                })?;
            if !cursors.insert(next_text.to_owned()) {
                return Err(LocalRunnerError::invalid(
                    "codex_history_incomplete: repeated turn cursor",
                ));
            }
            cursor = next;
        }
        Err(LocalRunnerError::invalid(
            "codex_history_incomplete: turn page limit exceeded",
        ))
    }

    pub fn resolve_runtime_request(
        &mut self,
        request_id: &str,
        response: &Value,
    ) -> Result<(), LocalRunnerError> {
        let pending = self
            .pending_runtime_requests
            .get(request_id)
            .cloned()
            .ok_or_else(|| {
                LocalRunnerError::invalid("runtime response has no pending Codex request")
            })?;
        if self.active_provider_turn_id.as_deref() != Some(pending.turn_id.as_str()) {
            return Err(LocalRunnerError::invalid(
                "runtime response belongs to another Codex turn",
            ));
        }
        let result = if pending.method == "mcpServer/elicitation/request" {
            crate::stdio_mcp::tool_approval_response(response)?
        } else if pending.method == OPENCODE_RUNTIME_REQUEST_METHOD
            && is_opencode_permission_request(&pending.params)
        {
            opencode_permission_response(&pending.params, response)?
        } else {
            codex_question_response(&pending, response)?
        };
        self.process
            .send(&json!({"id": pending.rpc_id, "result": result}))?;
        if let Some(completed) = self.pending_runtime_requests.remove(request_id) {
            self.pending_runtime_request_bytes = self
                .pending_runtime_request_bytes
                .saturating_sub(completed.retained_bytes);
        }
        Ok(())
    }

    fn reject_descendant_request(
        &mut self,
        rpc_id: Value,
        method: &str,
    ) -> Result<Option<CodexProviderEvent>, LocalRunnerError> {
        // A recognized helper is part of the provider conversation, but has no
        // Paperclip task binding. Reject its RPC without borrowing root authority
        // or quarantining the root run. Unknown foreign threads still fail closed.
        let message = "Paperclip tools are authorized only for the parent task. Return your findings to the parent agent; it must perform Paperclip coordination and ask the user questions.";
        let response = if method == "item/tool/call" {
            json!({"id": rpc_id, "result": codex_tool_failure(message)})
        } else {
            json!({"id": rpc_id, "error": {"code": -32000, "message": message}})
        };
        self.send_courtesy_response(&response)?;
        if self.notification_identity_diagnostics >= 32 {
            return Ok(None);
        }
        self.notification_identity_diagnostics += 1;
        Ok(Some(CodexProviderEvent::Notification {
            method: "warning".to_owned(),
            params: json!({"message": message, "providerMethod": bounded_method(method)}),
        }))
    }

    fn reject_unauthorized_tool_request(
        &mut self,
        rpc_id: Value,
        operation_id: &str,
    ) -> Result<Option<CodexProviderEvent>, LocalRunnerError> {
        // A model may request a stale or unadvertised dynamic tool name (for
        // example, a tool name remembered from earlier in a resumed thread's
        // conversation history or omitted from the current run's authorized
        // tool set). Reject the RPC with a structured tool error without
        // executing anything or crashing runnerd so the model can recover.
        let bounded_tool = bounded_method(operation_id);
        let display_tool = if bounded_tool.is_empty() {
            "unknown"
        } else {
            bounded_tool.as_str()
        };
        let message = format!("Paperclip did not authorize tool {display_tool} for this run");
        self.send_courtesy_response(&json!({
            "id": rpc_id,
            "result": codex_tool_failure(&message),
        }))?;
        if self.unauthorized_tool_diagnostics >= 32 {
            return Ok(None);
        }
        self.unauthorized_tool_diagnostics += 1;
        Ok(Some(CodexProviderEvent::Notification {
            method: "warning".to_owned(),
            params: json!({
                "message": format!("rejected unauthorized tool {display_tool}"),
                "providerMethod": "item/tool/call",
                "operationId": display_tool,
            }),
        }))
    }

    fn reject_post_terminal_request(
        &mut self,
        rpc_id: Value,
        method: &str,
    ) -> Result<Option<CodexProviderEvent>, LocalRunnerError> {
        let message = format!(
            "ignored delayed {} request after the Codex turn terminated",
            bounded_method(method)
        );
        let response = if method == "item/tool/call" {
            json!({
                "id": rpc_id,
                "result": codex_tool_failure("the Codex turn has already terminated"),
            })
        } else if method == OPENCODE_RUNTIME_REQUEST_METHOD {
            json!({
                "id": rpc_id,
                "result": {"resolution": {"action": "cancel"}},
            })
        } else {
            json!({
                "id": rpc_id,
                "error": {"code": -32000, "message": "the Codex turn has already terminated"},
            })
        };
        // The terminal notification is already authoritative and may be
        // waiting in the durable outbox. A courtesy rejection must not turn a
        // provider that has closed stdin into a fatal polling error.
        let _ = self.send_courtesy_response(&response);
        Ok(Some(CodexProviderEvent::Notification {
            method: "warning".to_owned(),
            params: json!({"message": message, "providerMethod": bounded_method(method)}),
        }))
    }

    fn exit_event(&self, exit: ProcessExitFact, drain_timed_out: bool) -> CodexProviderEvent {
        // A recorded terminal remains authoritative even if its reusable
        // process later fails. Only a completion from this exact generation
        // can reconcile that exit; fresh or ambiguous work revokes the old
        // reconciliation, and an incomplete stdout drain never certifies it.
        let completed_turn_authoritative = !self.quarantined
            && self.completed_turn_authority.is_some()
            && self.active_provider_turn_id.is_none();
        let completed_turn_observed_by_process = !self.quarantined
            && self
                .completed_turn_authority
                .as_ref()
                .is_some_and(|authority| authority.process_generation == self.process_generation);
        CodexProviderEvent::Exited {
            exit_code: exit.exit_code,
            success: !self.quarantined
                && !drain_timed_out
                && exit.success
                && !self.ambiguous_turn_start_pending
                && (self.expected_shutdown || completed_turn_authoritative),
            completed_turn_authoritative,
            completed_turn_observed_by_process,
            completion_reconciles_exit: !drain_timed_out
                && completed_turn_authoritative
                && completed_turn_observed_by_process
                && self.completion_reconciliation_pending,
            process_generation: self.process_generation,
            completed_turn_process_generation: self
                .completed_turn_authority
                .as_ref()
                .filter(|_| !self.quarantined)
                .map(|authority| authority.process_generation),
        }
    }

    pub fn poll(&mut self) -> Result<Option<CodexProviderEvent>, LocalRunnerError> {
        self.poll_with_control(true)
    }

    pub(crate) fn poll_disconnected(
        &mut self,
    ) -> Result<Option<CodexProviderEvent>, LocalRunnerError> {
        self.poll_with_control(false)
    }

    fn disconnected_message_is_passive(&self, message: &Value) -> bool {
        let Some(method) = message.get("method").and_then(Value::as_str) else {
            return false;
        };
        let params = message.get("params").unwrap_or(&Value::Null);
        // Preserve frames that need a request, authority reconciliation or a
        // terminal tail drain for the ordinary connected path.
        if method == "turn/started"
            && !notification_turn_id(params)
                .is_some_and(|id| Some(id) == self.active_provider_turn_id.as_deref())
        {
            return false;
        }
        message.get("id").is_none()
            && normalized_codex_terminal_event_type(method, params).is_none()
            && !matches!(
                params.pointer("/item/type").and_then(Value::as_str),
                Some("collabAgentToolCall" | "subAgentActivity")
            )
            && matches!(
                classify_notification_thread(
                    method,
                    &self.thread_id,
                    &self.descendant_thread_ids,
                    params
                ),
                Ok(NotificationThread::Root | NotificationThread::UnrelatedInformation)
            )
            && validate_notification_binding(
                &self.thread_id,
                self.active_provider_turn_id.as_deref(),
                params,
            )
            .is_ok()
    }

    fn poll_with_control(
        &mut self,
        allow_control: bool,
    ) -> Result<Option<CodexProviderEvent>, LocalRunnerError> {
        if !allow_control
            && (self.quarantined
                || self.ambiguous_turn_start_pending
                || self.process.try_wait()?.is_some())
        {
            return Ok(None);
        }
        if self.process.stdout_failed() {
            return Err(LocalRunnerError::invalid(
                "Codex stdout closed without a valid reader EOF",
            ));
        }
        // A leader may exit while its reader still owns queued frames, or while
        // a descendant retains the pipe. Observe exit even during output floods
        // and bound only this post-exit drain by the existing shutdown grace.
        if let Some(exit) = self.process.try_wait()? {
            if self
                .exit_drain
                .as_ref()
                .is_none_or(|drain| drain.process_generation != self.process_generation)
            {
                self.exit_drain = Some(ProviderExitDrain {
                    process_generation: self.process_generation,
                    deadline: std::time::Instant::now() + self.process.shutdown_grace(),
                    timed_out: false,
                    warning_emitted: false,
                });
            }
            let drain = self
                .exit_drain
                .as_mut()
                .expect("observed exit has a drain bound");
            drain.timed_out |=
                !self.process.stdout_drained() && std::time::Instant::now() >= drain.deadline;
            if drain.timed_out {
                if !drain.warning_emitted {
                    drain.warning_emitted = true;
                    return Ok(Some(CodexProviderEvent::Notification {
                        method: "configWarning".to_owned(),
                        params: json!({
                            "code": "provider_stdout_drain_timeout",
                            "message": "Provider exited before stdout was fully drained within shutdown grace; the session cannot be safely reused.",
                        }),
                    }));
                }
                return Ok(Some(self.exit_event(exit, true)));
            }
        }
        if self.quarantined {
            // Never interpret provider-originated requests after fail-closed
            // quarantine. Drain output only so process termination cannot
            // deadlock on a full pipe, then surface an unequivocal failure.
            if self
                .process
                .receive_stdout_line(Duration::from_millis(1))?
                .is_some()
            {
                return Ok(None);
            }
            if !self.process.stdout_drained() {
                return Ok(None);
            }
            return Ok(self
                .process
                .try_wait()?
                .map(|exit| CodexProviderEvent::Exited {
                    exit_code: exit.exit_code,
                    success: false,
                    completed_turn_authoritative: false,
                    completed_turn_observed_by_process: false,
                    completion_reconciles_exit: false,
                    process_generation: self.process_generation,
                    completed_turn_process_generation: None,
                }));
        }
        let buffered = self.pending_messages.pop_front();
        if let Some(buffered) = buffered.as_ref() {
            self.pending_message_bytes = self.pending_message_bytes.saturating_sub(json_size(
                &buffered.value,
                "buffered Codex provider message",
            )?);
        }
        let (message, trace_frame_id) = if let Some(buffered) = buffered {
            (buffered.value, buffered.trace_frame_id)
        } else {
            let Some(line) = self.process.receive_stdout_line(Duration::from_millis(1))? else {
                let exit = self.process.try_wait()?;
                if !self.process.stdout_drained() {
                    return Ok(None);
                }
                return if let Some(exit) = exit {
                    Ok(Some(self.exit_event(exit, false)))
                } else {
                    Ok(None)
                };
            };
            let trace_frame_id = self.trace_inbound(&line);
            let message = parse_provider_message(&line).map_err(|error| {
                if let (Some(trace), Some(frame_id)) = (self.trace.as_mut(), trace_frame_id) {
                    trace.interpretation(
                        frame_id,
                        "rust_jsonrpc_parse",
                        "codex.jsonrpc.invalid",
                        "rejected",
                        Vec::new(),
                        "Provider frame was not valid JSON-RPC",
                    );
                }
                error
            })?;
            (message, trace_frame_id)
        };
        if !allow_control && !self.disconnected_message_is_passive(&message) {
            let bytes = json_size(&message, "buffered Codex provider message")?;
            self.pending_message_bytes =
                retain_buffered_message_bytes(self.pending_message_bytes, bytes).ok_or_else(
                    || {
                        LocalRunnerError::invalid(
                            "Codex buffered messages exceed the 16 MiB aggregate limit",
                        )
                    },
                )?;
            self.pending_messages.push_front(BufferedProviderMessage {
                value: message,
                trace_frame_id,
            });
            return Ok(None);
        }
        self.last_trace_frame_id = trace_frame_id;
        if let (Some(trace), Some(frame_id)) = (self.trace.as_mut(), trace_frame_id) {
            let method = message.get("method").and_then(Value::as_str);
            trace.interpretation(
                frame_id,
                "rust_jsonrpc_parse",
                if method == Some("item/tool/call") {
                    "codex.tool_call"
                } else if method.is_some() {
                    "codex.notification"
                } else {
                    "codex.unroutable"
                },
                if method.is_some() {
                    "mapped"
                } else {
                    "ignored"
                },
                Vec::new(),
                if method.is_some() {
                    "JSON-RPC frame parsed and routed to provider normalization"
                } else {
                    "JSON-RPC frame had no routable method"
                },
            );
        }

        if self.completed_turn_authority.is_some()
            && self.active_provider_turn_id.is_none()
            && message.get("method").and_then(Value::as_str) != Some("turn/completed")
        {
            // Output after the terminal proves the provider entered an idle
            // liveness phase. Keep the result authoritative, but do not let it
            // hide a later process failure.
            self.completion_reconciliation_pending = false;
        }

        let method = message.get("method").and_then(Value::as_str);
        if matches!(method, Some("thread/goal/updated" | "thread/goal/cleared")) {
            let params = message.get("params").cloned().unwrap_or(Value::Null);
            validate_notification_binding(&self.thread_id, None, &params)?;
            self.goal_allows_autonomous_turns = method == Some("thread/goal/updated")
                && params.pointer("/goal/status").and_then(Value::as_str) == Some("active");
        }
        if method == Some("turn/started")
            && self.active_provider_turn_id.is_none()
            && self.goal_allows_autonomous_turns
            && !self.quarantined
        {
            // Goal continuation has no turn/start response. Reuse the exact
            // ambiguous-start validator, including settled-ID rejection and
            // fresh tool/request receipt ownership for the accepted turn.
            self.ambiguous_turn_start_pending = true;
        }
        match self.classify_ambiguous_turn_message(&message)? {
            AmbiguousTurnMessage::Ready => {}
            AmbiguousTurnMessage::Deferred => {
                if self
                    .pending_messages
                    .len()
                    .saturating_add(self.deferred_ambiguous_messages.len())
                    >= MAX_BUFFERED_MESSAGES
                {
                    return Err(LocalRunnerError::invalid(
                        "Codex emitted too many messages before resolving an ambiguous turn start",
                    ));
                }
                let retained_bytes = json_size(&message, "buffered Codex provider message")?;
                self.pending_message_bytes =
                    retain_buffered_message_bytes(self.pending_message_bytes, retained_bytes)
                        .ok_or_else(|| {
                            LocalRunnerError::invalid(
                                "Codex buffered messages exceed the 16 MiB aggregate limit",
                            )
                        })?;
                self.deferred_ambiguous_messages
                    .push_back(BufferedProviderMessage {
                        value: message,
                        trace_frame_id,
                    });
                return Ok(None);
            }
            AmbiguousTurnMessage::ReconciledWithStart => {
                let mut replay = std::mem::take(&mut self.deferred_ambiguous_messages);
                replay.append(&mut self.pending_messages);
                self.pending_messages = replay;
            }
            AmbiguousTurnMessage::ReconciledNeedsStart { provider_turn_id } => {
                let mut replay = std::mem::take(&mut self.deferred_ambiguous_messages);
                let retained_bytes = json_size(&message, "buffered Codex provider message")?;
                self.pending_message_bytes =
                    retain_buffered_message_bytes(self.pending_message_bytes, retained_bytes)
                        .ok_or_else(|| {
                            LocalRunnerError::invalid(
                                "Codex buffered messages exceed the 16 MiB aggregate limit",
                            )
                        })?;
                replay.push_back(BufferedProviderMessage {
                    value: message,
                    trace_frame_id,
                });
                replay.append(&mut self.pending_messages);
                self.pending_messages = replay;
                return Ok(Some(CodexProviderEvent::Notification {
                    method: "turn/started".to_owned(),
                    params: json!({
                        "threadId": self.thread_id,
                        "turn": {"id": provider_turn_id, "status": "inProgress"},
                        "reconciled": true,
                    }),
                }));
            }
        }

        if let (Some(rpc_id), Some(method)) = (
            message.get("id").cloned(),
            message.get("method").and_then(Value::as_str),
        ) {
            if method == "item/tool/call" {
                let params = message.get("params").cloned().unwrap_or(Value::Null);
                if params.get("threadId").and_then(Value::as_str) != Some(self.thread_id.as_str()) {
                    if params
                        .get("threadId")
                        .and_then(Value::as_str)
                        .is_some_and(|id| self.descendant_thread_ids.contains(id))
                    {
                        return self.reject_descendant_request(rpc_id, method);
                    }
                    return Ok(Some(self.identity_failure(
                        method,
                        &params,
                        "thread_binding_mismatch",
                    )));
                }
                if request_targets_non_active_turn(
                    self.active_provider_turn_id.as_deref(),
                    &self.settled_provider_turn_ids,
                    &params,
                ) {
                    return self.reject_post_terminal_request(rpc_id, method);
                }
                let active_turn_id = self.active_provider_turn_id.as_deref().ok_or_else(|| {
                    LocalRunnerError::invalid("Codex tool call arrived outside an active turn")
                })?;
                if params.get("turnId").and_then(Value::as_str) != Some(active_turn_id) {
                    return Ok(Some(self.identity_failure(
                        method,
                        &params,
                        "turn_binding_mismatch",
                    )));
                }
                let call_id = bounded_identifier(
                    params.get("callId").and_then(Value::as_str),
                    "Codex tool callId",
                )?;
                let operation_id = bounded_identifier(
                    params.get("tool").and_then(Value::as_str),
                    "Codex tool name",
                )?;
                if !self.authorized_tool_ids.contains(&operation_id) {
                    return self.reject_unauthorized_tool_request(rpc_id, &operation_id);
                }
                let input = params.get("arguments").cloned().unwrap_or(Value::Null);
                let input_bytes = serde_json::to_vec(&input)
                    .map_err(|error| {
                        LocalRunnerError::invalid(format!(
                            "Codex tool arguments are not serializable: {error}"
                        ))
                    })?
                    .len();
                let rpc_id_bytes = serde_json::to_vec(&rpc_id)
                    .map_err(|error| {
                        LocalRunnerError::invalid(format!(
                            "Codex JSON-RPC id is not serializable: {error}"
                        ))
                    })?
                    .len();
                let retained_bytes = pending_tool_request_size([
                    input_bytes,
                    rpc_id_bytes,
                    call_id.len(),
                    operation_id.len(),
                ])?;
                let pending = PendingToolRequest {
                    rpc_id: rpc_id.clone(),
                    operation_id: operation_id.clone(),
                    input: input.clone(),
                    retained_bytes,
                };
                let completed_replay = self.completed_tool_call_ids.contains(&call_id);
                if completed_replay && !self.durable_tool_call_replays {
                    return Err(LocalRunnerError::invalid(
                        "Codex reused a completed tool call id",
                    ));
                }
                if let Some(existing) = self.pending_tool_requests.get(&call_id) {
                    if existing != &pending {
                        return Err(LocalRunnerError::invalid(
                            "Codex reused a tool call id with different input",
                        ));
                    }
                    return Ok(None);
                }
                if self
                    .pending_tool_requests
                    .values()
                    .any(|existing| existing.rpc_id == rpc_id)
                {
                    return Err(LocalRunnerError::invalid(
                        "Codex reused a pending JSON-RPC id for another tool call",
                    ));
                }
                if self.pending_tool_requests.len() >= MAX_PENDING_TOOL_REQUESTS {
                    return Err(LocalRunnerError::invalid(
                        "Codex emitted too many pending tool calls",
                    ));
                }
                if !completed_replay
                    && self.completed_tool_call_ids.len() >= MAX_COMPLETED_TOOL_CALL_IDS
                {
                    return Err(LocalRunnerError::invalid(
                        "Codex emitted too many completed tool calls in one turn",
                    ));
                }
                let retained_request_bytes = retain_pending_tool_request_bytes(
                    self.pending_tool_request_bytes,
                    retained_bytes,
                )?;
                self.pending_tool_requests.insert(call_id.clone(), pending);
                self.pending_tool_request_bytes = retained_request_bytes;
                return Ok(Some(CodexProviderEvent::ToolCall {
                    call_id,
                    operation_id,
                    input,
                }));
            }
            if matches!(
                method,
                "item/tool/requestUserInput" | OPENCODE_RUNTIME_REQUEST_METHOD
            ) || (method == "mcpServer/elicitation/request"
                && message
                    .pointer("/params/_meta/codex_approval_kind")
                    .and_then(Value::as_str)
                    == Some("mcp_tool_call"))
            {
                let params = message.get("params").cloned().unwrap_or(Value::Null);
                if matches!(
                    method,
                    "item/tool/requestUserInput" | "mcpServer/elicitation/request"
                ) && params.get("threadId").and_then(Value::as_str)
                    != Some(self.thread_id.as_str())
                {
                    if params
                        .get("threadId")
                        .and_then(Value::as_str)
                        .is_some_and(|id| self.descendant_thread_ids.contains(id))
                    {
                        return self.reject_descendant_request(rpc_id, method);
                    }
                    return Ok(Some(self.identity_failure(
                        method,
                        &params,
                        "thread_binding_mismatch",
                    )));
                }
                if request_targets_non_active_turn(
                    self.active_provider_turn_id.as_deref(),
                    &self.settled_provider_turn_ids,
                    &params,
                ) {
                    return self.reject_post_terminal_request(rpc_id, method);
                }
                let active_turn_id = self.active_provider_turn_id.clone().ok_or_else(|| {
                    LocalRunnerError::invalid(
                        "Codex runtime request arrived outside an active turn",
                    )
                })?;
                if runtime_request_turn_id(&params) != Some(active_turn_id.as_str()) {
                    return Err(LocalRunnerError::invalid(
                        "Codex runtime request named another turn",
                    ));
                }
                let opencode_permission = method == OPENCODE_RUNTIME_REQUEST_METHOD
                    && is_opencode_permission_request(&params);
                let (provider_request_id, question_set, option_labels) = if opencode_permission {
                    (
                        opencode_permission_request_id(&params)?,
                        Value::Null,
                        BTreeMap::new(),
                    )
                } else if method == OPENCODE_RUNTIME_REQUEST_METHOD {
                    opencode_question_set(&params)?
                } else if method == "mcpServer/elicitation/request" {
                    let servers = self
                        ._stdio_mcp
                        .as_ref()
                        .map(|session| {
                            session
                                .entries
                                .iter()
                                .map(|(name, _)| name.as_str())
                                .collect::<Vec<_>>()
                        })
                        .unwrap_or_default();
                    crate::stdio_mcp::validate_tool_approval(&params, &servers)?;
                    (rpc_id.to_string(), Value::Null, BTreeMap::new())
                } else {
                    codex_question_set(&rpc_id, &params)?
                };
                let retained_bytes = pending_runtime_request_size(
                    &rpc_id,
                    &active_turn_id,
                    method,
                    &params,
                    &question_set,
                    &option_labels,
                )?;
                let mcp_params =
                    (method == "mcpServer/elicitation/request").then(|| params.clone());
                let permission_request = opencode_permission.then(|| params["request"].clone());
                let pending = PendingRuntimeRequest {
                    rpc_id: rpc_id.clone(),
                    turn_id: active_turn_id.clone(),
                    method: method.to_owned(),
                    params,
                    question_set: question_set.clone(),
                    option_labels,
                    retained_bytes,
                };
                if let Some(existing) = self
                    .pending_runtime_requests
                    .values()
                    .find(|existing| existing.rpc_id == rpc_id)
                {
                    if existing != &pending {
                        return Err(LocalRunnerError::invalid(
                            "Codex reused a runtime request id with different input",
                        ));
                    }
                    return Ok(None);
                }
                let retained_request_bytes = retain_pending_runtime_request_bytes(
                    self.pending_runtime_request_bytes,
                    retained_bytes,
                );
                if self.pending_runtime_requests.len() >= MAX_PENDING_RUNTIME_REQUESTS
                    || retained_request_bytes.is_none()
                {
                    self.send_courtesy_response(&json!({
                        "id": rpc_id,
                        "error": {
                            "code": -32000,
                            "message": "Paperclip rejected this runtime request because the pending input capacity was reached",
                        },
                    }))?;
                    return Ok(Some(CodexProviderEvent::Notification {
                        method: "warning".to_owned(),
                        params: json!({
                            "message": "rejected a Codex runtime request at the bounded pending-input limit",
                            "providerMethod": bounded_method(method),
                        }),
                    }));
                }
                let request_sequence = self.next_runtime_request_sequence;
                self.next_runtime_request_sequence = self
                    .next_runtime_request_sequence
                    .checked_add(1)
                    .ok_or_else(|| {
                        LocalRunnerError::invalid("Codex runtime request sequence overflowed")
                    })?;
                let request_id = scoped_runtime_request_id(
                    &self.runtime_request_scope,
                    &active_turn_id,
                    &provider_request_id,
                    request_sequence,
                );
                self.pending_runtime_requests
                    .insert(request_id.clone(), pending);
                self.pending_runtime_request_bytes =
                    retained_request_bytes.expect("bounded runtime request bytes checked above");
                if let Some(params) = mcp_params {
                    return Ok(Some(CodexProviderEvent::McpPermissionRequest {
                        request_id,
                        params,
                    }));
                }
                if let Some(request) = permission_request {
                    return Ok(Some(CodexProviderEvent::PermissionRequest {
                        request_id,
                        request,
                    }));
                }
                return Ok(Some(CodexProviderEvent::RuntimeRequest {
                    request_id,
                    question_set,
                }));
            }
            self.send_courtesy_response(&json!({
                "id": rpc_id,
                "error": {"code": -32601, "message": "provider request is unavailable in this runner layer"},
            }))?;
            return Ok(Some(CodexProviderEvent::Notification {
                method: "warning".to_owned(),
                params: json!({"message": format!("unsupported Codex request {}", bounded_method(method))}),
            }));
        }

        if let Some(method) = message.get("method").and_then(Value::as_str) {
            let params = message.get("params").cloned().unwrap_or(Value::Null);
            let identity = match classify_notification_thread(
                method,
                &self.thread_id,
                &self.descendant_thread_ids,
                &params,
            ) {
                Ok(identity) => identity,
                Err(_) => {
                    // Helpers can start before Codex publishes their spawn receipt.
                    // Verify lineage with the provider; never infer authority from
                    // the arrival of an otherwise foreign execution event.
                    let candidate = notification_thread_id(&params)
                        .filter(|id| !id.is_empty() && id.len() <= 240 && *id != self.thread_id)
                        .map(str::to_owned);
                    let verified = candidate.as_ref().is_some_and(|candidate| {
                        self.request(
                            "thread/read",
                            json!({"threadId": candidate, "includeTurns": false}),
                        )
                        .ok()
                        .is_some_and(|metadata| {
                            metadata.pointer("/thread/id").and_then(Value::as_str)
                                == Some(candidate.as_str())
                                && matches!(
                                    classify_notification_thread(
                                        "thread/started",
                                        &self.thread_id,
                                        &self.descendant_thread_ids,
                                        &metadata
                                    ),
                                    Ok(NotificationThread::Descendant)
                                )
                        })
                    });
                    if verified {
                        let mut known = self.descendant_thread_ids.clone();
                        known.insert(candidate.expect("verified candidate"));
                        match classify_notification_thread(method, &self.thread_id, &known, &params)
                        {
                            Ok(NotificationThread::Descendant) => NotificationThread::Descendant,
                            _ => {
                                return Ok(Some(self.identity_failure(
                                    method,
                                    &params,
                                    "thread_binding_mismatch",
                                )))
                            }
                        }
                    } else {
                        return Ok(Some(self.identity_failure(
                            method,
                            &params,
                            "thread_binding_mismatch",
                        )));
                    }
                }
            };
            if identity == NotificationThread::Descendant {
                let id =
                    notification_thread_id(&params).expect("classified descendant has an identity");
                if let Err(code) = remember_descendant_thread(&mut self.descendant_thread_ids, id) {
                    return Ok(Some(CodexProviderEvent::ResourceLimit {
                        diagnostic: json!({
                            "code": code, "recoverable": false, "classification": "resource_capacity",
                            "message": "Codex reached the child-thread inventory limit. Reconcile child work before continuing in a fresh provider session.",
                            "method": bounded_method(method), "limit": MAX_DESCENDANT_THREAD_IDS,
                            "expectedThreadId": self.thread_id, "receivedThreadId": id,
                        }),
                    }));
                }
                // Descendant notifications carry child tools, progress, and results only.
                // They never settle root authority and must not consume the identity diagnostic budget.
                return Ok(Some(CodexProviderEvent::DescendantNotification {
                    method: method.to_owned(),
                    params,
                }));
            }
            if identity == NotificationThread::UnrelatedInformation {
                self.notification_identity_diagnostics += 1;
                if self.notification_identity_diagnostics > 32 {
                    return Ok(None);
                }
                return Ok(Some(CodexProviderEvent::Notification {
                    method: "warning".to_owned(),
                    params: json!({
                        "threadId": self.thread_id,
                        "message": "ignored unrelated provider information",
                        "providerMethod": bounded_method(method),
                        "classification": "unrelated_information",
                        "expectedThreadId": self.thread_id,
                        "receivedThreadId": notification_thread_id(&params).map(|id| id.chars().take(256).collect::<String>()),
                        "expectedTurnId": self.active_provider_turn_id,
                        "receivedTurnId": notification_turn_id(&params).map(|id| id.chars().take(256).collect::<String>()),
                    }),
                }));
            }
            let terminal_event_type = normalized_codex_terminal_event_type(method, &params);
            let notification_turn_id = params
                .get("turnId")
                .or_else(|| params.pointer("/turn/id"))
                .and_then(Value::as_str);
            if notification_turn_id.is_some()
                && notification_turn_id != self.active_provider_turn_id.as_deref()
                && (notification_turn_id
                    .is_some_and(|turn_id| self.settled_provider_turn_ids.contains(turn_id))
                    || (self.active_provider_turn_id.is_none()
                        && method == "thread/tokenUsage/updated"))
            {
                // Resume replays the cumulative usage of the last settled turn.
                // Keep its identity and baseline, but never bill its `last`
                // measurement to the newly attached run.
                if method == "thread/tokenUsage/updated"
                    && notification_thread_id(&params) == Some(self.thread_id.as_str())
                {
                    return Ok(Some(CodexProviderEvent::Notification {
                        method: "paperclip/resumeUsageSnapshot".to_owned(),
                        params: json!({
                            "threadId": self.thread_id,
                            "turnId": notification_turn_id,
                            "total": params.pointer("/tokenUsage/total"),
                        }),
                    }));
                }
                self.notification_identity_diagnostics += 1;
                if self.notification_identity_diagnostics > 32 {
                    return Ok(None);
                }
                return Ok(Some(CodexProviderEvent::Notification {
                    method: "warning".to_owned(),
                    params: json!({
                        "message": "ignored a notification for a settled Codex turn",
                        "providerMethod": bounded_method(method), "classification": "stale_settled_turn",
                        "expectedThreadId": self.thread_id,
                        "receivedThreadId": self.thread_id,
                        "expectedTurnId": self.active_provider_turn_id,
                        "receivedTurnId": notification_turn_id.map(|id| id.chars().take(256).collect::<String>()),
                    }),
                }));
            }
            if validate_notification_binding(
                &self.thread_id,
                self.active_provider_turn_id.as_deref(),
                &params,
            )
            .is_err()
            {
                return Ok(Some(self.identity_failure(
                    method,
                    &params,
                    "turn_binding_mismatch",
                )));
            }
            if let Err(code) = remember_spawned_descendants(
                &mut self.descendant_thread_ids,
                &self.thread_id,
                method,
                &params,
            ) {
                if code == "provider_descendant_capacity_exhausted" {
                    return Ok(Some(CodexProviderEvent::ResourceLimit {
                        diagnostic: json!({"code": code, "recoverable": false,
                            "classification": "resource_capacity", "limit": MAX_DESCENDANT_THREAD_IDS,
                            "message": "Codex reached the child-thread inventory limit.",
                            "method": bounded_method(method), "expectedThreadId": self.thread_id}),
                    }));
                }
                return Ok(Some(self.identity_failure(method, &params, code)));
            }
            if let Some(terminal_event_type) = terminal_event_type {
                if self.active_provider_turn_id.is_none() {
                    return Err(LocalRunnerError::invalid(
                        "Codex terminal arrived outside an active provider turn",
                    ));
                }
                let provider_turn_id = self
                    .active_provider_turn_id
                    .clone()
                    .expect("active provider turn checked above");
                let result_authoritative = self.active_turn_result_authoritative;
                let completed_turn_authority =
                    if terminal_event_type == "turn.completed" || result_authoritative {
                        Some(CompletedTurnAuthority {
                            process_generation: self.process_generation,
                            provider_turn_id: provider_turn_id.clone(),
                        })
                    } else {
                        None
                    };
                if !self
                    .settled_provider_turn_ids
                    .insert(provider_turn_id.clone())
                {
                    return Err(LocalRunnerError::invalid(
                        "Codex provider turn identity epoch reached its exact capacity",
                    ));
                }
                self.active_provider_turn_id = None;
                self.active_turn_result_authoritative = false;
                self.expected_shutdown = true;
                self.completed_turn_authority = completed_turn_authority;
                // Restored result authority cannot prove this process saw a terminal.
                self.observed_completed_turn_authority = self.completed_turn_authority.clone();
                self.completion_reconciliation_pending =
                    terminal_event_type == "turn.completed" || result_authoritative;
                // The provider terminal is authoritative once received. Clear
                // local request ownership and attempt courtesy responses, but
                // a provider that already closed stdin must not turn the
                // completed turn back into a transport failure.
                let _ = self.cancel_pending_requests();
                self.completed_tool_call_ids.clear();
            }
            return Ok(Some(CodexProviderEvent::Notification {
                method: method.to_owned(),
                params,
            }));
        }
        Ok(None)
    }

    pub fn deliver_tool_result(&mut self, result: &ToolResult) -> Result<(), LocalRunnerError> {
        self.deliver_tool_result_with_courtesy(result, false)
    }

    pub(crate) fn defer_tool_request(&mut self, call_id: &str) -> bool {
        if self.config.provider != "codex"
            || self.deferred_tool_requests.len() >= MAX_DEFERRED_TOOL_REQUESTS
        {
            return false;
        }
        // Keep only the identity. The existing pending RPC owns the bounded
        // input, and cancellation clears both before another turn can start.
        self.deferred_tool_requests.push_back(call_id.to_owned());
        true
    }

    pub(crate) fn take_deferred_tool_wake(&mut self) -> bool {
        std::mem::take(&mut self.deferred_tool_wake)
    }

    pub(crate) fn next_deferred_tool_request(&self) -> Option<PendingToolCall> {
        let call_id = self.deferred_tool_requests.front()?;
        let request = self.pending_tool_requests.get(call_id)?;
        Some(PendingToolCall {
            call_id: call_id.clone(),
            operation_id: request.operation_id.clone(),
            input: request.input.clone(),
        })
    }

    pub(crate) fn advance_deferred_tool_requests(&mut self) {
        self.deferred_tool_requests.pop_front();
    }

    pub(crate) fn deliver_tool_rejection(
        &mut self,
        result: &ToolResult,
    ) -> Result<(), LocalRunnerError> {
        self.deliver_tool_result_with_courtesy(result, true)
    }

    fn deliver_tool_result_with_courtesy(
        &mut self,
        result: &ToolResult,
        courtesy_rejection: bool,
    ) -> Result<(), LocalRunnerError> {
        let pending = self
            .pending_tool_requests
            .get(&result.call_id)
            .cloned()
            .ok_or_else(|| {
                LocalRunnerError::invalid("Codex tool result has no pending JSON-RPC request")
            })?;
        if pending.operation_id != result.operation_id {
            return Err(LocalRunnerError::invalid(
                "Codex tool result operation does not match its call",
            ));
        }
        let result_bytes = serde_json::to_vec(&result.result).map_err(|error| {
            LocalRunnerError::invalid(format!("Codex tool result is not serializable: {error}"))
        })?;
        if result_bytes.len() > 1024 * 1024 {
            return Err(LocalRunnerError::invalid(
                "Codex tool result exceeds the 1 MiB limit",
            ));
        }
        let text = String::from_utf8(result_bytes)
            .expect("serde_json always serializes JSON values as valid UTF-8");
        let response = json!({
            "id": pending.rpc_id,
            "result": {
                "success": !result.is_error,
                "contentItems": [{"type": "inputText", "text": text}],
            },
        });
        if courtesy_rejection && result.is_error {
            self.send_courtesy_response(&response)?;
        } else {
            self.send_frame(&response)?;
        }
        if let Some(completed) = self.pending_tool_requests.remove(&result.call_id) {
            self.pending_tool_request_bytes = self
                .pending_tool_request_bytes
                .saturating_sub(completed.retained_bytes);
            self.completed_tool_call_ids.insert(result.call_id.clone());
        }
        if !courtesy_rejection && !self.deferred_tool_requests.is_empty() {
            self.deferred_tool_wake = true;
        }
        Ok(())
    }

    fn identity_failure(&self, method: &str, params: &Value, code: &str) -> CodexProviderEvent {
        CodexProviderEvent::ProtocolFailure {
            diagnostic: json!({
                "code": code, "recoverable": false,
                "message": "Codex rejected an event outside the active execution identity",
                "classification": "invalid_authoritative", "method": bounded_method(method),
                "expectedThreadId": self.thread_id.chars().take(256).collect::<String>(),
                "receivedThreadId": notification_thread_id(params).map(|id| id.chars().take(256).collect::<String>()),
                "expectedTurnId": self.active_provider_turn_id.as_ref().map(|id| id.chars().take(256).collect::<String>()),
                "receivedTurnId": notification_turn_id(params).map(|id| id.chars().take(256).collect::<String>()),
            }),
        }
    }

    #[cfg(test)]
    pub(crate) fn process_exited(&mut self) -> Result<bool, LocalRunnerError> {
        self.process.try_wait().map(|exit| exit.is_some())
    }

    /// Fence only the already-owned local process. Keep every buffered frame
    /// for connected interpretation; no courtesy response or provider RPC runs.
    /// Reserve one maximum frame before reading; a full FIFO cannot certify EOF.
    pub(crate) fn fence_local_receipt_limit(
        &mut self,
    ) -> Result<FencedProviderOutput, LocalRunnerError> {
        if !matches!(self.config.provider.as_str(), "codex" | "opencode") {
            return Err(LocalRunnerError::invalid(
                "local receipt-limit fence requires a local provider",
            ));
        }
        self.expected_shutdown = true;
        self.process.terminate_group_immediately()?;
        if self
            .exit_drain
            .as_ref()
            .is_none_or(|drain| drain.process_generation != self.process_generation)
        {
            self.exit_drain = Some(ProviderExitDrain {
                process_generation: self.process_generation,
                deadline: std::time::Instant::now() + self.process.shutdown_grace(),
                timed_out: false,
                warning_emitted: false,
            });
        }
        let tick = std::time::Instant::now() + Duration::from_millis(5);
        while !self.process.stdout_drained() && std::time::Instant::now() < tick {
            if self
                .pending_messages
                .len()
                .saturating_add(self.deferred_ambiguous_messages.len())
                >= MAX_BUFFERED_MESSAGES
                || self.pending_message_bytes
                    > MAX_BUFFERED_MESSAGE_BYTES.saturating_sub(CODEX_APP_SERVER_MAX_FRAME_BYTES)
            {
                return Err(LocalRunnerError::invalid(
                    "Fenced Codex output reached its bounded raw buffer; EOF remains unverified",
                ));
            }
            let wait = Duration::from_millis(1)
                .min(tick.saturating_duration_since(std::time::Instant::now()));
            let Some(line) = self.process.receive_stdout_line(wait)? else {
                break;
            };
            let trace_frame_id = self.trace_inbound(&line);
            let message = parse_provider_message(&line)?;
            let bytes = json_size(&message, "buffered Codex provider message")?;
            self.pending_message_bytes =
                retain_buffered_message_bytes(self.pending_message_bytes, bytes).ok_or_else(
                    || {
                        LocalRunnerError::invalid(
                            "Codex buffered messages exceed the 16 MiB aggregate limit",
                        )
                    },
                )?;
            self.pending_messages.push_back(BufferedProviderMessage {
                value: message,
                trace_frame_id,
            });
        }
        let drain = self
            .exit_drain
            .as_ref()
            .expect("fenced process has a drain deadline");
        let stdout_drained = !self.process.stdout_failed() && self.process.stdout_drained();
        if drain.timed_out || !stdout_drained && std::time::Instant::now() >= drain.deadline {
            return Err(LocalRunnerError::invalid("Fenced Codex stdout did not reach verified EOF within shutdown grace; output requires reconciliation"));
        }
        Ok(FencedProviderOutput {
            stdout_drained,
            output_empty: stdout_drained
                && self.pending_messages.is_empty()
                && self.deferred_ambiguous_messages.is_empty(),
            next_drain_deadline: (!stdout_drained).then_some(
                drain
                    .deadline
                    .min(std::time::Instant::now() + Duration::from_millis(25)),
            ),
        })
    }

    pub fn shutdown(&mut self) -> Result<(), LocalRunnerError> {
        self.shutdown_with_cursor_cloud_delivery(|_| Ok(false))
    }

    pub(crate) fn shutdown_with_cursor_cloud_delivery(
        &mut self,
        mut retain: impl FnMut(
            &crate::cursor_cloud_proxy::TerminalDelivery,
        ) -> Result<bool, LocalRunnerError>,
    ) -> Result<(), LocalRunnerError> {
        self.expected_shutdown = true;
        // A failed courtesy response must never prevent process fencing.
        let cancellation = self.cancel_pending_requests();
        let remote_termination = if self.config.provider == "cursor_cloud" {
            let expected_turn = self.active_provider_turn_id.clone().or_else(|| {
                self.completed_turn_authority
                    .as_ref()
                    .map(|authority| authority.provider_turn_id.clone())
            });
            self.request_classified_until(
                "paperclip/shutdown",
                json!({ "threadId": self.thread_id, "turnId": expected_turn }),
                Some(std::time::Instant::now() + crate::cursor_cloud_proxy::SHUTDOWN_TIMEOUT),
            )
            .map_err(ProviderRequestError::into_inner)
            .and_then(|receipt| {
                let normalized = crate::cursor_cloud_proxy::shutdown_receipt(
                    &receipt,
                    &self.thread_id,
                    expected_turn.as_deref(),
                )?;
                if let Some(value) = receipt
                    .get("cursorCloudTerminalDelivery")
                    .filter(|value| !value.is_null())
                {
                    let delivery =
                        crate::cursor_cloud_proxy::TerminalDelivery::parse(value, &self.thread_id)?;
                    if Some(delivery.turn_id.as_str()) != expected_turn.as_deref()
                        || receipt.get("remoteRunId").and_then(Value::as_str)
                            != Some(delivery.provider_run_id.as_str())
                        || receipt.get("status").and_then(Value::as_str)
                            != Some(delivery.status.as_str())
                    {
                        return Err(LocalRunnerError::invalid(
                            "Cursor Cloud shutdown changed its terminal delivery",
                        ));
                    }
                    if retain(&delivery)? {
                        let _ = self.acknowledge_cursor_cloud_terminal(&delivery);
                    }
                }
                self.provider_termination_receipt = Some(normalized);
                Ok(())
            })
        } else {
            Ok(())
        };
        let result = self
            .process
            .terminate_group()
            .map(|_| ())
            .and(remote_termination)
            .and(cancellation);
        if let Some(trace) = self.trace.as_mut() {
            trace.finish();
        }
        result
    }

    pub(crate) fn provider_termination_receipt(&self) -> Option<&Value> {
        self.provider_termination_receipt.as_ref()
    }

    fn cancel_pending_requests(&mut self) -> Result<(), LocalRunnerError> {
        let pending_runtime = std::mem::take(&mut self.pending_runtime_requests);
        let pending = std::mem::take(&mut self.pending_tool_requests);
        self.deferred_tool_requests.clear();
        self.deferred_tool_wake = false;
        self.pending_runtime_request_bytes = 0;
        self.pending_tool_request_bytes = 0;
        let mut first_error = None;
        for request in pending_runtime.into_values() {
            let result = if request.method == OPENCODE_RUNTIME_REQUEST_METHOD {
                json!({"resolution": {"action": "cancel"}})
            } else {
                json!({"answers": {}})
            };
            if let Err(error) = self.send_courtesy_response(&json!({
                "id": request.rpc_id,
                "result": result,
            })) {
                first_error.get_or_insert(error);
            }
        }
        for request in pending.into_values() {
            if let Err(error) = self.send_courtesy_response(&json!({
                "id": request.rpc_id,
                "result": stopped_tool_reply(&self.config.provider),
            })) {
                first_error.get_or_insert(error);
            }
        }
        match first_error {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }

    fn request(&mut self, method: &str, params: Value) -> Result<Value, LocalRunnerError> {
        self.request_classified(method, params)
            .map_err(ProviderRequestError::into_inner)
    }

    fn send_courtesy_response(&mut self, value: &Value) -> Result<(), LocalRunnerError> {
        // A reply cannot affect a deliberately stopped local conversation.
        // Commands and authoritative results must still use strict delivery.
        if self.config.provider == "codex"
            && self.expected_shutdown
            && self.process.try_wait()?.is_some()
        {
            return Ok(());
        }
        if let Some(held) = self.held_courtesy_responses.as_mut() {
            held.push(value.clone());
            return Ok(());
        }
        self.send_frame(value)
    }

    pub(crate) fn hold_courtesy_responses(&mut self) {
        self.held_courtesy_responses.get_or_insert_with(Vec::new);
    }

    pub(crate) fn release_courtesy_responses(&mut self, keep_holding: bool) {
        let held = if keep_holding {
            self.held_courtesy_responses
                .as_mut()
                .map(std::mem::take)
                .unwrap_or_default()
        } else {
            self.held_courtesy_responses.take().unwrap_or_default()
        };
        for value in held {
            let _ = self.send_frame(&value);
        }
    }

    fn send_frame(&mut self, value: &Value) -> Result<(), LocalRunnerError> {
        #[cfg(test)]
        if let Some(observer) = self.sent_frame_observer.as_mut() {
            observer(value);
        }
        if let Some(trace) = self.trace.as_mut() {
            let raw = serde_json::to_vec(value).unwrap_or_default();
            if let Some(frame_id) = trace.frame("client_to_provider", &raw) {
                trace.interpretation(
                    frame_id,
                    "rust_native_transport",
                    "codex.jsonrpc.outbound",
                    "operator_only",
                    Vec::new(),
                    "Outbound provider command does not enter the canonical PRP outbox",
                );
            }
        }
        self.process.send(value)
    }

    fn trace_inbound(&mut self, line: &str) -> Option<u64> {
        let trace = self.trace.as_mut()?;
        let frame_id = trace.frame("provider_to_client", line.as_bytes())?;
        trace.interpretation(
            frame_id,
            "rust_native_transport",
            "codex.jsonrpc.inbound",
            "mapped",
            Vec::new(),
            "Inbound provider frame entered the bounded JSON-RPC parser",
        );
        Some(frame_id)
    }

    fn request_classified(
        &mut self,
        method: &str,
        params: Value,
    ) -> Result<Value, ProviderRequestError> {
        self.request_classified_until(method, params, None)
    }

    fn request_classified_until(
        &mut self,
        method: &str,
        params: Value,
        deadline: Option<std::time::Instant>,
    ) -> Result<Value, ProviderRequestError> {
        let request_id = self.next_request_id;
        self.next_request_id = self.next_request_id.checked_add(1).ok_or_else(|| {
            ProviderRequestError::Rejected(LocalRunnerError::invalid("Codex request id exhausted"))
        })?;
        self.last_request_got_no_reply = false;
        self.send_frame(&json!({"id": request_id, "method": method, "params": params}))
            .map_err(ProviderRequestError::Ambiguous)?;
        loop {
            let remaining = deadline.map_or(Duration::from_secs(30), |deadline| {
                deadline.saturating_duration_since(std::time::Instant::now())
            });
            if remaining.is_zero() {
                self.last_request_got_no_reply = true;
                return Err(ProviderRequestError::Ambiguous(LocalRunnerError::invalid(
                    format!("Provider {method} exceeded its bounded response deadline"),
                )));
            }
            let line = self
                .receive_provider_stdout_line(remaining)
                .map_err(ProviderRequestError::Ambiguous)?;
            let Some(line) = line else {
                let exit = self
                    .process
                    .try_wait()
                    .map_err(ProviderRequestError::Ambiguous)?;
                if exit.is_some() {
                    self.drain_provider_diagnostics(Duration::from_millis(50));
                }
                let diagnostic_suffix = self.provider_diagnostic_suffix();
                let message = if let Some(exit) = exit {
                    format!(
                        "Codex {method} process exited before responding (exitCode={:?}, signal={:?}){diagnostic_suffix}",
                        exit.exit_code, exit.signal
                    )
                } else {
                    // Only the receive's own timeout, never a closed stdout.
                    self.last_request_got_no_reply = self.last_receive_timed_out;
                    format!("Codex {method} response timed out{diagnostic_suffix}")
                };
                return Err(ProviderRequestError::Ambiguous(LocalRunnerError::invalid(
                    message,
                )));
            };
            let trace_frame_id = self.trace_inbound(&line);
            let message = parse_provider_message(&line).map_err(|error| {
                if let (Some(trace), Some(frame_id)) = (self.trace.as_mut(), trace_frame_id) {
                    trace.interpretation(
                        frame_id,
                        "rust_jsonrpc_parse",
                        "codex.jsonrpc.invalid",
                        "rejected",
                        Vec::new(),
                        "Provider frame was not valid JSON-RPC",
                    );
                }
                ProviderRequestError::Ambiguous(error)
            })?;
            if message.get("id").and_then(Value::as_u64) == Some(request_id)
                && message.get("method").is_none()
            {
                if let (Some(trace), Some(frame_id)) = (self.trace.as_mut(), trace_frame_id) {
                    trace.interpretation(
                        frame_id,
                        "rust_jsonrpc_parse",
                        "codex.jsonrpc.response",
                        "operator_only",
                        Vec::new(),
                        "Matched synchronous app-server response",
                    );
                }
                if let Some(error) = message.get("error") {
                    let well_formed_rejection = error.get("code").and_then(Value::as_i64).is_some()
                        && error.get("message").and_then(Value::as_str).is_some();
                    if !well_formed_rejection || message.get("result").is_some() {
                        return Err(ProviderRequestError::Ambiguous(LocalRunnerError::invalid(
                            format!("Codex {method} returned an invalid error response"),
                        )));
                    }
                    return Err(ProviderRequestError::Rejected(
                        LocalRunnerError::invalid(format!(
                            "Codex {method} failed: {}",
                            redact_text(&error.to_string())
                        ))
                        .with_provider_failure(
                            if self.config.provider == "codex"
                                && matches!(method, "initialize" | "thread/start" | "thread/resume")
                            {
                                crate::provider_failure::codex_startup_failure(error)
                            } else {
                                None
                            },
                        ),
                    ));
                }
                return Ok(message.get("result").cloned().unwrap_or(Value::Null));
            }
            if self
                .pending_messages
                .len()
                .saturating_add(self.deferred_ambiguous_messages.len())
                >= MAX_BUFFERED_MESSAGES
            {
                return Err(ProviderRequestError::Ambiguous(LocalRunnerError::invalid(
                    "Codex emitted too many messages before a request response",
                )));
            }
            let retained_bytes = json_size(&message, "buffered Codex provider message")
                .map_err(ProviderRequestError::Ambiguous)?;
            let next_retained_bytes =
                retain_buffered_message_bytes(self.pending_message_bytes, retained_bytes)
                    .ok_or_else(|| {
                        ProviderRequestError::Ambiguous(LocalRunnerError::invalid(
                            "Codex buffered messages exceed the 16 MiB aggregate limit",
                        ))
                    })?;
            self.pending_messages.push_back(BufferedProviderMessage {
                value: message,
                trace_frame_id,
            });
            self.pending_message_bytes = next_retained_bytes;
        }
    }

    fn receive_provider_stdout_line(
        &mut self,
        timeout: Duration,
    ) -> Result<Option<String>, LocalRunnerError> {
        self.last_receive_timed_out = false;
        let deadline = std::time::Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            if remaining.is_zero() {
                self.last_receive_timed_out = true;
                return Ok(None);
            }
            match self.process.recv_timeout(remaining) {
                Ok(ProcessOutput::Stdout(line)) => return Ok(Some(line)),
                Ok(ProcessOutput::Stderr(line)) => {
                    self.stderr_tail.push(redact_text(&line));
                }
                Ok(ProcessOutput::StdoutError(message)) => {
                    return Err(LocalRunnerError::invalid(message));
                }
                Ok(ProcessOutput::StdoutClosed) => return Ok(None),
                Ok(ProcessOutput::StderrClosed) => {}
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    self.last_receive_timed_out = true;
                    return Ok(None);
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => return Ok(None),
            }
        }
    }

    fn drain_provider_diagnostics(&mut self, max_wait: Duration) {
        let deadline = std::time::Instant::now() + max_wait;
        loop {
            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            if remaining.is_zero() {
                break;
            }
            match self.process.recv_timeout(remaining) {
                Ok(ProcessOutput::Stderr(line)) => {
                    self.stderr_tail.push(redact_text(&line));
                }
                Ok(ProcessOutput::StderrClosed)
                | Err(mpsc::RecvTimeoutError::Timeout)
                | Err(mpsc::RecvTimeoutError::Disconnected) => break,
                Ok(ProcessOutput::Stdout(_))
                | Ok(ProcessOutput::StdoutError(_))
                | Ok(ProcessOutput::StdoutClosed) => {}
            }
        }
    }

    fn provider_diagnostic_suffix(&self) -> String {
        let diagnostics = self.stderr_tail.snapshot().lines.join("\n");
        if diagnostics.is_empty() {
            String::new()
        } else {
            format!(" stderrTail={diagnostics:?}")
        }
    }
}

fn verified_opencode_launch(
    profile: &OpenCodeLaunchProfile,
) -> Result<VerifiedProcessLaunch, LocalRunnerError> {
    let (command, proxy, executable) = std::thread::scope(|scope| {
        let proxy_handle = scope.spawn(|| {
            verify_launch_artifact(&profile.proxy_script, "OpenCode proxy script")
                .map_err(|error| LocalRunnerError::invalid(error.to_string()))
        });
        let executable_handle = scope.spawn(|| {
            verify_launch_artifact(&profile.executable, "OpenCode provider executable")
                .map_err(|error| LocalRunnerError::invalid(error.to_string()))
        });
        let command = verify_launch_artifact(&profile.command, "OpenCode proxy command")
            .map_err(|error| LocalRunnerError::invalid(error.to_string()));
        let proxy = proxy_handle.join().unwrap_or_else(|_| {
            Err(LocalRunnerError::invalid(
                "OpenCode proxy script verification panicked",
            ))
        });
        let executable = executable_handle.join().unwrap_or_else(|_| {
            Err(LocalRunnerError::invalid(
                "OpenCode provider executable verification panicked",
            ))
        });
        (command, proxy, executable)
    });
    let command = command?;
    let proxy = proxy?;
    let executable = executable?;
    let proxy = if is_node_interpreter(&profile.command.path) {
        VerifiedProcessArgument::CommonJsArtifact(proxy)
    } else {
        // Qualified test and alternate proxy commands own their ordinary
        // argv contract. Only Node understands the runner-owned CommonJS
        // descriptor loader flags.
        VerifiedProcessArgument::Artifact(proxy)
    };
    let args = vec![
        proxy,
        VerifiedProcessArgument::Literal(TRUSTED_OPENCODE_EXECUTABLE_ARG.to_owned()),
        VerifiedProcessArgument::ExecutableArtifact(executable),
    ];
    Ok(VerifiedProcessLaunch::new(command, args))
}

fn verified_cursor_cloud_launch(
    profile: &CursorCloudLaunchProfile,
) -> Result<VerifiedProcessLaunch, LocalRunnerError> {
    let command = verify_launch_artifact(&profile.command, "Cursor Cloud proxy command")
        .map_err(|error| LocalRunnerError::invalid(error.to_string()))?;
    let proxy = verify_launch_artifact(&profile.proxy_script, "Cursor Cloud proxy script")
        .map_err(|error| LocalRunnerError::invalid(error.to_string()))?;
    let proxy = if is_node_interpreter(&profile.command.path) {
        VerifiedProcessArgument::CommonJsArtifact(proxy)
    } else {
        VerifiedProcessArgument::Artifact(proxy)
    };
    Ok(VerifiedProcessLaunch::new(command, vec![proxy]))
}

fn json_size(value: &Value, label: &str) -> Result<usize, LocalRunnerError> {
    serde_json::to_vec(value)
        .map(|bytes| bytes.len())
        .map_err(|error| LocalRunnerError::invalid(format!("{label} is not serializable: {error}")))
}

fn retain_buffered_message_bytes(current: usize, incoming: usize) -> Option<usize> {
    current
        .checked_add(incoming)
        .filter(|total| *total <= MAX_BUFFERED_MESSAGE_BYTES)
}

fn pending_tool_request_size(
    parts: impl IntoIterator<Item = usize>,
) -> Result<usize, LocalRunnerError> {
    parts.into_iter().try_fold(0usize, |total, part| {
        total
            .checked_add(part)
            .ok_or_else(|| LocalRunnerError::invalid("Codex pending tool request size overflowed"))
    })
}

fn retain_pending_tool_request_bytes(
    current: usize,
    incoming: usize,
) -> Result<usize, LocalRunnerError> {
    current
        .checked_add(incoming)
        .filter(|total| *total <= MAX_PENDING_TOOL_REQUEST_BYTES)
        .ok_or_else(|| {
            LocalRunnerError::invalid(
                "Codex pending tool requests exceed the 16 MiB aggregate limit",
            )
        })
}

fn pending_runtime_request_size(
    rpc_id: &Value,
    turn_id: &str,
    method: &str,
    params: &Value,
    question_set: &Value,
    option_labels: &QuestionOptionLabels,
) -> Result<usize, LocalRunnerError> {
    serde_json::to_vec(&(rpc_id, turn_id, method, params, question_set, option_labels))
        .map(|encoded| encoded.len())
        .map_err(|error| {
            LocalRunnerError::invalid(format!(
                "Codex pending runtime request is not serializable: {error}"
            ))
        })
}

fn retain_pending_runtime_request_bytes(current: usize, incoming: usize) -> Option<usize> {
    current
        .checked_add(incoming)
        .filter(|total| *total <= MAX_PENDING_RUNTIME_REQUEST_BYTES)
}

fn codex_dynamic_tools(
    authorized_tools: impl IntoIterator<Item = AuthorizedTool>,
) -> Result<(Vec<Value>, BTreeSet<String>), LocalRunnerError> {
    let mut dynamic_tools = Vec::new();
    let mut operation_ids = BTreeSet::new();
    for tool in authorized_tools {
        if dynamic_tools.len() >= 256 {
            return Err(LocalRunnerError::invalid(
                "Codex authorized tool set exceeds the operation limit",
            ));
        }
        let operation_id = bounded_identifier(Some(&tool.operation_id), "Codex tool name")?;
        let mut characters = operation_id.chars();
        let valid_first = characters
            .next()
            .is_some_and(|character| character.is_ascii_alphanumeric());
        let valid_rest = characters.all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '_' | '-' | '.' | ':')
        });
        if !valid_first || !valid_rest {
            return Err(LocalRunnerError::invalid(
                "Codex tool name is not a valid operation id",
            ));
        }
        if tool.version != 1
            || tool.description.trim().is_empty()
            || tool.description.len() > 16 * 1024
            || tool.description.contains('\0')
            || !tool.input_schema.is_object()
            || !tool.response_schema.is_object()
        {
            return Err(LocalRunnerError::invalid(format!(
                "Codex tool {} has an incomplete provider contract",
                bounded_method(&operation_id)
            )));
        }
        let input_schema_bytes = serde_json::to_vec(&tool.input_schema).map_err(|error| {
            LocalRunnerError::invalid(format!("Codex tool input schema is invalid: {error}"))
        })?;
        if input_schema_bytes.len() > 1024 * 1024 {
            return Err(LocalRunnerError::invalid(
                "Codex tool input schema exceeds the 1 MiB limit",
            ));
        }
        jsonschema::validator_for(&tool.input_schema).map_err(|_| {
            LocalRunnerError::invalid(format!(
                "Codex tool {} has an invalid input JSON Schema",
                bounded_method(&operation_id)
            ))
        })?;
        if !operation_ids.insert(operation_id.clone()) {
            return Err(LocalRunnerError::invalid(
                "Codex authorized tool names must be unique",
            ));
        }
        dynamic_tools.push(json!({
            "name": operation_id,
            "description": tool.description,
            "inputSchema": tool.input_schema,
        }));
    }
    if serde_json::to_vec(&dynamic_tools)
        .map_err(|error| {
            LocalRunnerError::invalid(format!("Codex dynamic tool set is invalid: {error}"))
        })?
        .len()
        > 4 * 1024 * 1024
    {
        return Err(LocalRunnerError::invalid(
            "Codex dynamic tool set exceeds the 4 MiB limit",
        ));
    }
    Ok((dynamic_tools, operation_ids))
}

fn bounded_identifier(value: Option<&str>, label: &str) -> Result<String, LocalRunnerError> {
    let value = value.ok_or_else(|| LocalRunnerError::invalid(format!("{label} is required")))?;
    let mut characters = value.chars();
    let valid_first = characters
        .next()
        .is_some_and(|character| character.is_ascii_alphanumeric());
    let valid_rest = characters.all(|character| {
        character.is_ascii_alphanumeric() || matches!(character, '_' | '-' | '.' | ':')
    });
    if value.len() > 160 || !valid_first || !valid_rest {
        return Err(LocalRunnerError::invalid(format!("{label} is invalid")));
    }
    Ok(value.to_owned())
}

fn bounded_provider_turn_id(value: Option<&str>) -> Result<String, LocalRunnerError> {
    let value = value
        .filter(|value| !value.is_empty())
        .ok_or_else(|| LocalRunnerError::invalid("Codex turn/start omitted turn.id"))?;
    if value.len() > 240 || value.chars().any(char::is_control) {
        return Err(LocalRunnerError::invalid(
            "Codex turn/start returned an invalid turn.id",
        ));
    }
    Ok(value.to_owned())
}

fn codex_tool_failure(message: &str) -> Value {
    json!({
        "success": false,
        "contentItems": [{"type": "inputText", "text": message}],
    })
}

fn stopped_tool_reply(provider: &str) -> Value {
    let mut reply = codex_tool_failure("Paperclip stopped the active provider turn");
    if provider == "opencode" {
        reply["outcome"] = json!("cancelled");
    }
    reply
}

fn parse_provider_message(line: &str) -> Result<Value, LocalRunnerError> {
    let value: Value = serde_json::from_str(line).map_err(|error| {
        LocalRunnerError::invalid(format!("Codex emitted invalid JSON-RPC: {error}"))
    })?;
    if !value.is_object() {
        return Err(LocalRunnerError::invalid(
            "Codex emitted a non-object JSON-RPC frame",
        ));
    }
    Ok(value)
}

fn is_unbound_rejected_turn_diagnostic(message: &Value) -> bool {
    message.get("id").is_none()
        && message.get("method").and_then(Value::as_str) == Some("warning")
        && message
            .get("params")
            .is_none_or(|params| !contains_provider_work_binding(params))
}

fn is_non_active_goal_set_diagnostic(message: &Value) -> bool {
    if message.get("id").is_some() {
        return false;
    }
    match message.get("method").and_then(Value::as_str) {
        Some("thread/goal/updated") => message
            .get("params")
            .is_none_or(|params| !contains_provider_turn_binding(params)),
        Some("warning") => message
            .get("params")
            .is_none_or(|params| !contains_provider_work_binding(params)),
        _ => false,
    }
}

fn contains_provider_turn_binding(value: &Value) -> bool {
    match value {
        Value::Array(values) => values.iter().any(contains_provider_turn_binding),
        Value::Object(fields) => fields.iter().any(|(key, child)| {
            (matches!(key.as_str(), "turnId" | "itemId" | "requestId") && !child.is_null())
                || (matches!(key.as_str(), "turn" | "item" | "request")
                    && child.get("id").is_some_and(|id| !id.is_null()))
                || contains_provider_turn_binding(child)
        }),
        _ => false,
    }
}

fn contains_provider_work_binding(value: &Value) -> bool {
    match value {
        Value::Array(values) => values.iter().any(contains_provider_work_binding),
        Value::Object(fields) => fields.iter().any(|(key, child)| {
            (matches!(key.as_str(), "threadId" | "turnId" | "itemId" | "requestId")
                && !child.is_null())
                || (matches!(key.as_str(), "thread" | "turn" | "item" | "request")
                    && child.get("id").is_some_and(|id| !id.is_null()))
                || contains_provider_work_binding(child)
        }),
        _ => false,
    }
}

#[derive(Debug, PartialEq)]
enum NotificationThread {
    Root,
    Descendant,
    UnrelatedInformation,
}

fn notification_thread_id(params: &Value) -> Option<&str> {
    params
        .get("threadId")
        .or_else(|| params.pointer("/thread/id"))
        .or_else(|| params.pointer("/turn/threadId"))
        .and_then(Value::as_str)
}

fn classify_notification_thread(
    method: &str,
    root: &str,
    descendants: &BTreeSet<String>,
    params: &Value,
) -> Result<NotificationThread, LocalRunnerError> {
    let identities: Vec<&Value> = [
        params.get("threadId"),
        params.pointer("/thread/id"),
        params.pointer("/turn/threadId"),
    ]
    .into_iter()
    .flatten()
    .filter(|v| !v.is_null())
    .collect();
    if identities.iter().any(|id| {
        id.as_str()
            .is_none_or(|value| value.is_empty() || value.len() > 240)
    }) || identities.windows(2).any(|ids| ids[0] != ids[1])
    {
        return Err(LocalRunnerError::invalid(
            "Codex notification has malformed thread identity",
        ));
    }
    let turn_ids: Vec<&Value> = [params.get("turnId"), params.pointer("/turn/id")]
        .into_iter()
        .flatten()
        .filter(|value| !value.is_null())
        .collect();
    if turn_ids.iter().any(|id| {
        id.as_str()
            .is_none_or(|value| value.is_empty() || value.len() > 240)
    }) || turn_ids.windows(2).any(|ids| ids[0] != ids[1])
    {
        return Err(LocalRunnerError::invalid(
            "Codex notification has malformed turn identity",
        ));
    }
    // Account and skill updates describe the provider connection, not a task.
    // Codex can emit them during startup or credential refresh without thread
    // or turn IDs. Never let them acquire execution authority or expose their
    // account payload as task output.
    if matches!(method, "account/updated" | "account/login/completed") {
        if contains_provider_work_binding(params) {
            return Err(LocalRunnerError::invalid(
                "Codex account notification contains execution identity",
            ));
        }
        return Ok(NotificationThread::UnrelatedInformation);
    }
    if method == "skills/changed" && !contains_provider_work_binding(params) {
        return Ok(NotificationThread::UnrelatedInformation);
    }
    let thread = notification_thread_id(params);
    if thread.is_none()
        && turn_ids.is_empty()
        && !matches!(
            method,
            "warning"
                | "configWarning"
                | "guardianWarning"
                | "deprecationNotice"
                | "remoteControl/status/changed"
                | "mcpServer/startupStatus/updated"
                | "account/rateLimits/updated"
        )
    {
        return Err(LocalRunnerError::invalid(
            "Codex authoritative notification omitted thread identity",
        ));
    }
    // Unbound transport warnings belong to this provider connection. Preserve
    // their diagnostic meaning; only a different named thread is unrelated.
    if thread.is_none() || thread == Some(root) {
        return Ok(NotificationThread::Root);
    }
    let parents: Vec<&str> = [
        "/thread/parentThreadId",
        "/thread/source/subAgent/thread_spawn/parent_thread_id",
        "/thread/source/subAgent/threadSpawn/parentThreadId",
        "/thread/source/subagent/thread_spawn/parent_thread_id",
    ]
    .iter()
    .filter_map(|path| params.pointer(path).and_then(Value::as_str))
    .collect();
    if parents.windows(2).any(|pair| pair[0] != pair[1]) {
        return Err(LocalRunnerError::invalid(
            "Codex notification has conflicting parent identity",
        ));
    }
    let parent = parents.first().copied();
    if thread.is_some()
        && (thread.is_some_and(|id| descendants.contains(id))
            || (method == "thread/started"
                && parent.is_some_and(|id| id == root || descendants.contains(id))))
    {
        if method.starts_with("paperclip/") {
            return Err(LocalRunnerError::invalid(
                "Codex descendant cannot supply root execution authority",
            ));
        }
        return Ok(NotificationThread::Descendant);
    }
    if matches!(
        method,
        "thread/started"
            | "thread/status/changed"
            | "thread/closed"
            | "thread/tokenUsage/updated"
            | "warning"
            | "configWarning"
            | "guardianWarning"
            | "deprecationNotice"
            // Child MCP startup can precede thread/started and its lineage.
            // It is diagnostic information, not root execution authority.
            | "mcpServer/startupStatus/updated"
    ) {
        return Ok(NotificationThread::UnrelatedInformation);
    }
    Err(LocalRunnerError::invalid(
        "Codex authoritative notification named another thread",
    ))
}

fn validate_notification_binding(
    thread_id: &str,
    active_turn_id: Option<&str>,
    params: &Value,
) -> Result<(), LocalRunnerError> {
    let notification_thread_id = params
        .get("threadId")
        .or_else(|| params.pointer("/thread/id"))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty());
    if notification_thread_id.is_some_and(|value| value != thread_id) {
        return Err(LocalRunnerError::invalid(
            "Codex notification named another thread",
        ));
    }
    let notification_turn_id = notification_turn_id(params);
    if let Some(active_turn_id) = active_turn_id {
        if notification_turn_id.is_some_and(|value| value != active_turn_id) {
            return Err(LocalRunnerError::invalid(
                "Codex notification named another active turn",
            ));
        }
    }
    Ok(())
}

fn notification_turn_id(params: &Value) -> Option<&str> {
    params
        .get("turnId")
        .or_else(|| params.pointer("/turn/id"))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
}

fn request_targets_non_active_turn(
    active_turn_id: Option<&str>,
    settled_turn_ids: &SettledProviderTurnIds,
    params: &Value,
) -> bool {
    let requested_turn_id = runtime_request_turn_id(params);
    requested_turn_id.is_some_and(|requested| {
        settled_turn_ids.contains(requested) || active_turn_id != Some(requested)
    })
}

fn runtime_request_turn_id(params: &Value) -> Option<&str> {
    params
        .get("turnId")
        .or_else(|| params.pointer("/request/turnId"))
        .and_then(Value::as_str)
}

fn latest_active_turn_id(snapshot: &Value) -> Option<String> {
    snapshot
        .pointer("/thread/turns")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .rev()
        .find(|turn| {
            matches!(
                turn.get("status").and_then(Value::as_str),
                Some("inProgress" | "running" | "pending")
            )
        })
        .and_then(|turn| turn.get("id").and_then(Value::as_str))
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

fn bounded_method(method: &str) -> String {
    method
        .chars()
        .filter(|character| character.is_ascii_alphanumeric() || "._/-".contains(*character))
        .take(160)
        .collect()
}

fn opencode_question_set(params: &Value) -> Result<QuestionSetMapping, LocalRunnerError> {
    let params = params
        .as_object()
        .ok_or_else(|| LocalRunnerError::invalid("OpenCode runtime request params are invalid"))?;
    if params.keys().any(|key| key != "request") {
        return Err(LocalRunnerError::invalid(
            "OpenCode runtime request params contain an unknown field",
        ));
    }
    let request = params
        .get("request")
        .and_then(Value::as_object)
        .ok_or_else(|| LocalRunnerError::invalid("OpenCode runtime request is required"))?;
    if request.keys().any(|key| {
        !matches!(
            key.as_str(),
            "schema"
                | "requestKind"
                | "requestId"
                | "type"
                | "status"
                | "prompt"
                | "input"
                | "origin"
                | "turnId"
                | "itemId"
        )
    }) {
        return Err(LocalRunnerError::invalid(
            "OpenCode runtime request contains an unknown field",
        ));
    }
    if request.get("schema").and_then(Value::as_str) != Some("paperclip.runtime_request.v2")
        || request.get("requestKind").and_then(Value::as_str) != Some("runtime")
        || request.get("status").and_then(Value::as_str) != Some("pending")
    {
        return Err(LocalRunnerError::invalid(
            "OpenCode runtime request discriminator is invalid",
        ));
    }
    if request.get("type").and_then(Value::as_str) != Some("input") {
        return Err(LocalRunnerError::invalid(
            "OpenCode runnerd bridge currently supports structured input requests only",
        ));
    }
    let request_id = request
        .get("requestId")
        .and_then(Value::as_str)
        .filter(|request_id| {
            !request_id.is_empty()
                && request_id.chars().count() <= 160
                && !request_id.chars().any(char::is_control)
        })
        .ok_or_else(|| LocalRunnerError::invalid("OpenCode runtime requestId is invalid"))?
        .to_owned();
    bounded_provider_turn_id(request.get("turnId").and_then(Value::as_str))
        .map_err(|_| LocalRunnerError::invalid("OpenCode runtime request turnId is invalid"))?;
    request
        .get("prompt")
        .and_then(Value::as_str)
        .filter(|prompt| !prompt.is_empty() && prompt.chars().count() <= 4_000)
        .ok_or_else(|| LocalRunnerError::invalid("OpenCode runtime request prompt is invalid"))?;
    if let Some(item_id) = request.get("itemId") {
        bounded_provider_turn_id(item_id.as_str())
            .map_err(|_| LocalRunnerError::invalid("OpenCode runtime request itemId is invalid"))?;
    }
    if let Some(origin) = request.get("origin") {
        let origin = origin.as_object().ok_or_else(|| {
            LocalRunnerError::invalid("OpenCode runtime request origin is invalid")
        })?;
        if origin
            .keys()
            .any(|key| !matches!(key.as_str(), "adapter" | "provider" | "method"))
            || origin.get("adapter").and_then(Value::as_str) != Some("opencode-server")
            || origin.get("provider").and_then(Value::as_str) != Some("opencode")
            || origin
                .get("method")
                .and_then(Value::as_str)
                .is_none_or(|method| method.is_empty() || method.chars().count() > 500)
        {
            return Err(LocalRunnerError::invalid(
                "OpenCode runtime request origin is invalid",
            ));
        }
    }
    let question_set = request
        .get("input")
        .cloned()
        .ok_or_else(|| LocalRunnerError::invalid("OpenCode runtime request input is required"))?;
    validate_opencode_question_set(&question_set)?;
    Ok((request_id, question_set, BTreeMap::new()))
}

fn is_opencode_permission_request(params: &Value) -> bool {
    params
        .pointer("/request/requestKind")
        .and_then(Value::as_str)
        == Some("permission_approval")
}

const OPENCODE_PERMISSION_ACTIONS: [&str; 4] =
    ["accept", "accept_for_session", "decline", "cancel"];

fn opencode_permission_request_id(params: &Value) -> Result<String, LocalRunnerError> {
    let params = params.as_object().ok_or_else(|| {
        LocalRunnerError::invalid("OpenCode permission request params are invalid")
    })?;
    if params.keys().any(|key| key != "request") {
        return Err(LocalRunnerError::invalid(
            "OpenCode permission request params contain an unknown field",
        ));
    }
    let request = params
        .get("request")
        .and_then(Value::as_object)
        .ok_or_else(|| LocalRunnerError::invalid("OpenCode permission request is required"))?;
    if request.keys().any(|key| {
        !matches!(
            key.as_str(),
            "schema"
                | "requestKind"
                | "requestId"
                | "type"
                | "status"
                | "prompt"
                | "choices"
                | "details"
                | "origin"
                | "turnId"
                | "itemId"
        )
    }) {
        return Err(LocalRunnerError::invalid(
            "OpenCode permission request contains an unknown field",
        ));
    }
    if request.get("schema").and_then(Value::as_str) != Some("paperclip.runtime_request.v2")
        || request.get("requestKind").and_then(Value::as_str) != Some("permission_approval")
        || request.get("type").and_then(Value::as_str) != Some("permission")
        || request.get("status").and_then(Value::as_str) != Some("pending")
    {
        return Err(LocalRunnerError::invalid(
            "OpenCode permission request discriminator is invalid",
        ));
    }
    let request_id = request
        .get("requestId")
        .and_then(Value::as_str)
        .filter(|request_id| {
            !request_id.is_empty()
                && request_id.chars().count() <= 160
                && !request_id.chars().any(char::is_control)
        })
        .ok_or_else(|| LocalRunnerError::invalid("OpenCode permission requestId is invalid"))?
        .to_owned();
    bounded_provider_turn_id(request.get("turnId").and_then(Value::as_str))
        .map_err(|_| LocalRunnerError::invalid("OpenCode permission request turnId is invalid"))?;
    if let Some(item_id) = request.get("itemId") {
        bounded_provider_turn_id(item_id.as_str()).map_err(|_| {
            LocalRunnerError::invalid("OpenCode permission request itemId is invalid")
        })?;
    }
    request
        .get("prompt")
        .and_then(Value::as_str)
        .filter(|prompt| !prompt.is_empty() && prompt.chars().count() <= 4_000)
        .ok_or_else(|| {
            LocalRunnerError::invalid("OpenCode permission request prompt is invalid")
        })?;
    let choices = request
        .get("choices")
        .and_then(Value::as_array)
        .filter(|choices| !choices.is_empty() && choices.len() <= OPENCODE_PERMISSION_ACTIONS.len())
        .ok_or_else(|| {
            LocalRunnerError::invalid("OpenCode permission request choices are invalid")
        })?;
    let mut seen = BTreeSet::new();
    for choice in choices {
        let valid = choice.as_object().is_some_and(|choice| {
            choice
                .keys()
                .all(|key| matches!(key.as_str(), "key" | "label"))
                && choice
                    .get("key")
                    .and_then(Value::as_str)
                    .is_some_and(|key| {
                        OPENCODE_PERMISSION_ACTIONS.contains(&key) && seen.insert(key.to_owned())
                    })
                && choice
                    .get("label")
                    .and_then(Value::as_str)
                    .is_some_and(|label| !label.is_empty() && label.chars().count() <= 500)
        });
        if !valid {
            return Err(LocalRunnerError::invalid(
                "OpenCode permission request choices are invalid",
            ));
        }
    }
    if request
        .get("details")
        .is_some_and(|details| !details.is_object())
    {
        return Err(LocalRunnerError::invalid(
            "OpenCode permission request details are invalid",
        ));
    }
    if let Some(origin) = request.get("origin") {
        let origin = origin.as_object().ok_or_else(|| {
            LocalRunnerError::invalid("OpenCode permission request origin is invalid")
        })?;
        if origin
            .keys()
            .any(|key| !matches!(key.as_str(), "adapter" | "provider" | "method"))
            || origin.get("adapter").and_then(Value::as_str) != Some("opencode-server")
            || origin.get("provider").and_then(Value::as_str) != Some("opencode")
            || origin
                .get("method")
                .and_then(Value::as_str)
                .is_none_or(|method| method.is_empty() || method.chars().count() > 500)
        {
            return Err(LocalRunnerError::invalid(
                "OpenCode permission request origin is invalid",
            ));
        }
    }
    Ok(request_id)
}

fn opencode_permission_response(
    params: &Value,
    response: &Value,
) -> Result<Value, LocalRunnerError> {
    let action = response
        .as_object()
        .filter(|response| response.len() == 1)
        .and_then(|response| response.get("action"))
        .and_then(Value::as_str)
        .ok_or_else(|| {
            LocalRunnerError::invalid("OpenCode permission response requires exactly one action")
        })?;
    let offered = params
        .pointer("/request/choices")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .any(|choice| choice.get("key").and_then(Value::as_str) == Some(action));
    if !offered {
        return Err(LocalRunnerError::invalid(
            "OpenCode permission response chose an action that was not offered",
        ));
    }
    Ok(json!({"resolution": {"action": action}}))
}

fn validate_opencode_question_set(question_set: &Value) -> Result<(), LocalRunnerError> {
    let schema: Value = serde_json::from_str(include_str!(
        "../../../../protocol/schemas/question-set.schema.json"
    ))
    .map_err(|_| LocalRunnerError::invalid("embedded question-set schema is invalid"))?;
    let validator = jsonschema::validator_for(&schema)
        .map_err(|_| LocalRunnerError::invalid("embedded question-set schema cannot compile"))?;
    if !validator.is_valid(question_set) {
        return Err(LocalRunnerError::invalid(
            "OpenCode runtime request input failed the Paperclip question-set schema",
        ));
    }
    let questions = question_set
        .get("questions")
        .and_then(Value::as_array)
        .ok_or_else(|| LocalRunnerError::invalid("OpenCode question set is malformed"))?;
    let mut question_ids = BTreeSet::new();
    for question in questions {
        let question_id = question
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| LocalRunnerError::invalid("OpenCode question id is malformed"))?;
        if !question_ids.insert(question_id) {
            return Err(LocalRunnerError::invalid(
                "OpenCode question ids must be unique",
            ));
        }
        let options = question
            .get("options")
            .and_then(Value::as_array)
            .into_iter()
            .flatten();
        let mut option_ids = BTreeSet::new();
        for option in options {
            let option_id = option
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(|| LocalRunnerError::invalid("OpenCode option id is malformed"))?;
            if !option_ids.insert(option_id) {
                return Err(LocalRunnerError::invalid(
                    "OpenCode question option ids must be unique",
                ));
            }
        }
        if let Some(validation) = question.get("textValidation") {
            if validation
                .get("minLength")
                .and_then(Value::as_u64)
                .zip(validation.get("maxLength").and_then(Value::as_u64))
                .is_some_and(|(minimum, maximum)| minimum > maximum)
                || validation
                    .get("minimum")
                    .and_then(Value::as_f64)
                    .zip(validation.get("maximum").and_then(Value::as_f64))
                    .is_some_and(|(minimum, maximum)| minimum > maximum)
            {
                return Err(LocalRunnerError::invalid(
                    "OpenCode question constraints are inverted",
                ));
            }
            if let Some(pattern) = validation.get("pattern").and_then(Value::as_str) {
                let pattern_schema = json!({"type": "string", "pattern": pattern});
                jsonschema::validator_for(&pattern_schema).map_err(|_| {
                    LocalRunnerError::invalid("OpenCode question pattern cannot compile")
                })?;
            }
        }
    }
    Ok(())
}

fn codex_question_set(
    rpc_id: &Value,
    params: &Value,
) -> Result<QuestionSetMapping, LocalRunnerError> {
    let request_id = match rpc_id {
        Value::String(value) if !value.is_empty() && value.len() <= 160 => value.clone(),
        Value::Number(value) => value.to_string(),
        _ => {
            return Err(LocalRunnerError::invalid(
                "Codex user-input request id is invalid",
            ))
        }
    };
    let questions = params
        .get("questions")
        .and_then(Value::as_array)
        .ok_or_else(|| LocalRunnerError::invalid("Codex user-input request omitted questions"))?;
    if questions.is_empty() || questions.len() > 3 {
        return Err(LocalRunnerError::invalid(
            "Codex user-input request must contain one to three questions",
        ));
    }
    let mut canonical = Vec::new();
    let mut option_labels = BTreeMap::new();
    for question in questions {
        if question.get("isSecret").and_then(Value::as_bool) == Some(true) {
            return Err(LocalRunnerError::invalid(
                "Codex secret input cannot use the persisted question channel",
            ));
        }
        let id = question
            .get("id")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty() && value.len() <= 160)
            .ok_or_else(|| LocalRunnerError::invalid("Codex question id is invalid"))?;
        if option_labels.contains_key(id) {
            return Err(LocalRunnerError::invalid(
                "Codex question ids must be unique",
            ));
        }
        let prompt = question
            .get("question")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| LocalRunnerError::invalid("Codex question prompt is required"))?;
        let options = question
            .get("options")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut labels = BTreeMap::new();
        let canonical_options = options
            .iter()
            .take(64)
            .enumerate()
            .filter_map(|(index, option)| {
                let label = option.get("label")?.as_str()?.trim();
                if label.is_empty() {
                    return None;
                }
                let option_id = format!("option-{}", index + 1);
                labels.insert(option_id.clone(), label.chars().take(240).collect());
                let mut canonical_option = json!({
                    "id": option_id,
                    "label": label.chars().take(240).collect::<String>(),
                });
                // Native descriptions are optional/nullable. Canonical input
                // permits an omitted description or a string, never null.
                if let Some(description) = option.get("description").and_then(Value::as_str) {
                    canonical_option["description"] =
                        json!(description.chars().take(1000).collect::<String>());
                }
                Some(canonical_option)
            })
            .collect::<Vec<_>>();
        if !options.is_empty() && canonical_options.len() != options.len() {
            return Err(LocalRunnerError::invalid(
                "Codex question contains an invalid option",
            ));
        }
        option_labels.insert(id.to_owned(), labels);
        let mut canonical_question = json!({
            "id": id,
            "header": question.get("header").and_then(Value::as_str).unwrap_or("Question").chars().take(80).collect::<String>(),
            "prompt": prompt.chars().take(4000).collect::<String>(),
            "required": true,
            "answerMode": if canonical_options.is_empty() { "text" } else { "single_select" },
            "options": canonical_options,
        });
        if !options.is_empty()
            && question.get("isOther").and_then(Value::as_bool) != Some(false)
            && question.get("allowOther").and_then(Value::as_bool) != Some(false)
        {
            canonical_question
                .as_object_mut()
                .expect("canonical question is an object")
                .insert(
                    "customAnswer".to_owned(),
                    json!({
                        "enabled": true,
                        "label": "Other",
                        "placeholder": "Enter another answer",
                    }),
                );
        }
        canonical.push(canonical_question);
    }
    Ok((
        request_id,
        json!({
            "schema": "paperclip.question_set.v1",
            "title": params.get("title").and_then(Value::as_str).unwrap_or("Codex input").chars().take(240).collect::<String>(),
            "submitLabel": "Submit answers",
            "questions": canonical,
        }),
        option_labels,
    ))
}

fn new_runtime_request_scope() -> Result<[u8; 16], LocalRunnerError> {
    let mut scope = [0u8; 16];
    getrandom::fill(&mut scope).map_err(|error| {
        LocalRunnerError::invalid(format!(
            "failed to mint Codex runtime request scope: {error}"
        ))
    })?;
    Ok(scope)
}

fn scoped_runtime_request_id(
    scope: &[u8; 16],
    turn_id: &str,
    provider_request_id: &str,
    request_sequence: u64,
) -> String {
    let mut digest = Sha256::new();
    digest.update(scope);
    digest.update([0]);
    digest.update(turn_id.as_bytes());
    digest.update([0]);
    digest.update(provider_request_id.as_bytes());
    digest.update([0]);
    digest.update(request_sequence.to_be_bytes());
    format!("runtime-request-{:x}", digest.finalize())
}

fn codex_question_response(
    pending: &PendingRuntimeRequest,
    response: &Value,
) -> Result<Value, LocalRunnerError> {
    if pending.method == OPENCODE_RUNTIME_REQUEST_METHOD {
        validate_question_response(&pending.question_set, response)?;
        return Ok(json!({
            "resolution": {
                "action": "submit",
                "response": response,
            },
        }));
    }
    let response_object = response
        .as_object()
        .ok_or_else(|| LocalRunnerError::invalid("runtime response must be an object"))?;
    if response_object
        .keys()
        .any(|key| !matches!(key.as_str(), "schema" | "answers"))
    {
        return Err(LocalRunnerError::invalid(
            "runtime response contains an unknown top-level field",
        ));
    }
    if response.get("schema").and_then(Value::as_str) != Some("paperclip.question_response.v1") {
        return Err(LocalRunnerError::invalid(
            "runtime response requires paperclip.question_response.v1",
        ));
    }
    let answers = response
        .get("answers")
        .and_then(Value::as_object)
        .ok_or_else(|| LocalRunnerError::invalid("runtime response answers are required"))?;
    let questions = pending
        .question_set
        .get("questions")
        .and_then(Value::as_array)
        .ok_or_else(|| LocalRunnerError::invalid("pending question set is malformed"))?;
    let mut native = serde_json::Map::new();
    for question in questions {
        let id = question
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| LocalRunnerError::invalid("pending question id is malformed"))?;
        let answer = answers
            .get(id)
            .ok_or_else(|| LocalRunnerError::invalid(format!("missing answer for {id}")))?;
        let answer = answer.as_object().ok_or_else(|| {
            LocalRunnerError::invalid(format!("answer for {id} must be an object"))
        })?;
        if answer
            .keys()
            .any(|key| !matches!(key.as_str(), "selectedOptionIds" | "text" | "customText"))
        {
            return Err(LocalRunnerError::invalid(format!(
                "answer for {id} contains an unknown field"
            )));
        }
        let selected = answer.get("selectedOptionIds");
        let text = answer.get("text");
        let custom = answer.get("customText");
        let values = if question.get("answerMode").and_then(Value::as_str) == Some("single_select")
        {
            if text.is_some()
                || (custom.is_some()
                    && selected.is_some_and(|ids| ids.as_array().is_none_or(|ids| !ids.is_empty())))
            {
                return Err(LocalRunnerError::invalid(format!(
                    "{id} must contain one selected option or one custom answer"
                )));
            }
            if let Some(custom_text) = custom {
                if question
                    .pointer("/customAnswer/enabled")
                    .and_then(Value::as_bool)
                    != Some(true)
                {
                    return Err(LocalRunnerError::invalid(format!(
                        "{id} does not allow a custom answer"
                    )));
                }
                vec![custom_text
                    .as_str()
                    .filter(|value| !value.is_empty() && value.len() <= 4000)
                    .ok_or_else(|| {
                        LocalRunnerError::invalid(format!(
                            "{id} custom answer must be non-empty and bounded"
                        ))
                    })?
                    .to_owned()]
            } else {
                let selected = selected
                    .and_then(Value::as_array)
                    .filter(|values| values.len() == 1)
                    .ok_or_else(|| {
                        LocalRunnerError::invalid(format!("{id} requires one selected option"))
                    })?;
                let option_id = selected[0]
                    .as_str()
                    .ok_or_else(|| LocalRunnerError::invalid("selected option id is invalid"))?;
                vec![pending
                    .option_labels
                    .get(id)
                    .and_then(|labels| labels.get(option_id))
                    .cloned()
                    .ok_or_else(|| LocalRunnerError::invalid("selected option is not available"))?]
            }
        } else {
            if selected.is_some() || custom.is_some() {
                return Err(LocalRunnerError::invalid(format!(
                    "{id} text answer cannot contain select or custom fields"
                )));
            }
            vec![text
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty() && value.len() <= 4000)
                .ok_or_else(|| LocalRunnerError::invalid(format!("{id} requires text")))?
                .to_owned()]
        };
        native.insert(id.to_owned(), json!({"answers": values}));
    }
    if answers.keys().any(|id| !native.contains_key(id)) {
        return Err(LocalRunnerError::invalid(
            "runtime response contains an unknown question id",
        ));
    }
    Ok(json!({"answers": native}))
}

/// Codex turn statuses that mean the turn is over. `read_thread` accepts the
/// same set plus `inProgress`.
const ENDED_TURN_STATUSES: [&str; 4] = ["completed", "failed", "interrupted", "cancelled"];

/// Whether the newest page of a thread's turn history proves that no turn
/// exists beyond the ones Paperclip settled: the page is empty and complete,
/// or its newest turn is a settled one with an explicit ended status. Any
/// missing, malformed or unknown field proves nothing.
fn newest_turn_page_proves_no_new_turn(
    page: &Value,
    settled_provider_turn_ids: &BTreeSet<String>,
) -> bool {
    let Some(turns) = page.pointer("/data").and_then(Value::as_array) else {
        return false;
    };
    let Some(newest) = turns.first() else {
        // An empty first page is the whole history only without a cursor.
        return page.pointer("/nextCursor").is_none_or(Value::is_null);
    };
    newest
        .pointer("/id")
        .and_then(Value::as_str)
        .is_some_and(|turn_id| settled_provider_turn_ids.contains(turn_id))
        && newest
            .pointer("/status")
            .and_then(Value::as_str)
            .is_some_and(|status| ENDED_TURN_STATUSES.contains(&status))
}

#[cfg(test)]
mod tests {

    #[test]
    fn stopped_tool_reply_preserves_content_and_tags_only_opencode() {
        let expected = json!({
            "success": false,
            "contentItems": [{ "type": "inputText", "text": "Paperclip stopped the active provider turn" }],
        });
        assert_eq!(super::stopped_tool_reply("codex"), expected);
        let mut opencode = expected;
        opencode["outcome"] = json!("cancelled");
        assert_eq!(super::stopped_tool_reply("opencode"), opencode);
    }

    #[test]
    fn read_only_codex_turns_use_native_plan_collaboration_mode() {
        let mut config = CodexProviderConfig {
            provider: "codex".to_owned(),
            driver: "codex_app_server".to_owned(),
            provider_version: "fixture".to_owned(),
            command: PathBuf::from("/bin/sh"),
            args: vec![],
            cwd: "/tmp".to_owned(),
            model: Some("gpt-5.6-sol".to_owned()),
            provider_session_id: None,
            instructions: String::new(),
            approval_policy: "never".to_owned(),
            externally_sandboxed: false,
            read_only: true,
            include_skill_instructions: None,
            conversation_mode: None,
        };
        assert_eq!(
            super::codex_plan_collaboration_mode(&config, None, Some(&json!("high"))).unwrap(),
            Some(
                json!({"mode": "plan", "settings": {"model": "gpt-5.6-sol", "reasoning_effort": "high", "developer_instructions": null}})
            ),
        );
        // A model-less launch uses the model Codex reported for the thread.
        config.model = None;
        assert_eq!(
            super::codex_plan_collaboration_mode(&config, Some("gpt-5.6-luna"), None).unwrap(),
            Some(
                json!({"mode": "plan", "settings": {"model": "gpt-5.6-luna", "reasoning_effort": null, "developer_instructions": null}})
            ),
        );
        // With no model at all, planning fails loudly instead of running in default mode.
        assert!(super::codex_plan_collaboration_mode(&config, None, None).is_err());
        config.read_only = false;
        assert_eq!(
            super::codex_plan_collaboration_mode(&config, None, None).unwrap(),
            None
        );
        config.read_only = true;
        config.provider = "opencode".to_owned();
        assert_eq!(
            super::codex_plan_collaboration_mode(&config, None, None).unwrap(),
            None
        );
    }
    use super::*;

    #[test]
    fn only_a_complete_settled_ended_history_proves_no_new_turn() {
        let settled = BTreeSet::from(["turn-1".to_owned()]);
        let page = |turns: Value, cursor: Value| json!({"data": turns, "nextCursor": cursor});
        let proves = |value: Value| newest_turn_page_proves_no_new_turn(&value, &settled);
        assert!(proves(page(json!([]), Value::Null)));
        assert!(proves(json!({"data": []})));
        assert!(proves(page(
            json!([{"id": "turn-1", "status": "completed"}]),
            Value::Null
        )));
        assert!(proves(page(
            json!([{"id": "turn-1", "status": "interrupted"}]),
            Value::Null
        )));
        // An incomplete page, an unsettled or in-progress turn, or a missing,
        // null or unknown field keeps the start ambiguous.
        assert!(!proves(page(json!([]), json!("next-page"))));
        assert!(!proves(json!({"nextCursor": null})));
        assert!(!proves(page(
            json!([{"id": "turn-2", "status": "completed"}]),
            Value::Null
        )));
        assert!(!proves(page(
            json!([{"id": "turn-1", "status": "inProgress"}]),
            Value::Null
        )));
        assert!(!proves(page(json!([{"id": "turn-1"}]), Value::Null)));
        assert!(!proves(page(
            json!([{"id": "turn-1", "status": null}]),
            Value::Null
        )));
        assert!(!proves(page(
            json!([{"id": "turn-1", "status": "paused"}]),
            Value::Null
        )));
        assert!(!proves(page(json!([{"status": "completed"}]), Value::Null)));
    }

    /// A provider whose resumed history page is `page`. It answers only the
    /// requests the ambiguous-start probe sends after a resume.
    #[cfg(unix)]
    fn history_probe_provider(provider: &str, page: &str) -> CodexProvider {
        let script = r#"
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*) printf '%s\n' '{"id":1,"result":{}}' ;;
    *'"method":"thread/start"'*) printf '%s\n' '{"id":2,"result":{"thread":{"id":"history-probe-thread"}}}' ;;
    *'"method":"thread/turns/list"'*) printf '{"id":3,"result":%s}\n' "$HISTORY_PAGE" ;;
  esac
done
"#;
        let config = CodexProviderConfig {
            provider: "codex".to_owned(),
            driver: "codex_app_server".to_owned(),
            provider_version: "history-probe-fixture".to_owned(),
            command: PathBuf::from("/bin/sh"),
            args: vec!["-c".to_owned(), format!("HISTORY_PAGE='{page}'\n{script}")],
            cwd: std::env::current_dir()
                .unwrap()
                .to_string_lossy()
                .into_owned(),
            model: None,
            provider_session_id: None,
            instructions: "Test only.".to_owned(),
            approval_policy: "never".to_owned(),
            externally_sandboxed: false,
            read_only: false,
            include_skill_instructions: None,
            conversation_mode: None,
        };
        let mut started = CodexProvider::start(&config, None).unwrap();
        // The probe reads only the configured provider kind; the launch
        // contract of the real OpenCode proxy is not under test here.
        started.config.provider = provider.to_owned();
        started
    }

    #[cfg(unix)]
    #[test]
    fn ambiguous_start_probe_reads_opencode_history_and_refuses_other_providers() {
        let settled = BTreeSet::from(["turn-settled".to_owned()]);
        // The OpenCode proxy reports a session without any stored message:
        // OpenCode never received the cut-off prompt.
        let mut empty = history_probe_provider("opencode", r#"{"data":[],"nextCursor":null}"#);
        assert!(empty
            .ambiguous_turn_start_never_created_a_turn(&settled)
            .unwrap());
        empty.process.terminate_group_immediately().unwrap();
        // A stored message that Paperclip never settled may be the prompt.
        let mut stored = history_probe_provider(
            "opencode",
            r#"{"data":[{"id":"msg_unsettled","status":"unsettled"}],"nextCursor":null}"#,
        );
        assert!(!stored
            .ambiguous_turn_start_never_created_a_turn(&settled)
            .unwrap());
        stored.process.terminate_group_immediately().unwrap();
        // Cursor Cloud keeps no history the probe can read.
        let mut cursor = history_probe_provider("cursor_cloud", r#"{"data":[],"nextCursor":null}"#);
        assert!(!cursor
            .ambiguous_turn_start_never_created_a_turn(&settled)
            .unwrap());
        cursor.process.terminate_group_immediately().unwrap();
    }

    #[test]
    #[cfg(unix)]
    fn runtime_notification_grants_file_access_without_an_environment_allowlist() {
        let profile = "paperclip-runner-workspace-read-only";
        let mut args = vec![
            "shell_environment_policy.inherit=\"all\"".to_string(),
            "shell_environment_policy.exclude=[\"OPENAI_API_KEY\"]".to_string(),
            format!("permissions.{profile}.filesystem={{\":root\"=\"none\"}}"),
        ];
        let paths = [
            PathBuf::from("/runtime/runnerd"),
            PathBuf::from("/state/private/runtime-notifications.json"),
            PathBuf::from("/tmp/prn-channel/activity.lock"),
            PathBuf::from("/tmp/prn-channel/activity.fifo"),
        ];
        merge_runtime_notification_codex_args(&mut args, profile, &paths);
        assert!(!args
            .iter()
            .any(|arg| arg.starts_with("shell_environment_policy.include_only=")));
        let prefix = format!("permissions.{profile}.filesystem=");
        let matching: Vec<&str> = args
            .iter()
            .filter_map(|arg| arg.strip_prefix(&prefix))
            .collect();
        assert_eq!(matching.len(), 1);
        let config = format!("filesystem={}", matching[0])
            .parse::<toml_edit::DocumentMut>()
            .unwrap();
        let filesystem = config["filesystem"].as_inline_table().unwrap();
        assert_eq!(
            filesystem
                .get("/tmp/prn-channel")
                .and_then(toml_edit::Value::as_str),
            Some("write")
        );
        assert_eq!(
            filesystem
                .get("/runtime/runnerd")
                .and_then(toml_edit::Value::as_str),
            Some("read")
        );
    }

    #[test]
    #[cfg(unix)]
    fn post_prepare_codex_filesystem_args_do_not_duplicate_or_overflow_launch_budget() {
        let profile = "paperclip-runner-workspace-only";
        let prefix = format!("permissions.{profile}.filesystem=");
        let mut entries = vec![
            "\":root\"=\"none\"".to_owned(),
            "\":minimal\"=\"read\"".to_owned(),
            "\":tmpdir\"=\"none\"".to_owned(),
            "\"/state/private\"=\"none\"".to_owned(),
        ];
        let mut index = 0usize;
        while format!("{prefix}{{{}}}", entries.join(",")).len() < 64_500 {
            entries.push(format!(
                "\"/var/lib/paperclip/runtime-assets/bundles/{index:064x}\"=\"read\""
            ));
            index += 1;
        }
        let initial_fs_arg = format!("{prefix}{{{}}}", entries.join(","));
        let initial_len = initial_fs_arg.len();
        assert!(
            initial_len <= MAX_CODEX_LAUNCH_ARG_BYTES,
            "initial filesystem arg should fit launch budget: {initial_len}"
        );
        let mut args = vec![
            "-c".to_owned(),
            initial_fs_arg,
            "app-server".to_owned(),
            "--stdio".to_owned(),
        ];
        let state_dir = Path::new("/tmp/paperclip-state");
        crate::attachment_download::merge_codex_attachment_read_args(&mut args, state_dir);

        let paths = [
            PathBuf::from("/runtime/runnerd"),
            PathBuf::from("/state/private/runtime-notifications.json"),
            PathBuf::from("/tmp/prn-channel/activity.lock"),
            PathBuf::from("/tmp/prn-channel/activity.fifo"),
        ];
        merge_runtime_notification_codex_args(&mut args, profile, &paths);

        let fs_args: Vec<&String> = args.iter().filter(|arg| arg.starts_with(&prefix)).collect();
        assert_eq!(
            fs_args.len(),
            1,
            "post-prepare Codex args must merge filesystem grants in-place instead of duplicating them"
        );
        assert!(
            fs_args[0].len() <= MAX_CODEX_LAUNCH_ARG_BYTES,
            "merged filesystem arg must stay within {MAX_CODEX_LAUNCH_ARG_BYTES} bytes, got {}",
            fs_args[0].len()
        );
        assert!(
            !fs_args[0].contains(" = ") && !fs_args[0].contains(", "),
            "merged filesystem arg should preserve compact TOML inline-table formatting"
        );
        assert!(
            fs_args[0].len() - initial_len < 300,
            "merging 5 paths should only grow the filesystem arg by the added paths, grew by {} bytes",
            fs_args[0].len() - initial_len
        );
        validate_codex_launch_arg_bytes(&args).unwrap();

        let config = format!("filesystem={}", fs_args[0].strip_prefix(&prefix).unwrap())
            .parse::<toml_edit::DocumentMut>()
            .unwrap();
        let filesystem = config["filesystem"].as_inline_table().unwrap();
        for (path, mode) in [
            (":root", "none"),
            ("/state/private", "none"),
            ("/tmp/paperclip-state/attachment-downloads", "read"),
            ("/runtime/runnerd", "read"),
            ("/state/private/runtime-notifications.json", "read"),
            ("/tmp/prn-channel/activity.lock", "read"),
            ("/tmp/prn-channel", "write"),
        ] {
            assert_eq!(
                filesystem.get(path).and_then(toml_edit::Value::as_str),
                Some(mode)
            );
        }

        // When a merged filesystem arg genuinely exceeds MAX_CODEX_LAUNCH_ARG_BYTES,
        // post-expansion validation rejects it cleanly.
        let mut overflowing = vec![
            "-c".to_owned(),
            format!(
                "{prefix}{{\":root\"=\"none\",\"/{}\"=\"read\"}}",
                "a".repeat(MAX_CODEX_LAUNCH_ARG_BYTES - prefix.len() - 40)
            ),
            "app-server".to_owned(),
        ];
        assert!(validate_codex_launch_arg_bytes(&overflowing).is_ok());
        merge_runtime_notification_codex_args(&mut overflowing, profile, &paths);
        assert!(validate_codex_launch_arg_bytes(&overflowing).is_err());
    }

    #[test]
    #[cfg(unix)]
    fn runtime_notification_policy_grants_only_discovery_files_and_ipc() {
        let mut args = vec![
            "shell_environment_policy.include_only=[\"PATH\",\"LANG\",\"PAPERCLIP_API_KEY\"]"
                .into(),
        ];
        for name in [
            "paperclip-runner-workspace-only",
            "paperclip-runner-workspace-read-only",
        ] {
            args.push(format!(
                "permissions.{name}.filesystem={{\":root\"=\"none\",\"/state/private\"=\"none\"}}"
            ));
        }
        let paths = [
            PathBuf::from("/runtime/runnerd"),
            PathBuf::from("/state/private/runtime-notifications.json"),
            PathBuf::from("/tmp/prn-channel/activity.lock"),
            PathBuf::from("/tmp/prn-channel/activity.fifo"),
        ];
        merge_runtime_notification_codex_args(&mut args, "paperclip-runner-workspace-only", &paths);
        let keys: Vec<String> = serde_json::from_str(
            args.iter()
                .find_map(|arg| arg.strip_prefix("shell_environment_policy.include_only="))
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            keys,
            [
                "PATH",
                "LANG",
                "PAPERCLIP_API_KEY",
                crate::runtime_notifications::CONTEXT_ENV,
                crate::runtime_notifications::HELPER_ENV
            ]
        );
        let serialized = args.join("\n");
        for profile in [
            "paperclip-runner-workspace-only",
            "paperclip-runner-workspace-read-only",
        ] {
            let prefix = format!("permissions.{profile}.filesystem=");
            let value = args
                .iter()
                .find_map(|arg| arg.strip_prefix(&prefix))
                .unwrap();
            let config = format!("filesystem={value}")
                .parse::<toml_edit::DocumentMut>()
                .unwrap();
            let filesystem = config["filesystem"].as_inline_table().unwrap();
            for (path, mode) in [
                (":root", "none"),
                ("/state/private", "none"),
                ("/runtime/runnerd", "read"),
                ("/state/private/runtime-notifications.json", "read"),
                ("/tmp/prn-channel/activity.lock", "read"),
                ("/tmp/prn-channel", "write"),
            ] {
                assert_eq!(
                    filesystem.get(path).and_then(toml_edit::Value::as_str),
                    Some(mode)
                );
            }
            assert!(filesystem.get("/tmp/prn-channel/activity.fifo").is_none());
        }
        assert!(!serialized.contains("network."));
        assert!(!serialized.contains("PAPERCLIP_RUN_ID"));
    }

    #[test]
    fn codex_launch_validation_accepts_many_skill_roots_and_still_rejects_oversized_or_nul_args() {
        let cwd = std::env::temp_dir();
        let make_config = |args: Vec<String>| CodexProviderConfig {
            provider: "codex".to_owned(),
            driver: "codex_app_server".to_owned(),
            provider_version: "codex-app-server-v1".to_owned(),
            command: PathBuf::from("codex"),
            args,
            cwd: cwd.to_string_lossy().into_owned(),
            model: Some("gpt-5.4".to_owned()),
            provider_session_id: None,
            instructions: "Follow instructions.".to_owned(),
            approval_policy: "never".to_owned(),
            read_only: false,
            externally_sandboxed: false,
            include_skill_instructions: None,
            conversation_mode: None,
        };

        let rules = (0..40)
            .map(|i| {
                format!(
                    "\"/Users/example/.paperclip/instances/default/runtime-context-assets/bundles/{i:064x}\"=\"read\""
                )
            })
            .collect::<Vec<_>>()
            .join(",");
        let fs_arg = format!(
            "permissions.paperclip-runner-workspace-only.filesystem={{\":root\"=\"none\",{rules}}}"
        );
        assert!(fs_arg.len() > 4096);
        make_config(vec!["-c".to_owned(), fs_arg, "app-server".to_owned()])
            .validate()
            .expect("many local skill roots should stay within the bounded launch contract");

        let oversized = "x".repeat(65_537);
        assert!(make_config(vec![oversized]).validate().is_err());
        assert!(make_config(vec!["bad\0arg".to_owned()]).validate().is_err());
        assert!(make_config(vec!["a".to_owned(); 65]).validate().is_err());
    }

    #[cfg(unix)]
    fn completion_tail_provider() -> CodexProvider {
        completion_tail_provider_with_stdout_flood(false)
    }

    #[cfg(unix)]
    fn completion_tail_provider_with_stdout_flood(flood: bool) -> CodexProvider {
        // A real JSON-RPC child writes the terminal before exiting. The
        // per-instance receiver proxy below controls reader delivery only.
        let script = r#"
turn=0
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*) printf '%s\n' '{"id":1,"result":{}}' ;;
    *'"method":"thread/start"'*) printf '%s\n' '{"id":2,"result":{"thread":{"id":"reader-tail-thread"}}}' ;;
    *'"method":"turn/start"'*)
      turn=$((turn + 1))
      if [ "$turn" = 1 ]; then
        printf '%s\n' '{"id":3,"result":{"turn":{"id":"reader-tail-1"}}}'
        printf '%s\n' '{"method":"turn/completed","params":{"turn":{"id":"reader-tail-1","status":"completed"}}}'
      else
        printf '%s\n' '{"id":4,"error":{}}'
        printf '%s\n' '{"method":"turn/started","params":{"turn":{"id":"reader-tail-2"}}}'
        printf '%s\n' '{"method":"turn/completed","params":{"turn":{"id":"reader-tail-2","status":"completed"}}}'
        if __FLOOD_STDOUT__; then
          (while :; do printf '%s\n' '{"method":"configWarning","params":{"message":"fixture output still flowing"}}'; done) &
        fi
        exit 1
      fi ;;
  esac
done
"#;
        let config = CodexProviderConfig {
            provider: "codex".to_owned(),
            driver: "codex_app_server".to_owned(),
            provider_version: "reader-tail-fixture".to_owned(),
            command: PathBuf::from("/bin/sh"),
            args: vec![
                "-c".to_owned(),
                script.replace("__FLOOD_STDOUT__", if flood { "true" } else { "false" }),
            ],
            cwd: std::env::current_dir()
                .unwrap()
                .to_string_lossy()
                .into_owned(),
            model: None,
            provider_session_id: None,
            instructions: "Test only.".to_owned(),
            approval_policy: "never".to_owned(),
            externally_sandboxed: false,
            read_only: false,
            include_skill_instructions: None,
            conversation_mode: None,
        };
        let mut provider = CodexProvider::start(&config, None).unwrap();
        provider.start_turn("First turn", &config.cwd).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            assert!(std::time::Instant::now() < deadline);
            if matches!(provider.poll().unwrap(), Some(CodexProviderEvent::Notification { method, .. }) if method == "turn/completed")
            {
                break;
            }
        }
        provider
    }

    #[cfg(unix)]
    #[test]
    fn fenced_tool_rejection_keeps_identity_and_real_delivery_strict() {
        let mut provider = completion_tail_provider();
        provider.expected_shutdown = false;
        provider.pending_tool_requests.insert(
            "denied-call".to_owned(),
            PendingToolRequest {
                rpc_id: json!(91),
                operation_id: "denied-operation".to_owned(),
                input: json!({}),
                retained_bytes: 0,
            },
        );
        let mut rejection = ToolResult {
            call_id: "denied-call".to_owned(),
            operation_id: "denied-operation".to_owned(),
            result: json!({"error": "denied"}),
            is_error: true,
        };
        provider.process.terminate_group_immediately().unwrap();
        assert!(provider.deliver_tool_rejection(&rejection).is_err());
        provider.fence_local_receipt_limit().unwrap();
        assert!(provider.deliver_tool_result(&rejection).is_err());
        assert!(provider.request("thread/read", json!({})).is_err());
        provider.config.provider = "cursor_cloud".to_owned();
        assert!(provider.deliver_tool_rejection(&rejection).is_err());
        provider.config.provider = "codex".to_owned();
        rejection.operation_id = "foreign-operation".to_owned();
        assert!(provider.deliver_tool_rejection(&rejection).is_err());
        rejection.operation_id = "denied-operation".to_owned();
        rejection.is_error = false;
        assert!(provider.deliver_tool_rejection(&rejection).is_err());
        rejection.is_error = true;
        provider.deliver_tool_rejection(&rejection).unwrap();
        assert!(provider.pending_tool_requests.is_empty());
        assert!(provider.completed_tool_call_ids.contains("denied-call"));
    }

    #[cfg(unix)]
    #[test]
    fn disconnected_poll_retains_terminal_frame_and_exact_connected_replay() {
        let mut provider = completion_tail_provider();
        provider.active_provider_turn_id = Some("offline-turn".to_owned());
        provider.completed_turn_authority = None;
        let accepted_start = json!({"method":"turn/started","params":{
            "threadId":"reader-tail-thread","turn":{"id":"offline-turn"}}});
        let progress = json!({"method":"item/agentMessage/delta", "params":{
            "threadId":"reader-tail-thread", "turnId":"offline-turn", "delta":"offline output"}});
        let terminal = json!({"method":"turn/completed", "params":{
            "threadId":"reader-tail-thread", "turn":{"id":"offline-turn","status":"completed"}}});
        for (value, trace_frame_id) in [
            (accepted_start, Some(9)),
            (progress, Some(10)),
            (terminal.clone(), Some(11)),
        ] {
            provider.pending_message_bytes += json_size(&value, "fixture").unwrap();
            provider
                .pending_messages
                .push_back(BufferedProviderMessage {
                    value,
                    trace_frame_id,
                });
        }
        assert!(matches!(provider.poll_disconnected().unwrap(),
            Some(CodexProviderEvent::Notification { method, .. }) if method == "turn/started"));
        assert_eq!(provider.take_provider_trace_frame_id(), Some(9));
        assert!(
            matches!(provider.poll_disconnected().unwrap(), Some(CodexProviderEvent::Notification { method, .. }) if method == "item/agentMessage/delta")
        );
        assert_eq!(provider.take_provider_trace_frame_id(), Some(10));
        let bytes = provider.pending_message_bytes;
        let started = std::time::Instant::now();
        for _ in 0..5 {
            assert!(provider.poll_disconnected().unwrap().is_none());
            assert_eq!(provider.pending_messages.front().unwrap().value, terminal);
            assert_eq!(provider.pending_message_bytes, bytes);
            assert_eq!(provider.active_provider_turn_id(), Some("offline-turn"));
        }
        assert!(started.elapsed() < Duration::from_secs(1));
        assert!(
            matches!(provider.poll().unwrap(), Some(CodexProviderEvent::Notification { method, params }) if method == "turn/completed" && params == terminal["params"])
        );
        assert_eq!(provider.take_provider_trace_frame_id(), Some(11));
        assert!(provider.pending_messages.is_empty());
        assert_eq!(provider.pending_message_bytes, 0);
        assert_eq!(provider.active_provider_turn_id(), None);
        provider.shutdown().unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn disconnected_poll_defers_requests_lineage_and_turn_reconciliation() {
        let mut provider = completion_tail_provider();
        provider.active_provider_turn_id = Some("offline-turn".to_owned());
        for message in [
            json!({"id":91,"method":"item/tool/call","params":{}}),
            json!({"method":"item/agentMessage/delta","params":{"threadId":"unverified-child","delta":"child"}}),
            json!({"method":"turn/started","params":{"threadId":"reader-tail-thread"}}),
            json!({"method":"turn/started","params":{"threadId":"reader-tail-thread","turn":{"id":"next-turn"}}}),
        ] {
            provider.pending_message_bytes = json_size(&message, "fixture").unwrap();
            provider
                .pending_messages
                .push_back(BufferedProviderMessage {
                    value: message.clone(),
                    trace_frame_id: Some(12),
                });
            let started = std::time::Instant::now();
            assert!(provider.poll_disconnected().unwrap().is_none());
            assert!(started.elapsed() < Duration::from_secs(1));
            let retained = provider.pending_messages.pop_front().unwrap();
            assert_eq!(retained.value, message);
            assert_eq!(retained.trace_frame_id, Some(12));
            assert_eq!(provider.active_provider_turn_id(), Some("offline-turn"));
        }
        provider.shutdown().unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn unauthorized_dynamic_tool_call_returns_tool_error_and_keeps_session_alive() {
        let mut provider = completion_tail_provider();
        provider.active_provider_turn_id = Some("turn-1".to_owned());
        provider
            .authorized_tool_ids
            .insert("get_task_context".to_owned());
        let sent_frames = std::sync::Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let observed = std::sync::Arc::clone(&sent_frames);
        provider.sent_frame_observer = Some(Box::new(move |frame| {
            observed.lock().unwrap().push(frame.clone());
        }));

        let unauthorized = json!({
            "id": "tool-req-unauth-1",
            "method": "item/tool/call",
            "params": {
                "threadId": "reader-tail-thread",
                "turnId": "turn-1",
                "callId": "call-unauth-1",
                "tool": "app_mcp_example__stale_tool_0001",
                "arguments": {}
            }
        });
        let authorized = json!({
            "id": "tool-req-auth-1",
            "method": "item/tool/call",
            "params": {
                "threadId": "reader-tail-thread",
                "turnId": "turn-1",
                "callId": "call-auth-1",
                "tool": "get_task_context",
                "arguments": {}
            }
        });
        for message in [&unauthorized, &authorized] {
            provider.pending_message_bytes += json_size(message, "fixture").unwrap();
            provider
                .pending_messages
                .push_back(BufferedProviderMessage {
                    value: message.clone(),
                    trace_frame_id: None,
                });
        }

        let first = provider
            .poll()
            .expect("unauthorized dynamic tool call must not crash CodexProvider");
        match first {
            Some(CodexProviderEvent::Notification { method, params }) => {
                assert_eq!(method, "warning");
                assert_eq!(params["providerMethod"], "item/tool/call");
                assert_eq!(params["operationId"], "app_mcp_example__stale_tool_0001");
                assert!(params["message"]
                    .as_str()
                    .is_some_and(|message| message.contains("unauthorized tool")));
            }
            other => panic!("expected warning notification, got {other:?}"),
        }
        assert!(provider.pending_tool_requests.is_empty());
        assert_eq!(provider.active_provider_turn_id(), Some("turn-1"));

        let frames = sent_frames.lock().unwrap().clone();
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0]["id"], "tool-req-unauth-1");
        assert_eq!(frames[0].pointer("/result/success"), Some(&json!(false)));
        assert!(frames[0]
            .pointer("/result/contentItems/0/text")
            .and_then(Value::as_str)
            .is_some_and(|text| text.contains("did not authorize")));

        // Subsequent authorized tool call in the same turn still dispatches normally.
        let second = provider
            .poll()
            .expect("session stays alive for subsequent authorized tool call");
        match second {
            Some(CodexProviderEvent::ToolCall {
                call_id,
                operation_id,
                ..
            }) => {
                assert_eq!(call_id, "call-auth-1");
                assert_eq!(operation_id, "get_task_context");
            }
            other => panic!("expected authorized ToolCall, got {other:?}"),
        }
        provider.shutdown().unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn unauthorized_dynamic_tool_call_diagnostics_are_bounded_per_turn() {
        let mut provider = completion_tail_provider();
        provider.active_provider_turn_id = Some("turn-1".to_owned());
        let sent_frames = std::sync::Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let observed = std::sync::Arc::clone(&sent_frames);
        provider.sent_frame_observer = Some(Box::new(move |frame| {
            observed.lock().unwrap().push(frame.clone());
        }));

        for index in 0..35 {
            let message = json!({
                "id": format!("tool-req-unauth-{index}"),
                "method": "item/tool/call",
                "params": {
                    "threadId": "reader-tail-thread",
                    "turnId": "turn-1",
                    "callId": format!("call-unauth-{index}"),
                    "tool": "app_mcp_example__stale_tool_0001",
                    "arguments": {}
                }
            });
            provider.pending_message_bytes += json_size(&message, "fixture").unwrap();
            provider
                .pending_messages
                .push_back(BufferedProviderMessage {
                    value: message,
                    trace_frame_id: None,
                });
        }

        let mut warning_count = 0;
        for _ in 0..35 {
            match provider
                .poll()
                .expect("repeated unauthorized tool calls must not crash provider")
            {
                Some(CodexProviderEvent::Notification { method, .. }) if method == "warning" => {
                    warning_count += 1;
                }
                None => {}
                other => panic!("unexpected event for unauthorized tool call: {other:?}"),
            }
        }
        assert_eq!(warning_count, 32);
        assert_eq!(sent_frames.lock().unwrap().len(), 35);
        assert!(provider.pending_tool_requests.is_empty());

        // Starting a replacement turn resets the per-turn diagnostic budget.
        provider.accept_replacement_turn("turn-2".to_owned(), [7; 16]);
        let next_turn_unauth = json!({
            "id": "tool-req-unauth-next",
            "method": "item/tool/call",
            "params": {
                "threadId": "reader-tail-thread",
                "turnId": "turn-2",
                "callId": "call-unauth-next",
                "tool": "app_mcp_example__stale_tool_0001",
                "arguments": {}
            }
        });
        provider.pending_message_bytes += json_size(&next_turn_unauth, "fixture").unwrap();
        provider
            .pending_messages
            .push_back(BufferedProviderMessage {
                value: next_turn_unauth,
                trace_frame_id: None,
            });
        assert!(matches!(
            provider.poll().expect("new turn unauthorized call stays alive"),
            Some(CodexProviderEvent::Notification { method, .. }) if method == "warning"
        ));
        provider.shutdown().unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn fenced_receipt_output_keeps_prefix_when_stdout_never_closes() {
        let mut provider = completion_tail_provider();
        let (sender, receiver) = mpsc::channel();
        let _original = provider.process.replace_output_receiver_for_test(receiver);
        let prefix = json!({"method":"configWarning","params":{"message":"retained prefix"}});
        sender
            .send(ProcessOutput::Stdout(prefix.to_string()))
            .unwrap();
        let status = provider.fence_local_receipt_limit().unwrap();
        assert!(!status.stdout_drained && !status.output_empty);
        assert!(
            status.next_drain_deadline.unwrap()
                <= std::time::Instant::now() + Duration::from_millis(25)
        );
        assert!(
            status.next_drain_deadline.unwrap() <= provider.exit_drain.as_ref().unwrap().deadline
        );
        let bytes = provider.pending_message_bytes;
        assert_eq!(provider.pending_messages.front().unwrap().value, prefix);
        provider.exit_drain.as_mut().unwrap().deadline = std::time::Instant::now();
        assert!(provider
            .fence_local_receipt_limit()
            .unwrap_err()
            .to_string()
            .contains("EOF"));
        assert_eq!(provider.pending_messages.front().unwrap().value, prefix);
        assert_eq!(provider.pending_message_bytes, bytes);
    }

    #[cfg(unix)]
    #[test]
    fn fenced_receipt_output_reports_capacity_without_dropping_known_frames() {
        for (count, text_bytes, eof_waiting) in [
            (MAX_BUFFERED_MESSAGES, 1, false),
            (MAX_BUFFERED_MESSAGES, 1, true),
            (4, 13 * 1024 * 1024 / 4, false),
        ] {
            let mut provider = completion_tail_provider();
            let (sender, receiver) = mpsc::channel();
            let _original = provider.process.replace_output_receiver_for_test(receiver);
            // A full FIFO cannot consume a possibly unstoreable next frame,
            // even if this controlled reader has only EOF waiting.
            if eof_waiting {
                sender.send(ProcessOutput::StdoutClosed).unwrap();
            }
            for index in 0..count {
                let value = json!({"method":"configWarning","params":{"index":index,"message":"x".repeat(text_bytes)}});
                provider.pending_message_bytes += json_size(&value, "fixture").unwrap();
                provider
                    .pending_messages
                    .push_back(BufferedProviderMessage {
                        value,
                        trace_frame_id: Some(index as u64),
                    });
            }
            let bytes = provider.pending_message_bytes;
            assert!(provider
                .fence_local_receipt_limit()
                .unwrap_err()
                .to_string()
                .contains("bounded raw buffer"));
            assert_eq!(provider.pending_messages.len(), count);
            assert_eq!(provider.pending_message_bytes, bytes);
            assert_eq!(
                provider.pending_messages.front().unwrap().trace_frame_id,
                Some(0)
            );
            assert_eq!(
                provider.pending_messages.back().unwrap().trace_frame_id,
                Some((count - 1) as u64)
            );
            assert_eq!(
                provider.pending_messages.back().unwrap().value["params"]["index"],
                count - 1
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn warm_attachment_ignores_an_unknown_notification_that_names_no_other_turn() {
        let mut provider = completion_tail_provider();
        provider
            .restore_completed_turn_authority(true, Some(1), Some("reader-tail-1"))
            .unwrap();
        provider.active_provider_turn_id = None;
        provider
            .pending_messages
            .push_back(BufferedProviderMessage {
                value: json!({
                    "method": "a/future/notification",
                    "params": {"threadId": "reader-tail-thread"}
                }),
                trace_frame_id: None,
            });
        let (_, result) = provider.drain_completed_turn_tail_for_warm_attachment();
        provider.shutdown().unwrap();
        result.expect("a notification that starts nothing is history");
    }

    #[cfg(unix)]
    #[test]
    fn warm_attachment_accepts_normalized_usage_for_the_completed_turn() {
        let mut provider = completion_tail_provider();
        provider
            .restore_completed_turn_authority(true, Some(1), Some("reader-tail-1"))
            .unwrap();
        provider.active_provider_turn_id = None;
        provider
            .pending_messages
            .push_back(BufferedProviderMessage {
                value: json!({
                    "method": "thread/tokenUsage/updated",
                    "params": {"threadId": "reader-tail-thread", "turnId": "reader-tail-1",
                        "tokenUsage": {"total": {"inputTokens": 120, "outputTokens": 12}}}
                }),
                trace_frame_id: None,
            });
        // poll() normalizes settled-turn usage to paperclip/resumeUsageSnapshot.
        // That accounting fact is not new work and must not force replacement.
        let (accounting, result) = provider.drain_completed_turn_tail_for_warm_attachment();
        provider.shutdown().unwrap();
        result.expect("historical usage must remain available to its owner");
        assert_eq!(accounting.len(), 1);
        assert_eq!(accounting[0].1["total"]["inputTokens"], 120);
    }

    #[cfg(unix)]
    #[test]
    fn failed_warm_drain_retains_consumed_usage_before_unsafe_tail() {
        for attach in [false, true] {
            let mut provider = completion_tail_provider();
            provider
                .restore_completed_turn_authority(true, Some(1), Some("reader-tail-1"))
                .unwrap();
            provider.active_provider_turn_id = None;
            for value in [
                json!({"method":"thread/tokenUsage/updated","params":{"threadId":"reader-tail-thread","turnId":"reader-tail-1","tokenUsage":{"total":{"inputTokens":120,"outputTokens":12}}}}),
                json!({"method":"turn/started","params":{"threadId":"reader-tail-thread","turn":{"id":"unsafe-next-turn"}}}),
            ] {
                provider
                    .pending_messages
                    .push_back(BufferedProviderMessage {
                        value,
                        trace_frame_id: None,
                    });
            }
            let (accounting, result) = if attach {
                let mut accounting = Vec::new();
                let tools = provider.authorized_tools.clone();
                let contract = provider.completion_contract.clone();
                let result = provider
                    .attach_run_in_place(
                        tools,
                        contract.as_ref().map(|contract| {
                            (
                                contract.revision.as_str(),
                                contract.criterion_ids.as_slice(),
                            )
                        }),
                        &mut accounting,
                    )
                    .map(|_| ());
                (accounting, result)
            } else {
                provider.drain_completed_turn_tail_for_warm_attachment()
            };
            provider.shutdown().unwrap();
            assert!(result.is_err());
            assert_eq!(accounting.len(), 1);
            assert_eq!(accounting[0].1["total"]["inputTokens"], 120);
        }
    }

    #[cfg(unix)]
    struct HeldTerminalReader {
        release: Option<mpsc::Sender<()>>,
        stop: Arc<std::sync::atomic::AtomicBool>,
        worker: Option<thread::JoinHandle<()>>,
    }

    #[cfg(unix)]
    impl Drop for HeldTerminalReader {
        fn drop(&mut self) {
            self.stop.store(true, std::sync::atomic::Ordering::SeqCst);
            if let Some(release) = self.release.take() {
                let _ = release.send(());
            }
            if let Some(worker) = self.worker.take() {
                worker.join().unwrap();
            }
        }
    }

    #[cfg(unix)]
    fn hold_reader(
        provider: &mut CodexProvider,
        boundary: &'static str,
    ) -> (HeldTerminalReader, mpsc::Receiver<()>) {
        // Test-only proxy output is unbounded so cleanup never joins a worker
        // blocked on a full queue after the consuming assertion has failed.
        let (sender, output) = mpsc::channel();
        let source = provider.process.replace_output_receiver_for_test(output);
        let (captured, ready) = mpsc::channel();
        let (release, gate) = mpsc::channel();
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let worker_stop = Arc::clone(&stop);
        let worker = thread::spawn(move || {
            while !worker_stop.load(std::sync::atomic::Ordering::SeqCst) {
                let event = match source.recv_timeout(Duration::from_millis(10)) {
                    Ok(event) => event,
                    Err(mpsc::RecvTimeoutError::Timeout) => continue,
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                };
                let hold = match &event {
                    ProcessOutput::Stdout(line) => boundary != "EOF" && line.contains(boundary),
                    ProcessOutput::StdoutClosed => boundary == "EOF",
                    _ => false,
                };
                if hold {
                    if captured.send(()).is_err() {
                        break;
                    }
                    let _ = gate.recv();
                }
                if sender.send(event).is_err() {
                    break;
                }
            }
        });
        (
            HeldTerminalReader {
                release: Some(release),
                stop,
                worker: Some(worker),
            },
            ready,
        )
    }

    #[test]
    #[cfg(unix)]
    fn exited_child_waits_for_held_actual_terminal_reader_before_certifying_exit() {
        let mut provider = completion_tail_provider();
        let (mut reader, ready) = hold_reader(&mut provider, "turn/completed");
        let cwd = provider.config.cwd.clone();
        provider
            .start_turn("Replacement", &cwd)
            .expect_err("malformed response remains ambiguous");
        ready
            .recv_timeout(Duration::from_secs(5))
            .expect("actual replacement terminal reached reader proxy");
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while provider.process.try_wait().unwrap().is_none() {
            assert!(std::time::Instant::now() < deadline);
            thread::yield_now();
        }
        assert!(
            matches!(provider.poll().unwrap(), Some(CodexProviderEvent::Notification { method, .. }) if method == "turn/started")
        );
        assert!(
            provider.poll().unwrap().is_none(),
            "exited leader does not prove its held stdout tail was drained"
        );
        reader.release.take().unwrap().send(()).unwrap();
        let mut completed = false;
        loop {
            assert!(std::time::Instant::now() < deadline);
            match provider.poll().unwrap() {
                Some(CodexProviderEvent::Notification { method, params })
                    if method == "turn/completed" =>
                {
                    assert_eq!(params["turn"]["id"], "reader-tail-2");
                    completed = true;
                }
                Some(CodexProviderEvent::Exited {
                    success,
                    completed_turn_authoritative,
                    completion_reconciles_exit,
                    ..
                }) => {
                    assert!(completed);
                    assert!(!success);
                    assert!(completed_turn_authoritative);
                    assert!(completion_reconciles_exit);
                    break;
                }
                _ => {}
            }
        }
    }

    #[test]
    #[cfg(unix)]
    fn exited_child_reader_timeout_preserves_only_observed_turn_authority() {
        for boundary in ["turn/started", "turn/completed", "EOF"] {
            let mut provider = completion_tail_provider();
            let (mut reader, ready) = hold_reader(&mut provider, boundary);
            let cwd = provider.config.cwd.clone();
            provider
                .start_turn("Replacement", &cwd)
                .expect_err("actual malformed response");
            ready
                .recv_timeout(Duration::from_secs(5))
                .expect("actual reader boundary held");
            let wait_deadline = std::time::Instant::now() + Duration::from_secs(5);
            while provider.process.try_wait().unwrap().is_none() {
                assert!(std::time::Instant::now() < wait_deadline);
                thread::yield_now();
            }
            let started_at = std::time::Instant::now();
            let mut completed = 0;
            let mut notices = 0;
            loop {
                assert!(
                    started_at.elapsed() < Duration::from_secs(5),
                    "drain remains bounded for {boundary}"
                );
                match provider.poll().unwrap() {
                    Some(CodexProviderEvent::Notification { method, params })
                        if method == "turn/completed" =>
                    {
                        assert_eq!(params["turn"]["id"], "reader-tail-2");
                        completed += 1;
                    }
                    Some(CodexProviderEvent::Notification { method, params })
                        if method == "configWarning" =>
                    {
                        assert_eq!(params["code"], "provider_stdout_drain_timeout");
                        assert_eq!(
                            crate::provider_events::normalize_codex_notification(&method, &params)
                                [0]
                            .event_type,
                            "provider.notice.recorded"
                        );
                        notices += 1;
                    }
                    Some(CodexProviderEvent::Exited {
                        success,
                        completed_turn_authoritative,
                        completed_turn_observed_by_process,
                        completion_reconciles_exit,
                        process_generation,
                        completed_turn_process_generation,
                        ..
                    }) => {
                        assert!(!success);
                        assert!(!completion_reconciles_exit);
                        assert_eq!(completed_turn_authoritative, boundary != "turn/completed");
                        assert_eq!(
                            completed_turn_observed_by_process,
                            boundary != "turn/completed"
                        );
                        assert_eq!(process_generation, 1);
                        assert_eq!(
                            completed_turn_process_generation,
                            (boundary != "turn/completed").then_some(1)
                        );
                        break;
                    }
                    _ => {}
                }
            }
            assert!(started_at.elapsed() >= provider.process.shutdown_grace());
            assert_eq!(notices, 1);
            assert_eq!(completed, usize::from(boundary == "EOF"));
            let expected_id = match boundary {
                "turn/started" => Some("reader-tail-1"),
                "EOF" => Some("reader-tail-2"),
                _ => None,
            };
            assert_eq!(
                provider
                    .completed_turn_authority
                    .as_ref()
                    .map(|authority| authority.provider_turn_id.as_str()),
                expected_id
            );
            reader.release.take().unwrap().send(()).unwrap();
            assert!(
                matches!(
                    provider.poll().unwrap(),
                    Some(CodexProviderEvent::Exited {
                        success: false,
                        completion_reconciles_exit: false,
                        ..
                    })
                ),
                "late tail must not revive a timed-out session"
            );
            assert_eq!(
                provider
                    .completed_turn_authority
                    .as_ref()
                    .map(|authority| authority.provider_turn_id.as_str()),
                expected_id
            );
        }
    }

    #[test]
    #[cfg(unix)]
    fn exited_child_reader_deadline_precedes_buffered_output_and_is_generation_scoped() {
        let mut provider = completion_tail_provider();
        let (mut reader, ready) = hold_reader(&mut provider, "turn/completed");
        let cwd = provider.config.cwd.clone();
        provider.start_turn("Replacement", &cwd).unwrap_err();
        ready.recv_timeout(Duration::from_secs(5)).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while provider.process.try_wait().unwrap().is_none() {
            assert!(std::time::Instant::now() < deadline);
            thread::yield_now();
        }
        // A buffered real started frame must not bypass an already-expired
        // current-generation drain bound; no sleeps or global clock changes.
        provider.exit_drain = Some(ProviderExitDrain {
            process_generation: provider.process_generation,
            deadline: std::time::Instant::now() - Duration::from_secs(1),
            timed_out: false,
            warning_emitted: false,
        });
        assert!(
            matches!(provider.poll().unwrap(), Some(CodexProviderEvent::Notification { method, params }) if method == "configWarning" && params["code"] == "provider_stdout_drain_timeout")
        );
        // A stale generation's timeout is not inherited by a new owned epoch.
        provider.exit_drain.as_mut().unwrap().process_generation = 0;
        assert!(
            matches!(provider.poll().unwrap(), Some(CodexProviderEvent::Notification { method, .. }) if method == "turn/started")
        );
        assert!(!provider.exit_drain.as_ref().unwrap().timed_out);
        reader.release.take().unwrap().send(()).unwrap();
    }

    #[test]
    #[cfg(unix)]
    fn exited_child_reader_deadline_bounds_continuous_descendant_stdout() {
        // The provider exits and leaves its flooding subshell orphaned until
        // shutdown stops it. Declared first, so it is released last.
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        let _orphans = crate::process_lineage::host_orphans::may_orphan();
        let mut provider = completion_tail_provider_with_stdout_flood(true);
        let cwd = provider.config.cwd.clone();
        provider.start_turn("Replacement", &cwd).unwrap_err();
        let started_at = std::time::Instant::now();
        let mut flowing = 0;
        let mut timeout_notices = 0;
        let mut completed = 0;
        loop {
            assert!(
                started_at.elapsed() < Duration::from_secs(5),
                "flowing stdout cannot extend the exit drain indefinitely"
            );
            match provider.poll().unwrap() {
                Some(CodexProviderEvent::Notification { method, params })
                    if method == "configWarning" =>
                {
                    if params["code"] == "provider_stdout_drain_timeout" {
                        timeout_notices += 1;
                    } else {
                        assert_eq!(params["message"], "fixture output still flowing");
                        flowing += 1;
                    }
                }
                Some(CodexProviderEvent::Notification { method, params })
                    if method == "turn/completed" =>
                {
                    assert_eq!(params["turn"]["id"], "reader-tail-2");
                    completed += 1;
                }
                Some(CodexProviderEvent::Exited {
                    success,
                    completed_turn_authoritative,
                    completion_reconciles_exit,
                    ..
                }) => {
                    assert!(!success);
                    assert!(completed_turn_authoritative);
                    assert!(!completion_reconciles_exit);
                    break;
                }
                _ => {}
            }
        }
        assert!(started_at.elapsed() >= provider.process.shutdown_grace());
        assert!(flowing > 10);
        assert_eq!(timeout_notices, 1);
        assert_eq!(completed, 1);
        assert_eq!(
            provider
                .completed_turn_authority
                .as_ref()
                .unwrap()
                .provider_turn_id,
            "reader-tail-2"
        );
        provider.shutdown().unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !provider.process.stdout_drained() {
            assert!(
                std::time::Instant::now() < deadline,
                "owned descendant writer must be retired"
            );
            let _ = provider.process.recv_timeout(Duration::from_millis(1));
        }
    }

    #[test]
    #[cfg(unix)]
    fn startup_observer_failure_reaps_the_exact_child_before_any_initialization_rpc() {
        let config = CodexProviderConfig {
            provider: "codex".to_owned(),
            driver: "codex_app_server".to_owned(),
            provider_version: "fixture".to_owned(),
            command: PathBuf::from("/bin/cat"),
            args: Vec::new(),
            cwd: std::env::current_dir()
                .unwrap()
                .to_string_lossy()
                .into_owned(),
            model: None,
            provider_session_id: None,
            instructions: String::new(),
            approval_policy: "never".to_owned(),
            externally_sandboxed: false,
            read_only: false,
            include_skill_instructions: None,
            conversation_mode: None,
        };
        let mut spawned = None;
        let mut failure = None;
        let error = CodexProvider::start_with_tools_observed(
            &config,
            [],
            None,
            1,
            None,
            None,
            None,
            &mut |observation| match observation {
                ProviderStartupObservation::SpawnStarting => Ok(()),
                ProviderStartupObservation::Spawned {
                    process_id,
                    process_group_id,
                } => {
                    assert_eq!(process_id, process_group_id);
                    spawned = Some(process_id);
                    Err(LocalRunnerError::invalid(
                        "durable spawned receipt write failed",
                    ))
                }
                ProviderStartupObservation::Failed {
                    stage, child_exit, ..
                } => {
                    failure = Some((stage, child_exit));
                    Ok(())
                }
            },
        )
        .err()
        .expect("refuse initialization until exact spawned receipt is durable");
        assert_eq!(error.to_string(), "durable spawned receipt write failed");
        assert!(spawned.is_some_and(|pid| pid > 0));
        let (stage, child_exit) = failure.expect("explicit cleanup fact after receipt failure");
        assert_eq!(stage, ProviderStartupStage::SpawnReceipt);
        assert!(child_exit.is_some());
    }

    fn qualified_artifact(path: &Path) -> QualifiedLaunchArtifact {
        QualifiedLaunchArtifact {
            path: path.to_owned(),
            sha256: format!("sha256:{:x}", Sha256::digest(fs::read(path).unwrap())),
        }
    }

    #[test]
    #[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
    fn verified_opencode_proxy_executes_the_descriptor_safe_commonjs_bundle() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let directory = std::env::temp_dir().join(format!(
            "paperclip-opencode-launch-{}-{nonce}",
            std::process::id()
        ));
        fs::create_dir_all(&directory).unwrap();
        let command = directory.join("node");
        let proxy = directory.join("proxy.cjs");
        let executable = directory.join("opencode");
        fs::write(&command, b"qualified node").unwrap();
        fs::write(&proxy, b"module.exports = {};\n").unwrap();
        fs::write(&executable, b"qualified opencode").unwrap();
        let profile = OpenCodeLaunchProfile {
            command: qualified_artifact(&command),
            proxy_script: qualified_artifact(&proxy),
            executable: qualified_artifact(&executable),
        };

        let launch = verified_opencode_launch(&profile).unwrap();
        assert!(matches!(
            launch.arguments().first(),
            Some(VerifiedProcessArgument::CommonJsArtifact(_))
        ));
        assert!(matches!(
            launch.arguments().get(1),
            Some(VerifiedProcessArgument::Literal(argument))
                if argument == TRUSTED_OPENCODE_EXECUTABLE_ARG
        ));
        assert!(matches!(
            launch.arguments().get(2),
            Some(VerifiedProcessArgument::ExecutableArtifact(_))
        ));
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn cursor_cloud_proxy_launch_verifies_node_and_script_without_a_native_executable() {
        let directory = std::env::temp_dir().join(format!(
            "paperclip-cursor-cloud-launch-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&directory).unwrap();
        let command = directory.join("node");
        let proxy = directory.join("cursor-cloud-proxy.cjs");
        fs::write(&command, b"qualified node").unwrap();
        fs::write(&proxy, b"module.exports = {};\n").unwrap();
        let profile = CursorCloudLaunchProfile {
            command: qualified_artifact(&command),
            proxy_script: qualified_artifact(&proxy),
        };
        let launch = verified_cursor_cloud_launch(&profile);
        if cfg!(target_os = "windows") {
            let error = match launch {
                Ok(_) => panic!("Cursor Cloud Windows launch must remain unsupported"),
                Err(error) => error,
            };
            assert!(error
                .to_string()
                .contains("verified process snapshots are supported only on Linux and macOS"));
            fs::remove_dir_all(directory).unwrap();
            return;
        }
        let launch = launch.unwrap();
        assert_eq!(launch.arguments().len(), 1);
        assert!(matches!(
            launch.arguments().first(),
            Some(VerifiedProcessArgument::CommonJsArtifact(_))
        ));
        fs::write(&proxy, b"unqualified replacement").unwrap();
        assert!(verified_cursor_cloud_launch(&profile).is_err());
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn cursor_cloud_admission_requires_its_exact_proxy_model_and_provider_permission_boundary() {
        let mut config: CodexProviderConfig = serde_json::from_value(json!({
            "provider": "cursor_cloud", "driver": "cursor_cloud_api",
            "providerVersion": CURSOR_CLOUD_PROXY_VERSION, "command": "node",
            "cwd": std::env::current_dir().unwrap(), "model": "caller-selected-model",
            "conversationMode": "prepared", "approvalPolicy": "never"
        }))
        .unwrap();
        config.validate().unwrap();
        assert_eq!(config.skill_instructions_config(), None);
        assert_eq!(
            codex_permission_profile("cursor_cloud", false),
            "paperclip-runner-provider-managed"
        );
        for (field, value) in [
            ("driver", json!("codex_app_server")),
            ("providerVersion", json!("unqualified-version")),
            ("model", Value::Null),
            ("model", json!(" ")),
            ("approvalPolicy", json!("on-request")),
            ("readOnly", json!(true)),
            ("externallySandboxed", json!(true)),
        ] {
            let mut invalid = serde_json::to_value(&config).unwrap();
            invalid[field] = value;
            assert!(
                serde_json::from_value::<CodexProviderConfig>(invalid)
                    .unwrap()
                    .validate()
                    .is_err(),
                "{field}"
            );
        }
        config.model = Some("different-explicit-model".to_owned());
        config.validate().unwrap();
    }

    #[test]
    fn cursor_cloud_environment_contains_only_its_selected_provider_and_private_relay_bindings() {
        for name in [
            "CURSOR_API_KEY",
            "PAPERCLIP_CURSOR_CLOUD_CONFIG_PATH",
            "PAPERCLIP_CURSOR_CLOUD_RELAY_SOCKET_PATH",
            "PAPERCLIP_CURSOR_CLOUD_RELAY_TOKEN",
            "PAPERCLIP_CURSOR_CLOUD_RELAY_URL",
            "PAPERCLIP_CURSOR_CLOUD_RELAY_EXPIRES_AT",
        ] {
            assert!(
                CURSOR_CLOUD_PROVIDER_ENVIRONMENT_KEYS.contains(&name),
                "{name}"
            );
        }
        for name in [
            "CURSOR_AUTH_TOKEN",
            "OPENAI_API_KEY",
            "CODEX_API_KEY",
            "OPENROUTER_API_KEY",
            "GITHUB_TOKEN",
            "PAPERCLIP_API_KEY",
            "PAPERCLIP_NATIVE_MCP_TOKEN",
            "NODE_OPTIONS",
            "NODE_PATH",
        ] {
            assert!(
                !CURSOR_CLOUD_PROVIDER_ENVIRONMENT_KEYS.contains(&name),
                "{name}"
            );
        }
    }

    #[test]
    fn preserves_prepared_context_in_the_durable_provider_config() {
        let config: CodexProviderConfig = serde_json::from_value(json!({
            "provider": "opencode", "driver": "opencode_server",
            "providerVersion": QUALIFIED_OPENCODE_VERSION, "command": "node",
            "cwd": "/workspace", "model": "openrouter/model",
            "conversationMode": "prepared"
        }))
        .unwrap();
        let stored = serde_json::to_value(config).unwrap();
        assert_eq!(stored["conversationMode"], "prepared");
        let restored: CodexProviderConfig = serde_json::from_value(stored).unwrap();
        assert_eq!(
            serde_json::to_value(restored).unwrap()["conversationMode"],
            "prepared"
        );
    }

    #[test]
    fn admits_only_exact_local_facade_provider_driver_pairs() {
        let mut config = CodexProviderConfig {
            provider: "opencode".to_owned(),
            driver: "opencode_server".to_owned(),
            provider_version: QUALIFIED_OPENCODE_VERSION.to_owned(),
            command: PathBuf::from("node"),
            args: Vec::new(),
            cwd: std::env::current_dir()
                .unwrap()
                .to_string_lossy()
                .into_owned(),
            model: Some("openrouter/model".to_owned()),
            provider_session_id: None,
            instructions: String::new(),
            approval_policy: "never".to_owned(),
            externally_sandboxed: false,
            read_only: false,
            include_skill_instructions: None,
            conversation_mode: None,
        };
        config.include_skill_instructions = Some(true);
        assert_eq!(
            config.skill_instructions_config(),
            None,
            "OpenCode must not receive Codex skill settings"
        );
        config.validate().unwrap();
        config.provider_version = "1.18.18".to_owned();
        let error = config.validate().unwrap_err();
        assert!(error.to_string().contains(QUALIFIED_OPENCODE_VERSION));
        config.provider_version = QUALIFIED_OPENCODE_VERSION.to_owned();
        config.driver = "codex_app_server".to_owned();
        assert!(config.validate().is_err());
        config.driver = "opencode_server".to_owned();
        config.model = Some("unqualified".to_owned());
        assert!(config.validate().is_err());
    }

    fn contract(revision: &str) -> ProviderCompletionContract {
        ProviderCompletionContract {
            revision: revision.to_owned(),
            criterion_ids: vec!["objective".to_owned()],
        }
    }

    #[test]
    fn warm_attachment_adopts_a_replaced_contract_only_for_codex_and_opencode() {
        let (first, second) = (contract("1"), contract("2"));
        for provider in ["codex", "opencode"] {
            assert!(warm_attachment_keeps_provider(
                provider,
                true,
                Some(&first),
                Some(&second)
            ));
            assert!(warm_attachment_keeps_provider(
                provider,
                true,
                Some(&first),
                Some(&first)
            ));
            // Adding or removing a contract, or changing tools, still cold-resumes.
            assert!(!warm_attachment_keeps_provider(
                provider,
                true,
                Some(&first),
                None
            ));
            assert!(!warm_attachment_keeps_provider(
                provider,
                true,
                None,
                Some(&second)
            ));
            assert!(!warm_attachment_keeps_provider(
                provider,
                false,
                Some(&first),
                Some(&second)
            ));
        }
        assert!(!warm_attachment_keeps_provider(
            "aws_agentcore",
            true,
            Some(&first),
            Some(&second)
        ));
        assert!(!warm_attachment_keeps_provider(
            "cursor_cloud",
            true,
            Some(&first),
            Some(&first)
        ));
    }

    #[test]
    fn opencode_turns_carry_the_current_run_and_contract() {
        let current = contract("2");
        let params = opencode_turn_identity_params(Some("run-2"), Some(&current));
        assert_eq!(
            params,
            vec![
                ("paperclipRunId", json!("run-2")),
                (
                    "paperclipCompletionContract",
                    json!({"revision": "2", "criterionIds": ["objective"]})
                ),
            ]
        );
        assert!(opencode_turn_identity_params(None, None).is_empty());
    }

    #[test]
    fn does_not_forward_an_ambient_opencode_command_override() {
        assert!(!OPENCODE_PROVIDER_ENVIRONMENT_KEYS.contains(&"PAPERCLIP_OPENCODE_COMMAND"));
    }

    #[test]
    fn forwards_the_operator_openrouter_host_exclusion() {
        assert!(OPENCODE_PROVIDER_ENVIRONMENT_KEYS
            .contains(&"PAPERCLIP_RUNNER_OPENROUTER_IGNORED_HOSTS"));
    }

    #[test]
    fn github_credentials_cross_only_the_bounded_provider_environment() {
        assert_eq!(GITHUB_CREDENTIAL_ENVIRONMENT_KEYS.len(), 95);
        for key in [
            "PAPERCLIP_RUNNER_NETWORK_ACCESS",
            "PAPERCLIP_RUNNER_NETWORK_ROOTS",
            "PAPERCLIP_GITHUB_AUTH_MODE",
            "PAPERCLIP_GITHUB_HOST_HOME",
            "PAPERCLIP_GIT_METADATA_ROOTS",
            "GIT_SSH",
            "PAPERCLIP_GITHUB_BROKER_URL",
            "PAPERCLIP_GITHUB_BROKER_TOKEN",
            "PAPERCLIP_GITHUB_LAUNCHER_DIR",
            "GH_CONFIG_DIR",
            "PAPERCLIP_GITHUB_BRIDGE_TOKEN",
            "GH_TOKEN",
            "GITHUB_TOKEN",
            "PAPERCLIP_GIT_TOKEN",
            "GIT_TERMINAL_PROMPT",
            "GIT_CONFIG_COUNT",
            "GIT_AUTHOR_NAME",
            "GIT_AUTHOR_EMAIL",
            "GIT_COMMITTER_NAME",
            "GIT_COMMITTER_EMAIL",
            "GIT_CONFIG_KEY_0",
            "GIT_CONFIG_VALUE_0",
            "GIT_CONFIG_KEY_31",
            "GIT_CONFIG_VALUE_31",
        ] {
            assert!(GITHUB_CREDENTIAL_ENVIRONMENT_KEYS.contains(&key));
        }
        assert!(!GITHUB_CREDENTIAL_ENVIRONMENT_KEYS.contains(&"GIT_CONFIG_KEY_32"));
        assert!(!GITHUB_CREDENTIAL_ENVIRONMENT_KEYS.contains(&"GIT_CONFIG_VALUE_32"));
    }

    #[test]
    fn codex_provider_accepts_only_the_controller_derived_external_sandbox_bit() {
        assert!(CODEX_PROVIDER_ENVIRONMENT_KEYS.contains(&"PAPERCLIP_RUNNER_EXTERNAL_SANDBOX"));
        assert!(!CODEX_PROVIDER_ENVIRONMENT_KEYS.contains(&"PAPERCLIP_SANDBOX_MODE"));
        assert_eq!(
            codex_permission_profile("codex", true),
            "paperclip-runner-external-sandbox"
        );
        assert_eq!(
            codex_permission_profile("codex", false),
            "paperclip-runner-workspace-only"
        );
        assert_eq!(
            codex_permission_profile("opencode", true),
            "paperclip-runner-workspace-only"
        );
    }

    #[test]
    fn codex_optional_option_descriptions_produce_schema_valid_resolvable_input() {
        let (_, question_set, option_labels) = codex_question_set(
            &json!(42),
            &json!({"questions":[{
                "id":"environment", "question":"Where?",
                "options":[
                    {"label":"Staging"},
                    {"label":"Production", "description":null},
                    {"label":"Preview", "description":"Temporary deployment"}
                ]
            }]}),
        )
        .unwrap();
        let options = question_set["questions"][0]["options"].as_array().unwrap();
        assert!(options[0].get("description").is_none());
        assert!(options[1].get("description").is_none());
        assert_eq!(options[2]["description"], "Temporary deployment");
        let pending = PendingRuntimeRequest {
            rpc_id: json!(42),
            turn_id: "turn-1".to_owned(),
            method: "item/tool/requestUserInput".to_owned(),
            params: Value::Null,
            question_set,
            option_labels,
            retained_bytes: 0,
        };
        for (index, label) in ["Staging", "Production", "Preview"].iter().enumerate() {
            // The canonical response validator also validates the retained
            // question-set schema, just as durable presentation does.
            let native = codex_question_response(&pending, &json!({
                "schema":"paperclip.question_response.v1",
                "answers":{"environment":{"selectedOptionIds":[format!("option-{}", index + 1)]}}
            })).unwrap();
            assert_eq!(native["answers"]["environment"]["answers"], json!([label]));
        }
    }

    #[test]
    fn converts_codex_questions_and_responses_without_provider_leakage() {
        let (request_id, question_set, labels) = codex_question_set(
            &json!(41),
            &json!({
                "requestId": "request-1",
                "questions": [{
                    "id": "environment",
                    "header": "Environment",
                    "question": "Where should we deploy?",
                    "options": [{"label": "Staging", "description": "Deploy safely."}],
                }],
            }),
        )
        .unwrap();
        assert_eq!(request_id, "41");
        assert_eq!(question_set["schema"], "paperclip.question_set.v1");
        let pending = PendingRuntimeRequest {
            rpc_id: json!(41),
            turn_id: "turn-1".to_owned(),
            method: "item/tool/requestUserInput".to_owned(),
            params: Value::Null,
            question_set,
            option_labels: labels,
            retained_bytes: 0,
        };
        let native = codex_question_response(
            &pending,
            &json!({
                "schema": "paperclip.question_response.v1",
                "answers": {"environment": {"selectedOptionIds": ["option-1"]}},
            }),
        )
        .unwrap();
        assert_eq!(native["answers"]["environment"]["answers"][0], "Staging");
        let written = codex_question_response(
            &pending,
            &json!({
                "schema": "paperclip.question_response.v1",
                "answers": {"environment": {"selectedOptionIds": [], "customText": "Preview only"}}
            }),
        )
        .unwrap();
        assert_eq!(
            written["answers"]["environment"]["answers"],
            json!(["Preview only"])
        );
        let (_, closed, _) = codex_question_set(&json!(42), &json!({"questions":[{
            "id": "where", "question": "Where?", "isOther": false, "options": [{"label": "Staging"}]
        }]})).unwrap();
        assert!(closed["questions"][0].get("customAnswer").is_none());
        assert!(codex_question_response(
            &pending,
            &json!({
                "schema": "paperclip.question_response.v1",
                "answers": {"environment": {
                    "selectedOptionIds": ["option-1"],
                    "customText": "Production",
                }},
            }),
        )
        .is_err());
        let scope = [7u8; 16];
        assert_eq!(
            scoped_runtime_request_id(&scope, "turn-1", "41", 1),
            scoped_runtime_request_id(&scope, "turn-1", "41", 1),
        );
        assert_ne!(
            scoped_runtime_request_id(&scope, "turn-1", "41", 1),
            scoped_runtime_request_id(&scope, "turn-2", "41", 1),
        );
        assert_ne!(
            scoped_runtime_request_id(&scope, "turn-1", "41", 1),
            scoped_runtime_request_id(&[8u8; 16], "turn-1", "41", 1),
        );
        assert_ne!(
            scoped_runtime_request_id(&scope, "turn-1", "41", 1),
            scoped_runtime_request_id(&scope, "turn-1", "41", 2),
        );
        assert!(codex_question_response(
            &pending,
            &json!({
                "schema": "paperclip.question_response.v1",
                "answers": {"environment": {"selectedOptionIds": ["option-1"]}},
                "providerEnvelope": {},
            }),
        )
        .is_err());
    }

    #[test]
    fn preserves_canonical_opencode_questions_and_wraps_the_validated_resolution() {
        let params = json!({
            "request": {
                "schema": "paperclip.runtime_request.v2",
                "requestKind": "runtime",
                "requestId": "opencode-question-1",
                "type": "input",
                "status": "pending",
                "prompt": "OpenCode requests user input.",
                "input": {
                    "schema": "paperclip.question_set.v1",
                    "questions": [{
                        "id": "regions",
                        "prompt": "Which regions should receive the deployment?",
                        "required": true,
                        "answerMode": "multi_select",
                        "options": [
                            {"id": "east", "label": "us-east-1"},
                            {"id": "west", "label": "us-west-2"}
                        ]
                    }]
                },
                "origin": {
                    "adapter": "opencode-server",
                    "provider": "opencode",
                    "method": "question.asked"
                },
                "turnId": "turn-1",
                "itemId": "opencode-question-1"
            }
        });
        let (request_id, question_set, option_labels) =
            opencode_question_set(&params).expect("accept the proxy's canonical request");
        assert_eq!(request_id, "opencode-question-1");
        assert_eq!(question_set, params["request"]["input"]);
        assert!(option_labels.is_empty());

        let pending = PendingRuntimeRequest {
            rpc_id: json!("proxy-rpc-1"),
            turn_id: "turn-1".to_owned(),
            method: OPENCODE_RUNTIME_REQUEST_METHOD.to_owned(),
            params,
            question_set,
            option_labels,
            retained_bytes: 0,
        };
        let response = json!({
            "schema": "paperclip.question_response.v1",
            "answers": {
                "regions": {"selectedOptionIds": ["east", "west"]}
            }
        });
        assert_eq!(
            codex_question_response(&pending, &response)
                .expect("wrap the validated response for the OpenCode proxy"),
            json!({
                "resolution": {
                    "action": "submit",
                    "response": response,
                }
            })
        );
    }

    #[test]
    fn accepts_opencode_permission_requests_and_returns_only_offered_actions() {
        let params = json!({
            "request": {
                "schema": "paperclip.runtime_request.v2",
                "requestKind": "permission_approval",
                "requestId": "per_1",
                "type": "permission",
                "status": "pending",
                "prompt": "OpenCode requests permission for psql --version.",
                "choices": [
                    {"key": "accept", "label": "Allow once"},
                    {"key": "accept_for_session", "label": "Allow for session"},
                    {"key": "decline", "label": "Deny"},
                    {"key": "cancel", "label": "Cancel"}
                ],
                "details": {"permission": "bash", "patterns": ["psql --version"]},
                "origin": {"adapter": "opencode-server", "provider": "opencode", "method": "permission.asked"},
                "turnId": "turn-1",
                "itemId": "per_1"
            }
        });
        assert!(is_opencode_permission_request(&params));
        assert_eq!(opencode_permission_request_id(&params).unwrap(), "per_1");
        assert_eq!(
            opencode_permission_response(&params, &json!({"action": "accept_for_session"}))
                .unwrap(),
            json!({"resolution": {"action": "accept_for_session"}})
        );
        assert!(opencode_permission_response(&params, &json!({"action": "submit"})).is_err());
        assert!(
            opencode_permission_response(&params, &json!({"action": "accept", "note": "x"}))
                .is_err()
        );

        let mut once_only = params.clone();
        once_only["request"]["choices"] = json!([{"key": "accept", "label": "Allow once"}]);
        assert!(
            opencode_permission_response(&once_only, &json!({"action": "accept_for_session"}))
                .is_err()
        );

        let mut forged_choice = params.clone();
        forged_choice["request"]["choices"][0]["key"] = json!("approve_all");
        assert!(opencode_permission_request_id(&forged_choice).is_err());
        let mut duplicate_choice = params.clone();
        duplicate_choice["request"]["choices"][1]["key"] = json!("accept");
        assert!(opencode_permission_request_id(&duplicate_choice).is_err());
        let mut other_provider = params.clone();
        other_provider["request"]["origin"]["provider"] = json!("codex");
        assert!(opencode_permission_request_id(&other_provider).is_err());
        let mut unknown_field = params.clone();
        unknown_field["request"]["actions"] = json!([]);
        assert!(opencode_permission_request_id(&unknown_field).is_err());
        let mut runtime_kind = params.clone();
        runtime_kind["request"]["requestKind"] = json!("runtime");
        assert!(!is_opencode_permission_request(&runtime_kind));
    }

    #[test]
    fn rejects_non_input_and_malformed_opencode_runtime_requests() {
        let permission = json!({
            "request": {
                "schema": "paperclip.runtime_request.v2",
                "requestKind": "runtime",
                "requestId": "permission-1",
                "type": "permission",
                "status": "pending",
                "prompt": "Approve this operation?",
                "turnId": "turn-1"
            }
        });
        assert!(opencode_question_set(&permission)
            .unwrap_err()
            .to_string()
            .contains("structured input"));

        let duplicate_options = json!({
            "request": {
                "schema": "paperclip.runtime_request.v2",
                "requestKind": "runtime",
                "requestId": "question-1",
                "type": "input",
                "status": "pending",
                "prompt": "Choose.",
                "input": {
                    "schema": "paperclip.question_set.v1",
                    "questions": [{
                        "id": "target",
                        "prompt": "Choose a target.",
                        "required": true,
                        "answerMode": "single_select",
                        "options": [
                            {"id": "same", "label": "One"},
                            {"id": "same", "label": "Two"}
                        ]
                    }]
                },
                "turnId": "turn-1"
            }
        });
        assert!(opencode_question_set(&duplicate_options)
            .unwrap_err()
            .to_string()
            .contains("option ids must be unique"));
    }

    #[test]
    fn finds_only_active_turns_during_resume() {
        let snapshot = json!({"thread": {"turns": [
            {"id": "done", "status": "completed"},
            {"id": "active", "status": "inProgress"}
        ]}});
        assert_eq!(latest_active_turn_id(&snapshot).as_deref(), Some("active"));
    }

    #[test]
    fn rejects_notifications_bound_to_another_thread_or_active_turn() {
        assert!(validate_notification_binding(
            "thread-1",
            Some("turn-1"),
            &json!({"threadId": "thread-2", "turnId": "turn-1"}),
        )
        .is_err());
        assert!(validate_notification_binding(
            "thread-1",
            Some("turn-1"),
            &json!({"threadId": "thread-1", "turnId": "turn-2"}),
        )
        .is_err());
        assert!(validate_notification_binding(
            "thread-1",
            Some("turn-1"),
            &json!({"threadId": "thread-1", "turnId": "turn-1"}),
        )
        .is_ok());
    }

    #[test]
    fn rejects_requests_bound_to_any_non_active_turn_nonfatally() {
        let mut turn_one_settled = SettledProviderTurnIds::default();
        turn_one_settled.insert("turn-1".to_owned());
        let mut turn_two_settled = SettledProviderTurnIds::default();
        turn_two_settled.insert("turn-2".to_owned());
        let no_settled_turns = SettledProviderTurnIds::default();
        assert!(request_targets_non_active_turn(
            Some("turn-2"),
            &turn_one_settled,
            &json!({"turnId": "turn-1"}),
        ));
        assert!(request_targets_non_active_turn(
            Some("turn-2"),
            &turn_one_settled,
            &json!({"turnId": "turn-0"}),
        ));
        assert!(request_targets_non_active_turn(
            None,
            &turn_two_settled,
            &json!({"turnId": "turn-1"}),
        ));
        assert!(request_targets_non_active_turn(
            Some("turn-1"),
            &turn_one_settled,
            &json!({"turnId": "turn-1"}),
        ));
        assert!(!request_targets_non_active_turn(
            Some("turn-2"),
            &turn_one_settled,
            &json!({"turnId": "turn-2"}),
        ));
        assert!(!request_targets_non_active_turn(
            None,
            &no_settled_turns,
            &json!({}),
        ));
        assert!(request_targets_non_active_turn(
            Some("turn-2"),
            &turn_one_settled,
            &json!({"request": {"turnId": "turn-1"}}),
        ));
        assert!(!request_targets_non_active_turn(
            Some("turn-2"),
            &turn_one_settled,
            &json!({"request": {"turnId": "turn-2"}}),
        ));
    }

    #[test]
    fn settled_provider_turn_history_never_evicts_exact_identities() {
        let mut settled = SettledProviderTurnIds::default();
        for index in 0..MAX_SETTLED_PROVIDER_TURN_IDS {
            assert!(settled.insert(format!("turn-{index}")));
        }

        assert_eq!(settled.ids.len(), MAX_SETTLED_PROVIDER_TURN_IDS);
        assert!(settled.contains("turn-0"));
        assert!(settled.contains("turn-1"));
        assert!(settled.at_capacity());
        assert!(!settled.insert(format!("turn-{MAX_SETTLED_PROVIDER_TURN_IDS}")));
        assert!(!settled.contains(&format!("turn-{MAX_SETTLED_PROVIDER_TURN_IDS}")));
        assert_eq!(settled.ids.len(), MAX_SETTLED_PROVIDER_TURN_IDS);
        assert!(settled.contains("turn-0"));
        assert!(settled.filter.is_empty());
    }

    #[test]
    fn restored_provider_turn_identity_is_retained_in_release_builds() {
        let mut settled = SettledProviderTurnIds::default();

        settled.restore("turn-restored".to_owned()).unwrap();

        assert!(settled.contains("turn-restored"));
    }

    #[test]
    fn restores_the_complete_durable_provider_turn_ledger() {
        let mut settled = SettledProviderTurnIds::default();

        settled
            .restore_all(
                ["turn-older".to_owned(), "turn-latest".to_owned()],
                DurableReplayFilter::default(),
            )
            .unwrap();

        assert!(settled.contains("turn-older"));
        assert!(settled.contains("turn-latest"));
    }

    #[test]
    fn bounds_all_retained_pending_tool_request_data_in_aggregate() {
        let request_bytes = pending_tool_request_size([1, 2, 3, 4]).unwrap();
        assert_eq!(request_bytes, 10);
        assert_eq!(
            retain_pending_tool_request_bytes(MAX_PENDING_TOOL_REQUEST_BYTES - 10, request_bytes)
                .unwrap(),
            MAX_PENDING_TOOL_REQUEST_BYTES
        );
        assert!(retain_pending_tool_request_bytes(MAX_PENDING_TOOL_REQUEST_BYTES, 1).is_err());
        assert!(retain_pending_tool_request_bytes(usize::MAX, 1).is_err());
        assert!(pending_tool_request_size([usize::MAX, 1]).is_err());
    }

    #[test]
    fn bounds_all_retained_runtime_request_data_in_aggregate() {
        assert_eq!(
            retain_pending_runtime_request_bytes(MAX_PENDING_RUNTIME_REQUEST_BYTES - 10, 10,),
            Some(MAX_PENDING_RUNTIME_REQUEST_BYTES)
        );
        assert_eq!(
            retain_pending_runtime_request_bytes(MAX_PENDING_RUNTIME_REQUEST_BYTES, 1),
            None
        );
        assert_eq!(retain_pending_runtime_request_bytes(usize::MAX, 1), None);
    }

    #[test]
    fn bounds_messages_buffered_while_waiting_for_a_response() {
        assert_eq!(
            retain_buffered_message_bytes(MAX_BUFFERED_MESSAGE_BYTES - 10, 10),
            Some(MAX_BUFFERED_MESSAGE_BYTES)
        );
        assert_eq!(
            retain_buffered_message_bytes(MAX_BUFFERED_MESSAGE_BYTES, 1),
            None
        );
        assert_eq!(retain_buffered_message_bytes(usize::MAX, 1), None);
    }
}

#[cfg(test)]
mod notification_identity_tests {
    use super::*;
    #[test]
    fn bounds_lineage_without_eviction_or_misclassifying_capacity_as_integrity() {
        let mut ids = BTreeSet::new();
        for index in 0..MAX_DESCENDANT_THREAD_IDS {
            assert_eq!(
                remember_descendant_thread(&mut ids, &format!("child-{index}")),
                Ok(true)
            );
        }
        assert_eq!(remember_descendant_thread(&mut ids, "child-0"), Ok(false));
        assert_eq!(
            remember_descendant_thread(&mut ids, "overflow"),
            Err("provider_descendant_capacity_exhausted")
        );
        assert_eq!(ids.len(), MAX_DESCENDANT_THREAD_IDS);
        assert!(ids.contains("child-0"));
        assert!(!ids.contains("overflow"));
        assert_eq!(
            classify_notification_thread(
                "turn/completed",
                "root",
                &ids,
                &json!({"threadId":"child-0", "turnId":"child-turn"})
            )
            .unwrap(),
            NotificationThread::Descendant
        );
    }
    #[test]
    fn skills_changed_is_connection_information_without_execution_authority() {
        assert_eq!(
            classify_notification_thread("skills/changed", "root", &BTreeSet::new(), &json!({}))
                .unwrap(),
            NotificationThread::UnrelatedInformation
        );
        for params in [
            json!({"threadId": "other"}),
            json!({"itemId": "unbound"}),
            json!({"threadId": 7}),
        ] {
            assert!(classify_notification_thread(
                "skills/changed",
                "root",
                &BTreeSet::new(),
                &params
            )
            .is_err());
        }
    }

    #[test]
    fn account_notifications_are_connection_information_without_execution_authority() {
        for (method, params) in [
            (
                "account/updated",
                json!({"authMode":"chatgpt", "planType":"pro"}),
            ),
            (
                "account/login/completed",
                json!({"loginId":null, "success":true, "error":null}),
            ),
        ] {
            assert_eq!(
                classify_notification_thread(method, "root", &BTreeSet::new(), &params).unwrap(),
                NotificationThread::UnrelatedInformation
            );
            for invalid in [
                json!({"threadId":"other"}),
                json!({"turnId":"unbound"}),
                json!({"itemId":"unbound"}),
                json!({"nested":{"request":{"id":"unbound"}}}),
                json!({"threadId":7}),
                json!({"threadId":"root", "thread":{"id":"other"}}),
            ] {
                assert!(
                    classify_notification_thread(method, "root", &BTreeSet::new(), &invalid)
                        .is_err()
                );
            }
        }
    }

    #[test]
    fn child_mcp_startup_before_lineage_has_no_execution_authority() {
        let params =
            json!({"threadId": "not-yet-known-child", "name": "paperclip", "status": "starting"});
        assert_eq!(
            classify_notification_thread(
                "mcpServer/startupStatus/updated",
                "root",
                &BTreeSet::new(),
                &params
            )
            .unwrap(),
            NotificationThread::UnrelatedInformation
        );
        assert!(
            classify_notification_thread("turn/completed", "root", &BTreeSet::new(), &params)
                .is_err()
        );
        assert!(classify_notification_thread(
            "paperclip/runResult",
            "root",
            &BTreeSet::new(),
            &params
        )
        .is_err());
        assert!(classify_notification_thread(
            "mcpServer/startupStatus/updated",
            "root",
            &BTreeSet::new(),
            &json!({"threadId": "child", "thread": {"id": "different"}}),
        )
        .is_err());
    }

    #[test]
    fn rejects_missing_authority_and_malformed_turn_identities() {
        for method in [
            "item/started",
            "item/completed",
            "item/agentMessage/delta",
            "thread/goal/updated",
            "unknown/authority",
        ] {
            assert!(
                classify_notification_thread(method, "root", &BTreeSet::new(), &json!({})).is_err()
            );
        }
        for params in [
            json!({"status":"completed"}),
            json!({"threadId":"root","turnId":7}),
            json!({"threadId":"root","turnId":"a","turn":{"id":"b"}}),
        ] {
            assert!(classify_notification_thread(
                "turn/completed",
                "root",
                &BTreeSet::new(),
                &params
            )
            .is_err());
        }
        assert_eq!(
            classify_notification_thread(
                "configWarning",
                "root",
                &BTreeSet::new(),
                &json!({"message":"warning"})
            )
            .unwrap(),
            NotificationThread::Root
        );
    }
    #[test]
    fn spawn_receipts_require_completed_root_authority_and_preserve_capacity() {
        let receipt = json!({"threadId":"root", "turnId":"turn", "item":{
            "type":"collabAgentToolCall", "tool":"spawnAgent", "status":"completed",
            "senderThreadId":"root", "receiverThreadIds":["helper"]}});
        let mut ids = BTreeSet::new();
        remember_spawned_descendants(&mut ids, "root", "item/completed", &receipt).unwrap();
        assert!(ids.contains("helper"));
        assert_eq!(
            classify_notification_thread(
                "turn/started",
                "root",
                &ids,
                &json!({"threadId":"helper", "turn":{"id":"child-turn"}})
            )
            .unwrap(),
            NotificationThread::Descendant
        );
        for (field, value) in [
            ("senderThreadId", "foreign"),
            ("receiverThreadIds", "malformed"),
        ] {
            let mut bad = receipt.clone();
            bad["item"][field] = json!(value);
            let mut empty = BTreeSet::new();
            assert!(
                remember_spawned_descendants(&mut empty, "root", "item/completed", &bad).is_err()
            );
            assert!(empty.is_empty());
        }
        for (field, value) in [
            ("tool", "sendInput"),
            ("status", "failed"),
            ("status", "inProgress"),
        ] {
            let mut non_spawn = receipt.clone();
            non_spawn["item"][field] = json!(value);
            let mut empty = BTreeSet::new();
            remember_spawned_descendants(&mut empty, "root", "item/completed", &non_spawn).unwrap();
            assert!(empty.is_empty());
        }
        let mut full: BTreeSet<String> = (0..MAX_DESCENDANT_THREAD_IDS)
            .map(|n| format!("child-{n}"))
            .collect();
        assert_eq!(
            remember_spawned_descendants(&mut full, "root", "item/completed", &receipt),
            Err("provider_descendant_capacity_exhausted")
        );
        assert_eq!(full.len(), MAX_DESCENDANT_THREAD_IDS);
    }

    #[test]
    fn sub_agent_activity_registers_descendant_thread_on_start_and_complete() {
        let started = json!({
            "threadId": "root",
            "turnId": "turn-1",
            "item": {
                "type": "subAgentActivity",
                "model": "gpt-5.6-sol",
                "reasoningEffort": "high",
                "id": "call_alpha",
                "kind": "started",
                "agentThreadId": "child-alpha",
                "agentPath": "/root/read_alpha"
            }
        });
        let mut ids = BTreeSet::new();
        remember_spawned_descendants(&mut ids, "root", "item/started", &started).unwrap();
        assert!(ids.contains("child-alpha"));
        assert_eq!(
            classify_notification_thread(
                "turn/started",
                "root",
                &ids,
                &json!({"threadId": "child-alpha", "turn": {"id": "child-turn"}})
            )
            .unwrap(),
            NotificationThread::Descendant
        );

        let completed = json!({
            "threadId": "root",
            "turnId": "turn-1",
            "item": {
                "type": "subAgentActivity",
                "model": null,
                "reasoningEffort": null,
                "id": "subagent-completed-1",
                "kind": "completed",
                "agentThreadId": "child-beta",
                "agentPath": "/root/read_beta"
            }
        });
        remember_spawned_descendants(&mut ids, "root", "item/completed", &completed).unwrap();
        assert!(ids.contains("child-beta"));

        // Display-only delegations (e.g., OpenCode proxy) stay out of descendant thread
        // tracking so finished sessions remain eligible for host parking.
        let display_only = json!({
            "threadId": "root",
            "turnId": "turn-1",
            "item": {
                "type": "subAgentActivity",
                "id": "prt_task_1",
                "kind": "running",
                "agentThreadId": "prt_task_1",
                "displayOnly": true
            }
        });
        remember_spawned_descendants(&mut ids, "root", "item/updated", &display_only).unwrap();
        assert!(!ids.contains("prt_task_1"));

        // Foreign root or invalid agentThreadId fails closed
        let mut bad_root = started.clone();
        bad_root["threadId"] = json!("foreign");
        assert!(remember_spawned_descendants(
            &mut BTreeSet::new(),
            "root",
            "item/started",
            &bad_root
        )
        .is_err());

        for bad_id in [json!(""), json!("root"), json!(42), json!(null)] {
            let mut bad = started.clone();
            bad["item"]["agentThreadId"] = bad_id;
            assert!(remember_spawned_descendants(
                &mut BTreeSet::new(),
                "root",
                "item/started",
                &bad
            )
            .is_err());
        }

        let mut full: BTreeSet<String> = (0..MAX_DESCENDANT_THREAD_IDS)
            .map(|n| format!("child-{n}"))
            .collect();
        assert_eq!(
            remember_spawned_descendants(&mut full, "root", "item/started", &started),
            Err("provider_descendant_capacity_exhausted")
        );
    }

    #[test]
    fn recognizes_explicit_parent_thread_lineage_without_granting_root_authority() {
        let children = BTreeSet::from(["child".to_owned()]);
        for parent in ["root", "child"] {
            assert_eq!(
                classify_notification_thread(
                    "thread/started",
                    "root",
                    &children,
                    &json!({"thread":{"id":"helper", "parentThreadId":parent}})
                )
                .unwrap(),
                NotificationThread::Descendant
            );
        }
        assert_eq!(
            classify_notification_thread(
                "thread/started",
                "root",
                &children,
                &json!({"thread":{"id":"stranger", "parentThreadId":"foreign"}})
            )
            .unwrap(),
            NotificationThread::UnrelatedInformation
        );
        assert!(classify_notification_thread(
            "turn/started",
            "root",
            &children,
            &json!({"threadId":"stranger", "parentThreadId":"root", "turn":{"id":"foreign-turn"}})
        )
        .is_err());
        assert!(classify_notification_thread("thread/started", "root", &children,
            &json!({"thread":{"id":"helper", "parentThreadId":"root", "source":{"subAgent":{"thread_spawn":{"parent_thread_id":"foreign"}}}}})).is_err());
    }

    #[test]
    fn classifies_provider_lineage_before_root_authority() {
        let children = BTreeSet::from(["child".to_owned()]);
        assert_eq!(
            classify_notification_thread(
                "thread/status/changed",
                "root",
                &children,
                &json!({"threadId":"unrelated"})
            )
            .unwrap(),
            NotificationThread::UnrelatedInformation
        );
        assert_eq!(
            classify_notification_thread(
                "turn/completed",
                "root",
                &children,
                &json!({"threadId":"child", "turnId":"child-turn"})
            )
            .unwrap(),
            NotificationThread::Descendant
        );
        assert_eq!(classify_notification_thread("thread/started", "root", &children, &json!({"thread":{"id":"grandchild","source":{"subAgent":{"thread_spawn":{"parent_thread_id":"child"}}}}})).unwrap(), NotificationThread::Descendant);
        for (method, params) in [
            ("paperclip/runResult", json!({"threadId":"child"})),
            ("turn/completed", json!({"threadId":"unrelated"})),
            ("item/started", json!({"threadId":42})),
            (
                "item/started",
                json!({"threadId":"root", "thread":{"id":"other"}}),
            ),
        ] {
            assert!(classify_notification_thread(method, "root", &children, &params).is_err());
        }
    }
}
