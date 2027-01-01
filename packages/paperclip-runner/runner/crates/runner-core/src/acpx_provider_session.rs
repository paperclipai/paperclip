use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::acpx_provider_state::{
    is_reserved_terminal_operation, AcpxProviderState, AcpxProviderStateEvent, PRP_BLOCK_TOOL_NAME,
    PRP_COMPLETION_TOOL_NAME,
};
use crate::acpx_sidecar_transport::{
    AcpxSidecarTransport, AcpxSidecarTransportConfig, ObservationOutcome,
    ACPX_SIDECAR_MAX_FRAME_BYTES,
};
use crate::acpx_tool_failure_feedback::{semantic_failure_feedback, GENERIC_SEMANTIC_FAILURE};
use crate::generated_acpx_sidecar_contract::{
    GeneratedAcpxSidecarCommand, GeneratedAcpxSidecarEventType,
    GENERATED_ACPX_QUEUED_FOLLOW_UP_AGENTS, GENERATED_ACPX_SIDECAR_PROTOCOL_VERSION,
    GENERATED_ACPX_STEERING_AGENTS,
};
use crate::local_runner::LocalRunnerError;
use crate::provider_bridge::{
    authorized_tool_catalog_digest, AuthorizedTool, AuthorizedToolSet, ProviderToolBridge,
    ToolResult, TOOL_SET_SCHEMA,
};
use crate::question_response::validate_question_response;
use crate::stable_identity::{is_stable_id, DURABLE_STABLE_ID_CHARS, SHORT_STABLE_ID_CHARS};

#[path = "acpx_provider_generation.rs"]
mod generation;
#[path = "acpx_provider_turn.rs"]
mod provider_turn;

const MAX_ID_CHARS: usize = 240;
const MAX_MODEL_CHARS: usize = 240;
pub(crate) const MAX_SYSTEM_INSTRUCTIONS_BYTES: usize = 1024 * 1024;
const MAX_JSON_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
// A healthy sidecar confirms cancellation within about a second. The runner
// serves controller commands one at a time, so this bound must stay well below
// the controller's 15 s governed-wait drain and 10 s close grace.
const ACPX_TURN_CANCEL_ACK_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum AcpxPermissionMode {
    ApproveAll,
    ApprovePaperclip,
    ApproveReads,
    DenyAll,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CursorMode {
    Agent,
    Plan,
    Ask,
}

/// Exact native Pi modes. No aliases, clamping, or implicit Rust default.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PiThinkingLevel {
    Off,
    Low,
    High,
    Max,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcpxProviderSessionIdentity {
    pub kind: String,
    pub normalized_session_id: String,
    pub acpx_record_id: String,
    pub backend_session_id: String,
    pub agent_session_id: String,
    pub profile_digest: String,
    pub workspace_digest: String,
    pub requested_model: String,
    pub effective_model: String,
    #[serde(default)]
    pub permission_mode: Option<AcpxPermissionMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pi_thinking_level: Option<PiThinkingLevel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claude_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grok_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grok_disable_web_search: Option<bool>,
    pub provider_lifetime_fence_candidates: [u16; 3],
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcpxProviderRuntimePolicy {
    pub read_only: bool,
}

#[derive(Clone, Debug)]
pub struct AcpxProviderSessionConfig {
    pub candidate_admission: Option<crate::acpx_candidate_admission::AcpxCandidateAdmission>,
    pub transport: AcpxSidecarTransportConfig,
    pub agent: String,
    pub model: String,
    pub run_id: String,
    pub catalog_revision: u64,
    pub runtime_directory: PathBuf,
    pub harness_state_directory: Option<PathBuf>,
    pub normalized_session_id: String,
    pub working_directory: PathBuf,
    pub permission_mode: AcpxPermissionMode,
    pub mode: Option<String>,
    pub pi_thinking_level: Option<PiThinkingLevel>,
    pub claude_effort: Option<String>,
    pub grok_effort: Option<String>,
    pub grok_disable_web_search: Option<bool>,
    pub permission_mode_pinned: bool,
    pub provider_policy: Option<AcpxProviderRuntimePolicy>,
    pub system_instructions: String,
    pub runtime_context: Value,
    pub tool_set: AuthorizedToolSet,
    pub expected_identity: Option<AcpxProviderSessionIdentity>,
}

impl AcpxProviderSessionConfig {
    pub fn validate(&self) -> Result<(), LocalRunnerError> {
        self.transport.validate()?;
        let profile =
            crate::acpx_candidate_admission::release_profile(&self.agent).ok_or_else(|| {
                LocalRunnerError::invalid("ACPX agent must name a known immutable profile")
            })?;
        if let Some(admission) = &self.candidate_admission {
            admission.validate_binding(
                &self.agent,
                &self.model,
                &self.run_id,
                &self.normalized_session_id,
            )?;
        } else if profile.qualification_pending {
            return Err(LocalRunnerError::invalid(
                "ACPX provider qualification is pending; this build cannot launch the provider",
            ));
        }
        validate_text(&self.model, MAX_MODEL_CHARS, "ACPX model")?;
        if self.claude_effort.as_ref().is_some_and(|effort| {
            self.agent != "claude"
                || !matches!(effort.as_str(), "low" | "medium" | "high" | "xhigh" | "max")
        }) {
            return Err(LocalRunnerError::invalid(
                "Claude effort must be a supported Claude-only value",
            ));
        }
        if self.grok_disable_web_search.is_some() && self.agent != "grok" {
            return Err(LocalRunnerError::invalid(
                "Grok search policy requires Grok",
            ));
        }
        if self.grok_effort.as_ref().is_some_and(|effort| {
            self.agent != "grok"
                || !matches!(
                    effort.as_str(),
                    "minimal" | "low" | "medium" | "high" | "xhigh"
                )
        }) {
            return Err(LocalRunnerError::invalid(
                "Grok effort must be a supported Grok-only value",
            ));
        }
        if (self.agent == "pi") != self.pi_thinking_level.is_some() {
            return Err(LocalRunnerError::invalid(
                "ACPX Pi thinking level must be explicit for Pi and absent for other agents",
            ));
        }
        if let Some(mode) = self.mode.as_deref() {
            validate_text(mode, MAX_ID_CHARS, "ACPX provider mode")?;
        }
        if profile.requires_provider_policy && self.provider_policy.is_none() {
            return Err(LocalRunnerError::invalid(
                "ACPX candidate requires explicit provider read-only policy",
            ));
        }
        validate_stable_id(&self.run_id, SHORT_STABLE_ID_CHARS, "ACPX run id")?;
        validate_stable_id(
            &self.normalized_session_id,
            SHORT_STABLE_ID_CHARS,
            "ACPX normalized session id",
        )?;
        if self.catalog_revision == 0 || self.catalog_revision > MAX_JSON_SAFE_INTEGER {
            return Err(LocalRunnerError::invalid(
                "ACPX catalog revision must be a positive JSON-safe integer",
            ));
        }
        for (path, label) in [
            (&self.runtime_directory, "runtime directory"),
            (&self.working_directory, "working directory"),
        ]
        .into_iter()
        .chain(
            self.harness_state_directory
                .iter()
                .map(|path| (path, "harness state directory")),
        ) {
            if !path.is_absolute() {
                return Err(LocalRunnerError::invalid(format!(
                    "ACPX {label} must be an existing absolute directory"
                )));
            }
            if path.to_str().is_none() {
                return Err(LocalRunnerError::invalid(format!(
                    "ACPX {label} must be valid UTF-8"
                )));
            }
            if !path.is_dir() {
                return Err(LocalRunnerError::invalid(format!(
                    "ACPX {label} must be an existing absolute directory"
                )));
            }
        }
        if !self.permission_mode_pinned {
            return Err(LocalRunnerError::invalid(
                "ACPX permission mode must be pinned by the runner policy",
            ));
        }
        if self.system_instructions.len() > MAX_SYSTEM_INSTRUCTIONS_BYTES
            || self.system_instructions.contains('\0')
        {
            return Err(LocalRunnerError::invalid(
                "ACPX system instructions exceed their bounded contract",
            ));
        }
        if self
            .tool_set
            .operations
            .iter()
            .any(|tool| is_reserved_terminal_operation(&tool.operation_id))
        {
            return Err(LocalRunnerError::invalid(
                "ACPX run catalog cannot replace reserved terminal tools",
            ));
        }
        let mut bridge = ProviderToolBridge::default();
        bridge.prepare(self.tool_set.clone()).map_err(|error| {
            LocalRunnerError::invalid(format!("ACPX authorized tools are invalid: {error}"))
        })?;
        reserved_terminal_tool_bridge()?;
        if let Some(expected_identity) = self.expected_identity.as_ref() {
            expected_identity.validate()?;
            if expected_identity.normalized_session_id != self.normalized_session_id
                || expected_identity.requested_model != self.model
                || expected_identity.effective_model != self.model
                || expected_identity.permission_mode != Some(self.permission_mode)
                || expected_identity.mode != self.mode
                || expected_identity.pi_thinking_level != self.pi_thinking_level
                || expected_identity.claude_effort != self.claude_effort
                || expected_identity.grok_effort != self.grok_effort
                || expected_identity.grok_disable_web_search != self.grok_disable_web_search
            {
                return Err(LocalRunnerError::invalid(
                    "ACPX expected identity conflicts with the requested session",
                ));
            }
        }
        validate_session_open_frame_budget(&AcpxSessionOpenFrameParams {
            runtime_directory: &self.runtime_directory,
            harness_state_directory: self.harness_state_directory.as_deref(),
            normalized_session_id: &self.normalized_session_id,
            working_directory: &self.working_directory,
            agent: &self.agent,
            model: &self.model,
            permission_mode: self.permission_mode,
            permission_mode_pinned: self.permission_mode_pinned,
            provider_policy: self.provider_policy.as_ref(),
            system_instructions: &self.system_instructions,
            runtime_context: &self.runtime_context,
            tool_set: &self.tool_set,
            expected_identity: self.expected_identity.as_ref(),
            candidate_admission: self.candidate_admission.as_ref(),
            claude_effort: self.claude_effort.as_deref(),
            grok_effort: self.grok_effort.as_deref(),
            grok_disable_web_search: self.grok_disable_web_search,
            pi_thinking_level: self.pi_thinking_level,
            mode: self.mode.as_deref(),
        })?;
        Ok(())
    }
}

impl AcpxProviderSessionIdentity {
    pub fn validate(&self) -> Result<(), LocalRunnerError> {
        if self.kind != "acpx" {
            return Err(LocalRunnerError::invalid(
                "ACPX session identity kind is invalid",
            ));
        }
        if let Some(mode) = self.mode.as_deref() {
            validate_text(mode, MAX_ID_CHARS, "ACPX provider mode")?;
        }
        if self.claude_effort.as_ref().is_some_and(|effort| {
            !matches!(effort.as_str(), "low" | "medium" | "high" | "xhigh" | "max")
        }) {
            return Err(LocalRunnerError::invalid(
                "ACPX identity contains invalid Claude effort",
            ));
        }
        if self.grok_effort.as_ref().is_some_and(|effort| {
            !matches!(
                effort.as_str(),
                "minimal" | "low" | "medium" | "high" | "xhigh"
            )
        }) {
            return Err(LocalRunnerError::invalid(
                "ACPX identity contains invalid Grok effort",
            ));
        }
        for (value, label) in [
            (&self.normalized_session_id, "normalized session"),
            (&self.acpx_record_id, "record"),
            (&self.backend_session_id, "backend session"),
            (&self.agent_session_id, "agent session"),
            (&self.requested_model, "requested model"),
            (&self.effective_model, "effective model"),
        ] {
            validate_text(value, MAX_ID_CHARS, &format!("ACPX {label} identity"))?;
        }
        for (value, label) in [
            (&self.profile_digest, "profile"),
            (&self.workspace_digest, "workspace"),
        ] {
            if !is_sha256_digest(value) {
                return Err(LocalRunnerError::invalid(format!(
                    "ACPX {label} digest is invalid"
                )));
            }
        }
        if self
            .provider_lifetime_fence_candidates
            .iter()
            .any(|port| *port < 49_152)
            || self.provider_lifetime_fence_candidates[0]
                == self.provider_lifetime_fence_candidates[1]
            || self.provider_lifetime_fence_candidates[0]
                == self.provider_lifetime_fence_candidates[2]
            || self.provider_lifetime_fence_candidates[1]
                == self.provider_lifetime_fence_candidates[2]
        {
            return Err(LocalRunnerError::invalid(
                "ACPX provider lifetime fence candidates are invalid",
            ));
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcpxTurnControlCapabilities {
    pub steering: bool,
    pub queued_follow_up: bool,
}

fn verified_turn_controls(
    value: Option<&Value>,
    agent: &str,
) -> Result<AcpxTurnControlCapabilities, LocalRunnerError> {
    let Some(value) = value else {
        return Ok(AcpxTurnControlCapabilities::default());
    };
    let controls: AcpxTurnControlCapabilities = serde_json::from_value(value.clone())
        .map_err(|_| LocalRunnerError::invalid("ACPX negotiated turn controls are malformed"))?;
    Ok(AcpxTurnControlCapabilities {
        steering: controls.steering && GENERATED_ACPX_STEERING_AGENTS.contains(&agent),
        queued_follow_up: controls.queued_follow_up
            && GENERATED_ACPX_QUEUED_FOLLOW_UP_AGENTS.contains(&agent),
    })
}

pub struct AcpxProviderSession {
    transport: AcpxSidecarTransport,
    config: AcpxProviderSessionConfig,
    state: AcpxProviderState,
    tool_bridge: ProviderToolBridge,
    reserved_tool_bridge: ProviderToolBridge,
    identity: AcpxProviderSessionIdentity,
    turn_controls: AcpxTurnControlCapabilities,
    initial_goal: Option<Value>,
    catalog_revision: u64,
    working_directory: PathBuf,
    closed: bool,
    failure: Option<LocalRunnerError>,
    transport_terminated: bool,
    rejected_start_resumable: bool,
    runtime_retired: bool,
    cancelled_turn_id: Option<String>,
    completed_turn_observed: bool,
    quiet_turn_observed: bool,
    continues_in_process: bool,
    turn_start_replaced_provider: bool,
    provider_turn_offer: Option<String>,
    run_result_reported: Option<String>,
    generation_has_run_turn: bool,
    restarted_after_turn_from: Option<u32>,
    prepared_generation: Option<String>,
    /// Provider tool rejections held while the backend holds the outputs read
    /// before them in memory: `(call_id, turn_id, message)`.
    held_tool_rejections: Option<Vec<(String, String, String)>>,
}

pub(crate) fn goal_is_dormant(projection: &Value) -> bool {
    projection["schema"] == "paperclip.session_goal.snapshot.v1"
        && projection["workingNow"].as_bool() == Some(false)
        && projection
            .pointer("/goal/workingNow")
            .is_none_or(|working| working.as_bool() == Some(false))
        && (projection.get("goal") == Some(&Value::Null)
            || matches!(
                projection.pointer("/goal/status").and_then(Value::as_str),
                Some(
                    "paused"
                        | "blocked"
                        | "limited"
                        | "usage_limited"
                        | "budget_limited"
                        | "complete"
                )
            ))
}

pub(crate) enum LiveRequestSnapshot {
    Requests(std::collections::BTreeMap<String, String>),
    TurnChanged,
    TimedOut(LocalRunnerError),
}

impl AcpxProviderSession {
    pub fn start(config: &AcpxProviderSessionConfig) -> Result<Self, LocalRunnerError> {
        config.validate()?;
        let transport = AcpxSidecarTransport::start_for_agent(&config.transport, &config.agent)?;
        Self::start_with_transport(config, transport)
    }

    pub fn start_with_transport(
        config: &AcpxProviderSessionConfig,
        mut transport: AcpxSidecarTransport,
    ) -> Result<Self, LocalRunnerError> {
        if let Err(error) = config.validate() {
            let cleanup = transport.shutdown();
            return Err(with_cleanup_error(error, cleanup));
        }
        let mut tool_bridge = ProviderToolBridge::default();
        if let Err(error) = tool_bridge.prepare(config.tool_set.clone()) {
            let cleanup = transport.shutdown();
            return Err(with_cleanup_error(
                LocalRunnerError::invalid(format!("ACPX authorized tools are invalid: {error}")),
                cleanup,
            ));
        }
        let reserved_tool_bridge = match reserved_terminal_tool_bridge() {
            Ok(bridge) => bridge,
            Err(error) => {
                let cleanup = transport.shutdown();
                return Err(with_cleanup_error(error, cleanup));
            }
        };
        let bootstrap = bootstrap(&mut transport, config);
        let (identity, state, turn_controls, initial_goal) = match bootstrap {
            Ok(value) => value,
            Err(error) => {
                let cleanup = transport.shutdown();
                return Err(with_cleanup_error(error, cleanup));
            }
        };
        Ok(Self {
            transport,
            config: config.clone(),
            state,
            tool_bridge,
            reserved_tool_bridge,
            identity,
            turn_controls,
            initial_goal,
            catalog_revision: config.catalog_revision,
            working_directory: config.working_directory.clone(),
            closed: false,
            failure: None,
            transport_terminated: false,
            rejected_start_resumable: false,
            runtime_retired: false,
            cancelled_turn_id: None,
            completed_turn_observed: false,
            quiet_turn_observed: false,
            continues_in_process: false,
            turn_start_replaced_provider: false,
            provider_turn_offer: None,
            run_result_reported: None,
            generation_has_run_turn: false,
            restarted_after_turn_from: None,
            held_tool_rejections: None,
            prepared_generation: None,
        })
    }

    pub fn runtime_retired(&self) -> bool {
        self.runtime_retired
    }

    pub(crate) fn can_continue(&mut self) -> bool {
        !self.closed
            && self.failure.is_none()
            && !self.transport_terminated
            && !self.runtime_retired
            && self.transport.is_usable()
    }

    pub fn process_id(&self) -> u32 {
        self.transport.process_id()
    }

    pub fn identity(&self) -> &AcpxProviderSessionIdentity {
        &self.identity
    }

    pub(crate) fn rejected_start_checkpoint(&self) -> Option<&AcpxProviderSessionIdentity> {
        self.rejected_start_resumable.then_some(&self.identity)
    }

    pub fn turn_control_capabilities(&self) -> AcpxTurnControlCapabilities {
        self.turn_controls
    }

    pub fn take_initial_goal(&mut self) -> Option<Value> {
        self.initial_goal.take()
    }

    pub fn state(&self) -> &AcpxProviderState {
        &self.state
    }

    pub(crate) fn verify_dormant_session(&mut self) -> Result<(), LocalRunnerError> {
        if self.state.active_turn_id().is_some() || self.state.has_pending_requests() {
            return Err(LocalRunnerError::invalid(
                "saved dormant ACPX resumed pending work",
            ));
        }
        let goal = self.goal_control(GeneratedAcpxSidecarCommand::SessionGoalGet, json!({}))?;
        let prior_events = self.transport.buffered_events().len();
        if !goal_is_dormant(&goal) {
            return Err(LocalRunnerError::invalid(
                "saved dormant ACPX resumed an active or unknown goal",
            ));
        }
        let snapshot = self
            .transport
            .request(GeneratedAcpxSidecarCommand::SessionSnapshot, json!({}))?;
        self.validate_dormant_snapshot(&snapshot)?;
        // The status barrier can queue a newer goal while the snapshot is in flight.
        // Inspect without consuming facts that ordinary polling still owns.
        let mut checked_state = self.state.clone();
        for event in self.transport.buffered_events().skip(prior_events) {
            if event.event_type != GeneratedAcpxSidecarEventType::RuntimeGoal {
                continue;
            }
            checked_state.accept_event(event)?;
            if !goal_is_dormant(&event.payload) {
                return Err(LocalRunnerError::invalid(
                    "saved dormant ACPX received an active or unknown goal during its snapshot",
                ));
            }
        }
        Ok(())
    }

    fn validate_dormant_snapshot(&self, snapshot: &Value) -> Result<(), LocalRunnerError> {
        let identity: AcpxProviderSessionIdentity =
            serde_json::from_value(snapshot["identity"].clone()).map_err(|_| {
                LocalRunnerError::invalid("saved dormant ACPX snapshot identity is invalid")
            })?;
        if identity != self.identity
            || snapshot["runId"].as_str() != Some(self.config.run_id.as_str())
            || snapshot.get("turnId") != Some(&Value::Null)
            || snapshot["pendingToolCount"].as_u64() != Some(0)
            || snapshot["pendingInputCount"].as_u64() != Some(0)
            || !snapshot["pendingRuntimeRequests"]
                .as_array()
                .is_some_and(Vec::is_empty)
        {
            return Err(LocalRunnerError::invalid(
                "saved dormant ACPX snapshot has unexpected work or identity",
            ));
        }
        Ok(())
    }

    pub(crate) fn observed_event_sequence(&self) -> u64 {
        self.transport.observed_event_sequence()
    }

    pub(crate) fn settle_park_observation(&mut self) -> Result<(), LocalRunnerError> {
        self.transport.settle_observation()
    }

    pub(crate) fn host_park_ready(&mut self, deadline: Instant) -> Result<bool, LocalRunnerError> {
        if self.closed
            || self.failure.is_some()
            || self.transport_terminated
            || self.runtime_retired
            || !(self.completed_turn_observed || self.prepared_generation.is_some())
            || self.state.active_turn_id().is_some()
            || self.state.has_pending_requests()
            || !self.park_tail_is_quiet()
        {
            return Ok(false);
        }
        let Some(goal) = self
            .transport
            .observe(GeneratedAcpxSidecarCommand::SessionGoalGet, deadline)?
        else {
            return Ok(false);
        };
        if !goal_is_dormant(&goal) {
            return Ok(false);
        }
        let Some(snapshot) = self
            .transport
            .observe(GeneratedAcpxSidecarCommand::SessionSnapshot, deadline)?
        else {
            return Ok(false);
        };
        // Polling still owns every frame observed during these reads.
        Ok(self.validate_dormant_snapshot(&snapshot).is_ok() && self.park_tail_is_quiet())
    }

    /// Read the same live sidecar before exposing its in-memory pending ledger.
    /// A durable file alone cannot authorize a request after process loss.
    pub fn verify_live_request_snapshot(
        &mut self,
    ) -> Result<std::collections::BTreeMap<String, String>, LocalRunnerError> {
        match self.read_live_request_snapshot(None)? {
            LiveRequestSnapshot::Requests(requests) => Ok(requests),
            LiveRequestSnapshot::TurnChanged => Err(LocalRunnerError::invalid(
                "ACPX request snapshot changed session or turn",
            )),
            LiveRequestSnapshot::TimedOut(error) => Err(error),
        }
    }

    pub(crate) fn read_live_request_snapshot(
        &mut self,
        deadline: Option<Instant>,
    ) -> Result<LiveRequestSnapshot, LocalRunnerError> {
        self.ensure_open()?;
        if self.runtime_retired || self.transport_terminated {
            return Err(LocalRunnerError::invalid(
                "ACPX request snapshot requires a live provider",
            ));
        }
        let snapshot = match deadline {
            Some(deadline) => match self
                .transport
                .observe_within(GeneratedAcpxSidecarCommand::SessionSnapshot, deadline)?
            {
                ObservationOutcome::Success(snapshot) => snapshot,
                ObservationOutcome::Rejected(error) => return Err(error),
                ObservationOutcome::TimedOut(error) => {
                    return Ok(LiveRequestSnapshot::TimedOut(error))
                }
            },
            None => self
                .transport
                .request(GeneratedAcpxSidecarCommand::SessionSnapshot, json!({}))?,
        };
        let identity: AcpxProviderSessionIdentity =
            serde_json::from_value(snapshot["identity"].clone()).map_err(|_| {
                LocalRunnerError::invalid("ACPX request snapshot identity is invalid")
            })?;
        if identity != self.identity
            || snapshot["runId"].as_str() != Some(self.config.run_id.as_str())
        {
            return Err(LocalRunnerError::invalid(
                "ACPX request snapshot changed session or turn",
            ));
        }
        if snapshot["turnId"].as_str() != self.state.active_turn_id() {
            return Ok(LiveRequestSnapshot::TurnChanged);
        }
        live_snapshot_requests(&snapshot, self.state.active_turn_id())
            .map(LiveRequestSnapshot::Requests)
    }

    pub fn catalog_revision(&self) -> u64 {
        self.catalog_revision
    }

    pub(crate) fn bound_requests_by(&mut self, deadline: Option<Instant>) -> Option<Instant> {
        self.transport.bound_requests_by(deadline)
    }

    /// Session controls are independent of a prompt's receipt epoch.
    pub fn goal_control(
        &mut self,
        command: GeneratedAcpxSidecarCommand,
        payload: Value,
    ) -> Result<Value, LocalRunnerError> {
        self.initial_goal = None;
        self.ensure_open()?;
        if !matches!(
            command,
            GeneratedAcpxSidecarCommand::SessionGoalGet
                | GeneratedAcpxSidecarCommand::SessionGoalSet
                | GeneratedAcpxSidecarCommand::SessionGoalClear
        ) {
            return Err(LocalRunnerError::invalid("not an ACPX goal control"));
        }
        if command == GeneratedAcpxSidecarCommand::SessionGoalGet {
            if let Some(deadline) = self.transport.request_deadline() {
                return match self.transport.observe_within(command, deadline)? {
                    ObservationOutcome::Success(value) => Ok(value),
                    ObservationOutcome::Rejected(error) | ObservationOutcome::TimedOut(error) => {
                        Err(error)
                    }
                };
            }
        }
        self.transport.request(command, payload)
    }

    pub(crate) fn buffered_event_count(&self) -> usize {
        self.transport.buffered_events().len()
    }

    pub fn start_turn(
        &mut self,
        turn_id: &str,
        message: &str,
        working_directory: &Path,
    ) -> Result<Value, LocalRunnerError> {
        self.start_turn_timed(turn_id, message, working_directory, false)
    }

    pub fn start_turn_timed(
        &mut self,
        turn_id: &str,
        message: &str,
        working_directory: &Path,
        performance: bool,
    ) -> Result<Value, LocalRunnerError> {
        self.initial_goal = None;
        self.rejected_start_resumable = false;
        self.ensure_open()?;
        if self.runtime_retired {
            return Err(LocalRunnerError::invalid(
                "ACPX provider runtime was retired by cancellation",
            ));
        }
        validate_stable_id(turn_id, DURABLE_STABLE_ID_CHARS, "ACPX turn id")?;
        validate_turn_message(message)?;
        if working_directory != self.working_directory {
            return Err(LocalRunnerError::invalid(
                "ACPX turn working directory differs from its immutable session workspace",
            ));
        }
        if self.state.active_turn_id().is_some() {
            return Err(LocalRunnerError::invalid(
                "ACPX provider session already has an active turn",
            ));
        }
        if self.state.has_pending_tools() {
            return Err(LocalRunnerError::invalid(
                "ACPX provider session still has unsettled semantic tools",
            ));
        }
        if let Some(admission) = &self.config.candidate_admission {
            admission.validate_binding(
                &self.config.agent,
                &self.config.model,
                &self.config.run_id,
                &self.config.normalized_session_id,
            )?;
        }
        let rotate_turn_identity_ledger = self.state.settled_turn_identity_capacity_reached();
        let identity_validation = if rotate_turn_identity_ledger {
            self.state
                .validate_new_turn_identity_for_provider_restart(turn_id)
        } else {
            self.state.validate_new_turn_identity(turn_id)
        };
        if let Err(error) = identity_validation {
            // Reusing a settled identity would let a delayed event from the
            // old turn alias the new receipt epoch. A full sidecar restart is
            // required before an exhausted ledger can rotate, while an exact
            // identity reuse remains forbidden within the current ledger.
            return Err(self.fail_closed(error));
        }
        // The MCP endpoint is session-lifetime and cannot authenticate which
        // provider turn originated a late HTTP callback. Reap the old sidecar
        // and provider before releasing its call-ID tombstones, then resume
        // the same verified persistent session in a fresh process generation.
        // A quiet Claude generation that the turn-end path kept continues in
        // place instead: its tool calls are bound to their announcing turn and
        // its tombstones are retained below.
        let continue_in_process = self.continues_in_process
            && !rotate_turn_identity_ledger
            && !self.tool_bridge.replay_history_blocks_admission()
            && !self.reserved_tool_bridge.replay_history_blocks_admission()
            && self.background_work_is_quiet();
        self.continues_in_process = false;
        self.quiet_turn_observed = false;
        self.provider_turn_offer = None;
        let restart_now = self.generation_has_run_turn && !continue_in_process;
        if restart_now {
            if let Err(error) = self.restart_idle_provider(None) {
                return Err(self.fail_closed(error));
            }
        }
        let provider_restarted = restart_now || self.restarted_after_turn_from.is_some();
        self.turn_start_replaced_provider = provider_restarted;
        if rotate_turn_identity_ledger {
            if let Err(error) = self
                .state
                .rotate_settled_turn_identities_after_provider_restart()
            {
                return Err(self.fail_closed(error));
            }
        }
        // Prepare cloned receipt epochs before asking the replacement sidecar
        // to start work, then publish them only after both the provider and
        // reducer accept the new turn.
        let mut next_tool_bridge = self.tool_bridge.clone();
        let dynamic_preparation = if provider_restarted {
            next_tool_bridge.prepare_turn_after_provider_restart()
        } else {
            next_tool_bridge.prepare_turn()
        };
        if let Err(error) = dynamic_preparation {
            return Err(self.fail_closed(LocalRunnerError::invalid(format!(
                "ACPX dynamic tool receipt rotation failed: {error}"
            ))));
        }
        let mut next_reserved_tool_bridge = self.reserved_tool_bridge.clone();
        let reserved_preparation = if provider_restarted {
            next_reserved_tool_bridge.prepare_turn_after_provider_restart()
        } else {
            next_reserved_tool_bridge.prepare_turn()
        };
        if let Err(error) = reserved_preparation {
            return Err(self.fail_closed(LocalRunnerError::invalid(format!(
                "ACPX reserved tool receipt rotation failed: {error}"
            ))));
        }
        self.generation_has_run_turn = true;
        self.restarted_after_turn_from = None;
        self.prepared_generation = None;
        let response = match self.transport.request_turn_start(
            json!({"turnId":turn_id,"message":message,"performance":performance}),
        ) {
            Ok(response) => response,
            Err(failure) => {
                let resumable = failure.resume_required
                    && self.state.active_turn_id().is_none()
                    && !self.state.has_pending_requests()
                    && self.transport.buffered_events().len() == 0;
                let error = self.fail_closed(failure.error);
                self.rejected_start_resumable = resumable && self.transport_terminated;
                return Err(error);
            }
        };
        if response.get("turnId").and_then(Value::as_str) != Some(turn_id) {
            return Err(self.fail_closed(LocalRunnerError::invalid(
                "ACPX sidecar did not confirm the requested turn",
            )));
        }
        self.turn_controls =
            match verified_turn_controls(response.get("turnControls"), &self.config.agent) {
                Ok(controls) => controls,
                Err(error) => return Err(self.fail_closed(error)),
            };
        if let Err(error) = self.state.begin_turn(turn_id) {
            return Err(self.fail_closed(error));
        }
        self.tool_bridge = next_tool_bridge;
        self.reserved_tool_bridge = next_reserved_tool_bridge;
        self.completed_turn_observed = false;
        Ok(response)
    }

    pub fn steer_turn(
        &mut self,
        turn_id: &str,
        control_id: &str,
        mode: &str,
        message: &str,
    ) -> Result<Value, LocalRunnerError> {
        self.ensure_open()?;
        validate_stable_id(turn_id, DURABLE_STABLE_ID_CHARS, "ACPX turn id")?;
        validate_stable_id(control_id, SHORT_STABLE_ID_CHARS, "ACPX control id")?;
        if !matches!(mode, "steer" | "follow_up")
            || message.trim().is_empty()
            || message.len() > 65_536
            || message.contains('\0')
        {
            return Err(LocalRunnerError::invalid(
                "ACPX turn control violates its bounded contract",
            ));
        }
        let supported = if mode == "steer" {
            self.turn_controls.steering
        } else {
            self.turn_controls.queued_follow_up
        };
        if !supported {
            return Err(LocalRunnerError::invalid(
                "ACPX turn control was not negotiated",
            ));
        }
        self.state.reserve_turn_control(turn_id, control_id)?;
        // The sidecar checks the negotiated live capability. An error may follow
        // delivery, so the reservation must never be released for automatic retry.
        let response = self.transport.request(
            GeneratedAcpxSidecarCommand::TurnSteer,
            json!({"turnId": turn_id, "controlId": control_id, "mode": mode, "message": message}),
        )?;
        if response.get("accepted").and_then(Value::as_bool) != Some(true)
            || response.get("turnId").and_then(Value::as_str) != Some(turn_id)
            || response.get("controlId").and_then(Value::as_str) != Some(control_id)
            || response.get("mode").and_then(Value::as_str) != Some(mode)
        {
            return Err(self.fail_closed(LocalRunnerError::invalid(
                "ACPX sidecar did not acknowledge the exact turn control",
            )));
        }
        Ok(response)
    }

    pub fn interrupt_turn(
        &mut self,
        turn_id: &str,
        reason: &str,
    ) -> Result<Value, LocalRunnerError> {
        self.ensure_open()?;
        validate_stable_id(turn_id, DURABLE_STABLE_ID_CHARS, "ACPX turn id")?;
        if self.state.active_turn_id() != Some(turn_id) {
            return Err(LocalRunnerError::invalid(
                "ACPX interruption named a stale or inactive turn",
            ));
        }
        self.cancelled_turn_id = Some(turn_id.to_owned());
        let response = match self.transport.request_turn_cancel(
            json!({"turnId":turn_id,"reason":bounded_reason(reason)}),
            Instant::now()
                + ACPX_TURN_CANCEL_ACK_TIMEOUT.min(self.config.transport.request_timeout),
        ) {
            Ok(Some(response)) => response,
            Ok(None) => {
                // The cancel was delivered but its reply is missing. Its turn
                // terminal still arrives through polling, and turn.stop can
                // reap a provider that never stops. Failing closed here would
                // block every controller command for the whole request bound
                // and discard that terminal. The sidecar may have retired its
                // runtime in the lost reply, so never admit another prompt.
                // The caller receives no confirmation: Null is not a reply.
                self.runtime_retired = true;
                return Ok(Value::Null);
            }
            Err(error) => return Err(self.fail_closed(error)),
        };
        if response.get("cancelled").and_then(Value::as_bool) != Some(true) {
            return Err(self.fail_closed(LocalRunnerError::invalid(
                "ACPX sidecar did not confirm turn cancellation",
            )));
        }
        // Polling still owns the terminal frame queued before this response.
        // Only future prompt admission is revoked by the confirmed close.
        self.runtime_retired = response.get("sessionClosed").and_then(Value::as_bool) == Some(true);
        Ok(response)
    }

    pub fn poll_event(
        &mut self,
        timeout: Duration,
    ) -> Result<Option<Vec<AcpxProviderStateEvent>>, LocalRunnerError> {
        Ok(self
            .poll_output(timeout, false, None, false)?
            .map(|(events, _)| events))
    }

    pub fn poll_awaited_event(
        &mut self,
        timeout: Duration,
    ) -> Result<Option<Vec<AcpxProviderStateEvent>>, LocalRunnerError> {
        Ok(self
            .poll_output(timeout, false, None, true)?
            .map(|(events, _)| events))
    }

    pub(crate) fn poll_output(
        &mut self,
        timeout: Duration,
        disconnected: bool,
        last_goal_revision: Option<u64>,
        awaited: bool,
    ) -> Result<Option<(Vec<AcpxProviderStateEvent>, Option<Value>)>, LocalRunnerError> {
        self.ensure_open()?;
        let event = match self.transport.poll_event(timeout) {
            Ok(event) => event,
            Err(error) => return Err(self.fail_closed(error)),
        };
        let Some(mut event) = event else {
            if awaited {
                if let Some(error) = self.transport.exited_error("provider turn wait") {
                    return Err(self.fail_closed(error));
                }
            }
            return Ok(None);
        };
        // A disarm or a new controller turn can cross one of these in flight.
        // It is display-only, so outside the wait it is dropped, never an error.
        if crate::acpx_event_scope::is_turnless_workflow_update(&event)
            && (!awaited || self.state.active_turn_id().is_some())
        {
            return Ok(Some((Vec::new(), None)));
        }
        let mut terminal_goal = None;
        if disconnected
            && event.event_type == GeneratedAcpxSidecarEventType::RuntimeTurnTerminal
            && event.payload.pointer("/error/code").and_then(Value::as_str)
                != Some("ACPX_PROVIDER_PROCESS_LOST")
        {
            let snapshot = event.payload.get("goalAtTerminal").filter(|snapshot| {
                snapshot["schema"] == "paperclip.session_goal.snapshot.v1"
                    && snapshot["workingNow"] == false
                    && snapshot["providerRevision"]
                        .as_u64()
                        .is_some_and(|revision| revision > last_goal_revision.unwrap_or(0))
                    && snapshot["sessionGoals"]["availability"]
                        .as_str()
                        .is_some_and(|availability| {
                            matches!(availability, "available" | "unsupported")
                        })
                    && (goal_is_dormant(snapshot)
                        || snapshot.pointer("/goal/status").and_then(Value::as_str)
                            == Some("active"))
            });
            let Some(snapshot) = snapshot else {
                // Older sidecars need a connected goal read before settling this turn.
                self.transport.defer_polled_event(event);
                return Ok(None);
            };
            terminal_goal = Some(snapshot.clone());
        }
        if event.event_type == GeneratedAcpxSidecarEventType::RuntimePermissionRequested {
            // Authority comes from this admitted connection's profile. A sidecar
            // claim cannot relabel another provider; old frames may omit origin.
            let origin = json!({"adapter":"acpx-runtime-sidecar", "provider":self.config.agent,
                "method":"session/request_permission"});
            if event
                .payload
                .get("origin")
                .is_some_and(|claimed| claimed != &origin)
            {
                return Err(self.fail_closed(LocalRunnerError::invalid(
                    "ACPX permission origin conflicts with the admitted provider profile",
                )));
            }
            if let Some(payload) = event.payload.as_object_mut() {
                payload.insert("origin".to_owned(), origin);
            }
        }
        if event.event_type == GeneratedAcpxSidecarEventType::RuntimeTurnStarted {
            return match self.admit_provider_turn(&event, awaited) {
                Ok(started) => Ok(Some((vec![started], terminal_goal))),
                Err(error) => Err(self.fail_closed(error)),
            };
        }
        let terminal_quiet = event.event_type == GeneratedAcpxSidecarEventType::RuntimeTurnTerminal
            && generation::reports_no_live_background_tasks(&event.payload);
        let terminal_live = (event.event_type
            == GeneratedAcpxSidecarEventType::RuntimeTurnTerminal)
            .then(|| provider_turn::reported_live_background_tasks(&event.payload))
            .flatten();
        let mut next_state = self.state.clone();
        let events = match next_state.accept_event(&event) {
            Ok(events) => events,
            Err(error) => return Err(self.fail_closed(error)),
        };
        let mut next_bridge = self.tool_bridge.clone();
        let mut next_reserved_bridge = self.reserved_tool_bridge.clone();
        let mut reconciled_events = Vec::with_capacity(events.len());
        let mut retryable_rejections = Vec::new();
        for event in events {
            let mut expose_event = true;
            match &event {
                AcpxProviderStateEvent::ToolCall {
                    call_id,
                    operation_id,
                    input,
                } => {
                    let bridge = if is_reserved_terminal_operation(operation_id) {
                        if let Err(error) = validate_reserved_terminal_value(operation_id, input) {
                            return Err(self.fail_closed(error));
                        }
                        // These built-ins are authorized by the same ledger as
                        // dynamic tools. Project the input through the normal
                        // authenticated semantic bridge so runnerd can ask
                        // the server for completion feedback before resolving
                        // the provider call. The result is still reconciled
                        // by the reserved receipt ledger below.
                        if next_bridge.has_call_receipt(call_id) {
                            return Err(self.fail_closed(LocalRunnerError::invalid(
                                "ACPX reused a dynamic call id for a reserved terminal invocation",
                            )));
                        }
                        &mut next_reserved_bridge
                    } else {
                        if next_reserved_bridge.has_call_receipt(call_id) {
                            return Err(self.fail_closed(LocalRunnerError::invalid(
                                "ACPX reused a reserved call id for a dynamic tool invocation",
                            )));
                        }
                        &mut next_bridge
                    };
                    if let Err(error) =
                        bridge.begin_call(call_id.clone(), operation_id.clone(), input.clone())
                    {
                        if !error.is_retryable() {
                            return Err(self.fail_closed(LocalRunnerError::invalid(format!(
                                "ACPX provider tool authorization failed: {error}"
                            ))));
                        }
                        if let Err(error) = next_state.complete_tool(call_id, operation_id) {
                            return Err(self.fail_closed(error));
                        }
                        retryable_rejections.push((
                            call_id.clone(),
                            error.safe_provider_message().unwrap_or_default().to_owned(),
                        ));
                        expose_event = false;
                    }
                }
                AcpxProviderStateEvent::SemanticResult(result) => {
                    if is_reserved_terminal_result(result) {
                        if let Err(error) = validate_reserved_terminal_result(&next_state, result) {
                            return Err(self.fail_closed(error));
                        }
                        if result.ok {
                            self.record_run_result();
                        }
                        if let Err(error) =
                            next_reserved_bridge.apply_result(crate::provider_bridge::ToolResult {
                                call_id: result.call_id.clone(),
                                operation_id: result.operation_id.clone(),
                                result: result.result.clone(),
                                is_error: !result.ok,
                            })
                        {
                            return Err(self.fail_closed(LocalRunnerError::invalid(format!(
                                "ACPX reserved terminal result reconciliation failed: {error}"
                            ))));
                        }
                    } else {
                        let replayed = next_bridge.has_completed_call(&result.call_id);
                        if let Err(error) =
                            next_bridge.apply_result(crate::provider_bridge::ToolResult {
                                call_id: result.call_id.clone(),
                                operation_id: result.operation_id.clone(),
                                result: result.result.clone(),
                                is_error: !result.ok,
                            })
                        {
                            return Err(self.fail_closed(LocalRunnerError::invalid(format!(
                                "ACPX provider tool result reconciliation failed: {error}"
                            ))));
                        }
                        if replayed {
                            expose_event = false;
                        }
                    }
                    if next_state.pending_tool(&result.call_id).is_some() {
                        if let Err(error) =
                            next_state.complete_tool(&result.call_id, &result.operation_id)
                        {
                            return Err(self.fail_closed(LocalRunnerError::invalid(format!(
                                "ACPX provider tool completion reconciliation failed: {error}"
                            ))));
                        }
                    }
                }
                AcpxProviderStateEvent::TurnTerminal { .. } => {
                    next_bridge
                        .settle_turn("acpx_turn_settled")
                        .map_err(|error| {
                            self.fail_closed(LocalRunnerError::invalid(format!(
                                "ACPX provider tool settlement failed: {error}"
                            )))
                        })?;
                    next_reserved_bridge
                        .settle_turn("acpx_turn_settled")
                        .map_err(|error| {
                            self.fail_closed(LocalRunnerError::invalid(format!(
                                "ACPX reserved tool settlement failed: {error}"
                            )))
                        })?;
                    // Both ledgers must retain exactly the same dispatched
                    // effects. Ending the provider turn cannot determine whether
                    // a server-side operation committed.
                    let pending: Vec<_> = next_bridge
                        .pending_calls()
                        .chain(next_reserved_bridge.pending_calls())
                        .collect();
                    if pending.len() != next_state.pending_tool_count()
                        || pending.iter().any(|call| {
                            next_state.pending_tool(&call.call_id).is_none_or(|other| {
                                other.operation_id != call.operation_id || other.input != call.input
                            })
                        })
                    {
                        return Err(self.fail_closed(LocalRunnerError::invalid(
                            "ACPX terminal settlement left provider tool state inconsistent",
                        )));
                    }
                }
                AcpxProviderStateEvent::PermissionRequest { .. } => {
                    if self.config.agent == "codex"
                        || matches!(
                            self.config.permission_mode,
                            AcpxPermissionMode::ApproveAll | AcpxPermissionMode::DenyAll
                        )
                    {
                        return Err(self.fail_closed(LocalRunnerError::invalid(
                            "ACPX permission request violated the pinned runner policy",
                        )));
                    }
                }
                _ => {}
            }
            if expose_event {
                reconciled_events.push(event);
            }
        }
        for event in &reconciled_events {
            if let AcpxProviderStateEvent::TurnTerminal {
                turn_id, status, ..
            } = event
            {
                self.completed_turn_observed = *status
                    == crate::acpx_event_payload::AcpxTurnStatus::Completed
                    && self.state.active_turn_id() == Some(turn_id.as_str());
                self.quiet_turn_observed = self.completed_turn_observed
                    && terminal_quiet
                    && self.config.mode.as_deref() != Some("swarm")
                    && self.cancelled_turn_id.as_deref() != Some(turn_id.as_str());
            }
        }
        let terminal_completed = self.completed_turn_observed;
        let terminal_turn = reconciled_events.iter().find_map(|event| match event {
            AcpxProviderStateEvent::TurnTerminal { turn_id, .. } => Some(turn_id.clone()),
            _ => None,
        });
        self.state = next_state;
        self.tool_bridge = next_bridge;
        self.reserved_tool_bridge = next_reserved_bridge;
        if let Some(turn_id) = (!retryable_rejections.is_empty())
            .then(|| self.state.active_turn_id().map(str::to_owned))
            .flatten()
        {
            for (call_id, message) in retryable_rejections {
                if let Some(held) = self.held_tool_rejections.as_mut() {
                    held.push((call_id, turn_id.clone(), message));
                } else {
                    self.reject_tool_call(&call_id, &turn_id, &message)?;
                }
            }
        }
        if let Some(turn_id) = terminal_turn {
            self.offer_provider_turn(&turn_id, terminal_completed, terminal_live);
        }
        Ok(Some((reconciled_events, terminal_goal)))
    }

    fn reject_tool_call(
        &mut self,
        call_id: &str,
        turn_id: &str,
        message: &str,
    ) -> Result<(), LocalRunnerError> {
        let response = self
            .transport
            .request_tool_resolve(json!({
                "callId": call_id,
                "turnId": turn_id,
                "error": {"message": message},
            }))
            .map_err(|(error, _)| self.fail_closed(error))?;
        self.verify_resolution(&response, "tool")
    }

    /// Holds provider tool rejections from `poll_output` until
    /// `release_tool_rejections`. The backend can then save the outputs that
    /// it read before a rejection, before the provider sees that rejection.
    pub(crate) fn hold_tool_rejections(&mut self) {
        self.held_tool_rejections.get_or_insert_with(Vec::new);
    }

    pub(crate) fn has_held_tool_rejections(&self) -> bool {
        self.held_tool_rejections
            .as_ref()
            .is_some_and(|held| !held.is_empty())
    }

    /// Sends the held tool rejections in their polled order. With
    /// `keep_holding`, later rejections are held again.
    pub(crate) fn release_tool_rejections(
        &mut self,
        keep_holding: bool,
    ) -> Result<(), LocalRunnerError> {
        let held = if keep_holding {
            self.held_tool_rejections
                .as_mut()
                .map(std::mem::take)
                .unwrap_or_default()
        } else {
            self.held_tool_rejections.take().unwrap_or_default()
        };
        for (call_id, turn_id, message) in held {
            self.reject_tool_call(&call_id, &turn_id, &message)?;
        }
        Ok(())
    }

    pub fn deliver_tool_result(&mut self, result: &ToolResult) -> Result<(), LocalRunnerError> {
        self.ensure_open()?;
        let mut next_state = self.state.clone();
        if next_state.pending_tool(&result.call_id).is_some() {
            next_state.complete_tool(&result.call_id, &result.operation_id)?;
        }
        let mut next_bridge = self.tool_bridge.clone();
        let mut next_reserved_bridge = self.reserved_tool_bridge.clone();
        let bridge = if is_reserved_terminal_operation(&result.operation_id) {
            &mut next_reserved_bridge
        } else {
            &mut next_bridge
        };
        let duplicate = bridge.has_completed_call(&result.call_id);
        let detached = bridge.turn_closed();
        let reported_run_result =
            is_reserved_terminal_operation(&result.operation_id) && !result.is_error;
        bridge.apply_result(result.clone()).map_err(|error| {
            LocalRunnerError::invalid(format!(
                "ACPX tool result for call {} operation {} is invalid: {error}",
                result.call_id, result.operation_id
            ))
        })?;
        if reported_run_result {
            self.record_run_result();
        }
        if duplicate {
            return Ok(());
        }
        if detached {
            self.state = next_state;
            self.tool_bridge = next_bridge;
            self.reserved_tool_bridge = next_reserved_bridge;
            return Ok(());
        }
        let turn_id = self.ensure_active_turn()?.to_owned();
        let resolution = if result.is_error {
            // The durable result remains authoritative for correlation and
            // retry bookkeeping, but provider-facing failures expose only a
            // stable code and validated field rules. Internal dispatcher
            // payloads must not cross the sidecar boundary on the separate
            // success-result channel.
            let message = if is_reserved_terminal_operation(&result.operation_id) {
                reserved_terminal_feedback(&result.result)
            } else {
                semantic_failure_feedback(&result.result)
            };
            json!({
                "callId":result.call_id,
                "turnId":turn_id,
                "error":{"message":message},
            })
        } else {
            json!({
                "callId":result.call_id,
                "turnId":turn_id,
                "result":result.result,
                "error":Value::Null,
            })
        };
        let response = match self.transport.request_tool_resolve(resolution) {
            Ok(response) => response,
            // This session's own turn.cancel retired the call before its result
            // arrived, and the turn terminal may still be buffered. The provider
            // can never receive this result, exactly as after a polled terminal,
            // so keep the durable result instead of failing the transport.
            Err((_, true)) if self.cancelled_turn_id.as_deref() == Some(turn_id.as_str()) => {
                self.state = next_state;
                self.tool_bridge = next_bridge;
                self.reserved_tool_bridge = next_reserved_bridge;
                return Ok(());
            }
            Err((error, _)) => return Err(self.fail_closed(error)),
        };
        self.verify_resolution(&response, "tool")?;
        self.state = next_state;
        self.tool_bridge = next_bridge;
        self.reserved_tool_bridge = next_reserved_bridge;
        Ok(())
    }

    pub fn resolve_permission(
        &mut self,
        request_id: &str,
        turn_id: &str,
        resolution: &Value,
    ) -> Result<(), LocalRunnerError> {
        self.ensure_bound_turn(turn_id)?;
        let details = self.state.pending_permission(request_id).ok_or_else(|| {
            LocalRunnerError::invalid("ACPX permission request is stale or unknown")
        })?;
        let object = resolution.as_object().ok_or_else(|| {
            LocalRunnerError::invalid("ACPX permission resolution must be an object")
        })?;
        let action = object.get("action").and_then(Value::as_str).unwrap_or("");
        if object.len() != 1
            || !matches!(
                action,
                "accept" | "accept_for_session" | "decline" | "cancel"
            )
            || !details
                .get("choices")
                .and_then(Value::as_array)
                .is_some_and(|choices| {
                    choices
                        .iter()
                        .any(|choice| choice.get("key").and_then(Value::as_str) == Some(action))
                })
        {
            return Err(LocalRunnerError::invalid(
                "ACPX permission resolution is not an offered choice",
            ));
        }
        let mut next_state = self.state.clone();
        next_state.complete_permission(request_id)?;
        let response = match self.transport.request(
            GeneratedAcpxSidecarCommand::PermissionResolve,
            json!({"requestId":request_id,"turnId":turn_id,"resolution":resolution}),
        ) {
            Ok(response) => response,
            Err(error) => return Err(self.fail_closed(error)),
        };
        self.verify_resolution(&response, "permission")?;
        self.state = next_state;
        Ok(())
    }

    pub fn resolve_input(
        &mut self,
        request_id: &str,
        turn_id: &str,
        resolution: &Value,
    ) -> Result<(), LocalRunnerError> {
        self.ensure_bound_turn(turn_id)?;
        validate_text(request_id, SHORT_STABLE_ID_CHARS, "ACPX input request id")?;
        if !is_stable_id(request_id, SHORT_STABLE_ID_CHARS) {
            return Err(LocalRunnerError::invalid(
                "ACPX input request id is not a stable runtime request identity",
            ));
        }
        let provider_request_id = self
            .state
            .pending_provider_input_request_id(request_id)
            .ok_or_else(|| LocalRunnerError::invalid("ACPX input request is stale or unknown"))?
            .to_owned();
        let question_set = self
            .state
            .pending_question_set(request_id)
            .ok_or_else(|| LocalRunnerError::invalid("ACPX input request is stale or unknown"))?;
        validate_input_resolution(question_set, resolution)?;
        let mut next_state = self.state.clone();
        next_state.complete_input(request_id)?;
        let response = match self.transport.request(
            GeneratedAcpxSidecarCommand::InputResolve,
            json!({"requestId":provider_request_id,"turnId":turn_id,"resolution":resolution}),
        ) {
            Ok(response) => response,
            Err(error) => return Err(self.fail_closed(error)),
        };
        self.verify_resolution(&response, "input")?;
        self.state = next_state;
        Ok(())
    }

    pub fn suspend(
        &mut self,
        reason: &str,
    ) -> Result<AcpxProviderSessionIdentity, LocalRunnerError> {
        self.ensure_open()?;
        if self.state.active_turn_id().is_some() || self.state.has_pending_requests() {
            return Err(LocalRunnerError::invalid(
                "ACPX provider session is not at a safe suspension point",
            ));
        }
        let response = match self.transport.request(
            GeneratedAcpxSidecarCommand::SessionSuspend,
            json!({"reason":bounded_reason(reason)}),
        ) {
            Ok(response) => response,
            Err(error) => return Err(self.fail_closed(error)),
        };
        let identity = response
            .get("identity")
            .cloned()
            .ok_or_else(|| LocalRunnerError::invalid("ACPX suspension omitted its identity"))
            .and_then(|value| {
                serde_json::from_value::<AcpxProviderSessionIdentity>(value).map_err(|error| {
                    LocalRunnerError::invalid(format!(
                        "ACPX suspension identity is invalid: {error}"
                    ))
                })
            });
        let identity = match identity {
            Ok(identity) => identity,
            Err(error) => return Err(self.fail_closed(error)),
        };
        if response.get("suspended").and_then(Value::as_bool) != Some(true)
            || identity != self.identity
        {
            return Err(self.fail_closed(LocalRunnerError::invalid(
                "ACPX sidecar did not confirm the exact suspended session",
            )));
        }
        self.closed = true;
        self.terminate_transport()?;
        Ok(identity)
    }

    pub fn shutdown(&mut self, reason: &str) -> Result<(), LocalRunnerError> {
        if self.closed {
            return self.terminate_transport();
        }
        self.closed = true;
        let close = self.transport.request(
            GeneratedAcpxSidecarCommand::SessionClose,
            json!({
                "reason": bounded_reason(reason),
                "discardPersistentState": false,
            }),
        );
        let terminate = self.terminate_transport();
        match (close, terminate) {
            (Ok(_), Ok(())) => Ok(()),
            (Err(error), cleanup) => Err(with_cleanup_error(error, cleanup)),
            (Ok(_), Err(error)) => Err(error),
        }
    }

    /// Reaps an active provider generation at a controller-owned suspension
    /// boundary without waiting for the provider's graceful close protocol.
    ///
    /// A governed Paperclip result can settle the run while the model is still
    /// waiting for its semantic-tool callback to unwind. In that state the
    /// ordinary sidecar close path may wait for the callback longer than the
    /// server process that owns this runner. Process-group termination closes
    /// this session's transport authority. The caller must additionally
    /// acquire the identity's inherited lifetime-fence quorum before
    /// persisting the durable session as attachable.
    pub fn terminate_active_turn_for_suspension(
        &mut self,
        turn_id: &str,
    ) -> Result<(), LocalRunnerError> {
        self.ensure_open()?;
        validate_stable_id(turn_id, DURABLE_STABLE_ID_CHARS, "ACPX turn id")?;
        if self.state.active_turn_id() != Some(turn_id) {
            return Err(LocalRunnerError::invalid(
                "ACPX suspension termination named a stale or inactive turn",
            ));
        }
        self.closed = true;
        self.terminate_transport()
    }

    /// Retires an idle provider at the same owned-process boundary as an active
    /// turn. The caller must prove the inherited lifetime fence before making
    /// the persisted identity attachable; an RPC close cannot supply that proof.
    pub fn terminate_idle_for_suspension(&mut self) -> Result<(), LocalRunnerError> {
        self.ensure_open()?;
        if self.state.active_turn_id().is_some() || self.state.has_pending_requests() {
            return Err(LocalRunnerError::invalid(
                "ACPX idle suspension requires a settled turn and no pending requests",
            ));
        }
        self.closed = true;
        self.terminate_transport()
    }

    fn terminate_transport(&mut self) -> Result<(), LocalRunnerError> {
        if self.transport_terminated {
            return Ok(());
        }
        self.transport.shutdown()?;
        self.transport_terminated = true;
        Ok(())
    }

    fn ensure_open(&self) -> Result<(), LocalRunnerError> {
        if self.closed {
            return Err(self
                .failure
                .clone()
                .unwrap_or_else(|| LocalRunnerError::invalid("ACPX provider session is closed")));
        }
        Ok(())
    }

    fn restart_idle_provider(&mut self, deadline: Option<Instant>) -> Result<(), LocalRunnerError> {
        self.transport.bound_requests_by(deadline);
        let suspended = self.transport.request(
            GeneratedAcpxSidecarCommand::SessionSuspend,
            json!({"reason":"ACPX turn receipt epoch rotation"}),
        )?;
        verify_suspend_response(&suspended, &self.identity)?;
        self.transport.shutdown()?;
        self.transport_terminated = true;

        let mut restart_config = self.config.clone();
        restart_config.expected_identity = Some(self.identity.clone());
        let mut replacement = AcpxSidecarTransport::start_for_agent(
            &restart_config.transport,
            &restart_config.agent,
        )?;
        replacement.bound_requests_by(deadline);
        let (replacement_identity, _, turn_controls, _initial_goal) =
            match bootstrap(&mut replacement, &restart_config) {
                Ok(value) => value,
                Err(error) => {
                    return Err(self.reject_replacement(replacement, error));
                }
            };
        if replacement_identity != self.identity {
            return Err(self.reject_replacement(
                replacement,
                LocalRunnerError::invalid(
                    "ACPX replacement provider changed its persistent session identity",
                ),
            ));
        }
        self.transport = replacement;
        self.turn_controls = turn_controls;
        self.initial_goal = None;
        self.transport_terminated = false;
        self.generation_has_run_turn = false;
        self.quiet_turn_observed = false;
        self.continues_in_process = false;
        self.provider_turn_offer = None;
        Ok(())
    }

    fn reject_replacement(
        &mut self,
        mut replacement: AcpxSidecarTransport,
        error: LocalRunnerError,
    ) -> LocalRunnerError {
        let cleanup = replacement.shutdown();
        if cleanup.is_err() {
            // Keep the exact failed generation reachable so fail_closed can
            // retry its process-group termination instead of dropping the
            // only remaining cleanup authority.
            self.transport = replacement;
            self.transport_terminated = false;
        }
        with_cleanup_error(error, cleanup)
    }

    fn ensure_active_turn(&self) -> Result<&str, LocalRunnerError> {
        self.ensure_open()?;
        self.state
            .active_turn_id()
            .ok_or_else(|| LocalRunnerError::invalid("ACPX provider session has no active turn"))
    }

    fn ensure_bound_turn(&self, turn_id: &str) -> Result<(), LocalRunnerError> {
        validate_stable_id(turn_id, DURABLE_STABLE_ID_CHARS, "ACPX turn id")?;
        if self.ensure_active_turn()? != turn_id {
            return Err(LocalRunnerError::invalid(
                "ACPX resolution named a stale or inactive turn",
            ));
        }
        Ok(())
    }

    fn verify_resolution(&mut self, response: &Value, kind: &str) -> Result<(), LocalRunnerError> {
        if response.get("resolved").and_then(Value::as_bool) != Some(true) {
            return Err(self.fail_closed(LocalRunnerError::invalid(format!(
                "ACPX sidecar did not confirm {kind} resolution"
            ))));
        }
        Ok(())
    }

    fn fail_closed(&mut self, error: LocalRunnerError) -> LocalRunnerError {
        self.closed = true;
        let error = with_cleanup_error(
            self.failure.clone().unwrap_or(error),
            self.terminate_transport(),
        );
        self.failure = Some(error.clone());
        error
    }
}

fn reserved_terminal_feedback(result: &Value) -> String {
    const MAX_FEEDBACK_CHARS: usize = 2_000;
    if result.get("success").and_then(Value::as_bool) != Some(false) {
        return GENERIC_SEMANTIC_FAILURE.to_owned();
    }
    let text = result
        .get("contentItems")
        .and_then(Value::as_array)
        .and_then(|items| items.first())
        .filter(|item| item.get("type").and_then(Value::as_str) == Some("inputText"))
        .and_then(|item| item.get("text"))
        .and_then(Value::as_str)
        .unwrap_or(GENERIC_SEMANTIC_FAILURE);
    let mut bounded = text.chars().take(MAX_FEEDBACK_CHARS).collect::<String>();
    if text.chars().count() > MAX_FEEDBACK_CHARS {
        bounded.push_str("…");
    }
    if bounded.trim().is_empty() {
        GENERIC_SEMANTIC_FAILURE.to_owned()
    } else {
        bounded
    }
}

fn is_reserved_terminal_result(result: &crate::acpx_provider_state::AcpxSemanticResult) -> bool {
    is_reserved_terminal_operation(&result.operation_id)
}

fn validate_reserved_terminal_result(
    state: &AcpxProviderState,
    result: &crate::acpx_provider_state::AcpxSemanticResult,
) -> Result<(), LocalRunnerError> {
    if !result.ok {
        return Err(LocalRunnerError::invalid(
            "ACPX reserved semantic result reported a failed outcome",
        ));
    }
    let pending = state.pending_tool(&result.call_id).ok_or_else(|| {
        LocalRunnerError::invalid(
            "ACPX reserved semantic result has no authorized pending invocation",
        )
    })?;
    if pending.operation_id != result.operation_id || pending.input_digest != result.result_digest {
        return Err(LocalRunnerError::invalid(
            "ACPX reserved semantic result does not match its authorized invocation",
        ));
    }
    validate_reserved_terminal_value(&result.operation_id, &result.result)
}

fn validate_reserved_terminal_value(
    operation_id: &str,
    value: &Value,
) -> Result<(), LocalRunnerError> {
    validate_prp_run_result(value)?;
    let disposition = value.get("reportedWorkDisposition").and_then(Value::as_str);
    let disposition_matches = match operation_id {
        PRP_BLOCK_TOOL_NAME => disposition == Some("blocked"),
        PRP_COMPLETION_TOOL_NAME => {
            matches!(disposition, Some("done" | "needs_review" | "yielded"))
        }
        _ => false,
    };
    if !disposition_matches {
        return Err(LocalRunnerError::invalid(
            "ACPX reserved semantic result disposition does not match its operation",
        ));
    }
    Ok(())
}

fn reserved_terminal_tool_bridge() -> Result<ProviderToolBridge, LocalRunnerError> {
    let tool_set = reserved_terminal_tool_set()?;
    let mut bridge = ProviderToolBridge::default();
    bridge.prepare(tool_set).map_err(|error| {
        LocalRunnerError::invalid(format!("ACPX reserved terminal tools are invalid: {error}"))
    })?;
    Ok(bridge)
}

fn reserved_terminal_tool_set() -> Result<AuthorizedToolSet, LocalRunnerError> {
    let result_schema: Value = serde_json::from_str(include_str!(
        "../../../../protocol/schemas/result.schema.json"
    ))
    .map_err(|_| LocalRunnerError::invalid("embedded Paperclip result schema is invalid"))?;
    // Older sidecars echo the validated report as their semantic result. The
    // server-backed path instead returns the controller's tool acknowledgement.
    // Inputs remain constrained to the report schema in both paths.
    let response_schema = json!({
        "anyOf": [result_schema.clone(), {
            "type":"object", "additionalProperties":false,
            "required":["success","contentItems"],
            "properties":{
                "success":{"const":true},
                "contentItems":{
                    "type":"array", "minItems":1, "maxItems":1,
                    "items":{
                        "type":"object", "additionalProperties":false,
                        "required":["type","text"],
                        "properties":{
                            "type":{"const":"inputText"},
                            "text":{"type":"string", "minLength":1, "maxLength":2000}
                        }
                    }
                }
            }
        }]
    });
    let operations = vec![
        AuthorizedTool {
            operation_id: PRP_COMPLETION_TOOL_NAME.to_owned(),
            version: 1,
            description: "Return the authoritative Paperclip completion result.".to_owned(),
            input_schema: result_schema.clone(),
            response_schema: response_schema.clone(),
        },
        AuthorizedTool {
            operation_id: PRP_BLOCK_TOOL_NAME.to_owned(),
            version: 1,
            description: "Return the authoritative Paperclip blocked result.".to_owned(),
            input_schema: result_schema.clone(),
            response_schema,
        },
    ];
    let catalog_digest = authorized_tool_catalog_digest(&operations).map_err(|error| {
        LocalRunnerError::invalid(format!("ACPX reserved terminal tools are invalid: {error}"))
    })?;
    Ok(AuthorizedToolSet {
        schema: TOOL_SET_SCHEMA.to_owned(),
        schema_version: 1,
        catalog_digest,
        operations,
    })
}

fn sidecar_run_tool_operations(run_tool_set: &AuthorizedToolSet) -> Vec<Value> {
    // The authenticated TypeScript bridge installs the trusted terminal tools
    // itself and rejects caller attempts to replace either reserved schema.
    // Project the durable Rust catalog into the bridge's public tool shape;
    // forwarding AuthorizedTool verbatim would expose `operationId` where the
    // bridge requires `name` and reject every non-empty catalog at admission.
    // Rust keeps its independent reserved receipt ledger and validates terminal
    // values after the sidecar reports them.
    run_tool_set
        .operations
        .iter()
        .filter(|tool| !is_reserved_terminal_operation(&tool.operation_id))
        .map(|tool| {
            json!({
                "name": tool.operation_id,
                "description": tool.description,
                "inputSchema": tool.input_schema,
            })
        })
        .collect()
}

fn validate_prp_run_result(value: &Value) -> Result<(), LocalRunnerError> {
    let schema: Value = serde_json::from_str(include_str!(
        "../../../../protocol/schemas/result.schema.json"
    ))
    .map_err(|_| LocalRunnerError::invalid("embedded Paperclip result schema is invalid"))?;
    let validator = jsonschema::validator_for(&schema).map_err(|_| {
        LocalRunnerError::invalid("embedded Paperclip result schema cannot compile")
    })?;
    if !validator.is_valid(value) {
        return Err(LocalRunnerError::invalid(
            "ACPX reserved semantic result failed the Paperclip result schema",
        ));
    }
    Ok(())
}

impl Drop for AcpxProviderSession {
    fn drop(&mut self) {
        if !self.transport_terminated {
            self.closed = true;
            let _ = self.terminate_transport();
        }
    }
}

pub(crate) struct AcpxSessionOpenFrameParams<'a> {
    pub runtime_directory: &'a Path,
    pub harness_state_directory: Option<&'a Path>,
    pub normalized_session_id: &'a str,
    pub working_directory: &'a Path,
    pub agent: &'a str,
    pub model: &'a str,
    pub permission_mode: AcpxPermissionMode,
    pub permission_mode_pinned: bool,
    pub provider_policy: Option<&'a AcpxProviderRuntimePolicy>,
    pub system_instructions: &'a str,
    pub runtime_context: &'a Value,
    pub tool_set: &'a AuthorizedToolSet,
    pub expected_identity: Option<&'a AcpxProviderSessionIdentity>,
    pub candidate_admission: Option<&'a crate::acpx_candidate_admission::AcpxCandidateAdmission>,
    pub claude_effort: Option<&'a str>,
    pub grok_effort: Option<&'a str>,
    pub grok_disable_web_search: Option<bool>,
    pub pi_thinking_level: Option<PiThinkingLevel>,
    pub mode: Option<&'a str>,
}

fn build_session_open_params(
    input: &AcpxSessionOpenFrameParams<'_>,
    sidecar_tools: &[Value],
) -> Value {
    let mut params = json!({
        "runtimeDirectory": input.runtime_directory,
        "normalizedSessionId": input.normalized_session_id,
        "workingDirectory": input.working_directory,
        "agent": input.agent,
        "model": input.model,
        "permissionMode": input.permission_mode,
        "permissionModePinned": input.permission_mode_pinned,
        "providerPolicy": input.provider_policy,
        "systemInstructions": input.system_instructions,
        "runtimeContext": input.runtime_context,
        "tools": sidecar_tools,
        "expectedIdentity": input.expected_identity,
    });
    if let Some(admission) = input.candidate_admission {
        params["candidateAdmission"] = json!(admission);
    }
    if let Some(effort) = input.claude_effort {
        params["claudeEffort"] = json!(effort);
    }
    if let Some(effort) = input.grok_effort {
        params["grokEffort"] = json!(effort);
    }
    if let Some(disabled) = input.grok_disable_web_search {
        params["grokDisableWebSearch"] = json!(disabled);
    }
    if let Some(level) = input.pi_thinking_level {
        params["piThinkingLevel"] = json!(level);
    }
    if let Some(mode) = input.mode {
        params["mode"] = json!(mode);
    }
    if let Some(directory) = input.harness_state_directory {
        params["harnessStateDirectory"] = json!(directory);
    }
    params
}

pub(crate) fn validate_session_open_frame_budget(
    input: &AcpxSessionOpenFrameParams<'_>,
) -> Result<usize, LocalRunnerError> {
    let sidecar_tools = sidecar_run_tool_operations(input.tool_set);
    let params = build_session_open_params(input, &sidecar_tools);
    let frame = json!({
        "protocolVersion": GENERATED_ACPX_SIDECAR_PROTOCOL_VERSION,
        "id": 2u64,
        "command": GeneratedAcpxSidecarCommand::SessionOpen.as_str(),
        "params": params,
    });
    let frame_bytes = serde_json::to_vec(&frame).map_err(|error| {
        LocalRunnerError::invalid(format!(
            "ACPX session.open request is not serializable: {error}"
        ))
    })?;
    if frame_bytes.len() > ACPX_SIDECAR_MAX_FRAME_BYTES {
        return Err(LocalRunnerError::invalid(format!(
            "ACPX session.open request exceeds the {ACPX_SIDECAR_MAX_FRAME_BYTES}-byte frame limit ({} bytes across systemInstructions, runtimeContext, and authorized tools)",
            frame_bytes.len()
        )));
    }
    Ok(frame_bytes.len())
}

fn session_open_params(config: &AcpxProviderSessionConfig, sidecar_tools: &[Value]) -> Value {
    build_session_open_params(
        &AcpxSessionOpenFrameParams {
            runtime_directory: &config.runtime_directory,
            harness_state_directory: config.harness_state_directory.as_deref(),
            normalized_session_id: &config.normalized_session_id,
            working_directory: &config.working_directory,
            agent: &config.agent,
            model: &config.model,
            permission_mode: config.permission_mode,
            permission_mode_pinned: config.permission_mode_pinned,
            provider_policy: config.provider_policy.as_ref(),
            system_instructions: &config.system_instructions,
            runtime_context: &config.runtime_context,
            tool_set: &config.tool_set,
            expected_identity: config.expected_identity.as_ref(),
            candidate_admission: config.candidate_admission.as_ref(),
            claude_effort: config.claude_effort.as_deref(),
            grok_effort: config.grok_effort.as_deref(),
            grok_disable_web_search: config.grok_disable_web_search,
            pi_thinking_level: config.pi_thinking_level,
            mode: config.mode.as_deref(),
        },
        sidecar_tools,
    )
}

fn initialize_params(config: &AcpxProviderSessionConfig) -> Value {
    let mut params = json!({"agent": config.agent, "model": config.model});
    if let Some(admission) = &config.candidate_admission {
        params["candidateAdmission"] = json!(admission);
    }
    params
}

fn bootstrap(
    transport: &mut AcpxSidecarTransport,
    config: &AcpxProviderSessionConfig,
) -> Result<
    (
        AcpxProviderSessionIdentity,
        AcpxProviderState,
        AcpxTurnControlCapabilities,
        Option<Value>,
    ),
    LocalRunnerError,
> {
    let sidecar_tools = sidecar_run_tool_operations(&config.tool_set);
    let initialized = transport.request(
        GeneratedAcpxSidecarCommand::Initialize,
        initialize_params(config),
    )?;
    verify_initialize_response(&initialized, transport.process_id())?;

    let opened = transport.request(
        GeneratedAcpxSidecarCommand::SessionOpen,
        session_open_params(config, &sidecar_tools),
    )?;
    let identity = verify_open_response(&opened, transport.process_id(), config)?;
    let turn_controls = verified_turn_controls(opened.get("turnControls"), &config.agent)?;
    let initial_goal = opened
        .get("goal")
        .filter(|value| {
            value.get("schema").and_then(Value::as_str)
                == Some("paperclip.session_goal.snapshot.v1")
        })
        .cloned();

    let attached = transport.request(
        GeneratedAcpxSidecarCommand::RunAttach,
        json!({
            "runId": config.run_id,
            "catalogRevision": config.catalog_revision,
            "tools": &sidecar_tools,
        }),
    )?;
    if attached.get("runId").and_then(Value::as_str) != Some(config.run_id.as_str())
        || attached.get("catalogRevision").and_then(Value::as_u64) != Some(config.catalog_revision)
    {
        return Err(LocalRunnerError::invalid(
            "ACPX sidecar did not confirm the requested run attachment",
        ));
    }
    Ok((
        identity,
        AcpxProviderState::new(&config.run_id)?,
        turn_controls,
        initial_goal,
    ))
}

fn verify_initialize_response(value: &Value, process_id: u32) -> Result<(), LocalRunnerError> {
    if value.get("protocolVersion").and_then(Value::as_u64)
        != Some(GENERATED_ACPX_SIDECAR_PROTOCOL_VERSION)
        || value.get("sidecarPid").and_then(Value::as_u64) != Some(u64::from(process_id))
        || !value.get("profile").is_some_and(Value::is_object)
        || value
            .pointer("/capabilities/persistentSessions")
            .and_then(Value::as_bool)
            != Some(true)
        || value
            .pointer("/capabilities/exactModelVerification")
            .and_then(Value::as_bool)
            != Some(true)
        || value
            .pointer("/capabilities/permissions")
            .and_then(Value::as_str)
            != Some("runner_policy")
        || value
            .pointer("/capabilities/semanticTools")
            .and_then(Value::as_str)
            != Some("runner_bridge")
        || value
            .pointer("/capabilities/structuredInput")
            .and_then(Value::as_str)
            != Some("paperclip.question_set.v1")
    {
        return Err(LocalRunnerError::invalid(
            "ACPX sidecar initialization capabilities are invalid",
        ));
    }
    Ok(())
}

fn verify_open_response(
    value: &Value,
    process_id: u32,
    config: &AcpxProviderSessionConfig,
) -> Result<AcpxProviderSessionIdentity, LocalRunnerError> {
    if value.get("sidecarPid").and_then(Value::as_u64) != Some(u64::from(process_id))
        || !value.get("status").is_some_and(Value::is_object)
    {
        return Err(LocalRunnerError::invalid(
            "ACPX sidecar session-open response is invalid",
        ));
    }
    let identity: AcpxProviderSessionIdentity = serde_json::from_value(
        value
            .get("identity")
            .cloned()
            .ok_or_else(|| LocalRunnerError::invalid("ACPX sidecar omitted its identity"))?,
    )
    .map_err(|error| {
        LocalRunnerError::invalid(format!("ACPX sidecar identity is invalid: {error}"))
    })?;
    identity.validate()?;
    if identity.normalized_session_id != config.normalized_session_id
        || identity.requested_model != config.model
        || identity.effective_model != config.model
        || identity.permission_mode != Some(config.permission_mode)
        || identity.mode != config.mode
        || identity.pi_thinking_level != config.pi_thinking_level
        || identity.claude_effort != config.claude_effort
        || identity.grok_effort != config.grok_effort
        || identity.grok_disable_web_search != config.grok_disable_web_search
        || config
            .expected_identity
            .as_ref()
            .is_some_and(|expected| expected != &identity)
    {
        return Err(LocalRunnerError::invalid(
            "ACPX sidecar identity does not match the requested session",
        ));
    }
    Ok(identity)
}

fn verify_suspend_response(
    value: &Value,
    expected_identity: &AcpxProviderSessionIdentity,
) -> Result<(), LocalRunnerError> {
    if value.get("suspended").and_then(Value::as_bool) != Some(true) {
        return Err(LocalRunnerError::invalid(
            "ACPX sidecar did not confirm provider suspension",
        ));
    }
    let identity: AcpxProviderSessionIdentity = serde_json::from_value(
        value
            .get("identity")
            .cloned()
            .ok_or_else(|| LocalRunnerError::invalid("ACPX suspension omitted its identity"))?,
    )
    .map_err(|error| {
        LocalRunnerError::invalid(format!("ACPX suspension identity is invalid: {error}"))
    })?;
    identity.validate()?;
    if &identity != expected_identity {
        return Err(LocalRunnerError::invalid(
            "ACPX suspension changed its persistent session identity",
        ));
    }
    Ok(())
}

fn live_snapshot_requests(
    snapshot: &Value,
    active_turn_id: Option<&str>,
) -> Result<std::collections::BTreeMap<String, String>, LocalRunnerError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct LiveRequest {
        request_id: String,
        r#type: String,
        turn_id: String,
    }
    let requests = snapshot["pendingRuntimeRequests"]
        .as_array()
        .ok_or_else(|| {
            LocalRunnerError::invalid("ACPX live request snapshot omitted its pending callbacks")
        })?;
    if requests.len() > 1_024 {
        return Err(LocalRunnerError::invalid(
            "ACPX live request snapshot exceeds its request bound",
        ));
    }
    let mut live = std::collections::BTreeMap::new();
    for value in requests {
        let request: LiveRequest = serde_json::from_value(value.clone()).map_err(|_| {
            LocalRunnerError::invalid("ACPX live request snapshot callback is invalid")
        })?;
        validate_text(&request.request_id, MAX_ID_CHARS, "live callback id")?;
        if !matches!(request.r#type.as_str(), "input" | "permission")
            || Some(request.turn_id.as_str()) != active_turn_id
            || live.insert(request.request_id, request.r#type).is_some()
        {
            return Err(LocalRunnerError::invalid(
                "ACPX live request snapshot callback binding is invalid",
            ));
        }
    }
    Ok(live)
}

fn validate_text(value: &str, max_chars: usize, label: &str) -> Result<(), LocalRunnerError> {
    if value.trim().is_empty()
        || value.chars().count() > max_chars
        || value.chars().any(char::is_control)
    {
        return Err(LocalRunnerError::invalid(format!("{label} is invalid")));
    }
    Ok(())
}

fn validate_stable_id(value: &str, max_chars: usize, label: &str) -> Result<(), LocalRunnerError> {
    if !is_stable_id(value, max_chars) {
        return Err(LocalRunnerError::invalid(format!("{label} is invalid")));
    }
    Ok(())
}

fn is_sha256_digest(value: &str) -> bool {
    value.len() == 71
        && value.starts_with("sha256:")
        && value[7..]
            .chars()
            .all(|character| character.is_ascii_hexdigit() && !character.is_ascii_uppercase())
}

fn bounded_reason(value: &str) -> String {
    value.chars().take(4_000).collect()
}

fn validate_turn_message(value: &str) -> Result<(), LocalRunnerError> {
    if value.trim().is_empty()
        || value.len() > MAX_SYSTEM_INSTRUCTIONS_BYTES
        || value.contains('\0')
    {
        return Err(LocalRunnerError::invalid(
            "ACPX turn message exceeds its bounded contract",
        ));
    }
    Ok(())
}

fn validate_input_resolution(
    question_set: &Value,
    resolution: &Value,
) -> Result<(), LocalRunnerError> {
    let object = resolution
        .as_object()
        .ok_or_else(|| LocalRunnerError::invalid("ACPX input resolution must be an object"))?;
    if object
        .keys()
        .any(|key| !matches!(key.as_str(), "action" | "response"))
    {
        return Err(LocalRunnerError::invalid(
            "ACPX input resolution contains an unknown field",
        ));
    }
    let action = resolution
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| LocalRunnerError::invalid("ACPX input resolution requires an action"))?;
    match action {
        "submit" => validate_question_response(
            question_set,
            resolution.get("response").ok_or_else(|| {
                LocalRunnerError::invalid("ACPX submitted input resolution requires a response")
            })?,
        ),
        "decline" | "cancel" if !object.contains_key("response") => Ok(()),
        "decline" | "cancel" => Err(LocalRunnerError::invalid(
            "ACPX declined input resolution cannot contain a response",
        )),
        _ => Err(LocalRunnerError::invalid(
            "ACPX input resolution action is unsupported",
        )),
    }
}

fn with_cleanup_error(
    error: LocalRunnerError,
    cleanup: Result<(), LocalRunnerError>,
) -> LocalRunnerError {
    match cleanup {
        Ok(()) => error,
        Err(cleanup) => LocalRunnerError::invalid(format!(
            "{error}; ACPX sidecar cleanup also failed: {cleanup}"
        ))
        .with_provider_failure(error.provider_failure())
        .with_command_rejection(error.command_rejection())
        .with_sidecar_rejection(error.sidecar_rejection()),
    }
}

#[cfg(all(test, unix))]
impl AcpxProviderSession {
    /// A session with `turn_id` active whose sidecar is the shell script at
    /// `script`.
    pub(crate) fn scripted_turn_for_test(
        mut config: AcpxProviderSessionConfig,
        identity: AcpxProviderSessionIdentity,
        script: &Path,
        turn_id: &str,
        ready_events: usize,
    ) -> Self {
        config.transport.command = PathBuf::from("/bin/sh");
        config.transport.args = vec![script.to_string_lossy().into_owned()];
        config.transport.verified_launch = None;
        let mut transport =
            AcpxSidecarTransport::start_for_agent(&config.transport, &config.agent).unwrap();
        transport.buffer_events_for_test(ready_events).unwrap();
        let mut state = AcpxProviderState::new(&config.run_id).unwrap();
        state.begin_turn(turn_id).unwrap();
        let mut tool_bridge = ProviderToolBridge::default();
        tool_bridge.prepare(config.tool_set.clone()).unwrap();
        AcpxProviderSession {
            transport,
            state,
            identity,
            tool_bridge,
            reserved_tool_bridge: reserved_terminal_tool_bridge().unwrap(),
            turn_controls: AcpxTurnControlCapabilities::default(),
            initial_goal: None,
            catalog_revision: config.catalog_revision,
            working_directory: config.working_directory.clone(),
            config,
            closed: false,
            failure: None,
            transport_terminated: false,
            rejected_start_resumable: false,
            runtime_retired: false,
            cancelled_turn_id: None,
            completed_turn_observed: false,
            quiet_turn_observed: false,
            continues_in_process: false,
            turn_start_replaced_provider: false,
            provider_turn_offer: None,
            run_result_reported: None,
            generation_has_run_turn: false,
            restarted_after_turn_from: None,
            prepared_generation: None,
            held_tool_rejections: None,
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn dormant_goals_accept_known_inactive_statuses_and_reject_active_or_unknown() {
        use super::*;
        for (status, expected) in [
            ("paused", true),
            ("blocked", true),
            ("limited", true),
            ("usage_limited", true),
            ("budget_limited", true),
            ("complete", true),
            ("active", false),
            ("unknown", false),
        ] {
            let mut projection = json!({
                "schema":"paperclip.session_goal.snapshot.v1", "workingNow":false,
                "goal":{"status":status,"workingNow":false}
            });
            assert_eq!(goal_is_dormant(&projection), expected, "{status}");
            projection["goal"]
                .as_object_mut()
                .unwrap()
                .remove("workingNow");
            assert_eq!(
                goal_is_dormant(&projection),
                expected,
                "missing workingNow: {status}"
            );
            for working in [
                json!(true),
                Value::Null,
                json!("false"),
                json!("true"),
                json!(0),
                json!({}),
                json!([]),
            ] {
                projection["goal"]["workingNow"] = working;
                assert!(
                    !goal_is_dormant(&projection),
                    "{status} has invalid workingNow"
                );
            }
            projection["goal"]["workingNow"] = json!(false);
            projection["workingNow"] = json!(true);
            assert!(!goal_is_dormant(&projection), "{status} session is working");
        }
    }

    #[test]
    fn startup_cleanup_failure_keeps_the_validated_provider_cause() {
        use super::*;
        let cause = json!({
            "schema":"paperclip.provider-failure.v1", "provider":"claude", "phase":"startup",
            "category":"authentication", "message":"Sign in to the provider.", "retryability":"requires_action"
        });
        let original = LocalRunnerError::invalid("ACPX sidecar command session.open was rejected (retryable=false, classification=provider_authentication)")
            .with_provider_failure(Some(cause.clone()));
        let error = with_cleanup_error(
            original.clone(),
            Err(LocalRunnerError::invalid("cleanup was not confirmed")),
        );
        assert_eq!(error.provider_failure(), Some(cause));
        assert!(error.to_string().starts_with(&original.to_string()));
        assert!(error.to_string().contains("cleanup was not confirmed"));
        assert!(!error.to_string().contains("Sign in to the provider."));
    }

    #[test]
    fn live_request_snapshot_requires_current_unique_typed_callbacks() {
        use super::*;
        let request = json!({"requestId":"input-1","type":"input","turnId":"turn-1"});
        let snapshot = json!({"pendingRuntimeRequests":[request.clone(),
            {"requestId":"permission-1","type":"permission","turnId":"turn-1"}]});
        let live = live_snapshot_requests(&snapshot, Some("turn-1")).unwrap();
        assert_eq!(live.get("input-1").map(String::as_str), Some("input"));
        assert_eq!(
            live.get("permission-1").map(String::as_str),
            Some("permission")
        );
        for invalid in [
            json!({}),
            json!({"pendingRuntimeRequests":null}),
            json!({"pendingRuntimeRequests":[request.clone(),request.clone()]}),
            json!({"pendingRuntimeRequests":[{"requestId":"","type":"input","turnId":"turn-1"}]}),
            json!({"pendingRuntimeRequests":[{"requestId":"input-1","type":"tool","turnId":"turn-1"}]}),
            json!({"pendingRuntimeRequests":[{"requestId":"input-1","type":"input","turnId":"turn-2"}]}),
            json!({"pendingRuntimeRequests":[{"requestId":"input-1","type":"input","turnId":"turn-1","extra":true}]}),
        ] {
            assert!(
                live_snapshot_requests(&invalid, Some("turn-1")).is_err(),
                "{invalid}"
            );
        }
        assert!(live_snapshot_requests(&snapshot, None).is_err());
        assert!(live_snapshot_requests(
            &json!({"pendingRuntimeRequests":vec![request;1_025]}),
            Some("turn-1")
        )
        .is_err());
        assert!(
            live_snapshot_requests(&json!({"pendingRuntimeRequests":[]}), None)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn turn_controls_require_an_admitted_agent_and_exact_live_capability_fields() {
        use super::*;
        assert_eq!(
            verified_turn_controls(None, "pi").unwrap(),
            AcpxTurnControlCapabilities::default()
        );
        assert!(
            verified_turn_controls(Some(&json!({"steering":true,"queuedFollowUp":true})), "pi")
                .unwrap()
                .steering
        );
        for value in [
            Value::Null,
            json!({}),
            json!({"steering":1,"queuedFollowUp":false}),
            json!({"steering":true,"queuedFollowUp":true,"extra":true}),
        ] {
            assert!(verified_turn_controls(Some(&value), "pi").is_err());
        }
        assert_eq!(
            verified_turn_controls(
                Some(&json!({"steering":true,"queuedFollowUp":false})),
                "claude"
            )
            .unwrap(),
            AcpxTurnControlCapabilities {
                steering: true,
                queued_follow_up: false,
            }
        );
        assert_eq!(
            verified_turn_controls(
                Some(&json!({"steering":true,"queuedFollowUp":true})),
                "claude"
            )
            .unwrap(),
            AcpxTurnControlCapabilities {
                steering: true,
                queued_follow_up: false,
            }
        );
        assert_eq!(
            verified_turn_controls(
                Some(&json!({"steering":true,"queuedFollowUp":true})),
                "grok"
            )
            .unwrap(),
            AcpxTurnControlCapabilities {
                steering: true,
                queued_follow_up: false,
            }
        );
        assert_eq!(
            verified_turn_controls(
                Some(&json!({"steering":true,"queuedFollowUp":false})),
                "grok"
            )
            .unwrap(),
            AcpxTurnControlCapabilities {
                steering: true,
                queued_follow_up: false,
            }
        );
        for agent in ["codex", "cursor", "copilot"] {
            assert_eq!(
                verified_turn_controls(
                    Some(&json!({"steering":true,"queuedFollowUp":true})),
                    agent
                )
                .unwrap(),
                AcpxTurnControlCapabilities {
                    steering: false,
                    queued_follow_up: false,
                }
            );
        }
    }

    use super::*;

    #[test]
    fn sidecar_catalog_leaves_reserved_terminal_tools_to_the_trusted_bridge() {
        let mut operations = vec![AuthorizedTool {
            operation_id: "get_task_context".to_owned(),
            version: 1,
            description: "Read the task context.".to_owned(),
            input_schema: json!({"type":"object"}),
            response_schema: json!({"type":"object"}),
        }];
        for name in [PRP_BLOCK_TOOL_NAME, PRP_COMPLETION_TOOL_NAME] {
            operations.push(AuthorizedTool {
                operation_id: name.to_owned(),
                version: 1,
                description: "Trusted terminal operation.".to_owned(),
                input_schema: json!({"type":"object"}),
                response_schema: json!({"type":"object"}),
            });
        }
        let run_tool_set = AuthorizedToolSet {
            schema: TOOL_SET_SCHEMA.to_owned(),
            schema_version: 1,
            catalog_digest: authorized_tool_catalog_digest(&operations).unwrap(),
            operations,
        };

        let sidecar_tools = sidecar_run_tool_operations(&run_tool_set);
        assert_eq!(
            sidecar_tools
                .iter()
                .filter_map(|tool| tool.get("name").and_then(Value::as_str))
                .collect::<Vec<_>>(),
            vec!["get_task_context"]
        );
        assert_eq!(run_tool_set.operations.len(), 3);
        assert_eq!(
            sidecar_tools[0],
            json!({
                "name": "get_task_context",
                "description": "Read the task context.",
                "inputSchema": {"type":"object"},
            })
        );
        assert!(sidecar_tools[0].get("operationId").is_none());
    }
}

#[cfg(test)]
mod permission_mode_tests {
    use super::AcpxPermissionMode;

    #[test]
    fn paperclip_permission_mode_round_trips_without_widening_legacy_modes() {
        for (name, mode) in [
            ("approve-paperclip", AcpxPermissionMode::ApprovePaperclip),
            ("approve-reads", AcpxPermissionMode::ApproveReads),
            ("approve-all", AcpxPermissionMode::ApproveAll),
            ("deny-all", AcpxPermissionMode::DenyAll),
        ] {
            let value = serde_json::json!(name);
            assert_eq!(
                serde_json::from_value::<AcpxPermissionMode>(value.clone()).unwrap(),
                mode
            );
            assert_eq!(serde_json::to_value(mode).unwrap(), value);
        }
        assert!(
            serde_json::from_value::<AcpxPermissionMode>(serde_json::json!("unknown")).is_err()
        );
    }
}

#[cfg(test)]
mod mode_tests {
    use super::*;

    fn config() -> AcpxProviderSessionConfig {
        let operations = Vec::new();
        AcpxProviderSessionConfig {
            candidate_admission: None,
            transport: AcpxSidecarTransportConfig {
                command: std::env::current_exe().unwrap(),
                args: Vec::new(),
                verified_launch: None,
                request_timeout: Duration::from_secs(1),
                shutdown_grace: Duration::from_millis(100),
            },
            agent: "cursor".to_owned(),
            model: "explicit-model".to_owned(),
            run_id: "run-1".to_owned(),
            catalog_revision: 1,
            runtime_directory: std::env::temp_dir(),
            harness_state_directory: None,
            normalized_session_id: "session-1".to_owned(),
            working_directory: std::env::temp_dir(),
            permission_mode: AcpxPermissionMode::ApproveReads,
            mode: Some("plan".to_owned()),
            pi_thinking_level: None,
            claude_effort: None,
            grok_effort: None,
            grok_disable_web_search: None,
            permission_mode_pinned: true,
            provider_policy: Some(AcpxProviderRuntimePolicy { read_only: false }),
            system_instructions: String::new(),
            runtime_context: Value::Null,
            tool_set: AuthorizedToolSet {
                schema: TOOL_SET_SCHEMA.to_owned(),
                schema_version: 1,
                catalog_digest: authorized_tool_catalog_digest(&operations).unwrap(),
                operations,
            },
            expected_identity: None,
        }
    }
    fn identity() -> AcpxProviderSessionIdentity {
        AcpxProviderSessionIdentity {
            kind: "acpx".to_owned(),
            normalized_session_id: "session-1".to_owned(),
            acpx_record_id: "record-1".to_owned(),
            backend_session_id: "backend-1".to_owned(),
            agent_session_id: "agent-1".to_owned(),
            profile_digest: format!("sha256:{}", "1".repeat(64)),
            workspace_digest: format!("sha256:{}", "2".repeat(64)),
            requested_model: "explicit-model".to_owned(),
            effective_model: "explicit-model".to_owned(),
            permission_mode: Some(AcpxPermissionMode::ApproveReads),
            mode: Some("plan".to_owned()),
            pi_thinking_level: None,
            claude_effort: None,
            grok_effort: None,
            grok_disable_web_search: None,
            provider_lifetime_fence_candidates: [60_001, 60_002, 60_003],
        }
    }

    #[cfg(unix)]
    fn snapshot_wire_session(
        prior_events: &[crate::acpx_sidecar_transport::AcpxSidecarEvent],
        new_events: &[crate::acpx_sidecar_transport::AcpxSidecarEvent],
        foreign_session: bool,
    ) -> AcpxProviderSession {
        let mut cfg = config();
        let identity = identity();
        let mut snapshot_identity = identity.clone();
        if foreign_session {
            snapshot_identity.acpx_record_id = "foreign-record".to_owned();
        }
        let reply = |id, result| {
            json!({"protocolVersion":GENERATED_ACPX_SIDECAR_PROTOCOL_VERSION,
            "id":id,"ok":true,"result":result})
        };
        let print = |value: Value| {
            format!(
                "printf '%s\\n' '{}'\n",
                value.to_string().replace('\'', "'\"'\"'")
            )
        };
        let mut script = String::new();
        for (id, events, result) in [
            (
                1,
                prior_events,
                json!({"schema":"paperclip.session_goal.snapshot.v1","providerRevision":2,"goal":null,"workingNow":false}),
            ),
            (
                2,
                new_events,
                json!({"identity":snapshot_identity,"runId":"run-1","turnId":null,
                "pendingToolCount":0,"pendingInputCount":0,"pendingRuntimeRequests":[]}),
            ),
            (3, &[][..], json!({"closed":true})),
        ] {
            script.push_str("IFS= read -r request_line\n");
            for event in events {
                let event_type = match event.event_type {
                    GeneratedAcpxSidecarEventType::RuntimeGoal => "runtime.goal",
                    GeneratedAcpxSidecarEventType::RuntimeDiagnostic => "runtime.diagnostic",
                    _ => panic!("unsupported fixture event"),
                };
                script.push_str(&print(
                    json!({"protocolVersion":GENERATED_ACPX_SIDECAR_PROTOCOL_VERSION,
                    "sequence":event.sequence,"eventType":event_type,"runId":event.run_id,
                    "turnId":event.turn_id,"payload":event.payload}),
                ));
            }
            script.push_str(&print(reply(id, result)));
        }
        cfg.transport.command = PathBuf::from("/bin/sh");
        cfg.transport.args = vec!["-c".to_owned(), script];
        let transport = AcpxSidecarTransport::start_for_agent(&cfg.transport, &cfg.agent).unwrap();
        AcpxProviderSession {
            transport,
            state: AcpxProviderState::new(&cfg.run_id).unwrap(),
            identity,
            tool_bridge: ProviderToolBridge::default(),
            reserved_tool_bridge: ProviderToolBridge::default(),
            turn_controls: AcpxTurnControlCapabilities::default(),
            initial_goal: None,
            catalog_revision: cfg.catalog_revision,
            working_directory: cfg.working_directory.clone(),
            config: cfg,
            closed: false,
            failure: None,
            transport_terminated: false,
            rejected_start_resumable: false,
            runtime_retired: false,
            cancelled_turn_id: None,
            completed_turn_observed: false,
            quiet_turn_observed: false,
            continues_in_process: false,
            turn_start_replaced_provider: false,
            provider_turn_offer: None,
            run_result_reported: None,
            generation_has_run_turn: false,
            restarted_after_turn_from: None,
            held_tool_rejections: None,
            prepared_generation: None,
        }
    }

    #[cfg(unix)]
    fn wire_goal(
        sequence: u64,
        revision: Option<u64>,
        status: &str,
    ) -> crate::acpx_sidecar_transport::AcpxSidecarEvent {
        crate::acpx_sidecar_transport::AcpxSidecarEvent {
            sequence,
            event_type: GeneratedAcpxSidecarEventType::RuntimeGoal,
            run_id: Some("run-1".to_owned()),
            turn_id: None,
            payload: json!({"schema":"paperclip.session_goal.snapshot.v1","providerRevision":revision,
                "goal":{"status":status,"workingNow":false},"workingNow":false}),
        }
    }

    #[test]
    #[cfg(unix)]
    fn dormant_snapshot_rejects_new_active_goals_regardless_of_revision() {
        for (revision, status) in [
            (Some(3), "active"),
            (Some(2), "active"),
            (Some(1), "active"),
            (None, "active"),
            (Some(3), "unknown"),
        ] {
            let events = vec![wire_goal(1, revision, status)];
            let mut session = snapshot_wire_session(&[], &events, false);
            let error = session.verify_dormant_session().unwrap_err();
            assert!(error.to_string().contains("during its snapshot"), "{error}");
            assert_eq!(
                session
                    .transport
                    .buffered_events()
                    .cloned()
                    .collect::<Vec<_>>(),
                events
            );
            session.shutdown("test complete").unwrap();
        }
    }

    #[test]
    #[cfg(unix)]
    fn dormant_snapshot_preserves_prior_and_benign_new_events_for_polling() {
        let events = vec![
            crate::acpx_sidecar_transport::AcpxSidecarEvent {
                sequence: 1,
                event_type: GeneratedAcpxSidecarEventType::RuntimeDiagnostic,
                run_id: Some("run-1".to_owned()),
                turn_id: None,
                payload: json!({"code":"probe-observation","message":"Retained observation"}),
            },
            wire_goal(2, Some(1), "active"),
            wire_goal(3, Some(3), "paused"),
        ];
        let mut session = snapshot_wire_session(&events[..2], &events[2..], false);
        session.verify_dormant_session().unwrap();
        assert_eq!(
            session
                .transport
                .buffered_events()
                .cloned()
                .collect::<Vec<_>>(),
            events
        );
        for expected in &events {
            let delivered = session.poll_event(Duration::ZERO).unwrap().unwrap();
            if expected.event_type == GeneratedAcpxSidecarEventType::RuntimeGoal {
                assert!(
                    matches!(&delivered[..], [AcpxProviderStateEvent::Goal(goal)] if goal == &expected.payload)
                );
            } else {
                assert_eq!(delivered.len(), 1);
            }
        }
        assert!(session.poll_event(Duration::ZERO).unwrap().is_none());
        session.shutdown("test complete").unwrap();
    }

    #[test]
    #[cfg(unix)]
    fn dormant_snapshot_requires_the_same_run_and_session() {
        for foreign_session in [false, true] {
            let mut event = wire_goal(1, Some(3), "paused");
            if !foreign_session {
                event.run_id = Some("foreign-run".to_owned());
            }
            let mut session = snapshot_wire_session(&[], &[event], foreign_session);
            let error = session.verify_dormant_session().unwrap_err();
            assert!(
                error.to_string().contains(if foreign_session {
                    "identity"
                } else {
                    "stale run"
                }),
                "{error}"
            );
            session.shutdown("test complete").unwrap();
        }
    }
    #[test]
    fn released_antigravity_launches_with_explicit_policy_and_without_candidate_grant() {
        let mut config = config();
        config.agent = "antigravity".to_owned();
        config.mode = None;
        config.pi_thinking_level = None;
        config.validate().unwrap();
        assert!(initialize_params(&config)
            .get("candidateAdmission")
            .is_none());
        assert!(session_open_params(&config, &[])
            .get("candidateAdmission")
            .is_none());
        // A /swarm turn keeps no candidate grant and names its provider mode;
        // the sidecar, not the Runner, decides which agent modes it accepts.
        let mut swarm = config.clone();
        swarm.mode = Some("swarm".to_owned());
        swarm.validate().unwrap();
        assert_eq!(session_open_params(&swarm, &[])["mode"], json!("swarm"));
        assert!(session_open_params(&swarm, &[])
            .get("candidateAdmission")
            .is_none());
        // Released Antigravity refuses any injected candidate grant.
        let admission = crate::acpx_candidate_admission::test_admission(
            &config.run_id,
            &config.normalized_session_id,
        );
        let mut granted = config.clone();
        granted.candidate_admission = Some(admission);
        assert!(granted.validate().is_err());
    }

    #[test]
    fn model_is_explicit_and_provider_verified_for_every_agent() {
        let mut config = config();
        for agent in ["claude", "codex", "pi", "grok", "cursor", "copilot"] {
            config.agent = agent.to_owned();
            config.pi_thinking_level = if agent == "pi" {
                Some(PiThinkingLevel::Low)
            } else {
                None
            };
            config.model = "custom/model[context=272k,reasoning=medium]".to_owned();
            config.validate().unwrap();
            assert_eq!(
                session_open_params(&config, &[])["model"],
                json!(config.model)
            );
            for invalid in [
                "".to_owned(),
                " ".to_owned(),
                "x".repeat(241),
                "model\0".to_owned(),
            ] {
                config.model = invalid;
                assert!(config.validate().is_err());
            }
        }
    }
    #[test]
    fn mode_is_opaque_bounded_and_not_defaulted_in_rust() {
        let mut config = config();
        // Generic transport accepts ids beyond Cursor's vocabulary and leaves
        // capability checks and native translation to the provider adapter.
        for agent in ["cursor", "copilot"] {
            config.agent = agent.to_owned();
            for mode in [
                None,
                Some("architect".to_owned()),
                Some("custom/build".to_owned()),
            ] {
                config.mode = mode;
                config.validate().unwrap();
            }
        }
        for invalid in [
            "".to_owned(),
            " ".to_owned(),
            "x".repeat(241),
            "plan\0".to_owned(),
        ] {
            config.mode = Some(invalid.clone());
            assert!(config.validate().is_err());
            let mut identity = identity();
            identity.mode = Some(invalid);
            assert!(identity.validate().is_err());
        }
        for invalid in [json!(1), json!({})] {
            let mut value = serde_json::to_value(identity()).unwrap();
            value["mode"] = invalid;
            assert!(serde_json::from_value::<AcpxProviderSessionIdentity>(value).is_err());
        }
    }
    #[test]
    fn open_wire_and_identity_bind_exact_mode() {
        let mut config = config();
        for mode in [
            "agent".to_owned(),
            "architect".to_owned(),
            "custom/build".to_owned(),
        ] {
            config.mode = Some(mode.clone());
            assert_eq!(session_open_params(&config, &[])["mode"], json!(mode));
            let mut identity = identity();
            identity.mode = Some(mode.clone());
            let response = json!({"sidecarPid": 100, "status": {}, "identity": identity});
            assert_eq!(
                verify_open_response(&response, 100, &config).unwrap().mode,
                Some(mode.clone())
            );
            for wrong in [
                None,
                Some("agent".to_owned()),
                Some("plan".to_owned()),
                Some("ask".to_owned()),
            ] {
                if wrong == Some(mode.clone()) {
                    continue;
                }
                let mut changed = response.clone();
                changed["identity"]["mode"] = json!(wrong);
                assert!(verify_open_response(&changed, 100, &config).is_err());
            }
        }
        config.agent = "copilot".to_owned();
        config.mode = None;
        assert!(session_open_params(&config, &[]).get("mode").is_none());
        let mut other = identity();
        other.mode = None;
        assert!(serde_json::to_value(&other).unwrap().get("mode").is_none());
        let response = json!({"sidecarPid": 100, "status": {}, "identity": other});
        verify_open_response(&response, 100, &config).unwrap();
    }
    #[test]
    fn warm_reopen_and_suspension_reject_mode_changes() {
        let mut config = config();
        let identity = identity();
        config.expected_identity = Some(identity.clone());
        config.validate().unwrap();
        config.mode = Some("ask".to_owned());
        assert!(config.validate().is_err());
        let mut changed = identity.clone();
        changed.mode = Some("agent".to_owned());
        assert!(verify_suspend_response(
            &json!({"suspended": true, "identity": changed}),
            &identity
        )
        .is_err());
    }

    fn pi_config() -> AcpxProviderSessionConfig {
        let mut config = config();
        config.agent = "pi".to_owned();
        config.model = "openrouter/deepseek/deepseek-v4-flash-0731".to_owned();
        config.mode = None;
        config.pi_thinking_level = Some(PiThinkingLevel::Low);
        config
    }

    fn pi_identity(config: &AcpxProviderSessionConfig) -> AcpxProviderSessionIdentity {
        let mut identity = identity();
        identity.requested_model = config.model.clone();
        identity.effective_model = config.model.clone();
        identity.mode = None;
        identity.pi_thinking_level = config.pi_thinking_level;
        identity
    }

    #[test]
    fn claude_effort_is_explicit_claude_only_and_forwarded_without_clamping() {
        let mut cfg = config();
        cfg.agent = "claude".to_owned();
        for effort in ["low", "medium", "high", "xhigh", "max"] {
            cfg.claude_effort = Some(effort.to_owned());
            cfg.validate().unwrap();
            assert_eq!(
                session_open_params(&cfg, &[])["claudeEffort"],
                json!(effort)
            );
        }
        cfg.claude_effort = Some("ultra".to_owned());
        assert!(cfg.validate().is_err());
        cfg.claude_effort = Some("high".to_owned());
        cfg.agent = "codex".to_owned();
        assert!(cfg.validate().is_err());
        cfg.claude_effort = None;
        cfg.validate().unwrap();
    }
    #[test]
    fn grok_search_policy_is_grok_only_and_preserves_false_in_the_sidecar() {
        let mut cfg = config();
        cfg.agent = "grok".to_owned();
        for disabled in [true, false] {
            cfg.grok_disable_web_search = Some(disabled);
            cfg.validate().unwrap();
            assert_eq!(
                session_open_params(&cfg, &[])["grokDisableWebSearch"],
                json!(disabled)
            );
        }
        cfg.agent = "codex".to_owned();
        assert!(cfg.validate().is_err());
    }

    #[test]
    fn grok_effort_is_explicit_grok_only_and_forwarded_without_clamping() {
        let mut cfg = config();
        cfg.agent = "grok".to_owned();
        for effort in ["minimal", "low", "medium", "high", "xhigh"] {
            cfg.grok_effort = Some(effort.to_owned());
            cfg.validate().unwrap();
            assert_eq!(session_open_params(&cfg, &[])["grokEffort"], json!(effort));
        }
        cfg.grok_effort = Some("ultra".to_owned());
        assert!(cfg.validate().is_err());
        cfg.grok_effort = Some("high".to_owned());
        cfg.agent = "codex".to_owned();
        assert!(cfg.validate().is_err());
        cfg.grok_effort = None;
        cfg.validate().unwrap();
    }

    #[test]
    fn pi_thinking_level_is_closed_explicit_and_pi_only() {
        for (name, level) in [
            ("off", PiThinkingLevel::Off),
            ("low", PiThinkingLevel::Low),
            ("high", PiThinkingLevel::High),
            ("max", PiThinkingLevel::Max),
        ] {
            assert_eq!(
                serde_json::from_value::<PiThinkingLevel>(json!(name)).unwrap(),
                level
            );
            assert_eq!(serde_json::to_value(level).unwrap(), json!(name));
        }
        for value in [
            json!("medium"),
            json!("minimal"),
            json!("xhigh"),
            json!("Low"),
            json!(" low"),
            json!(null),
            json!(1),
        ] {
            assert!(serde_json::from_value::<PiThinkingLevel>(value).is_err());
        }
        let mut config = pi_config();
        config.validate().unwrap();
        config.pi_thinking_level = None;
        assert!(config.validate().is_err());
        config = self::config();
        config.pi_thinking_level = Some(PiThinkingLevel::Low);
        assert!(config.validate().is_err());
        config.pi_thinking_level = None;
        config.validate().unwrap();
    }

    #[test]
    fn pi_thinking_open_requires_exact_effective_ack_for_every_level() {
        let mut config = pi_config();
        for level in [
            PiThinkingLevel::Off,
            PiThinkingLevel::Low,
            PiThinkingLevel::High,
            PiThinkingLevel::Max,
        ] {
            config.pi_thinking_level = Some(level);
            assert_eq!(
                session_open_params(&config, &[])["piThinkingLevel"],
                json!(level)
            );
            let identity = pi_identity(&config);
            let response = json!({"sidecarPid": 100, "status": {}, "identity": identity});
            assert_eq!(
                verify_open_response(&response, 100, &config).unwrap(),
                identity
            );
            for wrong in [
                None,
                Some(PiThinkingLevel::Off),
                Some(PiThinkingLevel::Low),
                Some(PiThinkingLevel::High),
                Some(PiThinkingLevel::Max),
            ] {
                if wrong == Some(level) {
                    continue;
                }
                let mut changed = response.clone();
                changed["identity"]["piThinkingLevel"] = json!(wrong);
                assert!(verify_open_response(&changed, 100, &config).is_err());
            }
            let mut missing = response.clone();
            missing["identity"]
                .as_object_mut()
                .unwrap()
                .remove("piThinkingLevel");
            assert!(verify_open_response(&missing, 100, &config).is_err());
            let mut alias = response.clone();
            alias["identity"]["piThinkingLevel"] = json!("medium");
            assert!(verify_open_response(&alias, 100, &config).is_err());
        }
        let non_pi = self::config();
        assert!(session_open_params(&non_pi, &[])
            .get("piThinkingLevel")
            .is_none());
        let mut foreign = identity();
        foreign.pi_thinking_level = Some(PiThinkingLevel::Low);
        assert!(verify_open_response(
            &json!({"sidecarPid":100,"status":{},"identity":foreign}),
            100,
            &non_pi
        )
        .is_err());
    }

    #[test]
    fn pi_thinking_reopen_and_suspend_reject_missing_or_changed_mode() {
        let mut config = pi_config();
        let identity = pi_identity(&config);
        config.expected_identity = Some(identity.clone());
        config.validate().unwrap();
        for level in [None, Some(PiThinkingLevel::High)] {
            let mut old = identity.clone();
            old.pi_thinking_level = level;
            config.expected_identity = Some(old.clone());
            assert!(config.validate().is_err());
            assert!(
                verify_suspend_response(&json!({"suspended":true,"identity":old}), &identity)
                    .is_err()
            );
        }
        config.expected_identity = Some(identity.clone());
        config.pi_thinking_level = Some(PiThinkingLevel::High);
        assert!(config.validate().is_err());
    }

    #[test]
    fn validate_rejects_session_open_payload_exceeding_frame_limit() {
        let mut config = self::config();
        config.system_instructions = "x".repeat(950 * 1024);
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
        config.runtime_context = json!({
            "schema": "paperclip.native-runtime-context.v1",
            "skills": skills,
        });
        let error = config
            .validate()
            .expect_err("950 KiB instructions + 300 skills must fail session.open frame budget")
            .to_string();
        assert!(
            error.contains("frame limit"),
            "expected frame limit error, got: {error}"
        );
    }
}
