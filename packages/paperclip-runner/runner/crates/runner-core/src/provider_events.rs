use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::acpx_event_payload::{AcpxRuntimeEventKind, AcpxTurnStatus};
use crate::acpx_provider_state::{is_reserved_terminal_operation, AcpxProviderStateEvent};
use crate::durable::{redact_sensitive_text_values, redact_text, sanitize_value, EventPriority};
use crate::local_runner::LocalRunnerError;
use crate::provider_bridge::{semantic_value_digest, ToolResult};
use crate::stable_identity::{
    is_stable_id, project_acpx_runtime_request_id, DURABLE_STABLE_ID_CHARS, SHORT_STABLE_ID_CHARS,
};

const MAX_TEXT_CHARS: usize = 4_000;
/// A completed final answer is the reply the person receives, not a run-log
/// preview. It keeps its complete (redacted) text up to this transport-safe
/// bound; the durable outbox applies its own frame check.
pub(crate) const MAX_FINAL_AGENT_MESSAGE_CHARS: usize = 32_000;

#[derive(Clone, Debug, PartialEq)]
pub struct NormalizedProviderEvent {
    pub event_type: String,
    pub priority: EventPriority,
    pub payload: Value,
}

/// The facade closes provider-turn authority on its terminal notification.
/// Commit any result synthesized at that boundary before the turn terminal,
/// then publish the run terminal. Already committed semantic results and
/// active goals supply no new result and keep their existing event order.
pub(crate) fn with_terminal_outcome(
    provider_events: Vec<NormalizedProviderEvent>,
    outcome_events: Vec<NormalizedProviderEvent>,
) -> Vec<NormalizedProviderEvent> {
    let (results, terminals): (Vec<_>, Vec<_>) = outcome_events.into_iter().partition(|event| {
        matches!(
            event.event_type.as_str(),
            "run.result.proposed" | "session.failed"
        )
    });
    results
        .into_iter()
        .chain(provider_events)
        .chain(terminals)
        .collect()
}

pub(crate) fn normalized_codex_terminal_event_type(
    method: &str,
    params: &Value,
) -> Option<&'static str> {
    let status = match method {
        "turn/failed" => "failed",
        "turn/cancelled" => "cancelled",
        "turn/interrupted" => "interrupted",
        "turn/completed" => string(
            params
                .pointer("/turn/status")
                .or_else(|| params.get("status")),
        ),
        _ => return None,
    };
    Some(match status {
        "failed" | "error" => "turn.failed",
        "cancelled" | "canceled" => "turn.cancelled",
        "interrupted" | "aborted" => "turn.interrupted",
        _ => "turn.completed",
    })
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AcpxEventProjectionContext {
    pub run_id: String,
    pub normalized_session_id: String,
    /// Immutable controller-owned turn identity used by durable PRP event
    /// correlation. This must not be replaced by an ACP provider turn ID.
    pub turn_id: String,
    /// Provider-owned turn identity used only to validate provider-originated
    /// assistant and terminal events while an ACP turn is active.
    pub provider_turn_id: Option<String>,
    pub item_id: String,
}

impl AcpxEventProjectionContext {
    pub fn validate(&self) -> Result<(), LocalRunnerError> {
        for (value, label, max_chars) in [
            (&self.run_id, "run", SHORT_STABLE_ID_CHARS),
            (
                &self.normalized_session_id,
                "normalized session",
                SHORT_STABLE_ID_CHARS,
            ),
            // Turn and item correlation use the durable 240-character
            // identity contract shared by PRP events, runtime requests, and
            // semantic-tool receipts.
            (&self.turn_id, "turn", DURABLE_STABLE_ID_CHARS),
            (&self.item_id, "item", DURABLE_STABLE_ID_CHARS),
        ] {
            validate_projection_identity(value, label, max_chars)?;
        }
        if let Some(provider_turn_id) = self.provider_turn_id.as_deref() {
            validate_projection_identity(
                provider_turn_id,
                "provider turn",
                DURABLE_STABLE_ID_CHARS,
            )?;
        }
        Ok(())
    }

    fn active_provider_turn_id(&self) -> &str {
        self.provider_turn_id.as_deref().unwrap_or(&self.turn_id)
    }

    fn assistant_item_id(&self) -> String {
        // Recovery can submit multiple provider turns within one PRP run. Keep
        // each delivered answer distinct while coalescing its streaming deltas.
        acpx_message_item_id(
            "",
            &format!("{}:{}", self.item_id, self.active_provider_turn_id()),
            "assistant",
        )
    }

    fn assistant_segment_item_id(&self, segment: u64) -> String {
        if segment == 0 {
            return self.assistant_item_id();
        }
        acpx_message_item_id(
            "",
            &format!(
                "{}:{}:segment:{}",
                self.item_id,
                self.active_provider_turn_id(),
                segment
            ),
            "assistant",
        )
    }

    fn correlation(&self) -> Value {
        json!({
            "runId": self.run_id,
            "normalizedSessionId": self.normalized_session_id,
            "turnId": self.turn_id,
            "itemId": self.item_id,
        })
    }
}

/// Projects already scope-checked ACPX reducer output into provider-neutral
/// durable events. The reducer remains authoritative for bounds and request
/// state; this boundary must not accept raw sidecar envelopes.
pub fn project_acpx_state_event(
    context: &AcpxEventProjectionContext,
    event: &AcpxProviderStateEvent,
) -> Result<Vec<NormalizedProviderEvent>, LocalRunnerError> {
    context.validate()?;
    let one = |event_type: &str, priority: EventPriority, payload: Value| {
        Ok(vec![NormalizedProviderEvent {
            event_type: event_type.to_owned(),
            priority,
            payload,
        }])
    };
    match event {
        AcpxProviderStateEvent::Activity(event) => {
            let mut event = event.clone();
            let is_agent_delta = event.event_type == "item.delta"
                && event.payload.get("kind").and_then(Value::as_str) == Some("agentMessage");
            let is_progress_completion = event.event_type == "item.completed"
                && event.payload.get("kind").and_then(Value::as_str) == Some("agentMessage")
                && event.payload.get("channel").and_then(Value::as_str) == Some("progress");
            if is_agent_delta || is_progress_completion {
                let payload = event
                    .payload
                    .as_object_mut()
                    .expect("normalized ACPX agent message event has an object payload");
                let segment = payload
                    .remove("progressSegment")
                    .and_then(|value| value.as_u64())
                    .unwrap_or(0);
                if let Some(provider_item_id) = payload
                    .get("itemId")
                    .and_then(Value::as_str)
                    .filter(|item_id| *item_id != context.item_id.as_str())
                    .map(str::to_owned)
                {
                    payload.insert("providerItemId".to_owned(), Value::String(provider_item_id));
                }
                payload.insert(
                    "itemId".to_owned(),
                    Value::String(context.assistant_segment_item_id(segment)),
                );
            }
            Ok(vec![event])
        }
        AcpxProviderStateEvent::ToolCall {
            call_id,
            operation_id,
            input,
        } => {
            validate_semantic_projection_identity(call_id, operation_id)?;
            one(
                "semantic_tool.input",
                EventPriority::P0,
                json!({
                    "semantic_tool": {
                        "schema": "paperclip.prp.semantic_tool.v1",
                        "schemaVersion": 1,
                        "phase": "input",
                        "operationId": operation_id,
                        "callId": call_id,
                        "correlation": context.correlation(),
                        "idempotencyKey": Value::Null,
                        "content": {
                            "digest": semantic_value_digest(input),
                            "redactionDisposition": "digest_only",
                            "references": [],
                        },
                        "input": input,
                    },
                }),
            )
        }
        AcpxProviderStateEvent::ToolResult(result) => {
            Ok(vec![project_acpx_tool_result(context, result)?])
        }
        AcpxProviderStateEvent::PermissionRequest {
            request_id,
            title,
            details,
            ..
        } => {
            validate_projection_identity(request_id, "permission request", SHORT_STABLE_ID_CHARS)?;
            let choices = details
                .get("choices")
                .and_then(Value::as_array)
                .filter(|choices| !choices.is_empty() && choices.len() <= 4)
                .ok_or_else(|| {
                    LocalRunnerError::invalid("ACPX permission request omitted its choices")
                })?;
            let mut seen = std::collections::HashSet::new();
            for choice in choices {
                let key = choice.get("key").and_then(Value::as_str).unwrap_or("");
                if !matches!(key, "accept" | "accept_for_session" | "decline" | "cancel")
                    || !seen.insert(key)
                    || choice
                        .get("label")
                        .and_then(Value::as_str)
                        .is_none_or(|label| label.is_empty() || label.len() > 500)
                {
                    return Err(LocalRunnerError::invalid(
                        "ACPX permission request contains invalid choices",
                    ));
                }
            }
            let origin = match details.get("origin") {
                Some(origin) => project_runtime_request_origin(Some(origin))?,
                None => {
                    json!({"adapter":"acpx-runtime-sidecar", "provider":"acpx", "method":"session/request_permission"})
                }
            };
            one(
                "runtime_request.created",
                EventPriority::P0,
                json!({"request": {
                    "schema":"paperclip.runtime_request.v2", "requestKind":"permission_approval",
                    "requestId":request_id, "turnId":context.turn_id, "itemId":context.item_id,
                    "type":"permission", "status":"pending", "prompt":title, "choices":choices,
                    "details":details,
                    "origin":origin,
                }}),
            )
        }
        AcpxProviderStateEvent::InputRequest {
            tool_call_id,
            request_id,
            question_set,
            origin,
        } => {
            let request_id = project_acpx_runtime_request_id(request_id).ok_or_else(|| {
                LocalRunnerError::invalid("ACPX event projection request identity is invalid")
            })?;
            let prompt = question_set
                .get("title")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .or_else(|| {
                    question_set
                        .pointer("/questions/0/prompt")
                        .and_then(Value::as_str)
                })
                .map(|value| bounded_text(value, MAX_TEXT_CHARS))
                .unwrap_or_else(|| "Provider needs your input".to_owned());
            let origin = project_runtime_request_origin(origin.as_ref())?;
            one(
                "runtime_request.created",
                EventPriority::P0,
                json!({
                    "request": {
                        "schema": "paperclip.runtime_request.v2",
                        "requestKind": "runtime",
                        "requestId": request_id,
                        "turnId": context.turn_id,
                        "itemId": tool_call_id.as_ref().map(|id| acpx_opaque_item_id(id, &context.item_id, "tool")).unwrap_or_else(|| context.item_id.to_owned()),
                        "type": "input",
                        "status": "pending",
                        "prompt": prompt,
                        "input": question_set,
                        "origin": origin,
                    },
                }),
            )
        }
        AcpxProviderStateEvent::RuntimeRequestEnded {
            tool_call_id,
            request_id,
            question_set,
            origin,
            status,
        } => {
            let cancelled = matches!(
                status,
                AcpxTurnStatus::Cancelled | AcpxTurnStatus::Interrupted
            );
            let reason = match status {
                AcpxTurnStatus::Completed => "turn_completed",
                AcpxTurnStatus::Failed => "provider_process_lost",
                _ => "explicit_cancellation",
            };
            let (request_id, request) = if let Some(question_set) = question_set {
                let created = project_acpx_state_event(
                    context,
                    &AcpxProviderStateEvent::InputRequest {
                        request_id: request_id.clone(),
                        tool_call_id: tool_call_id.clone(),
                        question_set: question_set.clone(),
                        origin: origin.clone(),
                    },
                )?;
                let request = created[0].payload["request"].clone();
                (request["requestId"].clone(), Some(request))
            } else {
                validate_projection_identity(
                    request_id,
                    "permission request",
                    SHORT_STABLE_ID_CHARS,
                )?;
                (json!(request_id), None)
            };
            let mut payload = json!({
                "provider":"acpx", "requestId":request_id,
                "requestKind": if request.is_some() {"runtime"} else {"permission_approval"},
                "requestType": if request.is_some() {"input"} else {"permission"},
                "turnId":context.turn_id, "itemId":context.item_id,
                "reason":reason, "replayAllowed":false, "adapter":"acpx-runtime-sidecar",
            });
            if let Some(request) = request {
                payload["itemId"] = request["itemId"].clone();
                payload["request"] = request;
            }
            one(
                if cancelled {
                    "runtime_request.cancelled"
                } else {
                    "runtime_request.expired"
                },
                EventPriority::P0,
                payload,
            )
        }
        AcpxProviderStateEvent::SemanticResult(result) => {
            validate_semantic_projection_identity(&result.call_id, &result.operation_id)?;
            if is_reserved_terminal_operation(&result.operation_id) {
                one(
                    "run.result.proposed",
                    EventPriority::P0,
                    result.result.clone(),
                )
            } else {
                Ok(vec![project_acpx_tool_result(
                    context,
                    &ToolResult {
                        call_id: result.call_id.clone(),
                        operation_id: result.operation_id.clone(),
                        result: result.result.clone(),
                        is_error: !result.ok,
                    },
                )?])
            }
        }
        AcpxProviderStateEvent::AssistantMessage {
            turn_id,
            text,
            segment,
        } => {
            require_projected_turn(context, turn_id)?;
            one(
                "item.completed",
                EventPriority::P1,
                json!({
                    "provider": "acpx",
                    "itemId": context.assistant_segment_item_id(*segment),
                    "kind": "agentMessage",
                    "status": "completed",
                    "channel": "final",
                    "text": final_agent_message_text(text),
                }),
            )
        }
        AcpxProviderStateEvent::TurnTerminal {
            turn_id,
            status,
            error,
        } => {
            require_projected_turn(context, turn_id)?;
            let (event_type, status) = match status {
                AcpxTurnStatus::Completed => ("turn.completed", "completed"),
                AcpxTurnStatus::Failed => ("turn.failed", "failed"),
                AcpxTurnStatus::Cancelled => ("turn.cancelled", "cancelled"),
                AcpxTurnStatus::Interrupted => ("turn.interrupted", "interrupted"),
            };
            one(
                event_type,
                EventPriority::P0,
                json!({
                    "provider": "acpx",
                    "providerTurnId": turn_id,
                    "status": status,
                    "error": error,
                }),
            )
        }
        AcpxProviderStateEvent::ProviderTurnStarted { turn_id } => {
            require_projected_turn(context, turn_id)?;
            one(
                "turn.started",
                EventPriority::P0,
                json!({
                    "provider": "acpx",
                    "providerTurnId": turn_id,
                    "status": "inProgress",
                    "turn": {"id": turn_id, "status": "inProgress"},
                    "origin": crate::generated_acpx_sidecar_contract::GENERATED_ACPX_PROVIDER_TURN_ORIGIN,
                }),
            )
        }
        AcpxProviderStateEvent::Process(details) => one(
            "harness.diagnostic",
            EventPriority::P1,
            json!({
                "code": "acpx_process",
                "message": "The ACPX sidecar reported provider process metadata.",
                "details": details,
            }),
        ),
        AcpxProviderStateEvent::Goal(details) => {
            let goal = details.get("goal").cloned().unwrap_or(Value::Null);
            one(
                if goal.is_null() {
                    "session.goal.cleared"
                } else {
                    "session.goal.updated"
                },
                EventPriority::P0,
                details.clone(),
            )
        }
        AcpxProviderStateEvent::Diagnostic { code, message } => one(
            "harness.diagnostic",
            EventPriority::P1,
            json!({"code": code, "message": bounded_text(message, MAX_TEXT_CHARS)}),
        ),
    }
}

fn project_acpx_tool_result(
    context: &AcpxEventProjectionContext,
    result: &ToolResult,
) -> Result<NormalizedProviderEvent, LocalRunnerError> {
    validate_semantic_projection_identity(&result.call_id, &result.operation_id)?;
    let safe_result = sanitize_value(&result.result);
    Ok(NormalizedProviderEvent {
        event_type: "semantic_tool.result".to_owned(),
        priority: EventPriority::P0,
        payload: json!({
            "semantic_tool": {
                "schema": "paperclip.prp.semantic_tool.v1",
                "schemaVersion": 1,
                "phase": "result",
                "operationId": result.operation_id,
                "callId": result.call_id,
                "correlation": context.correlation(),
                "idempotencyKey": Value::Null,
                "content": {
                    "digest": semantic_value_digest(&safe_result),
                    "redactionDisposition": "digest_only",
                    "references": [],
                },
                "outcome": if result.is_error { "failed" } else { "succeeded" },
                "code": if result.is_error { "semantic_tool_failed" } else { "semantic_tool_succeeded" },
                "retryable": false,
                "authorizationBoundary": "active_task",
                "operationReceiptId": format!("operation_{}", result.call_id),
            },
        }),
    })
}

fn validate_semantic_projection_identity(
    call_id: &str,
    operation_id: &str,
) -> Result<(), LocalRunnerError> {
    for (value, label) in [(call_id, "call"), (operation_id, "operation")] {
        if !is_stable_id(value, SHORT_STABLE_ID_CHARS) {
            return Err(LocalRunnerError::invalid(format!(
                "ACPX semantic {label} identity is invalid"
            )));
        }
    }
    Ok(())
}

fn project_runtime_request_origin(origin: Option<&Value>) -> Result<Value, LocalRunnerError> {
    let Some(origin) = origin else {
        return Ok(json!({
            "adapter": "codex-acpx",
            "provider": "acpx",
            "method": "item/tool/requestUserInput",
        }));
    };
    let object = origin.as_object().ok_or_else(|| {
        LocalRunnerError::invalid("ACPX runtime request origin must be an object")
    })?;
    if object
        .keys()
        .any(|key| !matches!(key.as_str(), "adapter" | "provider" | "method"))
    {
        return Err(LocalRunnerError::invalid(
            "ACPX runtime request origin contains unsupported fields",
        ));
    }
    validate_origin_field(object.get("adapter"), "adapter", 160, true)?;
    validate_origin_field(object.get("provider"), "provider", 160, false)?;
    validate_origin_field(object.get("method"), "method", 500, false)?;
    Ok(origin.clone())
}

fn validate_origin_field(
    value: Option<&Value>,
    field: &str,
    max_chars: usize,
    required: bool,
) -> Result<(), LocalRunnerError> {
    let Some(value) = value else {
        if required {
            return Err(LocalRunnerError::invalid(format!(
                "ACPX runtime request origin omitted {field}"
            )));
        }
        return Ok(());
    };
    let text = value.as_str().ok_or_else(|| {
        LocalRunnerError::invalid(format!("ACPX runtime request origin {field} must be text"))
    })?;
    if text.is_empty() || text.chars().count() > max_chars {
        return Err(LocalRunnerError::invalid(format!(
            "ACPX runtime request origin {field} is invalid"
        )));
    }
    Ok(())
}

fn validate_projection_identity(
    value: &str,
    label: &str,
    max_chars: usize,
) -> Result<(), LocalRunnerError> {
    if !is_stable_id(value, max_chars) {
        return Err(LocalRunnerError::invalid(format!(
            "ACPX event projection {label} identity is invalid"
        )));
    }
    Ok(())
}

fn require_projected_turn(
    context: &AcpxEventProjectionContext,
    turn_id: &str,
) -> Result<(), LocalRunnerError> {
    if turn_id != context.active_provider_turn_id() {
        return Err(LocalRunnerError::invalid(
            "ACPX state event does not match its active provider turn projection",
        ));
    }
    Ok(())
}

/// Matches the `plan.proposed` schema bound: a proposed-plan document stays
/// complete through this boundary so the TypeScript mapper can save it.
const MAX_PLAN_PROPOSAL_CHARS: usize = 60_000;

/// Splits one `<proposed_plan>` block out of a message. The tags must sit on
/// their own lines outside fenced code, so quoting or documenting the tag
/// never creates a proposal. Mirrors `splitProposedPlanBlock` in TypeScript.
fn proposed_plan_block(value: &str) -> Option<String> {
    let lines: Vec<&str> = value.split('\n').collect();
    let mut fence: Option<char> = None;
    let mut start: Option<usize> = None;
    for (index, line) in lines.iter().enumerate() {
        let trimmed = line.trim();
        let marker = trimmed.chars().next().filter(|first| {
            (*first == '`' || *first == '~') && trimmed.starts_with(&first.to_string().repeat(3))
        });
        // Fences are tracked inside the block too, so a fenced example tag in
        // the plan never opens or closes it.
        if let Some(marker) = marker {
            fence = match fence {
                None => Some(marker),
                Some(open) if open == marker => None,
                Some(open) => Some(open),
            };
            continue;
        }
        if fence.is_some() {
            continue;
        }
        if start.is_none() && trimmed.eq_ignore_ascii_case("<proposed_plan>") {
            start = Some(index);
        } else if let Some(open) = start {
            if trimmed.eq_ignore_ascii_case("</proposed_plan>") {
                return Some(lines[open + 1..index].join("\n").trim().to_owned());
            }
        }
    }
    None
}

/// A proposed-plan document, redacted and bounded by the `plan.proposed`
/// schema rather than the short display bound, which would cut it.
fn plan_proposal_markdown(value: &str) -> String {
    // Only a wrapper around the whole document is removed. Literal tags inside
    // the plan (an inline or fenced example) stay part of its text.
    let trimmed = value.trim();
    let mut lines: Vec<&str> = trimmed.split('\n').collect();
    if lines
        .first()
        .is_some_and(|line| line.trim().eq_ignore_ascii_case("<proposed_plan>"))
    {
        lines.remove(0);
        if lines
            .last()
            .is_some_and(|line| line.trim().eq_ignore_ascii_case("</proposed_plan>"))
        {
            lines.pop();
        }
    }
    redact_sensitive_text_values(lines.join("\n").trim())
        .chars()
        .take(MAX_PLAN_PROPOSAL_CHARS)
        .collect()
}

/// Redacts a completed final answer without the run-log display preview cap.
fn final_agent_message_text(value: &str) -> String {
    let redacted = redact_sensitive_text_values(value);
    if redacted.chars().count() <= MAX_FINAL_AGENT_MESSAGE_CHARS {
        return redacted;
    }
    let marker = "…[truncated]";
    let retained_chars = MAX_FINAL_AGENT_MESSAGE_CHARS.saturating_sub(marker.chars().count());
    let mut bounded: String = redacted.chars().take(retained_chars).collect();
    bounded.push_str(marker);
    bounded
}

fn bounded_text(value: &str, max_chars: usize) -> String {
    let redacted = redact_text(value);
    if redacted.chars().count() <= max_chars {
        return redacted;
    }
    let marker = "…[truncated]";
    let retained_chars = max_chars.saturating_sub(marker.chars().count());
    let mut bounded: String = redacted.chars().take(retained_chars).collect();
    bounded.push_str(marker);
    bounded
}

fn bounded_sanitized_value(value: &Value, max_chars: usize) -> Value {
    match value {
        Value::Object(values) => Value::Object(
            values
                .iter()
                .map(|(key, value)| (key.clone(), bounded_sanitized_value(value, max_chars)))
                .collect(),
        ),
        Value::Array(values) => Value::Array(
            values
                .iter()
                .map(|value| bounded_sanitized_value(value, max_chars))
                .collect(),
        ),
        Value::String(value) => Value::String(bounded_text(value, max_chars)),
        value => value.clone(),
    }
}

fn codex_terminal_error(params: &Value, event_type: &str) -> Value {
    if event_type != "turn.failed" {
        return Value::Null;
    }
    let error = [
        "/turn/error",
        "/turn/failure",
        "/turn/reason",
        "/turn/message",
        "/error",
        "/failure",
        "/reason",
        "/message",
    ]
    .into_iter()
    .find_map(|pointer| params.pointer(pointer).filter(|value| !value.is_null()));
    match error {
        Some(Value::String(message)) => Value::String(bounded_text(message, MAX_TEXT_CHARS)),
        Some(value) => bounded_sanitized_value(&sanitize_value(value), MAX_TEXT_CHARS),
        None => json!({
            "code": "provider_terminal_error_missing",
            "message": "Codex reported a failed turn without error details",
        }),
    }
}

/// Codex app-server `error` carries a `TurnError` under `error` plus
/// `willRetry`. A retried error is a transient status notice; only a final
/// error is fatal. Older shapes kept the text at the top level.
fn codex_error_notice(params: &Value) -> Value {
    let error = params.get("error").unwrap_or(&Value::Null);
    let will_retry = params.get("willRetry").and_then(Value::as_bool) == Some(true);
    let info = error.get("codexErrorInfo");
    let info_kind = match info {
        Some(Value::String(kind)) => kind.clone(),
        Some(Value::Object(map)) => map.keys().next().cloned().unwrap_or_default(),
        _ => String::new(),
    };
    let http_status = info
        .and_then(|value| value.get(&info_kind))
        .and_then(|value| value.get("httpStatusCode"))
        .and_then(Value::as_u64);
    let summary = [
        string(error.get("message")),
        string(params.get("summary")),
        string(params.get("message")),
        string(params.get("details")),
    ]
    .into_iter()
    .find(|value| !value.trim().is_empty())
    .unwrap_or("Provider notice");
    // Codex reports stream retries as "Reconnecting... {attempt}/{max}" with
    // the actual cause in additionalDetails.
    let attempt = summary
        .trim()
        .strip_prefix("Reconnecting...")
        .and_then(|rest| rest.trim().split_once('/'))
        .and_then(|(attempt, max)| {
            Some((
                attempt.trim().parse::<u32>().ok()?,
                max.trim().parse::<u32>().ok()?,
            ))
        });
    let additional = string(error.get("additionalDetails")).trim();
    let summary = if attempt.is_some() && !additional.is_empty() {
        additional
    } else {
        summary
    };
    let mut details = Vec::new();
    if let Some((attempt, max)) = attempt {
        details.push(json!({"name": "Attempt", "value": attempt.to_string()}));
        details.push(json!({"name": "Max attempts", "value": max.to_string()}));
    }
    if !info_kind.is_empty() {
        details.push(json!({"name": "Reason", "value": bounded_text(&info_kind, 160)}));
    }
    if let Some(status) = http_status {
        details.push(json!({"name": "HTTP status", "value": status.to_string()}));
    }
    if !additional.is_empty() && summary != additional {
        details.push(json!({"name": "Additional details", "value": bounded_text(additional, MAX_TEXT_CHARS)}));
    }
    let turn_id = string(params.get("turnId"));
    let mut notice = json!({
        "schema": "paperclip.provider.notice.v1",
        // Retries within one turn update one chip; the final error is its own row.
        "noticeId": stable_id(
            &format!("codex-error-{}-{}", if will_retry { "retry" } else { "final" }, turn_id),
            "codex-notice",
        ),
        "severity": if will_retry { "warning" } else { "error" },
        "category": if will_retry { "provider_retry" } else { "error" },
        "scope": "turn",
        "recoverable": will_retry,
        "userActionable": false,
        "summary": bounded_text(summary.trim(), MAX_TEXT_CHARS),
    });
    if !details.is_empty() {
        notice["details"] = Value::Array(details);
    }
    notice
}

/// Codex wraps MCP startup errors in sentences that repeat what the notice
/// already says, e.g. "MCP client for `github` failed to start: MCP startup
/// failed: <reason>"; keep only the provider's reason.
fn mcp_startup_error_reason(error: &str) -> String {
    let redacted = redact_text(error);
    let mut reason = redacted.trim();
    if let Some(rest) = reason.strip_prefix("MCP client for `") {
        if let Some(index) = rest.find("` failed to start:") {
            reason = rest[index + "` failed to start:".len()..].trim();
        }
    }
    if let Some(rest) = reason.strip_prefix("MCP startup failed:") {
        reason = rest.trim();
    }
    reason.to_owned()
}

fn string(value: Option<&Value>) -> &str {
    value.and_then(Value::as_str).unwrap_or("")
}

fn stable_id(value: &str, fallback: &str) -> String {
    let value: String = value
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || "._:-".contains(character) {
                character
            } else {
                '-'
            }
        })
        .take(160)
        .collect();
    if value
        .chars()
        .next()
        .is_some_and(|character| character.is_ascii_alphanumeric())
    {
        value
    } else {
        fallback.to_owned()
    }
}

fn item(params: &Value) -> &Value {
    params.get("item").unwrap_or(&Value::Null)
}

fn provider_status(value: &str, completed: bool) -> &'static str {
    match value {
        "failed" | "error" => "failed",
        "cancelled" | "canceled" => "cancelled",
        "interrupted" | "aborted" => "interrupted",
        _ if completed => "completed",
        _ => "running",
    }
}

fn bounded_output(value: &str) -> Value {
    let output = redact_text(value);
    let output_truncated = output != value;
    json!({
        "output": output,
        "outputBytes": value.len(),
        "outputTruncated": output_truncated,
        "outputDigest": format!("sha256:{:x}", Sha256::digest(value.as_bytes())),
    })
}

fn measurement(value: &Value) -> Value {
    json!({
        "inputTokens": value.get("inputTokens").and_then(Value::as_u64).unwrap_or(0),
        "outputTokens": value.get("outputTokens").and_then(Value::as_u64).unwrap_or(0),
        "cacheReadTokens": value.get("cachedInputTokens").or_else(|| value.get("cacheReadTokens")).and_then(Value::as_u64).unwrap_or(0),
        "cacheWriteTokens": value.get("cacheWriteTokens").and_then(Value::as_u64).unwrap_or(0),
        "activeSeconds": value.get("activeSeconds").and_then(Value::as_f64).filter(|value| *value >= 0.0).unwrap_or(0.0),
        "requests": value.get("requests").and_then(Value::as_u64).unwrap_or(0),
        "providerCostUsd": value.get("providerCostUsd").and_then(Value::as_f64).filter(|value| *value >= 0.0).unwrap_or(0.0),
    })
}

/// Context-window occupancy from a Codex `thread/tokenUsage/updated` payload.
/// Codex sizes the live context by the most recent request's total tokens.
pub(crate) fn codex_context_usage(params: &Value) -> Option<Value> {
    let usage = params.get("tokenUsage").unwrap_or(params);
    if let Some(context) = usage.get("context") {
        let window = context
            .get("windowTokens")
            .and_then(Value::as_u64)
            .filter(|value| *value > 0);
        let used = context.get("usedTokens").and_then(Value::as_u64);
        if let (Some(used), Some(window)) = (used, window) {
            return Some(json!({"usedTokens": used, "windowTokens": window}));
        }
    }
    let window = usage
        .get("modelContextWindow")
        .and_then(Value::as_u64)
        .filter(|value| *value > 0)?;
    let last = usage.get("last")?;
    let used = last
        .get("totalTokens")
        .and_then(Value::as_u64)
        .or_else(|| {
            let input = last.get("inputTokens").and_then(Value::as_u64)?;
            Some(
                input.saturating_add(
                    last.get("outputTokens")
                        .and_then(Value::as_u64)
                        .unwrap_or(0),
                ),
            )
        })?;
    Some(json!({"usedTokens": used, "windowTokens": window}))
}

/// Context-window occupancy from an ACP `usage_update` (`used` of `size`).
fn acpx_context_usage(payload: &Value) -> Option<Value> {
    let window = payload
        .get("size")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value >= 1.0)?;
    let used = payload
        .get("used")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value >= 0.0)?;
    Some(json!({"usedTokens": used.round() as u64, "windowTokens": window.round() as u64}))
}

/// Converts Codex app-server notifications into provider-neutral PRP events.
/// Provider-native envelopes are consumed here and never cross the PRP boundary.
fn provider_performance_spans(params: &Value) -> Vec<Value> {
    let mut counts = std::collections::BTreeMap::<&str, usize>::new();
    params.get("spans").and_then(Value::as_array).into_iter().flatten().take(128).filter_map(|span| {
        let name = span.get("name")?.as_str()?;
        if !matches!(name,
            "provider.context.environment" | "provider.context.instructions" | "provider.skills.discovery"
            | "provider.tools.resolve" | "provider.model.resolve" | "provider.model.stream"
            | "provider.workspace.snapshot.track" | "provider.workspace.snapshot.patch" | "provider.workspace.snapshot.diff"
            | "provider.workspace.git.discover" | "provider.workspace.git.default_branch"
            | "provider.dependencies.install" | "provider.plugins.initialize"
            | "opencode.prepare_state" | "opencode.prepare_runtime"
            | "opencode.spawn_and_health" | "opencode.mcp_and_session") { return None; }
        let start = span.get("startedAtMs")?.as_f64()?;
        let end = span.get("endedAtMs")?.as_f64()?;
        if !start.is_finite() || !end.is_finite() || start < 0.0 || end < start || end - start > 86_400_000.0 { return None; }
        let count = counts.entry(name).or_default();
        if *count >= 16 { return None; }
        *count += 1;
        Some(json!({"name":name,"startedAtMs":start,"endedAtMs":end,
            "outcome":if span.get("outcome").and_then(Value::as_str)==Some("failed") {"failed"} else {"ok"}}))
    }).collect()
}

/// A Codex reasoning item's provider-written summary parts, joined the same
/// way the live stream separates them. `None` when the provider sent none.
fn reasoning_summary_text(provider_item: &Value) -> Option<String> {
    let parts: Vec<&str> = provider_item
        .get("summary")
        .and_then(Value::as_array)?
        .iter()
        .filter_map(|part| {
            part.as_str()
                .or_else(|| part.get("text").and_then(Value::as_str))
        })
        .filter(|part| !part.is_empty())
        .collect();
    (!parts.is_empty()).then(|| bounded_text(&parts.join("\n\n"), MAX_TEXT_CHARS))
}

fn optional_bounded_text(value: Option<&Value>, max_chars: usize) -> Value {
    match value.and_then(Value::as_str) {
        Some(text) if !text.trim().is_empty() => Value::String(bounded_text(text, max_chars)),
        _ => Value::Null,
    }
}

/// Bounded display fields for Codex activity items that become canonical
/// research and wait events. Only typed, user-visible fields are kept; result
/// entries keep an http(s) URL, title and snippet.
fn codex_activity_item_fields(item_type: &str, provider_item: &Value) -> Option<Value> {
    match item_type {
        "webSearch" => {
            let action = provider_item
                .get("action")
                .filter(|value| value.is_object())
                .map(|action| {
                    json!({
                        "type": bounded_text(string(action.get("type")), 64),
                        "query": optional_bounded_text(action.get("query"), MAX_TEXT_CHARS),
                        "url": optional_bounded_text(action.get("url"), 8_192),
                        "pattern": optional_bounded_text(action.get("pattern"), MAX_TEXT_CHARS),
                    })
                });
            let results = provider_item
                .get("results")
                .and_then(Value::as_array)
                .map(|results| {
                    results
                        .iter()
                        .take(64)
                        .filter_map(|result| {
                            let url = string(result.get("url"));
                            if !(url.starts_with("http://") || url.starts_with("https://")) || url.len() > 8_192 {
                                return None;
                            }
                            Some(json!({
                                "url": url,
                                "title": optional_bounded_text(result.get("title"), MAX_TEXT_CHARS),
                                "snippet": optional_bounded_text(result.get("snippet"), MAX_TEXT_CHARS),
                                "ref_id": optional_bounded_text(result.get("ref_id").or_else(|| result.get("refId")), 240),
                            }))
                        })
                        .collect::<Vec<_>>()
                });
            Some(json!({
                "query": optional_bounded_text(provider_item.get("query"), MAX_TEXT_CHARS),
                "action": action.unwrap_or(Value::Null),
                "results": results.map(Value::Array).unwrap_or(Value::Null),
            }))
        }
        "sleep" => Some(json!({
            "durationMs": provider_item.get("durationMs").and_then(Value::as_u64),
        })),
        _ => None,
    }
}

fn codex_delegation_status<'a>(raw: &str, fallback: &'a str) -> &'a str {
    match raw {
        "completed" | "done" | "succeeded" => "completed",
        "failed" | "error" => "failed",
        "cancelled" | "interrupted" => "interrupted",
        "closed" => "closed",
        "waiting" => "waiting",
        "inProgress" | "in_progress" | "running" | "pending" | "started" => "running",
        _ => fallback,
    }
}

fn codex_agent_path_summary(agent_path: &str) -> (Option<String>, Option<String>) {
    let cleaned = agent_path
        .trim()
        .strip_prefix("/root/")
        .unwrap_or_else(|| agent_path.trim())
        .trim_matches('/');
    if cleaned.is_empty() {
        return (None, None);
    }
    let last = cleaned
        .split('/')
        .rev()
        .find(|segment| !segment.is_empty())
        .unwrap_or(cleaned);
    let role = bounded_text(last, 160);
    let summary = bounded_text(cleaned, MAX_TEXT_CHARS);
    (
        (!role.is_empty()).then_some(role),
        (!summary.is_empty()).then_some(summary),
    )
}

fn optional_bounded_string(value: Option<&Value>, limit: usize) -> Option<String> {
    let raw = value.and_then(Value::as_str)?;
    let bounded = bounded_text(raw, limit);
    (!bounded.is_empty()).then_some(bounded)
}

fn codex_collab_fallback_child_status(
    action: &str,
    call_status: &str,
    completed: bool,
) -> &'static str {
    if call_status == "failed" {
        return "failed";
    }
    if call_status == "interrupted" {
        return "interrupted";
    }
    match action {
        "close" => {
            if completed {
                "closed"
            } else {
                "running"
            }
        }
        "wait" => {
            if completed {
                "running"
            } else {
                "waiting"
            }
        }
        _ => "running",
    }
}

fn codex_delegation_event_type(action: &str, status: &str) -> &'static str {
    match status {
        "running" => {
            if action == "spawn" {
                "delegation.started"
            } else {
                "delegation.updated"
            }
        }
        "waiting" => "delegation.updated",
        _ => "delegation.completed",
    }
}

const MAX_CODEX_SUBAGENT_METADATA: usize = 4_096;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CodexSubagentMetadata {
    pub role: Option<String>,
    pub model: Option<String>,
    pub summary: Option<String>,
    pub prompt: Option<String>,
    pub activity_summary: Option<String>,
    pub result: Option<String>,
    pub last_child_turn_id: Option<String>,
    pub reasoning_item_id: Option<String>,
    pub reasoning_summary_buffer: String,
}

#[allow(clippy::too_many_arguments)]
fn merge_codex_subagent_metadata(
    subagents: Option<&mut std::collections::BTreeMap<String, CodexSubagentMetadata>>,
    child_id: &str,
    role: Option<String>,
    model: Option<String>,
    summary: Option<String>,
    prompt: Option<String>,
    activity_summary: Option<String>,
    result: Option<String>,
    child_turn_id: Option<String>,
    reset_turn_progress: bool,
) -> CodexSubagentMetadata {
    let existing = subagents
        .as_deref()
        .and_then(|map| map.get(child_id))
        .cloned();
    let child_turn_changed = child_turn_id
        .as_deref()
        .zip(
            existing
                .as_ref()
                .and_then(|e| e.last_child_turn_id.as_deref()),
        )
        .is_some_and(|(incoming, previous)| incoming != previous);
    let reset_turn = reset_turn_progress || child_turn_changed;
    let merged = CodexSubagentMetadata {
        role: role.or_else(|| existing.as_ref().and_then(|e| e.role.clone())),
        model: model.or_else(|| existing.as_ref().and_then(|e| e.model.clone())),
        summary: summary.or_else(|| existing.as_ref().and_then(|e| e.summary.clone())),
        prompt: prompt.or_else(|| existing.as_ref().and_then(|e| e.prompt.clone())),
        activity_summary: activity_summary.or_else(|| {
            if reset_turn {
                None
            } else {
                existing.as_ref().and_then(|e| e.activity_summary.clone())
            }
        }),
        result: result.or_else(|| {
            if reset_turn {
                None
            } else {
                existing.as_ref().and_then(|e| e.result.clone())
            }
        }),
        last_child_turn_id: child_turn_id.or_else(|| {
            if reset_turn_progress {
                None
            } else {
                existing.as_ref().and_then(|e| e.last_child_turn_id.clone())
            }
        }),
        reasoning_item_id: if reset_turn {
            None
        } else {
            existing.as_ref().and_then(|e| e.reasoning_item_id.clone())
        },
        reasoning_summary_buffer: if reset_turn {
            String::new()
        } else {
            existing
                .as_ref()
                .map(|e| e.reasoning_summary_buffer.clone())
                .unwrap_or_default()
        },
    };
    if let Some(map) = subagents {
        if map.contains_key(child_id) || map.len() < MAX_CODEX_SUBAGENT_METADATA {
            map.insert(child_id.to_owned(), merged.clone());
        }
    }
    merged
}

fn codex_delegation_child_payload(
    child_id: &str,
    status: &str,
    meta: &CodexSubagentMetadata,
) -> Value {
    let mut child = json!({
        "childId": child_id,
        "role": meta.role,
        "model": meta.model,
        "status": status,
        "summary": meta.summary,
        "activitySummary": meta.activity_summary,
    });
    if let Some(prompt_value) = &meta.prompt {
        child["prompt"] = Value::String(prompt_value.clone());
    }
    if !matches!(status, "running" | "waiting") {
        if let Some(result_value) = &meta.result {
            child["result"] = Value::String(result_value.clone());
        }
    }
    child
}

fn codex_delegation_events(
    provider_item: &Value,
    item_id: &str,
    completed: bool,
    updated: bool,
    mut subagents: Option<&mut std::collections::BTreeMap<String, CodexSubagentMetadata>>,
) -> Vec<(&'static str, Value)> {
    let item_type = string(provider_item.get("type"));
    if item_type == "subAgentActivity" {
        let agent_thread_id = string(provider_item.get("agentThreadId"));
        let delegation_id = if agent_thread_id.is_empty() {
            item_id.to_owned()
        } else {
            stable_id(agent_thread_id, item_id)
        };
        let child_status = codex_delegation_status(
            string(provider_item.get("kind")),
            if completed { "completed" } else { "running" },
        );
        let event_type = if updated && child_status == "running" {
            "delegation.updated"
        } else {
            codex_delegation_event_type("spawn", child_status)
        };
        let (role, path_summary) = codex_agent_path_summary(string(provider_item.get("agentPath")));
        let prompt = optional_bounded_string(provider_item.get("prompt"), MAX_TEXT_CHARS);
        let summary = optional_bounded_string(provider_item.get("summary"), MAX_TEXT_CHARS)
            .or(path_summary)
            .or_else(|| prompt.clone())
            .or_else(|| role.clone());
        let model = optional_bounded_string(provider_item.get("model"), 240);
        let activity_summary =
            optional_bounded_string(provider_item.get("activitySummary"), MAX_TEXT_CHARS)
                .or_else(|| optional_bounded_string(provider_item.get("message"), MAX_TEXT_CHARS));
        let result = optional_bounded_string(provider_item.get("result"), MAX_TEXT_CHARS);
        let merged = if agent_thread_id.is_empty() {
            None
        } else {
            Some(merge_codex_subagent_metadata(
                subagents,
                &delegation_id,
                role,
                model,
                summary,
                prompt,
                activity_summary,
                result,
                None,
                child_status == "running" && !completed,
            ))
        };
        // Codex emits both item/started and item/completed for each subAgentActivity
        // phase (kind:"started" and kind:"completed"). Emit once per transition.
        if (child_status == "running" && completed) || (child_status != "running" && !completed) {
            return Vec::new();
        }
        let children = match merged {
            Some(meta) => vec![codex_delegation_child_payload(
                &delegation_id,
                child_status,
                &meta,
            )],
            None => Vec::new(),
        };
        return vec![(
            event_type,
            json!({
                "schema": "paperclip.delegation.v1",
                "delegationId": delegation_id,
                "action": "spawn",
                "status": child_status,
                "children": children,
            }),
        )];
    }

    let action = match string(provider_item.get("tool")) {
        "sendInput" => "message",
        "resumeAgent" => "resume",
        "closeAgent" => "close",
        "wait" => "wait",
        _ => "spawn",
    };
    let call_status = codex_delegation_status(
        string(provider_item.get("status")),
        if completed { "completed" } else { "running" },
    );
    let fallback_child_status = codex_collab_fallback_child_status(action, call_status, completed);
    let item_prompt = optional_bounded_string(provider_item.get("prompt"), MAX_TEXT_CHARS);
    let item_model = optional_bounded_string(provider_item.get("model"), 240);
    let agents_states = provider_item.get("agentsStates").and_then(Value::as_object);
    let mut child_ids: Vec<String> = Vec::new();
    let mut seen: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    let mut push_child_id = |raw: &str| {
        let trimmed = raw.trim();
        if trimmed.is_empty() || child_ids.len() >= 64 || !seen.insert(trimmed.to_owned()) {
            return;
        }
        child_ids.push(trimmed.to_owned());
    };
    if let Some(receivers) = provider_item
        .get("receiverThreadIds")
        .and_then(Value::as_array)
    {
        for receiver in receivers {
            if let Some(id) = receiver.as_str() {
                push_child_id(id);
            }
        }
    }
    if let Some(states) = agents_states {
        for id in states.keys() {
            push_child_id(id);
        }
    }
    if child_ids.is_empty() {
        if action == "wait" {
            return Vec::new();
        }
        return vec![(
            if completed {
                "delegation.completed"
            } else {
                "delegation.started"
            },
            json!({
                "schema": "paperclip.delegation.v1",
                "delegationId": item_id,
                "action": action,
                "status": call_status,
                "children": [],
            }),
        )];
    }
    child_ids
        .into_iter()
        .map(|raw_id| {
            let state = agents_states.and_then(|states| states.get(&raw_id));
            let child_id = stable_id(&raw_id, "codex-child");
            let child_status = codex_delegation_status(
                string(state.and_then(|s| s.get("status"))),
                fallback_child_status,
            );
            let role = optional_bounded_string(state.and_then(|s| s.get("role")), 160)
                .or_else(|| optional_bounded_string(state.and_then(|s| s.get("nickname")), 160));
            let model = optional_bounded_string(state.and_then(|s| s.get("model")), 240)
                .or_else(|| item_model.clone());
            let summary =
                optional_bounded_string(state.and_then(|s| s.get("summary")), MAX_TEXT_CHARS)
                    .or_else(|| item_prompt.clone());
            let activity_summary = optional_bounded_string(
                state.and_then(|s| s.get("activitySummary")),
                MAX_TEXT_CHARS,
            )
            .or_else(|| {
                optional_bounded_string(state.and_then(|s| s.get("message")), MAX_TEXT_CHARS)
            });
            let result =
                optional_bounded_string(state.and_then(|s| s.get("result")), MAX_TEXT_CHARS);
            let merged = merge_codex_subagent_metadata(
                subagents.as_deref_mut(),
                &child_id,
                role,
                model,
                summary,
                item_prompt.clone(),
                activity_summary,
                result,
                None,
                matches!(action, "spawn" | "message" | "resume") && child_status == "running",
            );
            let child = codex_delegation_child_payload(&child_id, child_status, &merged);
            (
                codex_delegation_event_type(action, child_status),
                json!({
                    "schema": "paperclip.delegation.v1",
                    "delegationId": child_id,
                    "action": action,
                    "status": child_status,
                    "children": [child],
                }),
            )
        })
        .collect()
}

/// Maps Codex descendant-thread notifications (`threadId != rootThreadId`) into
/// nested tool executions (`parentItemId: <childThreadId>`) and delegation
/// progress/result updates without granting root turn authority.
pub fn normalize_codex_descendant_notification_in(
    method: &str,
    params: &Value,
    cwd: Option<&str>,
    mut subagents: Option<&mut std::collections::BTreeMap<String, CodexSubagentMetadata>>,
) -> Vec<NormalizedProviderEvent> {
    let child_thread_id = params
        .get("threadId")
        .or_else(|| params.pointer("/thread/id"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    if child_thread_id.is_empty() {
        return Vec::new();
    }
    let delegation_id = stable_id(child_thread_id, "codex-child");
    let child_turn_id = params
        .get("turnId")
        .or_else(|| params.pointer("/turn/id"))
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_owned);
    let provider_item = item(params);
    let item_type = string(provider_item.get("type"));

    if matches!(
        method,
        "item/commandExecution/outputDelta" | "item/mcpToolCall/progress"
    ) {
        let item_id = stable_id(
            string(params.get("itemId").or_else(|| provider_item.get("id"))),
            "codex-item",
        );
        let delta = string(params.get("delta").or_else(|| params.get("message")));
        let progress = optional_bounded_string(
            params.get("delta").or_else(|| params.get("message")),
            MAX_TEXT_CHARS,
        );
        let is_mcp = method == "item/mcpToolCall/progress";
        let mut payload = json!({
            "schema": "paperclip.tool.execution.v1",
            "executionId": item_id,
            "transport": if is_mcp { "mcp" } else { "process" },
            "operation": if is_mcp { "unknown" } else { "execute" },
            "name": provider_item.get("tool").or_else(|| provider_item.get("command")).and_then(Value::as_str).map(|value| bounded_text(value, 240)),
            "target": Value::Null,
            "namespace": provider_item.get("server").and_then(Value::as_str).map(|value| bounded_text(value, 240)),
            "readOnly": provider_item.get("readOnlyHint").and_then(Value::as_bool),
            "status": "running",
            "durationMs": Value::Null,
            "exitCode": Value::Null,
            "progress": progress,
            "parentItemId": delegation_id,
        });
        if let (Some(object), Value::Object(output)) =
            (payload.as_object_mut(), bounded_output(delta))
        {
            object.extend(output);
        }
        return vec![NormalizedProviderEvent {
            event_type: "tool.execution.progressed".to_owned(),
            priority: EventPriority::P2,
            payload,
        }];
    }

    if matches!(method, "item/started" | "item/completed")
        && matches!(item_type, "commandExecution" | "fileChange" | "mcpToolCall")
    {
        return normalize_codex_notification_in(method, params, cwd)
            .into_iter()
            .filter(|event| event.event_type.starts_with("tool.execution."))
            .map(|mut event| {
                if let Some(obj) = event.payload.as_object_mut() {
                    obj.insert(
                        "parentItemId".to_owned(),
                        Value::String(delegation_id.clone()),
                    );
                }
                event
            })
            .collect();
    }

    if method == "item/completed" && item_type == "agentMessage" {
        let Some(message_text) = optional_bounded_string(provider_item.get("text"), MAX_TEXT_CHARS)
        else {
            return Vec::new();
        };
        let phase = string(provider_item.get("phase"));
        if phase == "final_answer" {
            let merged = merge_codex_subagent_metadata(
                subagents,
                &delegation_id,
                None,
                None,
                None,
                None,
                None,
                Some(message_text),
                child_turn_id,
                false,
            );
            return vec![NormalizedProviderEvent {
                event_type: "delegation.completed".to_owned(),
                priority: EventPriority::P1,
                payload: json!({
                    "schema": "paperclip.delegation.v1",
                    "delegationId": delegation_id,
                    "action": "spawn",
                    "status": "completed",
                    "children": [codex_delegation_child_payload(&delegation_id, "completed", &merged)],
                }),
            }];
        }
        if phase == "commentary" || phase.is_empty() {
            let merged = merge_codex_subagent_metadata(
                subagents,
                &delegation_id,
                None,
                None,
                None,
                None,
                Some(message_text),
                None,
                child_turn_id,
                false,
            );
            return vec![NormalizedProviderEvent {
                event_type: "delegation.updated".to_owned(),
                priority: EventPriority::P2,
                payload: json!({
                    "schema": "paperclip.delegation.v1",
                    "delegationId": delegation_id,
                    "action": "spawn",
                    "status": "running",
                    "children": [codex_delegation_child_payload(&delegation_id, "running", &merged)],
                }),
            }];
        }
        return Vec::new();
    }

    if method == "item/reasoning/summaryPartAdded" {
        if params
            .get("summaryIndex")
            .and_then(Value::as_u64)
            .is_some_and(|index| index > 0)
        {
            if let Some(entry) = subagents.and_then(|map| map.get_mut(&delegation_id)) {
                if !entry.reasoning_summary_buffer.is_empty()
                    && entry.reasoning_summary_buffer.chars().count() < MAX_TEXT_CHARS
                {
                    entry.reasoning_summary_buffer = bounded_text(
                        &format!("{}\n\n", entry.reasoning_summary_buffer),
                        MAX_TEXT_CHARS,
                    );
                }
            }
        }
        return Vec::new();
    }

    if method == "item/reasoning/summaryTextDelta" {
        let delta = string(params.get("delta"));
        if delta.is_empty() {
            return Vec::new();
        }
        let item_id = params
            .get("itemId")
            .and_then(Value::as_str)
            .filter(|v| !v.is_empty())
            .map(str::to_owned);
        let activity_summary = if let Some(map) = subagents.as_deref_mut() {
            if !map.contains_key(&delegation_id) && map.len() < MAX_CODEX_SUBAGENT_METADATA {
                map.insert(delegation_id.clone(), CodexSubagentMetadata::default());
            }
            if let Some(entry) = map.get_mut(&delegation_id) {
                if child_turn_id
                    .as_deref()
                    .zip(entry.last_child_turn_id.as_deref())
                    .is_some_and(|(incoming, previous)| incoming != previous)
                {
                    entry.activity_summary = None;
                    entry.result = None;
                    entry.reasoning_item_id = None;
                    entry.reasoning_summary_buffer.clear();
                }
                if child_turn_id.is_some() {
                    entry.last_child_turn_id = child_turn_id.clone();
                }
                if item_id.is_some() && entry.reasoning_item_id != item_id {
                    entry.reasoning_item_id = item_id;
                    entry.reasoning_summary_buffer.clear();
                }
                entry.reasoning_summary_buffer = bounded_text(
                    &format!("{}{}", entry.reasoning_summary_buffer, delta),
                    MAX_TEXT_CHARS,
                );
                let trimmed = entry.reasoning_summary_buffer.trim();
                (!trimmed.is_empty()).then(|| bounded_text(trimmed, MAX_TEXT_CHARS))
            } else {
                let trimmed = delta.trim();
                (!trimmed.is_empty()).then(|| bounded_text(trimmed, MAX_TEXT_CHARS))
            }
        } else {
            let trimmed = delta.trim();
            (!trimmed.is_empty()).then(|| bounded_text(trimmed, MAX_TEXT_CHARS))
        };
        let Some(activity_summary) = activity_summary else {
            return Vec::new();
        };
        let merged = merge_codex_subagent_metadata(
            subagents,
            &delegation_id,
            None,
            None,
            None,
            None,
            Some(activity_summary),
            None,
            child_turn_id,
            false,
        );
        return vec![NormalizedProviderEvent {
            event_type: "delegation.updated".to_owned(),
            priority: EventPriority::P2,
            payload: json!({
                "schema": "paperclip.delegation.v1",
                "delegationId": delegation_id,
                "action": "spawn",
                "status": "running",
                "children": [codex_delegation_child_payload(&delegation_id, "running", &merged)],
            }),
        }];
    }

    if method == "item/completed" && item_type == "reasoning" {
        let buffered = subagents
            .as_deref_mut()
            .and_then(|map| map.get_mut(&delegation_id))
            .map(|entry| {
                entry.reasoning_item_id = None;
                let text = entry.reasoning_summary_buffer.trim().to_owned();
                entry.reasoning_summary_buffer.clear();
                text
            })
            .filter(|text| !text.is_empty());
        let summary_text = reasoning_summary_text(provider_item)
            .or_else(|| optional_bounded_string(provider_item.get("text"), MAX_TEXT_CHARS))
            .or(buffered);
        let Some(summary_text) = summary_text else {
            return Vec::new();
        };
        let merged = merge_codex_subagent_metadata(
            subagents,
            &delegation_id,
            None,
            None,
            None,
            None,
            Some(summary_text),
            None,
            child_turn_id,
            false,
        );
        return vec![NormalizedProviderEvent {
            event_type: "delegation.updated".to_owned(),
            priority: EventPriority::P2,
            payload: json!({
                "schema": "paperclip.delegation.v1",
                "delegationId": delegation_id,
                "action": "spawn",
                "status": "running",
                "children": [codex_delegation_child_payload(&delegation_id, "running", &merged)],
            }),
        }];
    }

    Vec::new()
}

pub fn normalize_codex_notification(method: &str, params: &Value) -> Vec<NormalizedProviderEvent> {
    normalize_codex_notification_in(method, params, None)
}

/// As [`normalize_codex_notification`], resolving provider file paths against
/// the session working directory so edit rows and turn diffs stay workspace-relative.
pub fn normalize_codex_notification_in(
    method: &str,
    params: &Value,
    cwd: Option<&str>,
) -> Vec<NormalizedProviderEvent> {
    normalize_codex_notification_with_subagents(method, params, cwd, None)
}

/// As [`normalize_codex_notification_in`], also preserving per-subagent metadata
/// (such as non-null `model`, `role`, `summary`, and `result`) across delegation updates.
pub fn normalize_codex_notification_with_subagents(
    method: &str,
    params: &Value,
    cwd: Option<&str>,
    subagents: Option<&mut std::collections::BTreeMap<String, CodexSubagentMetadata>>,
) -> Vec<NormalizedProviderEvent> {
    let mut events = Vec::new();
    let push = |events: &mut Vec<NormalizedProviderEvent>,
                event_type: &str,
                priority: EventPriority,
                payload: Value| {
        events.push(NormalizedProviderEvent {
            event_type: event_type.to_owned(),
            priority,
            payload,
        });
    };

    match method {
        "paperclip/providerPerformance" => {
            let spans = provider_performance_spans(params);
            if !spans.is_empty() {
                push(
                    &mut events,
                    "harness.diagnostic",
                    EventPriority::P1,
                    json!({"code":"provider_performance_spans","spans":spans}),
                );
            }
        }
        "thread/compacted" => {
            let explicit_id = string(params.get("itemId").or_else(|| params.get("compactionId")));
            let fallback_id = format!(
                "{}:{}",
                string(params.get("threadId")),
                string(params.get("turnId"))
            );
            push(
                &mut events,
                "context.compacted",
                EventPriority::P1,
                json!({
                    "schema": "paperclip.context.compacted.v1",
                    // Preserve a provider-supplied compaction identity when present;
                    // otherwise fall back to thread+turn for Codex notifications.
                    "compactionId": stable_id(
                        if explicit_id.is_empty() {
                            &fallback_id
                        } else {
                            explicit_id
                        },
                        "codex-compaction",
                    ),
                    "reason": "provider",
                    "preTokens": Value::Null,
                    "postTokens": Value::Null,
                    "sameSession": true,
                }),
            );
        }
        "turn/started" => push(
            &mut events,
            "turn.started",
            EventPriority::P0,
            json!({
                "provider": "codex",
                "providerTurnId": params.pointer("/turn/id").or_else(|| params.get("turnId")).and_then(Value::as_str),
            }),
        ),
        "turn/completed" | "turn/failed" | "turn/cancelled" | "turn/interrupted" => {
            let status = match method {
                "turn/failed" => "failed",
                "turn/cancelled" => "cancelled",
                "turn/interrupted" => "interrupted",
                _ => string(
                    params
                        .pointer("/turn/status")
                        .or_else(|| params.get("status")),
                ),
            };
            let event_type = normalized_codex_terminal_event_type(method, params)
                .expect("matched Codex terminal method has a normalized terminal type");
            push(
                &mut events,
                event_type,
                EventPriority::P0,
                json!({
                    "provider": "codex",
                    "providerTurnId": params.pointer("/turn/id").or_else(|| params.get("turnId")).and_then(Value::as_str),
                    "status": provider_status(status, true),
                    "error": codex_terminal_error(params, event_type),
                }),
            );
        }
        "turn/diff/updated" => {
            let turn_id = stable_id(string(params.get("turnId")), "codex-turn");
            if let Some(diff) = params.get("diff").and_then(Value::as_str) {
                push(
                    &mut events,
                    "workspace.change.updated",
                    EventPriority::P2,
                    crate::tool_file_changes::codex_turn_diff_snapshot(&turn_id, diff, cwd),
                );
            }
        }
        "turn/plan/updated" => {
            let plan_id = stable_id(string(params.get("turnId")), "codex-plan");
            let steps = params
                .get("plan")
                .and_then(Value::as_array)
                .map(|steps| {
                    steps
                        .iter()
                        .take(256)
                        .enumerate()
                        .filter_map(|(index, step)| {
                            let body = bounded_text(string(step.get("step")), MAX_TEXT_CHARS);
                            if body.trim().is_empty() {
                                return None;
                            }
                            Some(json!({
                                "stepId": format!("step-{}", index + 1),
                                "body": body,
                                "status": match string(step.get("status")) {
                                    "inProgress" | "in_progress" => "in_progress",
                                    "completed" => "completed",
                                    "blocked" | "failed" | "error" => "blocked",
                                    _ => "pending",
                                },
                            }))
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            let complete = !steps.is_empty()
                && steps
                    .iter()
                    .all(|step| step.get("status").and_then(Value::as_str) == Some("completed"));
            push(
                &mut events,
                "plan.updated",
                EventPriority::P1,
                json!({
                    "schema": "paperclip.plan.updated.v1",
                    "planId": plan_id,
                    "revision": params.get("revision").and_then(Value::as_u64).filter(|value| *value > 0).unwrap_or(1),
                    "explanation": params.get("explanation").and_then(Value::as_str).map(|value| bounded_text(value, MAX_TEXT_CHARS)),
                    "steps": steps,
                    "complete": complete,
                    "syncStatus": "not_applicable",
                    "documentRevision": Value::Null,
                }),
            );
        }
        "paperclip/resumeUsageSnapshot" => push(
            &mut events,
            "harness.diagnostic",
            EventPriority::P0,
            json!({
                "code": "codex_resume_usage_snapshot",
                "method": "thread/tokenUsage/updated",
                "classification": "resume_usage_snapshot",
                "receivedThreadId": params.get("threadId"),
                "receivedTurnId": params.get("turnId"),
                "cumulative": measurement(params.get("total").unwrap_or(&Value::Null)),
            }),
        ),
        "thread/tokenUsage/updated" => {
            let cumulative = params
                .get("tokenUsage")
                .and_then(|value| value.get("total"))
                .or_else(|| params.get("total"))
                .unwrap_or(&Value::Null);
            let run_delta = params
                .get("tokenUsage")
                .and_then(|value| value.get("last"))
                .or_else(|| params.get("last"));
            let usage_text = |name: &str| {
                params
                    .get("tokenUsage")
                    .and_then(|value| value.get(name))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty() && value.chars().count() <= 240)
                    .map(str::to_owned)
            };
            let mut payload = json!({
                "provider": "codex",
                "model": params.get("model").and_then(Value::as_str).map(|value| bounded_text(value, 240)),
                "providerSessionId": params.get("threadId").and_then(Value::as_str).map(|value| bounded_text(value, 240)),
                "providerRequestId": usage_text("providerRequestId"),
                "cumulative": measurement(cumulative),
                // `total` is session-cumulative. Preserve whether Codex
                // supplied a per-run delta so consumers never relabel a
                // session total or a placeholder zero as run usage.
                "runDeltaAvailable": run_delta.is_some(),
                "runDelta": measurement(run_delta.unwrap_or(&Value::Null)),
            });
            if let Some(upstream_provider) = usage_text("upstreamProvider") {
                payload["upstreamProvider"] = Value::String(upstream_provider);
            }
            push(&mut events, "usage.reported", EventPriority::P0, payload);
        }
        "warning"
            if params.get("classification").and_then(Value::as_str)
                == Some("unrelated_information") =>
        {
            push(
                &mut events,
                "harness.diagnostic",
                EventPriority::P1,
                json!({
                    "code": "codex_unrelated_information",
                    "classification": "unrelated_information",
                    "providerMethod": params.get("providerMethod").and_then(Value::as_str).map(|value| bounded_text(value, 160)),
                    "expectedThreadId": params.get("expectedThreadId").and_then(Value::as_str).map(|value| bounded_text(value, 256)),
                    "receivedThreadId": params.get("receivedThreadId").and_then(Value::as_str).map(|value| bounded_text(value, 256)),
                    "expectedTurnId": params.get("expectedTurnId").and_then(Value::as_str).map(|value| bounded_text(value, 256)),
                    "receivedTurnId": params.get("receivedTurnId").and_then(Value::as_str).map(|value| bounded_text(value, 256)),
                }),
            )
        }
        "error" => push(
            &mut events,
            "provider.notice.recorded",
            EventPriority::P0,
            codex_error_notice(params),
        ),
        // Only a failed start is user-facing: the agent then runs without that
        // server's tools. starting/ready/cancelled stay in the raw run log.
        "mcpServer/startupStatus/updated"
            if params.get("status").and_then(Value::as_str) == Some("failed") =>
        {
            let name: String = string(params.get("name"))
                .trim()
                .chars()
                .take(160)
                .collect();
            let server_name = if name.is_empty() {
                "An".to_owned()
            } else {
                name
            };
            let failure_reason = string(params.get("failureReason"));
            let reason = if failure_reason == "reauthenticationRequired" {
                "needs re-authentication".to_owned()
            } else {
                mcp_startup_error_reason(string(params.get("error")))
            };
            let notice_id = stable_id(&format!("mcp-startup:{server_name}"), "mcp-startup");
            let mut details = vec![json!({"name": "server", "value": server_name})];
            if !reason.is_empty() {
                details.push(
                    json!({"name": "reason", "value": bounded_text(&reason, MAX_TEXT_CHARS)}),
                );
            }
            if !failure_reason.is_empty() {
                details.push(
                    json!({"name": "failureReason", "value": bounded_text(failure_reason, 160)}),
                );
            }
            let summary = if reason.is_empty() {
                format!("{server_name} MCP server failed to start")
            } else {
                format!("{server_name} MCP server failed to start: {reason}")
            };
            push(
                &mut events,
                "provider.notice.recorded",
                EventPriority::P0,
                json!({
                    "schema": "paperclip.provider.notice.v1",
                    "noticeId": notice_id,
                    "severity": "warning",
                    "category": "mcp_server_startup_failed",
                    "scope": "session",
                    "recoverable": true,
                    "userActionable": true,
                    "summary": bounded_text(&summary, MAX_TEXT_CHARS),
                    "details": details,
                }),
            )
        }
        "warning" | "deprecationNotice" | "configWarning" => push(
            &mut events,
            "provider.notice.recorded",
            EventPriority::P0,
            json!({
                "schema": "paperclip.provider.notice.v1",
                "noticeId": stable_id(&format!("codex-{method}"), "codex-notice"),
                "severity": if method == "error" { "error" } else { "warning" },
                "category": method.replace('/', "_"),
                "scope": if method.contains("config") { "environment" } else { "turn" },
                "recoverable": method != "error",
                "userActionable": true,
                "summary": bounded_text(
                    ["summary", "message", "details"].iter()
                        .map(|key| string(params.get(*key)))
                        .find(|value| !value.trim().is_empty())
                        .unwrap_or("Provider notice"),
                    MAX_TEXT_CHARS,
                ),
            }),
        ),
        "hook/started" | "hook/completed" => push(
            &mut events,
            if method == "hook/started" {
                "hook.started"
            } else {
                "hook.completed"
            },
            EventPriority::P2,
            crate::governance_events::codex_hook_payload(method, params),
        ),
        "item/autoApprovalReview/started" | "item/autoApprovalReview/completed" => push(
            &mut events,
            if method.ends_with("started") {
                "safety.review.started"
            } else {
                "safety.review.completed"
            },
            EventPriority::P1,
            crate::governance_events::codex_safety_review_payload(method, params),
        ),
        "item/agentMessage/delta" => push(
            &mut events,
            "item.delta",
            EventPriority::P2,
            json!({
                "provider": "codex",
                "itemId": stable_id(string(params.get("itemId")), "codex-message"),
                "kind": "agentMessage",
                "channel": "progress",
                "providerMethod": method,
                "text": bounded_text(string(params.get("delta")), MAX_TEXT_CHARS),
            }),
        ),
        // Provider-written reasoning summaries. Each later summary part starts
        // after a blank line, matching the completed item's joined `summary[]`.
        "item/reasoning/summaryTextDelta" | "item/reasoning/summaryPartAdded" => {
            let text = if method == "item/reasoning/summaryPartAdded" {
                if params
                    .get("summaryIndex")
                    .and_then(Value::as_u64)
                    .unwrap_or(0)
                    == 0
                {
                    return events;
                }
                "\n\n".to_owned()
            } else {
                bounded_text(string(params.get("delta")), MAX_TEXT_CHARS)
            };
            push(
                &mut events,
                "item.delta",
                EventPriority::P2,
                json!({
                    "provider": "codex",
                    "itemId": stable_id(string(params.get("itemId")), "codex-item"),
                    "kind": "reasoning",
                    "channel": "summary",
                    "providerMethod": method,
                    "text": text,
                }),
            );
        }
        "item/started" | "item/updated" | "item/completed" => {
            let provider_item = item(params);
            let item_id = stable_id(string(provider_item.get("id")), "codex-item");
            let item_type = string(provider_item.get("type"));
            let provider_phase = string(provider_item.get("phase"));
            let completed = method == "item/completed";
            // A proposed plan travels as a schema-bounded rich event, so the
            // durable display bound never cuts the document.
            let proposal = match (item_type, method) {
                ("plan", "item/started") => Some((false, String::new())),
                ("plan", "item/completed") => Some((
                    true,
                    plan_proposal_markdown(string(provider_item.get("text"))),
                )),
                ("agentMessage", "item/completed")
                    if provider_phase.is_empty() || provider_phase == "final_answer" =>
                {
                    proposed_plan_block(string(provider_item.get("text")))
                        .map(|block| (true, plan_proposal_markdown(&block)))
                        .filter(|(_, markdown)| !markdown.is_empty())
                }
                _ => None,
            };
            if let Some((proposal_completed, markdown)) = proposal {
                push(
                    &mut events,
                    "plan.proposed",
                    if proposal_completed {
                        EventPriority::P1
                    } else {
                        EventPriority::P2
                    },
                    json!({
                        "schema": "paperclip.plan.proposed.v1",
                        "proposalId": item_id,
                        "status": if proposal_completed { "completed" } else { "streaming" },
                        "markdown": markdown,
                        "source": "codex_plan_item",
                    }),
                );
            }
            if item_type == "fileChange" {
                let file_changes =
                    crate::tool_file_changes::codex_file_changes(provider_item.get("changes"), cwd);
                let mut payload = json!({
                    "schema": "paperclip.tool.execution.v1",
                    "executionId": item_id,
                    "transport": "builtin",
                    "operation": "edit",
                    "name": "apply_patch",
                    "target": file_changes.as_ref().and_then(|files| files.get(0)).and_then(|file| file.get("path")).cloned().unwrap_or(Value::Null),
                    "namespace": Value::Null,
                    "readOnly": false,
                    "status": provider_status(string(provider_item.get("status")), completed),
                    "durationMs": Value::Null,
                    "exitCode": Value::Null,
                    "progress": Value::Null,
                });
                if let (Some(object), Value::Object(output)) =
                    (payload.as_object_mut(), bounded_output(""))
                {
                    object.extend(output);
                }
                if let Some(file_changes) = file_changes {
                    payload["fileChanges"] = file_changes;
                }
                push(
                    &mut events,
                    if completed {
                        "tool.execution.completed"
                    } else if method == "item/updated" {
                        "tool.execution.progressed"
                    } else {
                        "tool.execution.started"
                    },
                    if completed {
                        EventPriority::P1
                    } else {
                        EventPriority::P2
                    },
                    payload,
                );
            }
            // The fileChange item event above stays alongside the edit row:
            // recovery and progress projections classify the native item kind.
            if matches!(
                item_type,
                "commandExecution" | "mcpToolCall" | "dynamicToolCall" | "builtinToolCall"
            ) {
                let mut payload = json!({
                    "schema": "paperclip.tool.execution.v1",
                    "executionId": item_id,
                    "transport": match item_type { "mcpToolCall" => "mcp", "dynamicToolCall" => "dynamic", "builtinToolCall" => "builtin", _ => "process" },
                    "operation": if item_type == "commandExecution" { codex_command_operation(provider_item) } else { "unknown" },
                    "name": provider_item.get("tool").or_else(|| provider_item.get("command")).and_then(Value::as_str).map(|value| bounded_text(value, 240)),
                    "target": if item_type == "commandExecution" { codex_command_target(provider_item, cwd) } else { Value::Null },
                    "namespace": provider_item.get("server").and_then(Value::as_str).map(|value| bounded_text(value, 240)),
                    "readOnly": provider_item.get("readOnlyHint").and_then(Value::as_bool),
                    "status": provider_status(string(provider_item.get("status")), completed),
                    "durationMs": provider_item.get("durationMs").and_then(Value::as_u64),
                    "exitCode": provider_item.get("exitCode").and_then(Value::as_i64),
                    "progress": Value::Null,
                });
                if let (Some(object), Value::Object(output)) = (
                    payload.as_object_mut(),
                    bounded_output(string(
                        provider_item
                            .get("aggregatedOutput")
                            .or_else(|| provider_item.get("output")),
                    )),
                ) {
                    object.extend(output);
                }
                if item_type == "commandExecution" {
                    if let Some(subject) = codex_command_subject(provider_item, cwd) {
                        payload["subject"] = Value::String(subject);
                    }
                }
                if let Some(parent_raw) = provider_item
                    .get("parentItemId")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                {
                    let parent_item_id = stable_id(parent_raw, "tool-parent");
                    if parent_item_id != item_id {
                        payload["parentItemId"] = Value::String(parent_item_id);
                    }
                }
                push(
                    &mut events,
                    if completed {
                        "tool.execution.completed"
                    } else if method == "item/updated" {
                        "tool.execution.progressed"
                    } else {
                        "tool.execution.started"
                    },
                    if completed {
                        EventPriority::P1
                    } else {
                        EventPriority::P2
                    },
                    payload,
                );
            } else if matches!(item_type, "collabAgentToolCall" | "subAgentActivity") {
                for (event_type, payload) in codex_delegation_events(
                    provider_item,
                    &item_id,
                    completed,
                    method == "item/updated",
                    subagents,
                ) {
                    push(
                        &mut events,
                        event_type,
                        if event_type == "delegation.completed" {
                            EventPriority::P1
                        } else {
                            EventPriority::P2
                        },
                        payload,
                    );
                }
            } else {
                let mut payload = json!({
                    "provider": "codex",
                    "itemId": item_id,
                    "kind": bounded_text(item_type, 160),
                    "status": provider_status(string(provider_item.get("status")), completed),
                    // Only an explicit `final_answer` phase marks the reply. Legacy
                    // builds omit `phase` on every agentMessage, commentary included,
                    // so an empty phase stays a progress preview. (The plan-proposal
                    // branch above accepts an empty phase because it matches content.)
                    "channel": if item_type == "agentMessage" && provider_phase == "final_answer" {
                        "final"
                    } else if item_type == "agentMessage" {
                        "progress"
                    } else {
                        "detail"
                    },
                    "text": provider_item.get("text").and_then(Value::as_str).map(|value| {
                        if completed && item_type == "agentMessage" && provider_phase == "final_answer" {
                            final_agent_message_text(value)
                        } else {
                            bounded_text(value, MAX_TEXT_CHARS)
                        }
                    })
                        .or_else(|| (item_type == "reasoning").then(|| reasoning_summary_text(provider_item)).flatten()),
                });
                // Preserve only actual terminal invocation identity in the compatibility
                // projection. Arguments, arbitrary tool names and result bodies stay omitted.
                if item_type == "tool_call" {
                    if let Some(name @ ("paperclip_finish" | "paperclip_block")) =
                        provider_item.get("name").and_then(Value::as_str)
                    {
                        payload
                            .as_object_mut()
                            .expect("item payload is an object")
                            .insert("item".to_owned(), json!({ "name": name }));
                    }
                }
                // Web research and intentional waits are already user-visible
                // activity. Keep their bounded identity (query, action, cited
                // sources, planned duration) so the driver's canonical
                // `research.*` and `wait.*` events are not empty.
                if let Some(activity) = codex_activity_item_fields(item_type, provider_item) {
                    payload
                        .as_object_mut()
                        .expect("item payload is an object")
                        .insert("item".to_owned(), activity);
                }
                if !provider_phase.is_empty() {
                    payload
                        .as_object_mut()
                        .expect("item payload is an object")
                        .insert(
                            "providerPhase".to_owned(),
                            Value::String(bounded_text(provider_phase, 160)),
                        );
                }
                push(
                    &mut events,
                    if completed {
                        "item.completed"
                    } else {
                        "item.started"
                    },
                    if completed {
                        EventPriority::P1
                    } else {
                        EventPriority::P2
                    },
                    payload,
                );
            }
        }
        _ => {}
    }

    events
}

/// Converts a flushed mid-turn ACPX narration segment into a completed progress
/// agent message reusing the exact `item_id` streamed by its preceding deltas so
/// transcript readers deduplicate them cleanly.
///
/// Returns `None` when the redacted text exceeds `MAX_FINAL_AGENT_MESSAGE_CHARS`
/// so a truncated progress snapshot is never emitted over full saved deltas.
pub(crate) fn normalize_acpx_progress_message(
    item_id: &str,
    text: &str,
) -> Option<NormalizedProviderEvent> {
    let redacted = redact_sensitive_text_values(text);
    if redacted.chars().count() > MAX_FINAL_AGENT_MESSAGE_CHARS {
        return None;
    }
    Some(NormalizedProviderEvent {
        event_type: "item.completed".to_owned(),
        priority: EventPriority::P1,
        payload: json!({
            "provider": "acpx",
            "itemId": item_id,
            "kind": "agentMessage",
            "status": "completed",
            "channel": "progress",
            "providerPhase": "commentary",
            "text": redacted,
        }),
    })
}

pub(crate) fn acpx_assistant_item_id(
    message_id: &str,
    turn_id: &str,
    segment: u64,
    reuse_message_id: bool,
) -> String {
    if !message_id.is_empty() && !reuse_message_id {
        return acpx_message_item_id(message_id, turn_id, "assistant-message");
    }
    if segment == 0 {
        return acpx_message_item_id(message_id, turn_id, "assistant-message");
    }
    acpx_message_item_id(
        "",
        &format!("{turn_id}:segment:{segment}"),
        "assistant-message",
    )
}

/// Converts an already scope-checked and payload-validated ACPX runtime event
/// into provider-neutral PRP activity. Operational events such as semantic
/// results and turn completion remain owned by the stateful provider adapter.
/// ACP thought deltas are provider-authored display summaries. Preserve each
/// bounded delta on a stable reasoning identity rather than dropping the text
/// or collapsing the stream to an empty start marker.
pub fn normalize_acpx_runtime_event(
    kind: AcpxRuntimeEventKind,
    payload: &Value,
    tool_operation: Option<&str>,
    fallback_item_id: &str,
    turn_id: &str,
    provider_requests: u64,
) -> Vec<NormalizedProviderEvent> {
    let item_id = match kind {
        AcpxRuntimeEventKind::TextDelta => acpx_message_item_id(
            string(payload.get("messageId")),
            turn_id,
            "assistant-message",
        ),
        AcpxRuntimeEventKind::Thinking => {
            acpx_message_item_id(string(payload.get("messageId")), turn_id, "reasoning")
        }
        AcpxRuntimeEventKind::ToolCall => {
            acpx_opaque_item_id(string(payload.get("toolCallId")), fallback_item_id, "tool")
        }
        AcpxRuntimeEventKind::Plan => stable_id(turn_id, fallback_item_id),
        _ => stable_id(string(payload.get("messageId")), fallback_item_id),
    };
    let compaction = matches!(kind, AcpxRuntimeEventKind::ProviderNotice)
        .then(|| acpx_compaction_notice_completed(payload, turn_id))
        .flatten();
    let mut events = match kind {
        AcpxRuntimeEventKind::TextDelta => vec![NormalizedProviderEvent {
            event_type: "item.delta".to_owned(),
            priority: EventPriority::P2,
            payload: json!({
                "provider": "acpx",
                "itemId": item_id,
                "kind": "agentMessage",
                "channel": "progress",
                "providerMethod": "runtime.event",
                "text": bounded_text(string(payload.get("text")), MAX_TEXT_CHARS),
            }),
        }],
        AcpxRuntimeEventKind::Thinking => vec![NormalizedProviderEvent {
            event_type: "item.delta".to_owned(),
            priority: EventPriority::P2,
            payload: json!({
                "provider": "acpx",
                "itemId": item_id,
                "kind": "reasoning",
                "channel": "summary",
                "providerMethod": "runtime.event",
                "text": bounded_text(string(payload.get("text")), MAX_TEXT_CHARS),
            }),
        }],
        AcpxRuntimeEventKind::Plan => normalize_acpx_plan(payload, &item_id),
        AcpxRuntimeEventKind::Status => {
            normalize_acpx_status(payload, &item_id, turn_id, provider_requests)
        }
        AcpxRuntimeEventKind::ToolCall => {
            normalize_acpx_tool_call(payload, &item_id, tool_operation.unwrap_or("unknown"))
        }
        AcpxRuntimeEventKind::ProviderNotice => {
            // A provider-supplied key pairs lifecycle notices (compaction start
            // and end) into one notice within the turn.
            let notice_id = match string(payload.get("noticeKey")) {
                "" => item_id.clone(),
                key => stable_id(&format!("{turn_id}:{key}"), fallback_item_id),
            };
            let mut event = acpx_notice(
                &notice_id,
                string(payload.get("severity")),
                string(payload.get("category")),
                string(payload.get("summary")),
                false,
            );
            if let Some(details) = payload.get("details").and_then(Value::as_array) {
                let details: Vec<Value> = details
                    .iter()
                    .take(64)
                    .filter_map(|detail| {
                        let name = detail.get("name").and_then(Value::as_str)?;
                        let value = detail.get("value").and_then(Value::as_str)?;
                        (!name.trim().is_empty()).then(|| {
                            json!({
                                "name": bounded_text(name, 160),
                                "value": bounded_text(value, MAX_TEXT_CHARS),
                            })
                        })
                    })
                    .collect();
                if !details.is_empty() {
                    event.payload["details"] = Value::Array(details);
                }
            }
            vec![event]
        }
        AcpxRuntimeEventKind::Error => vec![acpx_notice(
            &item_id,
            "error",
            string(payload.get("code")),
            string(payload.get("message")),
            true,
        )],
        AcpxRuntimeEventKind::SemanticResult | AcpxRuntimeEventKind::Done => Vec::new(),
    };
    events.extend(compaction);
    events
}

/// A completed `context_compaction` notice (the sidecar's form of Claude's
/// compaction banner) also marks a context compaction.
fn acpx_compaction_notice_completed(
    payload: &Value,
    turn_id: &str,
) -> Option<NormalizedProviderEvent> {
    if string(payload.get("category")) != "context_compaction" {
        return None;
    }
    let completed = payload
        .get("details")
        .and_then(Value::as_array)?
        .iter()
        .any(|detail| {
            string(detail.get("name")) == "Phase" && string(detail.get("value")) == "completed"
        });
    if !completed {
        return None;
    }
    Some(acpx_context_compacted(&stable_id(
        &format!("{turn_id}:{}", string(payload.get("noticeKey"))),
        "acpx-compaction",
    )))
}

fn acpx_context_compacted(compaction_id: &str) -> NormalizedProviderEvent {
    NormalizedProviderEvent {
        event_type: "context.compacted".to_owned(),
        priority: EventPriority::P1,
        payload: json!({
            "schema": "paperclip.context.compacted.v1",
            "compactionId": compaction_id,
            "reason": "provider",
            "preTokens": Value::Null,
            "postTokens": Value::Null,
            "sameSession": true,
        }),
    }
}

fn normalize_acpx_plan(payload: &Value, plan_id: &str) -> Vec<NormalizedProviderEvent> {
    let steps = payload
        .get("entries")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .take(256)
        .enumerate()
        .filter_map(|(index, entry)| {
            let body = bounded_text(string(entry.get("content")), MAX_TEXT_CHARS);
            if body.trim().is_empty() {
                return None;
            }
            Some(json!({
                "stepId": format!("step-{}", index + 1),
                "body": body,
                "status": match string(entry.get("status")) {
                    "inProgress" | "in_progress" => "in_progress",
                    "completed" => "completed",
                    "blocked" | "failed" | "error" => "blocked",
                    _ => "pending",
                },
            }))
        })
        .collect::<Vec<_>>();
    let complete = !steps.is_empty()
        && steps
            .iter()
            .all(|step| step.get("status").and_then(Value::as_str) == Some("completed"));
    vec![NormalizedProviderEvent {
        event_type: "plan.updated".to_owned(),
        priority: EventPriority::P1,
        payload: json!({
            "schema": "paperclip.plan.updated.v1",
            "planId": plan_id,
            "revision": payload
                .get("revision")
                .and_then(Value::as_u64)
                .filter(|revision| *revision > 0)
                .unwrap_or(1),
            "explanation": Value::Null,
            "steps": steps,
            "complete": complete,
            "syncStatus": "not_applicable",
            "documentRevision": Value::Null,
        }),
    }]
}

fn acpx_message_item_id(message_id: &str, turn_id: &str, channel: &str) -> String {
    let mut digest = Sha256::new();
    digest.update(b"paperclip.acpx.message-item.v1\0");
    digest.update(channel.as_bytes());
    digest.update(b"\0");
    digest.update(turn_id.as_bytes());
    let fallback = format!("acpx-{channel}-{:x}", digest.finalize());
    acpx_opaque_item_id(message_id, &fallback, channel)
}

fn acpx_opaque_item_id(value: &str, fallback: &str, kind: &str) -> String {
    if value.is_empty() {
        return fallback.to_owned();
    }
    if is_stable_id(value, SHORT_STABLE_ID_CHARS) {
        return value.to_owned();
    }
    let mut digest = Sha256::new();
    digest.update(b"paperclip.acpx.opaque-item.v1\0");
    digest.update(kind.as_bytes());
    digest.update(b"\0");
    digest.update(value.as_bytes());
    format!("acpx-{kind}-{:x}", digest.finalize())
}

fn normalize_acpx_status(
    payload: &Value,
    item_id: &str,
    turn_id: &str,
    provider_requests: u64,
) -> Vec<NormalizedProviderEvent> {
    let tag = string(payload.get("tag"));
    if tag == "usage_update" {
        let breakdown = payload.get("breakdown").unwrap_or(&Value::Null);
        let cache_read = breakdown
            .get("cachedReadTokens")
            .or_else(|| breakdown.get("cacheReadTokens"));
        let cache_write = breakdown
            .get("cachedWriteTokens")
            .or_else(|| breakdown.get("cacheWriteTokens"));
        // ACPX marks every breakdown field optional and defines omission as
        // unknown. Only advertise a complete per-turn delta when every field
        // that feeds a Paperclip token budget is explicitly present.
        let run_delta_available = breakdown
            .get("inputTokens")
            .and_then(Value::as_u64)
            .is_some()
            && breakdown
                .get("outputTokens")
                .and_then(Value::as_u64)
                .is_some()
            && breakdown
                .get("thoughtTokens")
                .and_then(Value::as_u64)
                .is_some()
            && cache_read.and_then(Value::as_u64).is_some()
            && cache_write.and_then(Value::as_u64).is_some();
        let cost_is_usd = match payload.pointer("/cost/currency") {
            None => true,
            Some(Value::String(currency)) => currency.eq_ignore_ascii_case("USD"),
            Some(_) => false,
        };
        let turn_cost = payload.pointer("/cost/basis").and_then(Value::as_str) == Some("turn");
        let provider_cost = if cost_is_usd {
            payload
                .pointer("/cost/amount")
                .and_then(Value::as_f64)
                .filter(|value| value.is_finite() && *value >= 0.0)
                .unwrap_or(0.0)
        } else {
            0.0
        };
        let cumulative = json!({
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "cacheWriteTokens": 0,
            "activeSeconds": 0.0,
            "requests": provider_requests,
            "providerCostUsd": if turn_cost { 0.0 } else { provider_cost },
        });
        let run_delta = json!({
            "inputTokens": nonnegative_u64(breakdown.get("inputTokens")),
            // PRP v1 has no separate reasoning-token field. Fold ACPX thought
            // tokens into output so spend and token ceilings cannot undercount
            // reasoning work.
            "outputTokens": nonnegative_u64(breakdown.get("outputTokens"))
                .saturating_add(nonnegative_u64(breakdown.get("thoughtTokens"))),
            "cacheReadTokens": nonnegative_u64(
                cache_read,
            ),
            "cacheWriteTokens": nonnegative_u64(
                cache_write,
            ),
            "activeSeconds": 0.0,
            "requests": 1,
            "providerCostUsd": if turn_cost { provider_cost } else { 0.0 },
        });
        let mut usage = NormalizedProviderEvent {
            event_type: "usage.reported".to_owned(),
            priority: EventPriority::P0,
            payload: json!({
                "provider": "acpx",
                "model": payload
                    .get("model")
                    .and_then(Value::as_str)
                    .map(|value| bounded_text(value, 240)),
                "providerSessionId": Value::Null,
                "providerRequestId": Value::Null,
                "cumulative": cumulative,
                "runDeltaAvailable": run_delta_available,
                "runDelta": run_delta,
            }),
        };
        if let Some(context) = acpx_context_usage(payload) {
            usage.payload["context"] = context;
        }
        // Claude forwards its SDK rate_limit_event on usage_update; the
        // sidecar passes only the sanitized `rateLimit` fields.
        let rate_limits = payload.get("rateLimit").and_then(|info| {
            crate::provider_rate_limits::claude_rate_limit_snapshot(
                info,
                &crate::provider_rate_limits::now_iso(),
            )
        });
        return match rate_limits {
            Some(snapshot) => vec![
                usage,
                crate::provider_rate_limits::rate_limit_notice(
                    &snapshot,
                    &stable_id(&format!("{item_id}:rate-limits"), "acpx-rate-limits"),
                ),
            ],
            None => vec![usage],
        };
    }
    if tag == "current_mode_update" {
        let status = string(payload.get("text"));
        return vec![NormalizedProviderEvent {
            event_type: "review.mode.changed".to_owned(),
            priority: EventPriority::P1,
            payload: json!({
                "schema": "paperclip.review.mode_changed.v1",
                "reviewId": stable_id(turn_id, item_id),
                "state": if status.to_ascii_lowercase().contains("review")
                    || status.to_ascii_lowercase().contains("plan")
                {
                    "entered"
                } else {
                    "exited"
                },
                "scope": if status.is_empty() {
                    Value::Null
                } else {
                    Value::String(bounded_text(status, MAX_TEXT_CHARS))
                },
            }),
        }];
    }
    if tag == "session_info_update"
        && payload.get("userInputRead").and_then(Value::as_bool) == Some(true)
    {
        return vec![NormalizedProviderEvent {
            event_type: "item.started".to_owned(),
            priority: EventPriority::P1,
            payload: json!({
                "provider": "acpx",
                "itemId": format!("{item_id}:user-input"),
                "kind": "userMessage",
            }),
        }];
    }
    if matches!(
        tag,
        "available_commands_update" | "config_option_update" | "session_info_update"
    ) {
        return Vec::new();
    }
    vec![acpx_notice(
        item_id,
        "info",
        tag,
        string(payload.get("text")),
        false,
    )]
}

/// Matches the TypeScript ACP display-name parser. This is presentation metadata;
/// semantic dispatch and the preclassified operation never derive authority from it.
fn acpx_mcp_tool_identity(value: &str) -> Option<(&str, &str)> {
    let has_line_terminator = |text: &str| text.contains(['\n', '\r', '\u{2028}', '\u{2029}']);
    if value
        .get(..5)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("mcp__"))
    {
        let rest = &value[5..];
        if !has_line_terminator(rest) {
            // The namespace is nonempty and the first eligible separator wins,
            // including overlapping separators when the namespace starts with `_`.
            for (index, _) in rest.char_indices().skip(1) {
                if let Some(name) = rest[index..]
                    .strip_prefix("__")
                    .filter(|name| !name.is_empty())
                {
                    return Some((&rest[..index], name));
                }
            }
        }
    }
    if value
        .get(..4)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("mcp."))
    {
        let (namespace, name) = value[4..].split_once('.')?;
        if !namespace.is_empty() && !name.is_empty() && !has_line_terminator(name) {
            return Some((namespace, name));
        }
    }
    None
}

fn normalize_acpx_tool_call(
    payload: &Value,
    item_id: &str,
    operation: &str,
) -> Vec<NormalizedProviderEvent> {
    let native_status = string(payload.get("status"));
    let status = provider_status(native_status, native_status == "completed");
    let terminal = status != "running";
    let detail = payload.get("toolDetail").filter(|value| value.is_object());
    let detail_text = |key: &str| {
        detail
            .and_then(|detail| detail.get(key))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
    };
    // The native tool name ("Bash", "Write", "mcp__server__tool") beats the
    // free-text display title ("Terminal", a command line, "Preparing file…").
    let raw_title = detail_text("toolName").unwrap_or_else(|| string(payload.get("title")).trim());
    let mcp = acpx_mcp_tool_identity(raw_title);
    let name = bounded_text(mcp.map_or(raw_title, |(_, name)| name), 240);
    let output = match payload
        .get("rawOutput")
        .filter(|value| !value.is_null())
        .or_else(|| payload.get("output"))
    {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(value)) => value.clone(),
        Some(value) => serde_json::to_string(value).unwrap_or_default(),
    };
    let mut normalized = json!({
        "schema": "paperclip.tool.execution.v1",
        "executionId": item_id,
        "transport": if mcp.is_some() { "mcp" } else { "builtin" },
        "operation": operation,
        "name": if name.is_empty() { Value::Null } else { Value::String(name) },
        "target": safe_acpx_location(payload.pointer("/locations/0"), operation == "edit"),
        "namespace": mcp.map(|(namespace, _)| bounded_text(namespace, 240)),
        "readOnly": matches!(operation, "read" | "search" | "list"),
        "status": status,
        "durationMs": if terminal {
            detail.and_then(|detail| detail.get("durationMs")).and_then(Value::as_u64).map_or(Value::Null, Value::from)
        } else {
            Value::Null
        },
        "exitCode": if terminal {
            detail.and_then(|detail| detail.get("exitCode")).and_then(Value::as_i64).map_or(Value::Null, Value::from)
        } else {
            Value::Null
        },
        "progress": if terminal {
            Value::Null
        } else {
            payload
                .get("text")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .map(|value| Value::String(bounded_text(value, MAX_TEXT_CHARS)))
                .unwrap_or(Value::Null)
        },
    });
    if let Some(input_updated) = payload.get("inputUpdated").and_then(Value::as_bool) {
        normalized["inputUpdated"] = Value::Bool(input_updated);
    }
    for key in ["subject", "description", "blockedReason"] {
        if let Some(value) = detail_text(key) {
            normalized[key] = Value::String(bounded_text(value, MAX_TEXT_CHARS));
        }
    }
    let parent = string(payload.get("parentToolCallId"));
    if !parent.is_empty() {
        let parent_item_id = acpx_opaque_item_id(parent, "", "tool");
        if parent_item_id != item_id {
            normalized["parentItemId"] = Value::String(parent_item_id);
        }
    }
    if let Some(file_changes) =
        crate::tool_file_changes::sanitize_file_changes(payload.get("fileChanges"))
    {
        if normalized["target"].is_null() {
            normalized["target"] = file_changes[0]["path"].clone();
        }
        normalized["fileChanges"] = file_changes;
    }
    if let (Some(object), Value::Object(output)) =
        (normalized.as_object_mut(), bounded_output(&output))
    {
        object.extend(output);
    }
    vec![NormalizedProviderEvent {
        event_type: if terminal {
            "tool.execution.completed"
        } else if string(payload.get("tag")) == "tool_call" {
            "tool.execution.started"
        } else {
            "tool.execution.progressed"
        }
        .to_owned(),
        priority: if terminal {
            EventPriority::P1
        } else {
            EventPriority::P2
        },
        payload: normalized,
    }]
}

fn acpx_notice(
    item_id: &str,
    severity: &str,
    category: &str,
    summary: &str,
    user_actionable: bool,
) -> NormalizedProviderEvent {
    NormalizedProviderEvent {
        event_type: "provider.notice.recorded".to_owned(),
        priority: if severity == "error" {
            EventPriority::P0
        } else {
            EventPriority::P1
        },
        payload: json!({
            "schema": "paperclip.provider.notice.v1",
            "noticeId": item_id,
            "severity": match severity {
                "error" => "error",
                "warning" => "warning",
                _ => "info",
            },
            "category": stable_id(category, "acpx_provider_update"),
            "scope": "turn",
            "recoverable": severity != "error",
            "userActionable": user_actionable,
            "summary": if summary.trim().is_empty() {
                "The qualified ACP agent emitted a provider update.".to_owned()
            } else {
                bounded_text(summary, MAX_TEXT_CHARS)
            },
        }),
    }
}

fn codex_command_actions(item: &Value) -> &[Value] {
    item.get("commandActions")
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

/// Codex parses each shell command into read, search, list and unknown
/// actions. A command made only of reads is a read, and so on; anything
/// mixed or unparsed stays an execution.
fn codex_command_operation(item: &Value) -> &'static str {
    let actions = codex_command_actions(item);
    let kind = |action: &Value| match string(action.get("type")).to_ascii_lowercase().as_str() {
        "read" => "read",
        "search" => "search",
        "listfiles" | "list_files" => "list",
        _ => "execute",
    };
    match actions.first().map(kind) {
        Some(first) if actions.iter().all(|action| kind(action) == first) => first,
        _ => "execute",
    }
}

/// The single file a read-only command touched, relative to the command's cwd.
fn codex_command_target(item: &Value, workspace_root: Option<&str>) -> Value {
    let actions = codex_command_actions(item);
    if actions.len() != 1 {
        return Value::Null;
    }
    // One parsed action can still name several files (`sed -n 1,20p a b c`);
    // naming only the first would misstate what was read.
    if string(actions[0].get("type")).eq_ignore_ascii_case("read")
        && codex_command_operands(string(actions[0].get("command"))) > 1
    {
        return Value::Null;
    }
    codex_workspace_relative_path(item, string(actions[0].get("path")), workspace_root)
        .map_or(Value::Null, Value::String)
}

/// A Codex action path relative to the session workspace root. A relative
/// path is resolved against the command's own cwd first, so `cat server.ts`
/// run in `<root>/src` becomes `src/server.ts`. Returns None without a known
/// root, or for a path outside it: host paths never reach a persisted event.
fn codex_workspace_relative_path(
    item: &Value,
    path: &str,
    workspace_root: Option<&str>,
) -> Option<String> {
    let root = workspace_root?.trim().trim_end_matches('/');
    let path = path.trim();
    if root.is_empty() || !root.starts_with('/') || path.is_empty() || path.contains('\0') {
        return None;
    }
    let command_cwd = string(item.get("cwd")).trim();
    let base = if command_cwd.starts_with('/') {
        command_cwd
    } else {
        root
    };
    let absolute = if path.starts_with('/') {
        path.to_owned()
    } else {
        format!("{base}/{path}")
    };
    let mut segments: Vec<&str> = Vec::new();
    for segment in absolute.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                segments.pop()?;
            }
            other => segments.push(other),
        }
    }
    let root_segments: Vec<&str> = root
        .split('/')
        .filter(|segment| !segment.is_empty())
        .collect();
    if segments.len() < root_segments.len() || segments[..root_segments.len()] != root_segments[..]
    {
        return None;
    }
    let relative = segments[root_segments.len()..].join("/");
    Some(if relative.is_empty() {
        ".".to_owned()
    } else {
        bounded_text(&relative, 4_000)
    })
}

/// Non-flag operands after the program name, ignoring `sed` line ranges.
fn codex_command_operands(command: &str) -> usize {
    let words = shell_words(command);
    let program = words
        .first()
        .map(|word| word.rsplit('/').next().unwrap_or(word).to_owned())
        .unwrap_or_default();
    // `sed -n 1,20p FILE`: the script is not a file. `head -n 20 FILE`: the
    // flag's value is not a file. Every other non-flag word is an operand,
    // including numeric filenames.
    let is_sed_script = |word: &str| {
        word.trim_end_matches('p')
            .split(',')
            .all(|part| !part.is_empty() && part.chars().all(|c| c.is_ascii_digit() || c == '$'))
    };
    let mut count = 0;
    let mut skip_next = false;
    for word in words.iter().skip(1) {
        if skip_next {
            skip_next = false;
            continue;
        }
        if word.is_empty() {
            continue;
        }
        if word.starts_with('-') {
            skip_next = matches!(program.as_str(), "head" | "tail")
                && matches!(word.as_str(), "-n" | "-c")
                || program == "sed" && word == "-e";
            continue;
        }
        if program == "sed" && is_sed_script(word) {
            continue;
        }
        count += 1;
    }
    count
}

/// Split a command into words the way a POSIX shell groups them: single and
/// double quotes and backslash escapes keep spaces inside one word.
fn shell_words(command: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut current = String::new();
    let mut in_word = false;
    let mut quote: Option<char> = None;
    let mut characters = command.chars();
    while let Some(character) = characters.next() {
        match (quote, character) {
            (Some(open), close) if close == open => quote = None,
            (Some('"'), '\\') | (None, '\\') => {
                if let Some(escaped) = characters.next() {
                    current.push(escaped);
                }
                in_word = true;
            }
            (Some(_), other) => current.push(other),
            (None, '\'' | '"') => {
                quote = Some(character);
                in_word = true;
            }
            (None, other) if other.is_whitespace() => {
                if in_word {
                    words.push(std::mem::take(&mut current));
                    in_word = false;
                }
            }
            (None, other) => {
                current.push(other);
                in_word = true;
            }
        }
    }
    if in_word {
        words.push(current);
    }
    words
}

/// The command a person typed, without the `/bin/zsh -lc '…'` wrapper. Codex
/// already parsed each action's own command, so prefer those. A single search
/// reads as its query: `"TODO" in src`.
fn codex_command_subject(item: &Value, workspace_root: Option<&str>) -> Option<String> {
    let actions = codex_command_actions(item);
    if let [action] = actions {
        let query = string(action.get("query")).trim();
        if string(action.get("type")).eq_ignore_ascii_case("search") && !query.is_empty() {
            let scope = match codex_workspace_relative_path(
                item,
                string(action.get("path")),
                workspace_root,
            ) {
                Some(path) if path != "." => format!(" in {path}"),
                _ => String::new(),
            };
            return Some(bounded_text(&format!("\"{query}\"{scope}"), MAX_TEXT_CHARS));
        }
    }
    let parsed: Vec<&str> = codex_command_actions(item)
        .iter()
        .map(|action| string(action.get("command")).trim())
        .collect();
    let joined = if !parsed.is_empty() && parsed.iter().all(|command| !command.is_empty()) {
        parsed.join(" && ")
    } else {
        unwrap_shell_command(string(item.get("command")).trim()).to_owned()
    };
    (!joined.is_empty()).then(|| bounded_text(&joined, MAX_TEXT_CHARS))
}

fn unwrap_shell_command(command: &str) -> &str {
    for shell in [
        "/bin/zsh",
        "/bin/bash",
        "/bin/sh",
        "zsh",
        "bash",
        "sh",
        "/usr/bin/env bash",
        "/usr/bin/env zsh",
    ] {
        for flag in [" -lc ", " -c "] {
            if let Some(rest) = command
                .strip_prefix(shell)
                .and_then(|rest| rest.strip_prefix(flag))
            {
                let rest = rest.trim();
                for quote in ['\'', '"'] {
                    if rest.len() >= 2 && rest.starts_with(quote) && rest.ends_with(quote) {
                        return &rest[1..rest.len() - 1];
                    }
                }
                return rest;
            }
        }
    }
    command
}

fn nonnegative_u64(value: Option<&Value>) -> u64 {
    value.and_then(Value::as_u64).unwrap_or(0)
}

fn safe_acpx_location(value: Option<&Value>, allow_create_target: bool) -> Value {
    let Some(value) = value else {
        return Value::Null;
    };
    // Only the pinned sidecar may attest that it resolved this value within
    // the workspace under the provider host's path semantics. Ambiguous URI
    // scheme, Windows drive, and leading-backslash shapes additionally require
    // proof that the sidecar resolved an existing workspace entry as POSIX filename data,
    // or that an edit's not-yet-created target has an in-workspace parent.
    if value.get("pathBoundary").and_then(Value::as_str)
        != Some("paperclip.workspace_relative_display.v2")
    {
        return Value::Null;
    }
    let raw_path = value
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if raw_path.is_empty()
        || raw_path.starts_with('/')
        || !crate::tool_file_changes::is_single_line_path(raw_path)
        || raw_path.split('/').any(|segment| segment == "..")
    {
        return Value::Null;
    }
    let requires_entry_attestation = raw_path.starts_with('\\')
        || has_windows_drive_prefix(raw_path)
        || has_rfc_uri_scheme_prefix(raw_path);
    if requires_entry_attestation {
        let attestation = value.get("pathAttestation").and_then(Value::as_str);
        if attestation != Some("paperclip.workspace_entry.v1")
            && !(allow_create_target && attestation == Some("paperclip.workspace_create_target.v1"))
        {
            return Value::Null;
        }
    }
    Value::String(raw_path.chars().take(4_000).collect())
}

fn has_windows_drive_prefix(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn has_rfc_uri_scheme_prefix(value: &str) -> bool {
    let Some((scheme, _rest)) = value.split_once(':') else {
        return false;
    };
    let mut characters = scheme.chars();
    characters
        .next()
        .is_some_and(|first| first.is_ascii_alphabetic())
        && characters.all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '+' | '-' | '.')
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn acpx_turn_cost_is_not_a_cumulative_session_price() {
        let base = json!({"tag": "usage_update", "breakdown": {
            "inputTokens": 30787, "outputTokens": 5763, "cachedReadTokens": 475008,
            "cachedWriteTokens": 0, "thoughtTokens": 0
        }, "cost": {"amount": 0.336842, "currency": "USD", "basis": "turn"}});
        let first = normalize_acpx_status(&base, "item", "turn-1", 1);
        assert_eq!(first[0].payload["runDeltaAvailable"], true);
        assert_eq!(first[0].payload["runDelta"]["providerCostUsd"], 0.336842);
        assert_eq!(first[0].payload["cumulative"]["providerCostUsd"], 0.0);
        assert_eq!(first[0].payload["runDelta"]["inputTokens"], 30787);
        assert_eq!(first[0].payload["runDelta"]["outputTokens"], 5763);
        let mut second = base.clone();
        second["cost"]["amount"] = json!(0.001);
        let next = normalize_acpx_status(&second, "next", "turn-2", 2);
        assert_eq!(next[0].payload["runDelta"]["providerCostUsd"], 0.001);
        second["cost"].as_object_mut().unwrap().remove("basis");
        let cumulative = normalize_acpx_status(&second, "legacy", "turn-3", 3);
        assert_eq!(
            cumulative[0].payload["cumulative"]["providerCostUsd"],
            0.001
        );
        assert_eq!(cumulative[0].payload["runDelta"]["providerCostUsd"], 0.0);
    }

    #[test]
    fn acpx_usage_carries_context_window_occupancy() {
        let usage = normalize_acpx_status(
            &json!({"tag": "usage_update", "used": 34076, "size": 200000}),
            "item",
            "turn-1",
            1,
        );
        assert_eq!(
            usage[0].payload["context"],
            json!({"usedTokens": 34076, "windowTokens": 200000})
        );
        for missing in [
            json!({"tag": "usage_update", "used": 10}),
            json!({"tag": "usage_update", "used": 10, "size": 0}),
        ] {
            let usage = normalize_acpx_status(&missing, "item", "turn-1", 1);
            assert!(usage[0].payload.get("context").is_none());
        }
    }

    #[test]
    fn codex_context_usage_reads_last_request_and_model_window() {
        assert_eq!(
            codex_context_usage(&json!({"tokenUsage": {
                "total": {"inputTokens": 76682, "outputTokens": 1089},
                "last": {"inputTokens": 26000, "outputTokens": 672, "totalTokens": 26672},
                "modelContextWindow": 258400,
            }})),
            Some(json!({"usedTokens": 26672, "windowTokens": 258400}))
        );
        assert_eq!(
            codex_context_usage(&json!({"tokenUsage": {
                "last": {"inputTokens": 100, "outputTokens": 20}, "modelContextWindow": 1000,
            }})),
            Some(json!({"usedTokens": 120, "windowTokens": 1000}))
        );
        assert_eq!(
            codex_context_usage(&json!({"tokenUsage": {"last": {"totalTokens": 5}}})),
            None
        );
        assert_eq!(
            codex_context_usage(&json!({"tokenUsage": {
                "context": {"usedTokens": 57_012, "windowTokens": 1_048_576},
                "last": {"inputTokens": 200_000, "outputTokens": 5_000}
            }})),
            Some(json!({"usedTokens": 57_012, "windowTokens": 1_048_576}))
        );
    }

    #[test]
    fn compaction_banner_text_alone_is_not_a_compaction() {
        // The sidecar turns Claude's banner into a `context_compaction`
        // notice; only that notice marks the compaction, so it is counted once.
        let events = normalize_acpx_runtime_event(
            AcpxRuntimeEventKind::TextDelta,
            &json!({"text": "\n\nCompacting completed."}),
            None,
            "fallback",
            "turn-1",
            0,
        );
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].event_type, "item.delta");
    }

    #[test]
    fn completed_compaction_notice_emits_context_compacted() {
        let notice = |phase: &str| {
            normalize_acpx_runtime_event(
                AcpxRuntimeEventKind::ProviderNotice,
                &json!({"severity": "info", "category": "context_compaction",
                    "summary": "Compacting context", "noticeKey": "compaction-1",
                    "details": [{"name": "Phase", "value": phase}]}),
                None,
                "fallback",
                "turn-1",
                0,
            )
        };
        assert_eq!(notice("running").len(), 1);
        let completed = notice("completed");
        assert_eq!(completed.len(), 2);
        assert_eq!(completed[1].event_type, "context.compacted");
        assert_eq!(completed[1].payload["compactionId"], "turn-1:compaction-1");
    }

    #[test]
    fn performance_diagnostics_keep_only_bounded_content_free_measurements() {
        let mut spans = vec![json!({"name":"private prompt","startedAtMs":1,"endedAtMs":2})];
        for _ in 0..200 {
            spans.push(
                json!({"name":"provider.model.stream","startedAtMs":1000,"endedAtMs":1010,
                "outcome":"failed","authorization":"private","attributes":{"prompt":"private"}}),
            );
        }
        let events =
            normalize_codex_notification("paperclip/providerPerformance", &json!({"spans":spans}));
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].event_type, "harness.diagnostic");
        assert_eq!(events[0].priority, EventPriority::P1);
        let rows = events[0].payload["spans"].as_array().unwrap();
        assert_eq!(rows.len(), 16);
        assert_eq!(
            rows[0],
            json!({"name":"provider.model.stream","startedAtMs":1000.0,"endedAtMs":1010.0,"outcome":"failed"})
        );
        assert!(!events[0].payload.to_string().contains("private"));
        assert!(normalize_codex_notification(
            "paperclip/providerPerformance",
            &json!({"spans":[
                {"name":"provider.model.stream","startedAtMs":10,"endedAtMs":1},
                {"name":"provider.model.stream","startedAtMs":0,"endedAtMs":86400001}
            ]})
        )
        .is_empty());
        let startup = normalize_codex_notification(
            "paperclip/providerPerformance",
            &json!({"spans":[
                {"name":"opencode.prepare_state","startedAtMs":100,"endedAtMs":120,"outcome":"ok"},
                {"name":"opencode.prepare_runtime","startedAtMs":120,"endedAtMs":220,"outcome":"ok"},
                {"name":"opencode.spawn_and_health","startedAtMs":220,"endedAtMs":820,"outcome":"ok"},
                {"name":"opencode.mcp_and_session","startedAtMs":820,"endedAtMs":900,"outcome":"ok"}
            ]}),
        );
        assert_eq!(startup.len(), 1);
        assert_eq!(startup[0].payload["spans"].as_array().unwrap().len(), 4);
    }

    #[test]
    fn unrelated_information_retains_only_bounded_run_log_diagnostics() {
        let events = normalize_codex_notification(
            "warning",
            &json!({
                "classification": "unrelated_information",
                "message": "ignored unrelated provider information",
                "providerMethod": "account/updated",
                "expectedThreadId": "root",
                "receivedThreadId": "x".repeat(300),
                "expectedTurnId": "turn-1",
                "receivedTurnId": null,
                "accessToken": "not-for-the-log",
                "planType": "private-account-data",
            }),
        );
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].event_type, "harness.diagnostic");
        assert_eq!(events[0].priority, EventPriority::P1);
        assert_eq!(
            events[0].payload,
            json!({
                "code": "codex_unrelated_information",
                "classification": "unrelated_information",
                "providerMethod": "account/updated",
                "expectedThreadId": "root",
                "receivedThreadId": format!("{}…[truncated]", "x".repeat(244)),
                "expectedTurnId": "turn-1",
                "receivedTurnId": null,
            })
        );
        let unicode_events = normalize_codex_notification(
            "warning",
            &json!({
                "classification": "unrelated_information",
                "expectedThreadId": "token=not-for-the-log",
                "receivedThreadId": "😀".repeat(300),
            }),
        );
        assert_eq!(
            unicode_events[0].payload["expectedThreadId"],
            "token=[REDACTED]"
        );
        assert_eq!(
            unicode_events[0].payload["receivedThreadId"],
            format!("{}…[truncated]", "😀".repeat(244))
        );
        assert_eq!(unicode_events[0].payload["receivedTurnId"], Value::Null);
        // Authoritative errors must retain their failure meaning.
        assert_eq!(
            normalize_codex_notification(
                "error",
                &json!({
                    "classification": "unrelated_information",
                    "message": "Provider connection failed",
                })
            )[0]
            .event_type,
            "provider.notice.recorded"
        );
    }

    #[test]
    fn maps_codex_turn_error_text_retries_and_error_info() {
        let retry = normalize_codex_notification(
            "error",
            &json!({
                "turnId": "turn-1", "willRetry": true,
                "error": {
                    "message": "Reconnecting... 2/5",
                    "codexErrorInfo": {"responseStreamDisconnected": {"httpStatusCode": 502}},
                    "additionalDetails": "stream closed before response.completed"
                }
            }),
        );
        let notice = &retry[0].payload;
        assert_eq!(notice["summary"], "stream closed before response.completed");
        assert_eq!(notice["category"], "provider_retry");
        assert_eq!(notice["severity"], "warning");
        assert_eq!(notice["recoverable"], true);
        assert_eq!(
            notice["details"],
            json!([
                {"name": "Attempt", "value": "2"},
                {"name": "Max attempts", "value": "5"},
                {"name": "Reason", "value": "responseStreamDisconnected"},
                {"name": "HTTP status", "value": "502"},
            ])
        );
        let fatal = normalize_codex_notification(
            "error",
            &json!({"turnId": "turn-1", "willRetry": false,
                "error": {"message": "You've hit your usage limit.", "codexErrorInfo": "usageLimitExceeded"}}),
        );
        assert_eq!(fatal[0].payload["category"], "error");
        assert_eq!(fatal[0].payload["recoverable"], false);
        assert_eq!(fatal[0].payload["summary"], "You've hit your usage limit.");
        assert_ne!(fatal[0].payload["noticeId"], notice["noticeId"]);
    }

    #[test]
    fn maps_failed_codex_mcp_startup_to_user_facing_notice() {
        let events = normalize_codex_notification(
            "mcpServer/startupStatus/updated",
            &json!({
                "threadId": null, "name": "github", "status": "failed",
                // Codex 0.160's own wording, observed on a live run.
                "error": "MCP client for `github` failed to start: MCP startup failed: No such file or directory (os error 2)",
                "failureReason": null,
            }),
        );
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].event_type, "provider.notice.recorded");
        assert_eq!(
            events[0].payload,
            json!({
                "schema": "paperclip.provider.notice.v1",
                "noticeId": "mcp-startup:github",
                "severity": "warning",
                "category": "mcp_server_startup_failed",
                "scope": "session",
                "recoverable": true,
                "userActionable": true,
                "summary": "github MCP server failed to start: No such file or directory (os error 2)",
                "details": [
                    {"name": "server", "value": "github"},
                    {"name": "reason", "value": "No such file or directory (os error 2)"},
                ],
            })
        );
        let reauth = normalize_codex_notification(
            "mcpServer/startupStatus/updated",
            &json!({"name": "linear", "status": "failed", "failureReason": "reauthenticationRequired"}),
        );
        assert_eq!(
            reauth[0].payload["summary"],
            "linear MCP server failed to start: needs re-authentication"
        );
        for status in ["starting", "ready", "cancelled"] {
            assert!(normalize_codex_notification(
                "mcpServer/startupStatus/updated",
                &json!({"name": "github", "status": status}),
            )
            .is_empty());
        }
    }

    #[test]
    fn preserves_codex_notice_text_from_current_and_legacy_payloads() {
        for method in ["configWarning", "deprecationNotice", "warning"] {
            for (params, expected) in [
                (
                    json!({"summary": "Repository is not trusted", "message": "old message"}),
                    "Repository is not trusted",
                ),
                (
                    json!({"summary": "", "message": "Legacy warning"}),
                    "Legacy warning",
                ),
                (
                    json!({"details": "Additional warning details"}),
                    "Additional warning details",
                ),
                (json!({}), "Provider notice"),
            ] {
                let events = normalize_codex_notification(method, &params);
                assert_eq!(events[0].event_type, "provider.notice.recorded");
                assert_eq!(events[0].payload["summary"], expected);
            }
        }
        let events = normalize_codex_notification(
            "configWarning",
            &json!({
                "summary": "x".repeat(MAX_TEXT_CHARS + 100), "accessToken": "not-for-the-log"
            }),
        );
        assert!(
            events[0].payload["summary"]
                .as_str()
                .unwrap()
                .chars()
                .count()
                <= MAX_TEXT_CHARS
        );
        assert!(!events[0].payload.to_string().contains("not-for-the-log"));
    }

    #[test]
    fn maps_codex_file_changes_and_turn_diffs_to_workspace_relative_patches() {
        let started = normalize_codex_notification_in(
            "item/started",
            &json!({"item": {"id": "call-1", "type": "fileChange", "status": "inProgress", "changes": [
                {"path": "/w/repo/a.js", "kind": {"type": "update", "move_path": null}, "diff": "@@ -1 +1 @@\n-a\n+b\n"}
            ]}}),
            Some("/w/repo"),
        );
        assert_eq!(started[0].event_type, "tool.execution.started");
        assert_eq!(started[0].payload["operation"], "edit");
        assert_eq!(started[0].payload["target"], "a.js");
        assert_eq!(started[0].payload["fileChanges"][0]["additions"], 1);
        // The native item event remains for recovery and progress projections.
        assert_eq!(started[1].event_type, "item.started");
        assert!(crate::acpx_event_payload::has_bounded_rich_display_shape(
            "tool.execution.started",
            &started[0].payload
        ));

        let diff = normalize_codex_notification_in(
            "turn/diff/updated",
            &json!({"turnId": "turn-1", "diff": "diff --git a//w/repo/a.js b//w/repo/a.js\n--- a//w/repo/a.js\n+++ b//w/repo/a.js\n@@ -1 +1 @@\n-a\n+b\n"}),
            Some("/w/repo"),
        );
        assert_eq!(diff[0].event_type, "workspace.change.updated");
        assert_eq!(diff[0].payload["files"][0]["path"], "a.js");
        assert!(crate::acpx_event_payload::has_bounded_rich_display_shape(
            "workspace.change.updated",
            &diff[0].payload
        ));
    }

    #[test]
    fn forwards_sanitized_acpx_file_changes() {
        let events = normalize_acpx_tool_call(
            &json!({"type": "tool_call", "tag": "tool_call_update", "status": "completed", "title": "Edit",
                "fileChanges": [{"path": "price.js", "operation": "modify", "previousPath": null,
                    "additions": 1, "deletions": 1, "diff": "@@ -1 +1 @@\n-a\n+b\n", "diffTruncated": false},
                    {"path": "/etc/passwd", "operation": "modify", "diff": ""}]}),
            "tool-1",
            "edit",
        );
        assert_eq!(events[0].payload["target"], "price.js");
        assert_eq!(
            events[0].payload["fileChanges"].as_array().unwrap().len(),
            1
        );
        assert!(crate::acpx_event_payload::has_bounded_rich_display_shape(
            "tool.execution.completed",
            &events[0].payload
        ));
    }

    #[test]
    fn preserves_dynamic_tool_identity_without_arguments() {
        for method in ["item/started", "item/completed"] {
            let events = normalize_codex_notification(
                method,
                &json!({"item": {
                    "id": "finish-1", "type": "dynamicToolCall", "tool": "paperclip_finish",
                    "status": if method == "item/started" { "inProgress" } else { "completed" },
                    "arguments": {"secret": "not-for-the-log"}
                }}),
            );
            assert_eq!(events.len(), 1);
            assert_eq!(events[0].payload["name"], "paperclip_finish");
            assert_eq!(events[0].payload["transport"], "dynamic");
            assert_eq!(events[0].payload["executionId"], "finish-1");
            assert!(events[0].event_type.starts_with("tool.execution."));
            assert!(!events[0].payload.to_string().contains("not-for-the-log"));
        }
    }

    #[test]
    fn preserves_closed_compatibility_terminal_tool_identity() {
        let fixture: Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../../../tests/runner-e2e/fixtures/native-completion/terminal-tool-carrier.json"
        )))
        .unwrap();
        for case in fixture["cases"].as_array().unwrap() {
            let events = normalize_codex_notification("item/started", &case["providerInput"]);
            assert_eq!(events.len(), 1);
            assert_eq!(events[0].event_type, "item.started");
            assert_eq!(events[0].payload, case["normalizedPayload"]);
            assert!(!events[0].payload.to_string().contains("not-for-the-log"));
        }
        for (item_type, name) in [
            ("tool_call", Some("write_document")),
            ("tool_call", Some("mcp.paperclip_finish")),
            ("tool_call", None),
            ("agentMessage", Some("paperclip_finish")),
            ("tool_result", Some("paperclip_block")),
        ] {
            let events = normalize_codex_notification(
                "item/completed",
                &json!({ "item": {
                    "id": "terminal-call", "type": item_type, "name": name,
                    "status": "completed", "arguments": {"secret": "not-for-the-log"},
                    "result": {"secret": "not-for-the-log"}
                }}),
            );
            assert_eq!(events[0].payload.get("item"), None);
            assert!(!events[0].payload.to_string().contains("not-for-the-log"));
        }
    }

    #[test]
    fn enforces_the_declared_safe_path_contract() {
        for location in [
            "/absolute/path",
            r"\server\share",
            r"C:\secret",
            "../secret",
            "src/../../secret",
            r"foo\..\bar",
            r"https:\host\secret",
            "https://example.test/private",
            "https:example.test/private",
            "file:secret.txt",
            "bad\0name",
        ] {
            assert_eq!(
                safe_acpx_location(Some(&json!({"path": location})), false),
                Value::Null
            );
        }
        assert_eq!(
            safe_acpx_location(Some(&json!({"uri": "https://example.test/private"})), false,),
            Value::Null,
        );
        for location in [
            "/absolute/path",
            "../secret",
            "src/../../secret",
            "custom:payload",
            "urn:isbn:9780131103627",
            r"C:Users\alice\secret.txt",
            "D:relative.txt",
            "bad\0name",
        ] {
            assert_eq!(
                safe_acpx_location(
                    Some(&json!({
                        "path": location,
                        "pathBoundary": "paperclip.workspace_relative_display.v2"
                    })),
                    false,
                ),
                Value::Null,
            );
        }
    }

    #[test]
    fn drops_a_location_whose_path_breaks_a_line() {
        for location in [
            "packages/shared/src/chaos/slug.ts\n<parameter name=\"content\">export function chaosSlug() {}",
            "src/a.ts\rsrc/b.ts",
            "src/a.ts\u{2028}tail",
            "src/a.ts\u{2029}tail",
            "src/a\tb.ts",
        ] {
            assert_eq!(
                safe_acpx_location(
                    Some(&json!({
                        "path": location,
                        "pathBoundary": "paperclip.workspace_relative_display.v2",
                        "pathAttestation": "paperclip.workspace_create_target.v1"
                    })),
                    true,
                ),
                Value::Null,
                "location {location:?}",
            );
        }
        let events = normalize_acpx_runtime_event(
            AcpxRuntimeEventKind::ToolCall,
            &json!({
                "type": "tool_call", "toolCallId": "toolu_write", "tag": "tool_call_update",
                "status": "in_progress", "title": "Write",
                "locations": [{
                    "path": "packages/shared/src/chaos/slug.ts\n<parameter name=\"content\">export function chaosSlug() {}",
                    "pathBoundary": "paperclip.workspace_relative_display.v2"
                }],
                "fileChanges": [{"path": "src/a.ts\nsrc/b.ts", "operation": "modify"}],
            }),
            Some("edit"),
            "fallback",
            "turn-1",
            0,
        );
        assert_eq!(events[0].payload["target"], Value::Null);
        assert!(events[0].payload.get("fileChanges").is_none());
    }

    #[test]
    fn preserves_valid_posix_display_characters() {
        for location in [
            "src:main.rs",
            "foo:bar/baz",
            "src:/main.rs",
            "a:/foo",
            "A:b/file.txt",
            r"folder\literal",
            r"foo\..\bar",
            "reports/100%/summary.txt",
        ] {
            assert_eq!(
                safe_acpx_location(
                    Some(&json!({
                        "path": location,
                        "pathBoundary": "paperclip.workspace_relative_display.v2",
                        "pathAttestation": "paperclip.workspace_entry.v1"
                    })),
                    false,
                ),
                Value::String(location.to_owned()),
            );
        }
    }

    #[test]
    fn acpx_opaque_tool_ids_match_the_sidecar() {
        // Shared vector with claude-subagent-lineage.test.ts acpxOpaqueToolItemId.
        assert_eq!(
            acpx_opaque_item_id("toolu_01Abc", "", "tool"),
            "toolu_01Abc"
        );
        assert_eq!(
            acpx_opaque_item_id("tool/with slash", "", "tool"),
            "acpx-tool-65b834e51b2f923abbb92966fc162e52736b1f0bc7675c8170cf08df837ec5d4"
        );
    }

    #[test]
    fn links_a_subagent_child_tool_to_its_parent_call() {
        let events = normalize_acpx_runtime_event(
            AcpxRuntimeEventKind::ToolCall,
            &json!({
                "type": "tool_call", "toolCallId": "toolu_child", "tag": "tool_call",
                "status": "pending", "title": "Read", "parentToolCallId": "toolu_agent",
            }),
            Some("read"),
            "fallback",
            "turn-1",
            0,
        );
        assert_eq!(events[0].payload["parentItemId"], "toolu_agent");
        let top = normalize_acpx_runtime_event(
            AcpxRuntimeEventKind::ToolCall,
            &json!({"type": "tool_call", "toolCallId": "toolu_top", "tag": "tool_call", "status": "pending", "title": "Read"}),
            Some("read"),
            "fallback",
            "turn-1",
            0,
        );
        assert!(top[0].payload.get("parentItemId").is_none());
    }

    #[test]
    fn preserves_only_typed_acpx_input_update_marker() {
        for input_updated in [
            Value::Bool(true),
            Value::Bool(false),
            json!("secret"),
            Value::Null,
        ] {
            let events = normalize_acpx_tool_call(
                &json!({
                    "type": "tool_call", "tag": "tool_call_update", "status": "pending",
                    "title": "mcp__paperclip__hire_agent", "inputUpdated": input_updated,
                    "rawInput": {"private": "secret-input"},
                }),
                "provider-tool-id",
                "execute",
            );
            assert_eq!(events[0].event_type, "tool.execution.progressed");
            if input_updated.is_boolean() {
                assert_eq!(events[0].payload["inputUpdated"], input_updated);
            } else {
                assert!(events[0].payload.get("inputUpdated").is_none());
            }
            assert!(!events[0].payload.to_string().contains("secret"));
        }
    }

    #[test]
    fn keeps_a_complete_final_answer_longer_than_the_display_preview() {
        let answer = format!(
            "**Open work — 501 tasks**\n\n{}",
            (1..=501)
                .map(|n| format!("RUN-{n}"))
                .collect::<Vec<_>>()
                .join(", ")
        );
        assert!(answer.chars().count() > MAX_TEXT_CHARS);
        let completed = normalize_codex_notification(
            "item/completed",
            &json!({"item": {"id": "msg-1", "type": "agentMessage", "phase": "final_answer", "text": answer}}),
        );
        assert_eq!(completed[0].payload["channel"], "final");
        assert_eq!(completed[0].payload["text"].as_str(), Some(answer.as_str()));
        // Progress prose and in-flight items stay display previews.
        for (method, phase) in [
            ("item/completed", "commentary"),
            ("item/started", "final_answer"),
        ] {
            let events = normalize_codex_notification(
                method,
                &json!({"item": {"id": "msg-2", "type": "agentMessage", "phase": phase, "text": answer}}),
            );
            let text = events[0].payload["text"].as_str().unwrap();
            assert_eq!(text.chars().count(), MAX_TEXT_CHARS, "{method} {phase}");
            assert!(text.ends_with("…[truncated]"));
        }
        // A legacy agentMessage without a phase is never treated as the final answer.
        let legacy = normalize_codex_notification(
            "item/completed",
            &json!({"item": {"id": "msg-3", "type": "agentMessage", "text": answer}}),
        );
        assert_eq!(legacy[0].payload["channel"], "progress");
        let text = legacy[0].payload["text"].as_str().unwrap();
        assert_eq!(text.chars().count(), MAX_TEXT_CHARS);
        assert!(text.ends_with("…[truncated]"));
        let oversized = "x".repeat(MAX_FINAL_AGENT_MESSAGE_CHARS + 1);
        let bounded = final_agent_message_text(&oversized);
        assert_eq!(bounded.chars().count(), MAX_FINAL_AGENT_MESSAGE_CHARS);
        assert!(bounded.ends_with("…[truncated]"));
    }

    #[test]
    fn emits_complete_long_plan_proposals_as_rich_events() {
        let body = format!("# Plan\n{}", "- step\n".repeat(1_000).trim_end());
        let message = format!("Ready for review.\n<proposed_plan>\n{body}\n</proposed_plan>");
        assert!(message.chars().count() > MAX_TEXT_CHARS);
        // A message carries prose around the block; a plan item is the
        // wrapped document itself.
        let plan_item = format!("<proposed_plan>\n{body}\n</proposed_plan>");
        for (kind, text) in [("agentMessage", &message), ("plan", &plan_item)] {
            let events = normalize_codex_notification(
                "item/completed",
                &json!({"item": {"id": "item-1", "type": kind, "phase": "final_answer", "text": text}}),
            );
            let proposal = events
                .iter()
                .find(|event| event.event_type == "plan.proposed")
                .unwrap_or_else(|| panic!("{kind} emits a proposal"));
            assert_eq!(
                proposal.payload["markdown"].as_str(),
                Some(body.as_str()),
                "{kind}"
            );
            assert_eq!(proposal.payload["proposalId"], "item-1");
            assert_eq!(proposal.payload["status"], "completed");
        }
        let started = normalize_codex_notification(
            "item/started",
            &json!({"item": {"id": "plan-1", "type": "plan", "text": ""}}),
        );
        assert_eq!(started[0].event_type, "plan.proposed");
        assert_eq!(started[0].payload["status"], "streaming");
        // Quoted, fenced or non-final mentions never become proposals.
        for (phase, text) in [
            (
                "final_answer",
                "Use:\n```\n<proposed_plan>\n# P\n</proposed_plan>\n```",
            ),
            (
                "final_answer",
                "Inline <proposed_plan>x</proposed_plan> mention.",
            ),
            ("commentary", "<proposed_plan>\n# P\n</proposed_plan>"),
        ] {
            let events = normalize_codex_notification(
                "item/completed",
                &json!({"item": {"id": "m", "type": "agentMessage", "phase": phase, "text": text}}),
            );
            assert!(
                events
                    .iter()
                    .all(|event| event.event_type != "plan.proposed"),
                "{text}"
            );
        }
    }

    #[test]
    fn keeps_a_plan_whole_when_it_contains_a_fenced_closing_tag_example() {
        let body =
            "# Plan\n\n1. Document:\n```\n<proposed_plan>\nexample\n</proposed_plan>\n```\n2. Ship";
        let events = normalize_codex_notification(
            "item/completed",
            &json!({"item": {"id": "msg-9", "type": "agentMessage", "phase": "final_answer",
                "text": format!("Ready.\n<proposed_plan>\n{body}\n</proposed_plan>")}}),
        );
        let proposal = events
            .iter()
            .find(|event| event.event_type == "plan.proposed")
            .unwrap();
        assert_eq!(proposal.payload["markdown"].as_str(), Some(body));
    }

    #[test]
    fn keeps_literal_proposed_plan_tags_inside_a_plan_body() {
        let body = "# Plan\n\n1. Format: `<proposed_plan>x</proposed_plan>`\n\n```\n<proposed_plan>\nsample\n</proposed_plan>\n```";
        let events = normalize_codex_notification(
            "item/completed",
            &json!({"item": {"id": "plan-2", "type": "plan", "text": format!("<proposed_plan>\n{body}\n</proposed_plan>")}}),
        );
        assert_eq!(events[0].payload["markdown"].as_str(), Some(body));
        let bare = normalize_codex_notification(
            "item/completed",
            &json!({"item": {"id": "plan-3", "type": "plan", "text": body}}),
        );
        assert_eq!(bare[0].payload["markdown"].as_str(), Some(body));
    }

    #[test]
    fn maps_codex_plan_without_retaining_native_envelope() {
        let events = normalize_codex_notification(
            "turn/plan/updated",
            &json!({
                "turnId": "turn-1",
                "revision": 2,
                "plan": [{"step": "Inspect", "status": "inProgress"}],
                "accessToken": "secret-value",
            }),
        );
        assert_eq!(events[0].event_type, "plan.updated");
        assert_eq!(events[0].payload["steps"][0]["status"], "in_progress");
        assert!(!events[0].payload.to_string().contains("secret-value"));
    }

    #[test]
    fn codex_commands_carry_their_parsed_subject_operation_and_target() {
        let read = normalize_codex_notification_in(
            "item/completed",
            &json!({"item": {
                "id": "exec-read", "type": "commandExecution", "status": "completed",
                "command": "/bin/zsh -lc 'sed -n 1,120p src/server.ts'",
                "cwd": "/work/repo", "exitCode": 0, "durationMs": 31,
                "commandActions": [{"type": "read", "command": "sed -n 1,120p src/server.ts", "name": "server.ts", "path": "/work/repo/src/server.ts"}],
            }}),
            Some("/work/repo"),
        );
        assert_eq!(read[0].payload["operation"], "read");
        assert_eq!(read[0].payload["target"], "src/server.ts");
        assert_eq!(read[0].payload["subject"], "sed -n 1,120p src/server.ts");
        assert_eq!(read[0].payload["exitCode"], 0);
        assert_eq!(read[0].payload["durationMs"], 31);

        let run = normalize_codex_notification_in(
            "item/completed",
            &json!({"item": {
                "id": "exec-run", "type": "commandExecution", "status": "failed",
                "command": "/bin/bash -lc \"node --test\"", "cwd": "/work/repo", "exitCode": 1,
                "commandActions": [{"type": "unknown"}],
            }}),
            Some("/work/repo"),
        );
        assert_eq!(run[0].payload["operation"], "execute");
        assert_eq!(run[0].payload["target"], Value::Null);
        assert_eq!(run[0].payload["subject"], "node --test");
        assert_eq!(run[0].payload["exitCode"], 1);

        let escape = normalize_codex_notification_in(
            "item/completed",
            &json!({"item": {
                "id": "exec-escape", "type": "commandExecution", "status": "completed",
                "command": "cat ../secret", "cwd": "/work/repo",
                "commandActions": [{"type": "read", "command": "cat ../secret", "path": "../secret"}],
            }}),
            Some("/work/repo"),
        );
        assert_eq!(escape[0].payload["target"], Value::Null);

        let several = normalize_codex_notification_in(
            "item/completed",
            &json!({"item": {
                "id": "exec-several", "type": "commandExecution", "status": "completed",
                "command": "/bin/zsh -lc \"sed -n '1,20p' notes/a.md notes/b.md\"", "cwd": "/work/repo",
                "commandActions": [{"type": "read", "command": "sed -n '1,20p' notes/a.md notes/b.md", "path": "notes/a.md"}],
            }}),
            Some("/work/repo"),
        );
        assert_eq!(several[0].payload["operation"], "read");
        assert_eq!(several[0].payload["target"], Value::Null);

        let quoted = normalize_codex_notification_in(
            "item/completed",
            &json!({"item": {
                "id": "exec-quoted", "type": "commandExecution", "status": "completed",
                "command": "cat \"docs/setup guide.md\"", "cwd": "/work/repo",
                "commandActions": [{"type": "read", "command": "cat \"docs/setup guide.md\"", "path": "docs/setup guide.md"}],
            }}),
            Some("/work/repo"),
        );
        assert_eq!(quoted[0].payload["target"], "docs/setup guide.md");
        assert_eq!(codex_command_operands("cat 2025 2026"), 2);
        assert_eq!(codex_command_operands("head -n 20 src/a.ts"), 1);
        assert_eq!(codex_command_operands("sed -n '1,20p' src/a.ts"), 1);
        assert_eq!(codex_command_operands("sed -n '$p' a.md b.md"), 2);
        assert_eq!(
            shell_words(r#"sed -n '1,20p' a\ b.md "c d.md""#),
            ["sed", "-n", "1,20p", "a b.md", "c d.md"]
        );

        let search = normalize_codex_notification_in(
            "item/completed",
            &json!({"item": {
                "id": "exec-search", "type": "commandExecution", "status": "completed",
                "command": "/bin/zsh -lc \"rg -n TODO src\"", "cwd": "/work/repo",
                "commandActions": [{"type": "search", "command": "rg -n TODO src", "query": "TODO", "path": "src"}],
            }}),
            Some("/work/repo"),
        );
        assert_eq!(search[0].payload["operation"], "search");
        assert_eq!(search[0].payload["subject"], "\"TODO\" in src");

        for (path, expected) in [
            ("/work/repo/src", "\"TODO\" in src"),
            ("/work/repo", "\"TODO\""),
            ("/etc", "\"TODO\""),
            ("../outside", "\"TODO\""),
        ] {
            let scoped = normalize_codex_notification_in(
                "item/completed",
                &json!({"item": {
                    "id": "exec-search-abs", "type": "commandExecution", "status": "completed",
                    "command": "rg TODO", "cwd": "/work/repo",
                    "commandActions": [{"type": "search", "command": "rg TODO", "query": "TODO", "path": path}],
                }}),
                Some("/work/repo"),
            );
            assert_eq!(scoped[0].payload["subject"], expected, "path {path}");
        }

        let nested = normalize_codex_notification_in(
            "item/completed",
            &json!({"item": {
                "id": "exec-nested", "type": "commandExecution", "status": "completed",
                "command": "cat server.ts", "cwd": "/work/repo/src",
                "commandActions": [{"type": "read", "command": "cat server.ts", "path": "server.ts"}],
            }}),
            Some("/work/repo"),
        );
        assert_eq!(nested[0].payload["target"], "src/server.ts");
        let rootless = normalize_codex_notification(
            "item/completed",
            &json!({"item": {
                "id": "exec-rootless", "type": "commandExecution", "status": "completed",
                "command": "cat src/server.ts", "cwd": "/work/repo",
                "commandActions": [{"type": "read", "command": "cat src/server.ts", "path": "/work/repo/src/server.ts"}],
            }}),
        );
        assert_eq!(rootless[0].payload["target"], Value::Null);
    }

    #[test]
    fn acpx_tool_detail_supplies_native_name_outcome_and_refusal() {
        let completed = normalize_acpx_runtime_event(
            AcpxRuntimeEventKind::ToolCall,
            &json!({
                "type": "tool_call", "toolCallId": "toolu_1", "status": "completed", "title": "Terminal",
                "toolDetail": {"toolName": "Bash", "subject": "node --test", "description": "Run the tests", "exitCode": 0, "durationMs": 1840},
            }),
            Some("execute"),
            "fallback",
            "turn-1",
            0,
        );
        let payload = &completed[0].payload;
        assert_eq!(payload["name"], "Bash");
        assert_eq!(payload["subject"], "node --test");
        assert_eq!(payload["description"], "Run the tests");
        assert_eq!(payload["exitCode"], 0);
        assert_eq!(payload["durationMs"], 1840);

        let running = normalize_acpx_runtime_event(
            AcpxRuntimeEventKind::ToolCall,
            &json!({"type": "tool_call", "toolCallId": "toolu_2", "status": "in_progress", "title": "Terminal",
                "toolDetail": {"toolName": "Bash", "exitCode": 1, "durationMs": 5}}),
            Some("execute"),
            "fallback",
            "turn-1",
            0,
        );
        assert_eq!(running[0].payload["exitCode"], Value::Null);
        assert_eq!(running[0].payload["durationMs"], Value::Null);

        let blocked = normalize_acpx_runtime_event(
            AcpxRuntimeEventKind::ToolCall,
            &json!({"type": "tool_call", "toolCallId": "toolu_3", "status": "failed", "title": "rm -rf build",
                "toolDetail": {"toolName": "mcp__paperclip__delete", "blockedReason": "Denied by rule"}}),
            Some("unknown"),
            "fallback",
            "turn-1",
            0,
        );
        assert_eq!(blocked[0].payload["name"], "delete");
        assert_eq!(blocked[0].payload["namespace"], "paperclip");
        assert_eq!(blocked[0].payload["transport"], "mcp");
        assert_eq!(blocked[0].payload["blockedReason"], "Denied by rule");

        let secret = normalize_acpx_runtime_event(
            AcpxRuntimeEventKind::ToolCall,
            &json!({"type": "tool_call", "toolCallId": "toolu_4", "status": "failed", "title": "curl",
            "toolDetail": {
                "toolName": "Bash",
                "subject": "curl -H 'Authorization: Bearer top-secret-value' https://example.test?token=top-secret-value",
                "description": "Call with password=top-secret-value",
                "blockedReason": "Denied: api_key=top-secret-value",
            }}),
            Some("execute"),
            "fallback",
            "turn-1",
            0,
        );
        assert!(!secret[0].payload.to_string().contains("top-secret-value"));
        let codex = normalize_codex_notification(
            "item/completed",
            &json!({"item": {
                "id": "exec-secret", "type": "commandExecution", "status": "completed",
                "command": "/bin/zsh -lc 'curl https://example.test?token=top-secret-value'", "cwd": "/work/repo",
            }}),
        );
        assert!(!codex[0].payload.to_string().contains("top-secret-value"));
    }

    #[test]
    fn keeps_bounded_web_search_and_sleep_identity() {
        let search = normalize_codex_notification(
            "item/completed",
            &json!({
                "item": {
                    "id": "ws-1",
                    "type": "webSearch",
                    "query": "iso week date",
                    "action": {"type": "search", "query": "iso week date", "queries": null, "token": "secret-value"},
                    "results": [
                        {"url": "https://example.com/a", "title": "A", "snippet": "first", "raw": "secret-value"},
                        {"url": "file:///etc/passwd", "title": "local"},
                    ],
                },
            }),
        );
        assert_eq!(search[0].event_type, "item.completed");
        let item = &search[0].payload["item"];
        assert_eq!(item["query"], "iso week date");
        assert_eq!(item["action"]["type"], "search");
        assert_eq!(item["results"].as_array().map(Vec::len), Some(1));
        assert_eq!(item["results"][0]["url"], "https://example.com/a");
        assert!(!search[0].payload.to_string().contains("secret-value"));

        let sleep = normalize_codex_notification(
            "item/started",
            &json!({"item": {"id": "sleep-1", "type": "sleep", "durationMs": 15000}}),
        );
        assert_eq!(sleep[0].payload["item"]["durationMs"], 15000);

        let message = normalize_codex_notification(
            "item/completed",
            &json!({"item": {"id": "m-1", "type": "agentMessage", "text": "hi", "query": "x"}}),
        );
        assert!(message[0].payload.get("item").is_none());
    }

    #[test]
    fn bounds_and_redacts_command_output() {
        let events = normalize_codex_notification(
            "item/completed",
            &json!({"item": {
                "id": "exec-1",
                "type": "commandExecution",
                "status": "completed",
                "command": "printenv",
                "aggregatedOutput": "Authorization: Bearer top-secret",
            }}),
        );
        assert_eq!(events[0].event_type, "tool.execution.completed");
        assert_eq!(events[0].payload["outputTruncated"], true);
        assert_eq!(events[0].payload["outputBytes"], 32);
        assert!(!events[0].payload.to_string().contains("top-secret"));
    }

    #[test]
    fn preserves_opencode_builtin_tool_activity_and_bounded_errors() {
        for (method, event_type, status) in [
            ("item/started", "tool.execution.started", "running"),
            ("item/updated", "tool.execution.progressed", "running"),
            ("item/completed", "tool.execution.completed", "failed"),
        ] {
            let events = normalize_codex_notification(
                method,
                &json!({
                    "threadId": "session-1", "turnId": "turn-1", "item": {
                        "id": "part-invalid", "type": "builtinToolCall", "tool": "invalid",
                        "status": status, "output": "Tool not found: fixture_missing; token=top-secret",
                    }
                }),
            );
            assert_eq!(events[0].event_type, event_type);
            assert_eq!(events[0].payload["executionId"], "part-invalid");
            assert_eq!(events[0].payload["transport"], "builtin");
            assert_eq!(events[0].payload["name"], "invalid");
            assert_eq!(events[0].payload["status"], status);
            assert!(events[0].payload["output"]
                .as_str()
                .unwrap()
                .contains("fixture_missing"));
            assert!(!events[0].payload.to_string().contains("top-secret"));
            assert!(events[0].payload.get("callId").is_none());
        }
    }

    #[test]
    fn maps_codex_reasoning_summary_parts_and_completed_summary_text() {
        let first_part = normalize_codex_notification(
            "item/reasoning/summaryPartAdded",
            &json!({"itemId": "rs_1", "summaryIndex": 0}),
        );
        assert!(first_part.is_empty());
        let delta = normalize_codex_notification(
            "item/reasoning/summaryTextDelta",
            &json!({"itemId": "rs_1", "summaryIndex": 0, "delta": "**Tracing the retry path**"}),
        );
        assert_eq!(delta[0].event_type, "item.delta");
        assert_eq!(delta[0].payload["kind"], "reasoning");
        assert_eq!(delta[0].payload["channel"], "summary");
        assert_eq!(delta[0].payload["itemId"], "rs_1");
        assert_eq!(delta[0].payload["text"], "**Tracing the retry path**");
        let next_part = normalize_codex_notification(
            "item/reasoning/summaryPartAdded",
            &json!({"itemId": "rs_1", "summaryIndex": 1}),
        );
        assert_eq!(next_part[0].payload["text"], "\n\n");
        assert_eq!(next_part[0].payload["kind"], "reasoning");

        let completed = normalize_codex_notification(
            "item/completed",
            &json!({"item": {
                "id": "rs_1",
                "type": "reasoning",
                "summary": ["**Tracing the retry path**", "**Verifying edge cases**"],
                "content": [],
            }}),
        );
        assert_eq!(completed[0].payload["channel"], "detail");
        assert_eq!(
            completed[0].payload["text"],
            "**Tracing the retry path**\n\n**Verifying edge cases**"
        );
        let empty = normalize_codex_notification(
            "item/completed",
            &json!({"item": {"id": "rs_2", "type": "reasoning", "summary": [], "content": []}}),
        );
        assert_eq!(empty[0].payload["text"], Value::Null);
    }

    #[test]
    fn maps_codex_final_answer_as_final_agent_message() {
        let final_answer = normalize_codex_notification(
            "item/completed",
            &json!({"item": {
                "id": "msg-final",
                "type": "agentMessage",
                "phase": "final_answer",
                "status": "completed",
                "text": "2 + 2 is 4.",
            }}),
        );
        assert_eq!(final_answer[0].event_type, "item.completed");
        assert_eq!(final_answer[0].payload["channel"], "final");
        assert_eq!(final_answer[0].payload["providerPhase"], "final_answer");
        assert_eq!(final_answer[0].payload["text"], "2 + 2 is 4.");

        let commentary = normalize_codex_notification(
            "item/completed",
            &json!({"item": {
                "id": "msg-progress",
                "type": "agentMessage",
                "phase": "commentary",
                "status": "completed",
                "text": "I am checking the result.",
            }}),
        );
        assert_eq!(commentary[0].payload["channel"], "progress");
        assert_eq!(commentary[0].payload["providerPhase"], "commentary");

        let legacy = normalize_codex_notification(
            "item/completed",
            &json!({"item": {
                "id": "msg-legacy",
                "type": "agentMessage",
                "status": "completed",
                "text": "Legacy response.",
            }}),
        );
        assert!(legacy[0].payload.get("providerPhase").is_none());
    }

    #[test]
    fn maps_terminal_and_usage_events_at_priority_zero() {
        let terminal = normalize_codex_notification(
            "turn/completed",
            &json!({"turn": {
                "id": "provider-turn",
                "status": "failed",
                "error": {
                    "message": "provider rejected the turn",
                    "accessToken": "secret-value",
                },
            }}),
        );
        assert_eq!(terminal[0].event_type, "turn.failed");
        assert_eq!(terminal[0].priority, EventPriority::P0);
        assert_eq!(
            terminal[0].payload["error"]["message"],
            "provider rejected the turn"
        );
        assert_eq!(terminal[0].payload["error"]["accessToken"], "[REDACTED]");
        assert!(!terminal[0].payload.to_string().contains("secret-value"));
        for (method, expected) in [
            ("turn/failed", "turn.failed"),
            ("turn/cancelled", "turn.cancelled"),
            ("turn/interrupted", "turn.interrupted"),
        ] {
            let terminal =
                normalize_codex_notification(method, &json!({"turnId": "provider-turn"}));
            assert_eq!(terminal[0].event_type, expected);
            assert_eq!(terminal[0].priority, EventPriority::P0);
            if method == "turn/failed" {
                assert_eq!(
                    terminal[0].payload["error"]["code"],
                    "provider_terminal_error_missing"
                );
            }
        }

        let usage = normalize_codex_notification(
            "thread/tokenUsage/updated",
            &json!({"tokenUsage": {"total": {"inputTokens": 12, "outputTokens": 3}}}),
        );
        assert_eq!(usage[0].event_type, "usage.reported");
        assert_eq!(usage[0].payload["cumulative"]["inputTokens"], 12);
        assert_eq!(usage[0].payload["runDeltaAvailable"], false);
        assert_eq!(usage[0].payload["runDelta"]["inputTokens"], 0);
        assert_eq!(usage[0].priority, EventPriority::P0);
    }

    #[test]
    fn preserves_bounded_actionable_opencode_proxy_failure_details() {
        let terminal = normalize_codex_notification(
            "turn/failed",
            &json!({
                "threadId": "opencode-session-1",
                "turnId": "opencode-turn-1",
                "turn": {
                    "id": "opencode-turn-1",
                    "status": "failed",
                    "error": {
                        "code": "provider_rate_limited",
                        "message": "Retry after the provider window resets.",
                        "retryAfterMs": 1500,
                        "accessToken": "provider-secret",
                        "debug": "x".repeat(MAX_TEXT_CHARS + 500),
                    }
                }
            }),
        );
        assert_eq!(terminal.len(), 1);
        assert_eq!(terminal[0].event_type, "turn.failed");
        assert_eq!(terminal[0].payload["providerTurnId"], "opencode-turn-1");
        assert_eq!(
            terminal[0].payload["error"]["code"],
            "provider_rate_limited"
        );
        assert_eq!(
            terminal[0].payload["error"]["message"],
            "Retry after the provider window resets."
        );
        assert_eq!(terminal[0].payload["error"]["retryAfterMs"], 1500);
        assert_eq!(terminal[0].payload["error"]["accessToken"], "[REDACTED]");
        let debug = terminal[0].payload["error"]["debug"]
            .as_str()
            .expect("debug detail remains text");
        assert!(debug.chars().count() <= MAX_TEXT_CHARS + 32);
        assert!(debug.ends_with("…[truncated]"));
        assert!(!terminal[0].payload.to_string().contains("provider-secret"));
    }

    #[test]
    fn does_not_substitute_session_cumulative_usage_for_a_missing_run_delta() {
        let first = normalize_codex_notification(
            "thread/tokenUsage/updated",
            &json!({"tokenUsage": {"total": {"inputTokens": 12, "outputTokens": 3}}}),
        );
        let second = normalize_codex_notification(
            "thread/tokenUsage/updated",
            &json!({"tokenUsage": {"total": {"inputTokens": 20, "outputTokens": 5}}}),
        );

        assert_eq!(first[0].payload["runDelta"]["inputTokens"], 0);
        assert_eq!(first[0].payload["runDelta"]["outputTokens"], 0);
        assert_eq!(first[0].payload["runDeltaAvailable"], false);
        assert_eq!(second[0].payload["runDelta"]["inputTokens"], 0);
        assert_eq!(second[0].payload["runDelta"]["outputTokens"], 0);
        assert_eq!(second[0].payload["runDeltaAvailable"], false);
        assert_eq!(second[0].payload["cumulative"]["inputTokens"], 20);
    }

    #[test]
    fn preserves_proxy_shaped_current_run_usage_as_an_explicit_delta() {
        let usage = normalize_codex_notification(
            "thread/tokenUsage/updated",
            &json!({"tokenUsage": {
                "total": {
                    "inputTokens": 24,
                    "outputTokens": 14,
                    "cachedInputTokens": 3,
                    "requests": 3,
                    "providerCostUsd": 0.021
                },
                "last": {
                    "inputTokens": 7,
                    // The OpenCode proxy folds reasoning into output because
                    // PRP v1 has no separate reasoning field.
                    "outputTokens": 4,
                    "cachedInputTokens": 1,
                    "requests": 1,
                    "providerCostUsd": 0.004
                }
            }}),
        );

        assert_eq!(usage[0].payload["runDeltaAvailable"], true);
        assert_eq!(usage[0].payload["cumulative"]["inputTokens"], 24);
        assert_eq!(usage[0].payload["cumulative"]["outputTokens"], 14);
        assert_eq!(usage[0].payload["cumulative"]["providerCostUsd"], 0.021);
        assert_eq!(usage[0].payload["runDelta"]["inputTokens"], 7);
        assert_eq!(usage[0].payload["runDelta"]["outputTokens"], 4);
        assert_eq!(usage[0].payload["runDelta"]["providerCostUsd"], 0.004);
    }

    #[test]
    fn carries_the_serving_host_and_generation_on_proxy_usage() {
        let served = normalize_codex_notification(
            "thread/tokenUsage/updated",
            &json!({"tokenUsage": {
                "total": {"inputTokens": 7, "outputTokens": 4},
                "last": {"inputTokens": 7, "outputTokens": 4},
                "upstreamProvider": "Novita",
                "providerRequestId": "gen-1762981234-AbCdEfGh"
            }}),
        );
        assert_eq!(served[0].payload["upstreamProvider"], "Novita");
        assert_eq!(
            served[0].payload["providerRequestId"],
            "gen-1762981234-AbCdEfGh"
        );

        let unnamed = normalize_codex_notification(
            "thread/tokenUsage/updated",
            &json!({"tokenUsage": {
                "total": {"inputTokens": 7},
                "upstreamProvider": "",
                "providerRequestId": 42
            }}),
        );
        assert!(unnamed[0].payload.get("upstreamProvider").is_none());
        assert_eq!(unnamed[0].payload["providerRequestId"], Value::Null);
    }

    #[test]
    fn normalizes_codex_sub_agent_activity_and_collab_tool_calls_to_delegation_events() {
        let child_id = "01a28640-cd7f-7762-82b1-0092c1a26169";
        let mut subagents = std::collections::BTreeMap::new();
        let started = normalize_codex_notification_with_subagents(
            "item/started",
            &json!({
                "threadId": "root",
                "turnId": "turn-1",
                "item": {
                    "type": "subAgentActivity",
                    "model": "gpt-5.6-sol",
                    "reasoningEffort": "high",
                    "id": "call_alpha",
                    "kind": "started",
                    "agentThreadId": child_id,
                    "agentPath": "/root/read_alpha"
                }
            }),
            None,
            Some(&mut subagents),
        );
        assert_eq!(started.len(), 1);
        assert_eq!(started[0].event_type, "delegation.started");
        assert_eq!(started[0].payload["schema"], "paperclip.delegation.v1");
        assert_eq!(started[0].payload["delegationId"], child_id);
        assert_eq!(started[0].payload["action"], "spawn");
        assert_eq!(started[0].payload["status"], "running");
        assert_eq!(started[0].payload["children"][0]["childId"], child_id);
        assert_eq!(started[0].payload["children"][0]["role"], "read_alpha");
        assert_eq!(started[0].payload["children"][0]["model"], "gpt-5.6-sol");
        assert_eq!(started[0].payload["children"][0]["status"], "running");
        assert_eq!(started[0].payload["children"][0]["summary"], "read_alpha");

        // Duplicate item/completed for kind:"started" and item/started for kind:"completed" are deduplicated.
        let started_completed_item = normalize_codex_notification_with_subagents(
            "item/completed",
            &json!({
                "threadId": "root",
                "turnId": "turn-1",
                "item": {
                    "type": "subAgentActivity",
                    "model": "gpt-5.6-sol",
                    "reasoningEffort": "high",
                    "id": "call_alpha",
                    "kind": "started",
                    "agentThreadId": child_id,
                    "agentPath": "/root/read_alpha"
                }
            }),
            None,
            Some(&mut subagents),
        );
        assert!(started_completed_item.is_empty());

        let completed_started_item = normalize_codex_notification_with_subagents(
            "item/started",
            &json!({
                "threadId": "root",
                "turnId": "turn-1",
                "item": {
                    "type": "subAgentActivity",
                    "model": null,
                    "reasoningEffort": null,
                    "id": "subagent-completed-1",
                    "kind": "completed",
                    "agentThreadId": child_id,
                    "agentPath": "/root/read_alpha"
                }
            }),
            None,
            Some(&mut subagents),
        );
        assert!(completed_started_item.is_empty());

        // Descendant child tools carry parentItemId matching delegationId.
        let cmd_started = normalize_codex_descendant_notification_in(
            "item/started",
            &json!({
                "threadId": child_id,
                "turnId": "child-turn-1",
                "item": {
                    "id": "cmd-1",
                    "type": "commandExecution",
                    "command": "cat alpha.txt",
                    "status": "inProgress"
                }
            }),
            None,
            Some(&mut subagents),
        );
        assert_eq!(cmd_started.len(), 1);
        assert_eq!(cmd_started[0].event_type, "tool.execution.started");
        assert_eq!(cmd_started[0].payload["executionId"], "cmd-1");
        assert_eq!(cmd_started[0].payload["parentItemId"], child_id);

        let cmd_progressed = normalize_codex_descendant_notification_in(
            "item/commandExecution/outputDelta",
            &json!({
                "threadId": child_id,
                "turnId": "child-turn-1",
                "itemId": "cmd-1",
                "delta": "COBALT-"
            }),
            None,
            Some(&mut subagents),
        );
        assert_eq!(cmd_progressed.len(), 1);
        assert_eq!(cmd_progressed[0].event_type, "tool.execution.progressed");
        assert_eq!(cmd_progressed[0].payload["executionId"], "cmd-1");
        assert_eq!(cmd_progressed[0].payload["parentItemId"], child_id);
        assert_eq!(cmd_progressed[0].payload["progress"], "COBALT-");

        let mcp_progressed = normalize_codex_descendant_notification_in(
            "item/mcpToolCall/progress",
            &json!({
                "threadId": child_id,
                "turnId": "child-turn-1",
                "itemId": "mcp-1",
                "message": "Fetching docs"
            }),
            None,
            Some(&mut subagents),
        );
        assert_eq!(mcp_progressed.len(), 1);
        assert_eq!(mcp_progressed[0].event_type, "tool.execution.progressed");
        assert_eq!(mcp_progressed[0].payload["executionId"], "mcp-1");
        assert_eq!(mcp_progressed[0].payload["parentItemId"], child_id);
        assert_eq!(mcp_progressed[0].payload["progress"], "Fetching docs");

        let file_completed = normalize_codex_descendant_notification_in(
            "item/completed",
            &json!({
                "threadId": child_id,
                "turnId": "child-turn-1",
                "item": {
                    "id": "patch-1",
                    "type": "fileChange",
                    "status": "completed",
                    "changes": [{ "path": "notes.txt", "kind": "update", "diff": "+ok" }]
                }
            }),
            None,
            Some(&mut subagents),
        );
        assert_eq!(file_completed.len(), 1);
        assert_eq!(file_completed[0].event_type, "tool.execution.completed");
        assert_eq!(file_completed[0].payload["parentItemId"], child_id);

        let mcp_completed = normalize_codex_descendant_notification_in(
            "item/completed",
            &json!({
                "threadId": child_id,
                "turnId": "child-turn-1",
                "item": {
                    "id": "mcp-1",
                    "type": "mcpToolCall",
                    "server": "docs",
                    "tool": "lookup",
                    "status": "completed"
                }
            }),
            None,
            Some(&mut subagents),
        );
        assert_eq!(mcp_completed.len(), 1);
        assert_eq!(mcp_completed[0].event_type, "tool.execution.completed");
        assert_eq!(mcp_completed[0].payload["parentItemId"], child_id);

        // Descendant reasoning summary delta, reasoning item/completed, commentary, and final_answer.
        let reasoning_delta = normalize_codex_descendant_notification_in(
            "item/reasoning/summaryTextDelta",
            &json!({
                "threadId": child_id,
                "turnId": "child-turn-1",
                "itemId": "rs-1",
                "delta": "Reading alpha.txt"
            }),
            None,
            Some(&mut subagents),
        );
        assert_eq!(reasoning_delta.len(), 1);
        assert_eq!(reasoning_delta[0].event_type, "delegation.updated");
        assert_eq!(
            reasoning_delta[0].payload["children"][0]["activitySummary"],
            "Reading alpha.txt"
        );
        assert_eq!(
            reasoning_delta[0].payload["children"][0]["model"],
            "gpt-5.6-sol"
        );

        let commentary = normalize_codex_descendant_notification_in(
            "item/completed",
            &json!({
                "threadId": child_id,
                "turnId": "child-turn-1",
                "item": {
                    "id": "msg-1",
                    "type": "agentMessage",
                    "phase": "commentary",
                    "text": "Found token in alpha.txt"
                }
            }),
            None,
            Some(&mut subagents),
        );
        assert_eq!(commentary.len(), 1);
        assert_eq!(commentary[0].event_type, "delegation.updated");
        assert_eq!(
            commentary[0].payload["children"][0]["activitySummary"],
            "Found token in alpha.txt"
        );

        let final_answer = normalize_codex_descendant_notification_in(
            "item/completed",
            &json!({
                "threadId": child_id,
                "turnId": "child-turn-1",
                "item": {
                    "id": "msg-2",
                    "type": "agentMessage",
                    "phase": "final_answer",
                    "text": "alpha.txt: COBALT-FALCON-42"
                }
            }),
            None,
            Some(&mut subagents),
        );
        assert_eq!(final_answer.len(), 1);
        assert_eq!(final_answer[0].event_type, "delegation.completed");
        assert_eq!(
            final_answer[0].payload["children"][0]["result"],
            "alpha.txt: COBALT-FALCON-42"
        );
        assert_eq!(
            final_answer[0].payload["children"][0]["model"],
            "gpt-5.6-sol"
        );

        let completed = normalize_codex_notification_with_subagents(
            "item/completed",
            &json!({
                "threadId": "root",
                "turnId": "turn-1",
                "item": {
                    "type": "subAgentActivity",
                    "model": null,
                    "reasoningEffort": null,
                    "id": "subagent-completed-1",
                    "kind": "completed",
                    "agentThreadId": child_id,
                    "agentPath": "/root/read_alpha"
                }
            }),
            None,
            Some(&mut subagents),
        );
        assert_eq!(completed.len(), 1);
        assert_eq!(completed[0].event_type, "delegation.completed");
        assert_eq!(completed[0].payload["delegationId"], child_id);
        assert_eq!(completed[0].payload["status"], "completed");
        assert_eq!(completed[0].payload["children"][0]["status"], "completed");
        assert_eq!(completed[0].payload["children"][0]["model"], "gpt-5.6-sol");
        assert_eq!(
            completed[0].payload["children"][0]["result"],
            "alpha.txt: COBALT-FALCON-42"
        );

        // Follow-up sendInput on the completed child preserves role/model but clears prior result/progress.
        let followup = normalize_codex_notification_with_subagents(
            "item/completed",
            &json!({
                "threadId": "root",
                "turnId": "turn-2",
                "item": {
                    "type": "collabAgentToolCall",
                    "id": "call_send_2",
                    "tool": "sendInput",
                    "status": "completed",
                    "senderThreadId": "root",
                    "receiverThreadIds": [child_id],
                    "agentsStates": {}
                }
            }),
            None,
            Some(&mut subagents),
        );
        assert_eq!(followup.len(), 1);
        assert_eq!(followup[0].event_type, "delegation.updated");
        assert_eq!(followup[0].payload["children"][0]["role"], "read_alpha");
        assert_eq!(followup[0].payload["children"][0]["model"], "gpt-5.6-sol");
        assert_eq!(
            followup[0].payload["children"][0]["activitySummary"],
            Value::Null
        );
        assert!(followup[0].payload["children"][0].get("result").is_none());

        let collab_spawn = normalize_codex_notification(
            "item/completed",
            &json!({
                "threadId": "root",
                "turnId": "turn-1",
                "item": {
                    "type": "collabAgentToolCall",
                    "id": "call_spawn",
                    "tool": "spawnAgent",
                    "status": "completed",
                    "senderThreadId": "root",
                    "receiverThreadIds": ["child-1"],
                    "prompt": "Read alpha.txt",
                    "model": "gpt-5.6-sol",
                    "agentsStates": {}
                }
            }),
        );
        assert_eq!(collab_spawn.len(), 1);
        assert_eq!(collab_spawn[0].event_type, "delegation.started");
        assert_eq!(collab_spawn[0].payload["schema"], "paperclip.delegation.v1");
        assert_eq!(collab_spawn[0].payload["delegationId"], "child-1");
        assert_eq!(collab_spawn[0].payload["action"], "spawn");
        assert_eq!(collab_spawn[0].payload["status"], "running");
        assert_eq!(collab_spawn[0].payload["children"][0]["childId"], "child-1");
        assert_eq!(collab_spawn[0].payload["children"][0]["status"], "running");
        assert_eq!(
            collab_spawn[0].payload["children"][0]["model"],
            "gpt-5.6-sol"
        );

        let collab_wait = normalize_codex_notification(
            "item/completed",
            &json!({
                "threadId": "root",
                "turnId": "turn-1",
                "item": {
                    "type": "collabAgentToolCall",
                    "id": "call_wait",
                    "tool": "wait",
                    "status": "completed",
                    "senderThreadId": "root",
                    "receiverThreadIds": ["child-1"],
                    "agentsStates": {
                        "child-1": { "role": "read_alpha", "status": "completed", "message": "Done" }
                    }
                }
            }),
        );
        assert_eq!(collab_wait.len(), 1);
        assert_eq!(collab_wait[0].event_type, "delegation.completed");
        assert_eq!(collab_wait[0].payload["delegationId"], "child-1");
        assert_eq!(collab_wait[0].payload["action"], "wait");
        assert_eq!(collab_wait[0].payload["children"][0]["role"], "read_alpha");
        assert_eq!(
            collab_wait[0].payload["children"][0]["activitySummary"],
            "Done"
        );

        // Empty-children collabAgentToolCall(tool: "wait") is suppressed.
        for method in ["item/started", "item/completed"] {
            let empty_wait = normalize_codex_notification(
                method,
                &json!({
                    "threadId": "root",
                    "turnId": "turn-1",
                    "item": {
                        "type": "collabAgentToolCall",
                        "id": "call_wait_empty",
                        "tool": "wait",
                        "status": if method == "item/completed" { "completed" } else { "inProgress" },
                        "senderThreadId": "root",
                        "receiverThreadIds": [],
                        "agentsStates": {}
                    }
                }),
            );
            assert!(empty_wait.is_empty());
        }
    }

    #[test]
    fn preserves_parent_item_id_on_tool_items_and_maps_sub_agent_activity_updates() {
        let updated = normalize_codex_notification(
            "item/updated",
            &json!({
                "threadId": "ses_parent",
                "turnId": "turn-1",
                "item": {
                    "type": "subAgentActivity",
                    "id": "prt_task_1",
                    "agentThreadId": "prt_task_1",
                    "kind": "running",
                    "agentPath": "explore",
                    "model": "opencode/big-pickle",
                    "summary": "Read alpha.txt",
                    "activitySummary": "Scanning alpha.txt"
                }
            }),
        );
        assert_eq!(updated.len(), 1);
        assert_eq!(updated[0].event_type, "delegation.updated");
        assert_eq!(updated[0].payload["delegationId"], "prt_task_1");
        assert_eq!(
            updated[0].payload["children"][0]["model"],
            "opencode/big-pickle"
        );

        let child_tool = normalize_codex_notification(
            "item/completed",
            &json!({
                "threadId": "ses_parent",
                "turnId": "turn-1",
                "item": {
                    "type": "builtinToolCall",
                    "id": "prt_child_read_1",
                    "tool": "read",
                    "readOnlyHint": true,
                    "status": "completed",
                    "parentItemId": "prt_task_1",
                    "output": "secret=COBALT"
                }
            }),
        );
        assert_eq!(child_tool.len(), 1);
        assert_eq!(child_tool[0].event_type, "tool.execution.completed");
        assert_eq!(child_tool[0].payload["executionId"], "prt_child_read_1");
        assert_eq!(child_tool[0].payload["parentItemId"], "prt_task_1");
    }
}
