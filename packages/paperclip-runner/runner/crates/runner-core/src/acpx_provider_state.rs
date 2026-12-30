use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;

use crate::acpx_event_payload::{
    admit_acpx_event_payload_size, decode_acpx_event, AcpxEventPayload, AcpxRuntimeEventKind,
    AcpxTurnStatus,
};
use crate::acpx_event_scope::AcpxEventScope;
use crate::acpx_sidecar_transport::AcpxSidecarEvent;
use crate::earlier_turn_answers::EarlierTurnAnswers;
use crate::local_runner::LocalRunnerError;
use crate::provider_bridge::ToolResult;
use crate::provider_events::{
    acpx_assistant_item_id, normalize_acpx_progress_message, normalize_acpx_runtime_event,
    NormalizedProviderEvent,
};
use crate::stable_identity::project_acpx_runtime_request_id;

const MAX_ASSISTANT_TEXT_BYTES: usize = 1024 * 1024;
const MAX_PROGRESS_TEXT_BYTES: usize = 128 * 1024;
const MAX_PENDING_TOOLS: usize = 4_096;
const MAX_PENDING_TOOL_INPUT_BYTES: usize = 16 * 1024 * 1024;
const MAX_PENDING_RUNTIME_REQUESTS: usize = 1_024;
const MAX_PENDING_RUNTIME_REQUEST_BYTES: usize = 16 * 1024 * 1024;
pub(crate) const PRP_COMPLETION_TOOL_NAME: &str = "paperclip_finish";
pub(crate) const PRP_BLOCK_TOOL_NAME: &str = "paperclip_block";

pub(crate) fn is_reserved_terminal_operation(operation_id: &str) -> bool {
    matches!(operation_id, PRP_COMPLETION_TOOL_NAME | PRP_BLOCK_TOOL_NAME)
}

#[derive(Clone, Debug, PartialEq)]
pub struct AcpxPendingTool {
    pub operation_id: String,
    pub input: Value,
    pub(crate) input_digest: String,
    input_bytes: usize,
}

#[derive(Clone, Debug, PartialEq)]
pub struct AcpxSemanticResult {
    pub call_id: String,
    pub operation_id: String,
    pub ok: bool,
    pub result: Value,
    pub(crate) result_digest: String,
}

#[derive(Clone, Debug, PartialEq)]
pub enum AcpxProviderStateEvent {
    Activity(NormalizedProviderEvent),
    ToolCall {
        call_id: String,
        operation_id: String,
        input: Value,
    },
    ToolResult(ToolResult),
    PermissionRequest {
        request_id: String,
        kind: String,
        title: String,
        details: Value,
    },
    InputRequest {
        tool_call_id: Option<String>,
        request_id: String,
        question_set: Value,
        origin: Option<Value>,
    },
    RuntimeRequestEnded {
        tool_call_id: Option<String>,
        request_id: String,
        question_set: Option<Value>,
        origin: Option<Value>,
        status: AcpxTurnStatus,
    },
    SemanticResult(AcpxSemanticResult),
    AssistantMessage {
        turn_id: String,
        text: String,
        segment: u64,
    },
    TurnTerminal {
        turn_id: String,
        status: AcpxTurnStatus,
        error: Option<Value>,
    },
    ProviderTurnStarted {
        turn_id: String,
    },
    Process(Value),
    Goal(Value),
    Diagnostic {
        code: String,
        message: String,
    },
}

#[derive(Clone, Debug, PartialEq)]
struct PendingInput {
    tool_call_id: Option<String>,
    runtime_request_id: String,
    value_bytes: usize,
    question_set: Value,
    origin: Option<Value>,
}

/// Reduces validated sidecar events into bounded provider state.
///
/// Raw sidecar values enter only through `accept_event`, which applies run and
/// turn authority before payload decoding. Transport commands remain outside
/// this reducer so callers can commit a pending resolution only after the
/// corresponding sidecar request succeeds.
#[derive(Clone, Debug, PartialEq)]
pub struct AcpxProviderState {
    scope: AcpxEventScope,
    provider_requests: u64,
    plan_revision: u64,
    assistant_text: String,
    assistant_text_segment: u64,
    user_message_read: bool,
    earlier_answers: EarlierTurnAnswers,
    progress_text: String,
    progress_text_truncated: bool,
    progress_item_id: Option<String>,
    progress_segment_count: u64,
    last_flushed_message_id: Option<String>,
    assistant_message_id: Option<String>,
    native_assistant_message: Option<String>,
    native_assistant_message_ids: BTreeSet<String>,
    pending_tools: BTreeMap<String, AcpxPendingTool>,
    pending_tool_input_bytes: usize,
    pending_permissions: BTreeMap<String, (usize, Value)>,
    pending_inputs: BTreeMap<String, PendingInput>,
    pending_runtime_request_bytes: usize,
    semantic_result: Option<AcpxSemanticResult>,
    attempted_turn_controls: BTreeSet<String>,
    history_event_diagnostics: u32,
}

/// History diagnostics recorded per provider state before later ones are
/// dropped silently. History never fails the current turn either way.
const MAX_HISTORY_EVENT_DIAGNOSTICS: u32 = 32;

impl AcpxProviderState {
    pub fn new(run_id: impl Into<String>) -> Result<Self, LocalRunnerError> {
        Ok(Self {
            scope: AcpxEventScope::new(run_id)?,
            provider_requests: 0,
            plan_revision: 0,
            assistant_text: String::new(),
            assistant_text_segment: 0,
            user_message_read: false,
            earlier_answers: EarlierTurnAnswers::default(),
            progress_text: String::new(),
            progress_text_truncated: false,
            progress_item_id: None,
            progress_segment_count: 0,
            last_flushed_message_id: None,
            assistant_message_id: None,
            native_assistant_message: None,
            native_assistant_message_ids: BTreeSet::new(),
            pending_tools: BTreeMap::new(),
            pending_tool_input_bytes: 0,
            pending_permissions: BTreeMap::new(),
            pending_inputs: BTreeMap::new(),
            pending_runtime_request_bytes: 0,
            semantic_result: None,
            attempted_turn_controls: BTreeSet::new(),
            history_event_diagnostics: 0,
        })
    }

    pub fn run_id(&self) -> &str {
        self.scope.run_id()
    }

    pub fn active_turn_id(&self) -> Option<&str> {
        self.scope.active_turn_id()
    }

    /// Rebinds this provider state to a new run in-process while retaining its
    /// settled turn identity tombstones across the live provider process epoch.
    pub fn rebind_run(&mut self, next_run_id: impl Into<String>) -> Result<(), LocalRunnerError> {
        if self.scope.active_turn_id().is_some() || self.has_pending_requests() {
            return Err(LocalRunnerError::invalid(
                "ACPX provider state cannot rebind run while work is active",
            ));
        }
        self.scope.rebind_run(next_run_id)?;
        self.provider_requests = 0;
        self.plan_revision = 0;
        self.assistant_text.clear();
        self.assistant_text_segment = 0;
        self.user_message_read = false;
        self.earlier_answers = EarlierTurnAnswers::default();
        self.progress_text.clear();
        self.progress_text_truncated = false;
        self.progress_item_id = None;
        self.progress_segment_count = 0;
        self.last_flushed_message_id = None;
        self.assistant_message_id = None;
        self.native_assistant_message = None;
        self.native_assistant_message_ids.clear();
        self.semantic_result = None;
        self.attempted_turn_controls.clear();
        self.history_event_diagnostics = 0;
        Ok(())
    }

    pub(crate) fn validate_new_turn_identity(&self, turn_id: &str) -> Result<(), LocalRunnerError> {
        self.scope.validate_new_turn_identity(turn_id)
    }

    pub(crate) fn validate_new_turn_identity_for_provider_restart(
        &self,
        turn_id: &str,
    ) -> Result<(), LocalRunnerError> {
        self.scope
            .validate_new_turn_identity_for_provider_restart(turn_id)
    }

    pub(crate) fn settled_turn_identity_capacity_reached(&self) -> bool {
        self.scope.settled_turn_identity_capacity_reached()
    }

    pub(crate) fn rotate_settled_turn_identities_after_provider_restart(
        &mut self,
    ) -> Result<(), LocalRunnerError> {
        self.scope
            .rotate_settled_turn_identities_after_provider_restart()
    }

    pub fn has_pending_requests(&self) -> bool {
        !self.pending_tools.is_empty()
            || !self.pending_permissions.is_empty()
            || !self.pending_inputs.is_empty()
    }

    pub(crate) fn reserve_turn_control(
        &mut self,
        turn_id: &str,
        control_id: &str,
    ) -> Result<(), LocalRunnerError> {
        if self.active_turn_id() != Some(turn_id) {
            return Err(LocalRunnerError::invalid(
                "ACPX turn control named a stale or inactive turn",
            ));
        }
        if self.attempted_turn_controls.contains(control_id) {
            return Err(LocalRunnerError::invalid(
                "ACPX turn control was already attempted",
            ));
        }
        if self.attempted_turn_controls.len() >= 1024 {
            return Err(LocalRunnerError::invalid("ACPX turn control limit reached"));
        }
        self.attempted_turn_controls.insert(control_id.to_owned());
        Ok(())
    }

    pub fn begin_turn(&mut self, turn_id: impl Into<String>) -> Result<(), LocalRunnerError> {
        if self.scope.active_turn_id().is_some()
            || !self.pending_tools.is_empty()
            || !self.pending_permissions.is_empty()
            || !self.pending_inputs.is_empty()
        {
            return Err(LocalRunnerError::invalid(
                "ACPX provider state cannot start a turn while work is active",
            ));
        }
        let next_provider_requests = self
            .provider_requests
            .checked_add(1)
            .ok_or_else(|| LocalRunnerError::invalid("ACPX provider request count is exhausted"))?;
        self.scope.bind_turn(turn_id)?;
        self.provider_requests = next_provider_requests;
        self.plan_revision = 0;
        self.assistant_text.clear();
        self.assistant_text_segment = 0;
        self.user_message_read = false;
        self.earlier_answers = EarlierTurnAnswers::default();
        self.progress_text.clear();
        self.progress_text_truncated = false;
        self.progress_item_id = None;
        self.progress_segment_count = 0;
        self.last_flushed_message_id = None;
        self.assistant_message_id = None;
        self.native_assistant_message = None;
        self.native_assistant_message_ids.clear();
        self.semantic_result = None;
        self.attempted_turn_controls.clear();
        Ok(())
    }

    pub fn accept_event(
        &mut self,
        event: &AcpxSidecarEvent,
    ) -> Result<Vec<AcpxProviderStateEvent>, LocalRunnerError> {
        if self.scope.names_settled_turn(event) {
            // History still passes payload admission like any other event.
            admit_acpx_event_payload_size(event)?;
            // A late event for a settled turn (for example a sidecar that
            // reports the previous turn after the next one started) is
            // history. Record it; never fail the current turn.
            self.history_event_diagnostics = self.history_event_diagnostics.saturating_add(1);
            if self.history_event_diagnostics > MAX_HISTORY_EVENT_DIAGNOSTICS {
                return Ok(Vec::new());
            }
            return Ok(vec![AcpxProviderStateEvent::Diagnostic {
                code: "stale_generation_event".to_owned(),
                message: format!(
                    "recorded a {:?} event for settled turn {} as history",
                    event.event_type,
                    event.turn_id.as_deref().unwrap_or_default()
                ),
            }]);
        }
        let payload = decode_acpx_event(&self.scope, event)?;
        match payload {
            AcpxEventPayload::RichActivity {
                event_type,
                payload,
            } => {
                let mut events = Vec::new();
                if event_type == "tool.execution.started" {
                    if let Some(turn_id) = event.turn_id.as_deref() {
                        if let Some(progress) = self.flush_progress_text(turn_id) {
                            events.push(progress);
                        }
                    }
                }
                events.push(AcpxProviderStateEvent::Activity(NormalizedProviderEvent {
                    event_type,
                    priority: crate::durable::EventPriority::P1,
                    payload,
                }));
                Ok(events)
            }
            AcpxEventPayload::Runtime {
                kind,
                tool_operation,
                payload,
                semantic_result_digest,
            } => self.accept_runtime_event(
                event,
                kind,
                tool_operation,
                payload,
                semantic_result_digest,
            ),
            AcpxEventPayload::PermissionRequested {
                request_id,
                kind,
                title,
                details,
            } => {
                let value_bytes = value_bytes(&details)?;
                self.admit_runtime_request(&request_id, value_bytes)?;
                if self
                    .pending_inputs
                    .values()
                    .any(|pending| pending.runtime_request_id == request_id)
                {
                    return Err(LocalRunnerError::invalid(
                        "ACPX permission request identity collides with a pending input projection",
                    ));
                }
                self.pending_permissions
                    .insert(request_id.clone(), (value_bytes, details.clone()));
                self.pending_runtime_request_bytes += value_bytes;
                Ok(vec![AcpxProviderStateEvent::PermissionRequest {
                    request_id,
                    kind,
                    title,
                    details,
                }])
            }
            AcpxEventPayload::InputRequested {
                tool_call_id,
                request_id,
                question_set,
                origin,
            } => {
                let value_bytes = value_bytes(&question_set)?
                    + tool_call_id.as_ref().map(|value| value.len()).unwrap_or(0)
                    + origin.as_ref().map(value_bytes).transpose()?.unwrap_or(0);
                self.admit_runtime_request(&request_id, value_bytes)?;
                let runtime_request_id = project_acpx_runtime_request_id(&request_id)
                    .expect("a decoded ACPX input request has a bounded identity");
                if self
                    .pending_inputs
                    .values()
                    .any(|pending| pending.runtime_request_id == runtime_request_id)
                    || self.pending_permissions.contains_key(&runtime_request_id)
                {
                    return Err(LocalRunnerError::invalid(
                        "ACPX input request identity collides after durable projection",
                    ));
                }
                if self
                    .pending_inputs
                    .insert(
                        request_id.clone(),
                        PendingInput {
                            tool_call_id: tool_call_id.clone(),
                            runtime_request_id,
                            value_bytes,
                            question_set: question_set.clone(),
                            origin: origin.clone(),
                        },
                    )
                    .is_some()
                {
                    return Err(LocalRunnerError::invalid(
                        "ACPX reused a pending input request id",
                    ));
                }
                self.pending_runtime_request_bytes += value_bytes;
                Ok(vec![AcpxProviderStateEvent::InputRequest {
                    tool_call_id,
                    request_id,
                    question_set,
                    origin,
                }])
            }
            AcpxEventPayload::ToolCalled {
                call_id,
                operation_id,
                input,
                input_digest,
            } => {
                let input_bytes = value_bytes(&input)?;
                if self.pending_tools.len() >= MAX_PENDING_TOOLS
                    || self
                        .pending_tool_input_bytes
                        .checked_add(input_bytes)
                        .is_none_or(|bytes| bytes > MAX_PENDING_TOOL_INPUT_BYTES)
                {
                    return Err(LocalRunnerError::invalid(
                        "ACPX pending tool calls exceed their bounded capacity",
                    ));
                }
                if self.pending_tools.contains_key(&call_id) {
                    return Err(LocalRunnerError::invalid(
                        "ACPX reused a pending tool call id",
                    ));
                }
                self.pending_tools.insert(
                    call_id.clone(),
                    AcpxPendingTool {
                        operation_id: operation_id.clone(),
                        input: input.clone(),
                        input_digest,
                        input_bytes,
                    },
                );
                self.pending_tool_input_bytes += input_bytes;
                let mut events = Vec::new();
                if let Some(turn_id) = event.turn_id.as_deref() {
                    if let Some(progress) = self.flush_progress_text(turn_id) {
                        events.push(progress);
                    }
                }
                events.push(AcpxProviderStateEvent::ToolCall {
                    call_id,
                    operation_id,
                    input,
                });
                Ok(events)
            }
            AcpxEventPayload::TurnTerminal { status, error } => {
                if status == AcpxTurnStatus::Completed && self.native_assistant_message.is_some() {
                    return Err(LocalRunnerError::invalid(
                        "ACP assistant message ended without its native boundary",
                    ));
                }
                let turn_id = event
                    .turn_id
                    .as_deref()
                    .expect("a decoded terminal event has a turn binding")
                    .to_owned();
                self.scope.clear_turn(&turn_id)?;
                let mut events = self.end_pending_runtime_requests(status);
                // Dispatched semantic effects outlive the provider turn. Their
                // authority results, not this terminal event, retire them.
                let final_text = self
                    .earlier_answers
                    .final_text(std::mem::take(&mut self.assistant_text));
                if status == AcpxTurnStatus::Completed && !final_text.is_empty() {
                    events.push(AcpxProviderStateEvent::AssistantMessage {
                        turn_id: turn_id.clone(),
                        text: final_text,
                        segment: self.assistant_text_segment,
                    });
                }
                self.assistant_text_segment = 0;
                self.progress_text.clear();
                self.progress_text_truncated = false;
                self.progress_segment_count = 0;
                self.assistant_message_id = None;
                self.native_assistant_message = None;
                self.native_assistant_message_ids.clear();
                events.push(AcpxProviderStateEvent::TurnTerminal {
                    turn_id,
                    status,
                    error,
                });
                Ok(events)
            }
            AcpxEventPayload::Process { details } => {
                Ok(vec![AcpxProviderStateEvent::Process(details)])
            }
            AcpxEventPayload::Goal { details } => Ok(vec![AcpxProviderStateEvent::Goal(details)]),
            AcpxEventPayload::Diagnostic { code, message } => {
                Ok(vec![AcpxProviderStateEvent::Diagnostic { code, message }])
            }
        }
    }

    pub fn pending_tool(&self, call_id: &str) -> Option<&AcpxPendingTool> {
        self.pending_tools.get(call_id)
    }

    pub fn has_pending_tools(&self) -> bool {
        !self.pending_tools.is_empty()
    }

    pub fn complete_tool(
        &mut self,
        call_id: &str,
        operation_id: &str,
    ) -> Result<(), LocalRunnerError> {
        let pending = self.pending_tools.get(call_id).ok_or_else(|| {
            LocalRunnerError::invalid("ACPX tool result has no pending sidecar call")
        })?;
        if pending.operation_id != operation_id {
            return Err(LocalRunnerError::invalid(
                "ACPX tool result operation mismatch",
            ));
        }
        let pending = self.pending_tools.remove(call_id).ok_or_else(|| {
            LocalRunnerError::invalid("ACPX pending tool disappeared during completion")
        })?;
        self.pending_tool_input_bytes = self
            .pending_tool_input_bytes
            .saturating_sub(pending.input_bytes);
        Ok(())
    }

    pub fn complete_permission(&mut self, request_id: &str) -> Result<(), LocalRunnerError> {
        let (value_bytes, _) = self.pending_permissions.remove(request_id).ok_or_else(|| {
            LocalRunnerError::invalid("ACPX permission result has no pending request")
        })?;
        self.pending_runtime_request_bytes = self
            .pending_runtime_request_bytes
            .saturating_sub(value_bytes);
        Ok(())
    }

    pub fn pending_permission(&self, request_id: &str) -> Option<&Value> {
        self.pending_permissions
            .get(request_id)
            .map(|(_, details)| details)
    }

    pub fn complete_input(&mut self, request_id: &str) -> Result<(), LocalRunnerError> {
        let provider_request_id = self
            .pending_inputs
            .iter()
            .find_map(|(provider_request_id, pending)| {
                (pending.runtime_request_id == request_id).then(|| provider_request_id.clone())
            })
            .ok_or_else(|| LocalRunnerError::invalid("ACPX input result has no pending request"))?;
        let pending = self
            .pending_inputs
            .remove(&provider_request_id)
            .ok_or_else(|| LocalRunnerError::invalid("ACPX input result has no pending request"))?;
        self.pending_runtime_request_bytes = self
            .pending_runtime_request_bytes
            .saturating_sub(pending.value_bytes);
        Ok(())
    }

    pub fn pending_question_set(&self, request_id: &str) -> Option<&Value> {
        self.pending_inputs
            .values()
            .find(|pending| pending.runtime_request_id == request_id)
            .map(|pending| &pending.question_set)
    }

    pub(crate) fn pending_provider_input_request_id(&self, request_id: &str) -> Option<&str> {
        self.pending_inputs
            .iter()
            .find(|(_, pending)| pending.runtime_request_id == request_id)
            .map(|(provider_request_id, _)| provider_request_id.as_str())
    }

    pub fn semantic_result(&self) -> Option<&AcpxSemanticResult> {
        self.semantic_result.as_ref()
    }

    fn accept_runtime_event(
        &mut self,
        event: &AcpxSidecarEvent,
        kind: AcpxRuntimeEventKind,
        tool_operation: Option<&'static str>,
        mut payload: Value,
        semantic_result_digest: Option<String>,
    ) -> Result<Vec<AcpxProviderStateEvent>, LocalRunnerError> {
        let next_plan_revision = if kind == AcpxRuntimeEventKind::Plan {
            let revision = self
                .plan_revision
                .checked_add(1)
                .ok_or_else(|| LocalRunnerError::invalid("ACPX plan revision is exhausted"))?;
            payload
                .as_object_mut()
                .expect("a decoded ACPX runtime plan is an object")
                .insert("revision".to_owned(), Value::from(revision));
            Some(revision)
        } else {
            None
        };
        let mut flushed_progress = Vec::new();
        let mut assistant_delta_item_id: Option<String> = None;
        if kind == AcpxRuntimeEventKind::TextDelta
            && payload.get("piMessageHistory").and_then(Value::as_bool) != Some(true)
            && payload
                .get("assistantMessageHistory")
                .and_then(Value::as_bool)
                != Some(true)
        {
            let provider_message_id = payload
                .get("messageId")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .map(str::to_owned);
            let starts_new_message = provider_message_id.as_ref().is_some_and(|message_id| {
                self.assistant_message_id
                    .as_ref()
                    .is_some_and(|current| current != message_id)
            });
            let raw_text = payload
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let mut native_boundary_clears = false;
            if payload.get("assistantMessageBoundary").is_some()
                && payload.get("piMessageBoundary").is_some()
            {
                return Err(LocalRunnerError::invalid(
                    "ACP assistant boundary has ambiguous representations",
                ));
            }
            if let Some(boundary) = payload
                .get("assistantMessageBoundary")
                .or_else(|| payload.get("piMessageBoundary"))
            {
                let phase = boundary.get("phase").and_then(Value::as_str);
                let reason = boundary.get("stopReason").and_then(Value::as_str);
                if !raw_text.is_empty() || provider_message_id.is_none() {
                    return Err(LocalRunnerError::invalid(
                        "ACP assistant boundary contains invalid content or identity",
                    ));
                }
                match phase {
                    Some("start")
                        if self.native_assistant_message.is_none() && reason.is_none() =>
                    {
                        if self.native_assistant_message_ids.len() >= 4096
                            || !self
                                .native_assistant_message_ids
                                .insert(provider_message_id.clone().unwrap())
                        {
                            return Err(LocalRunnerError::invalid(
                                "ACP assistant identity is duplicated or exceeds its bound",
                            ));
                        }
                        self.native_assistant_message = provider_message_id.clone();
                        native_boundary_clears = true;
                    }
                    Some("end")
                        if self.native_assistant_message.is_some()
                            && self.native_assistant_message == provider_message_id =>
                    {
                        if !matches!(
                            reason,
                            Some("stop" | "length" | "toolUse" | "error" | "aborted")
                        ) {
                            return Err(LocalRunnerError::invalid(
                                "ACP assistant stop reason is invalid",
                            ));
                        }
                        self.native_assistant_message = None;
                        native_boundary_clears = !matches!(reason, Some("stop" | "length"));
                    }
                    _ => {
                        return Err(LocalRunnerError::invalid(
                            "ACP assistant boundaries are out of order",
                        ))
                    }
                }
            } else if !self.native_assistant_message_ids.is_empty()
                && (self.native_assistant_message.is_none()
                    || self.native_assistant_message != provider_message_id)
            {
                return Err(LocalRunnerError::invalid(
                    "ACP assistant delta has no matching native message",
                ));
            }
            // ACP can produce more than one assistant message in a turn. All
            // deltas remain durable progress, but only the latest compatible
            // provider message is eligible to become the terminal reply.
            // Folding earlier messages into it duplicates the transcript in
            // the task UI and can promote intermediate prose as final output.
            let answers_user_message =
                !raw_text.is_empty() && std::mem::take(&mut self.user_message_read);
            if starts_new_message || native_boundary_clears || answers_user_message {
                if let Some(turn_id) = event.turn_id.as_deref() {
                    if let Some(progress) = self.flush_progress_text(turn_id) {
                        flushed_progress.push(progress);
                    }
                }
                self.assistant_text.clear();
                self.assistant_text_segment = self.progress_segment_count;
            }
            if self
                .assistant_text
                .len()
                .checked_add(raw_text.len())
                .is_none_or(|bytes| bytes > MAX_ASSISTANT_TEXT_BYTES)
            {
                return Err(LocalRunnerError::invalid(
                    "ACPX assistant text exceeds its retained limit",
                ));
            }
            if !raw_text.is_empty() {
                self.assistant_text_segment = self.progress_segment_count;
            }
            self.assistant_text.push_str(raw_text);
            self.earlier_answers
                .observe_text(raw_text, starts_new_message || native_boundary_clears);
            if let Some(turn_id) = event.turn_id.as_deref() {
                let message_id_str = provider_message_id.as_deref().unwrap_or_default();
                let reuse_message_id = !message_id_str.is_empty()
                    && self.last_flushed_message_id.as_deref() == Some(message_id_str);
                let item_id = acpx_assistant_item_id(
                    message_id_str,
                    turn_id,
                    self.progress_segment_count,
                    reuse_message_id,
                );
                if !raw_text.is_empty() {
                    self.append_progress_text(raw_text);
                    self.progress_item_id = Some(item_id.clone());
                }
                assistant_delta_item_id = Some(item_id);
            } else {
                self.append_progress_text(raw_text);
            }
            if provider_message_id.is_some() {
                self.assistant_message_id = provider_message_id;
            }
        } else if payload.get("userInputRead").and_then(Value::as_bool) == Some(true) {
            self.user_message_read = true;
            self.earlier_answers.before_next_message();
        } else if kind == AcpxRuntimeEventKind::ToolCall {
            self.earlier_answers.observe_tool(&payload);
            if let Some(turn_id) = event.turn_id.as_deref() {
                if let Some(progress) = self.flush_progress_text(turn_id) {
                    flushed_progress.push(progress);
                }
            }
        }
        if kind == AcpxRuntimeEventKind::SemanticResult {
            let result = AcpxSemanticResult {
                call_id: payload
                    .get("callId")
                    .and_then(Value::as_str)
                    .expect("decoded ACPX semantic result has a call id")
                    .to_owned(),
                operation_id: payload
                    .get("operationId")
                    .and_then(Value::as_str)
                    .expect("decoded ACPX semantic result has an operation id")
                    .to_owned(),
                ok: payload
                    .get("ok")
                    .and_then(Value::as_bool)
                    .expect("decoded ACPX semantic result has an outcome"),
                result: payload
                    .get("result")
                    .expect("decoded ACPX semantic result has a result")
                    .clone(),
                result_digest: semantic_result_digest
                    .expect("decoded ACPX semantic result has a raw correlation digest"),
            };
            if is_reserved_terminal_operation(&result.operation_id) {
                return match self.semantic_result.as_ref() {
                    None => {
                        self.semantic_result = Some(result.clone());
                        Ok(vec![AcpxProviderStateEvent::SemanticResult(result)])
                    }
                    Some(existing) if existing == &result => Ok(Vec::new()),
                    Some(_) => Err(LocalRunnerError::invalid(
                        "ACPX emitted conflicting terminal semantic results for one turn",
                    )),
                };
            }
            // Dynamic results are independently authorized and deduplicated
            // by call ID in ProviderToolBridge. They must not compete for the
            // turn-wide terminal-result slot.
            return Ok(vec![AcpxProviderStateEvent::SemanticResult(result)]);
        }
        let turn_id = event
            .turn_id
            .as_deref()
            .expect("a decoded runtime event has a turn binding");
        let fallback_item_id = format!("acpx-event-{}", event.sequence);
        let mut events = normalize_acpx_runtime_event(
            kind,
            &payload,
            tool_operation,
            &fallback_item_id,
            turn_id,
            self.provider_requests,
        );
        if let Some(item_id) = assistant_delta_item_id {
            for normalized in &mut events {
                if normalized.event_type == "item.delta" {
                    if let Some(obj) = normalized.payload.as_object_mut() {
                        obj.insert("itemId".to_owned(), Value::String(item_id.clone()));
                        if self.progress_segment_count > 0 {
                            obj.insert(
                                "progressSegment".to_owned(),
                                Value::from(self.progress_segment_count),
                            );
                        }
                    }
                }
            }
        }
        if let Some(revision) = next_plan_revision {
            self.plan_revision = revision;
        }
        flushed_progress.extend(events.into_iter().map(AcpxProviderStateEvent::Activity));
        Ok(flushed_progress)
    }

    fn append_progress_text(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        if self.progress_text_truncated || self.progress_text.len() >= MAX_PROGRESS_TEXT_BYTES {
            self.progress_text_truncated = true;
            return;
        }
        let remaining = MAX_PROGRESS_TEXT_BYTES - self.progress_text.len();
        if text.len() <= remaining {
            self.progress_text.push_str(text);
        } else {
            self.progress_text_truncated = true;
            self.progress_text.clear();
        }
    }

    fn flush_progress_text(&mut self, turn_id: &str) -> Option<AcpxProviderStateEvent> {
        let text = std::mem::take(&mut self.progress_text);
        let truncated = std::mem::take(&mut self.progress_text_truncated);
        let item_id = self.progress_item_id.take();
        if !truncated && text.trim().is_empty() {
            return None;
        }
        let segment = self.progress_segment_count;
        let item_id = item_id.unwrap_or_else(|| {
            acpx_assistant_item_id(
                self.assistant_message_id.as_deref().unwrap_or_default(),
                turn_id,
                segment,
                false,
            )
        });
        self.last_flushed_message_id = self.assistant_message_id.clone();
        self.progress_segment_count = self.progress_segment_count.saturating_add(1);
        if truncated {
            return None;
        }
        let mut progress_event = normalize_acpx_progress_message(&item_id, &text)?;
        if segment > 0 {
            if let Some(obj) = progress_event.payload.as_object_mut() {
                obj.insert("progressSegment".to_owned(), Value::from(segment));
            }
        }
        Some(AcpxProviderStateEvent::Activity(progress_event))
    }

    fn admit_runtime_request(
        &self,
        request_id: &str,
        value_bytes: usize,
    ) -> Result<(), LocalRunnerError> {
        if self.pending_permissions.contains_key(request_id)
            || self.pending_inputs.contains_key(request_id)
        {
            return Err(LocalRunnerError::invalid(
                "ACPX reused a pending runtime request id",
            ));
        }
        if self.pending_permissions.len() + self.pending_inputs.len()
            >= MAX_PENDING_RUNTIME_REQUESTS
            || self
                .pending_runtime_request_bytes
                .checked_add(value_bytes)
                .is_none_or(|bytes| bytes > MAX_PENDING_RUNTIME_REQUEST_BYTES)
        {
            return Err(LocalRunnerError::invalid(
                "ACPX pending runtime requests exceed their bounded capacity",
            ));
        }
        Ok(())
    }

    pub(crate) fn end_pending_runtime_requests(
        &mut self,
        status: AcpxTurnStatus,
    ) -> Vec<AcpxProviderStateEvent> {
        let mut events = Vec::new();
        for (request_id, _) in std::mem::take(&mut self.pending_permissions) {
            events.push(AcpxProviderStateEvent::RuntimeRequestEnded {
                request_id,
                question_set: None,
                tool_call_id: None,
                origin: None,
                status,
            });
        }
        for (request_id, pending) in std::mem::take(&mut self.pending_inputs) {
            events.push(AcpxProviderStateEvent::RuntimeRequestEnded {
                request_id,
                question_set: Some(pending.question_set),
                tool_call_id: pending.tool_call_id,
                origin: pending.origin,
                status,
            });
        }
        self.pending_runtime_request_bytes = 0;
        events
    }

    pub(crate) fn pending_tool_count(&self) -> usize {
        self.pending_tools.len()
    }
}

fn value_bytes(value: &Value) -> Result<usize, LocalRunnerError> {
    serde_json::to_vec(value)
        .map(|value| value.len())
        .map_err(|error| {
            LocalRunnerError::invalid(format!("ACPX retained value is invalid: {error}"))
        })
}
