use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::error::Error;
use std::fmt::{self, Display, Formatter};

use serde::de::{self, MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;
use sha2::{Digest, Sha256};

pub const TOOL_SET_SCHEMA: &str = "paperclip.runner.authorized-tools.v1";
pub const TOOL_CALL_SCHEMA: &str = "paperclip.prp.semantic_tool.v1";
pub const TOOL_RESULT_COMMAND: &str = "semantic_tool.result";
pub(crate) const MAX_AUTHORIZED_TOOLS: usize = 256;
const MAX_DESCRIPTION_BYTES: usize = 16 * 1024;
const MAX_SCHEMA_BYTES: usize = 512 * 1024;
// Leave room for the authenticated PRP command or event envelope inside the
// default 1 MiB transport frame.
const MAX_TOOL_SET_BYTES: usize = 768 * 1024;
const MAX_TOOL_VALUE_BYTES: usize = 768 * 1024;
const MAX_ACCEPTED_TOOL_VALUE_BYTES: usize = 4 * 1024 * 1024;
const MAX_RETAINED_TOOL_VALUE_BYTES: usize = 8 * 1024 * 1024;
// Exact settled receipts are authoritative for the durable run. Bound their
// complete encoded representation independently of the raw-value budget so a
// long sequence of tiny results cannot accumulate unbounded identity and JSON
// envelope overhead.
const MAX_SETTLED_RESULT_BYTES: usize = 8 * 1024 * 1024;
pub(crate) const MAX_PENDING_CALLS: usize = 4_096;
// Active-turn inputs and results are separately bounded. Settled identities
// remain exact for a complete provider-process epoch so a delayed request
// cannot replay an old call ID after crossing a turn boundary. At the bound,
// the backend must reap the idle process before it rotates this ledger.
const MAX_DURABLE_CALL_RECEIPTS: usize = 4_096;
pub(crate) const MAX_COMPLETION_SUMMARY_CHARS: usize = 12_000;
const MAX_SETTLED_CALL_IDS: usize = 65_536;
// Retain the legacy serialized filter shape for recovery compatibility. New
// state never inserts probabilistic identities. A recovered non-empty filter
// makes the durable run fail closed until attach_run because its identities
// cannot safely be distinguished from fresh calls.
const REPLAY_FILTER_WORDS: usize = 32_768;
const ACTIVE_TURN_RECEIPT_LIMIT_MESSAGE: &str =
    "durable provider tool receipt limit reached for the active turn";
const TOOL_CALLS_IN_FLIGHT_MESSAGE: &str =
    "too many provider tool calls are in flight for the retained result reserve";
const TOOL_CALLS_IN_FLIGHT_HINT: &str = "Too many tool calls are in flight. This call was not executed. Wait for the pending tool results, then retry it.";
const COMPLETION_INPUT_SCHEMA_HINT: &str = "Invalid paperclip_finish arguments. Required fields: reportedWorkDisposition, summary, completionClaim, evidence, and verification. When reportedWorkDisposition is yielded, continuation must include kind=response_wake or monitor, summary, and idempotencyKey.";
const HUMAN_INPUT_SCHEMA_HINT: &str = "Invalid request_human_input arguments. Put version and supersedeOnUserComment at payload.version and payload.supersedeOnUserComment, never at the root. For questions, use payload.version=1 and a complete payload.questionSet. Preserve question and option IDs. Correct the arguments and retry.";
const APPROVAL_INPUT_SCHEMA_HINT: &str = "Invalid request_human_input arguments. Put version and supersedeOnUserComment at payload.version and payload.supersedeOnUserComment, never at the root. Keep approval requests in their confirmation or checkbox interactionKind; do not replace them with questions. Correct the arguments and retry.";
const BLOCK_INPUT_SCHEMA_HINT: &str = "Invalid paperclip_block arguments. Required fields: reportedWorkDisposition=blocked, summary, completionClaim, evidence, verification, and blocker. blocker must include reasonCode, owner, unblockAction, and scope.";
const MONITOR_INPUT_SCHEMA_HINT: &str = "Invalid set_task_monitor arguments. Supply idempotencyKey and monitor: {nextCheckAt: <future UTC timestamp>, notes: <next check>}. Put all scheduling fields inside monitor, or use monitor: null to clear. Omit taskId for the current task. Correct the arguments and retry.";
const API_INPUT_SCHEMA_HINT: &str = "Invalid call_api arguments. For responseText, use GET with offsetBytes >= 0 and responseText.limitBytes from 4 through 24576 bytes (default 24576). Follow nextOffsetBytes; null means complete. Correct the arguments and retry.";
const TOOL_INPUT_SCHEMA_HINT: &str = "Invalid tool arguments. The tool was not executed. Match its authorized input schema. Correct the arguments and retry.";

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizedTool {
    pub operation_id: String,
    pub version: u64,
    pub description: String,
    pub input_schema: Value,
    pub response_schema: Value,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizedToolSet {
    pub schema: String,
    pub schema_version: u64,
    pub catalog_digest: String,
    pub operations: Vec<AuthorizedTool>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PendingToolCall {
    pub call_id: String,
    pub operation_id: String,
    pub input: Value,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ToolResult {
    pub call_id: String,
    pub operation_id: String,
    pub result: Value,
    #[serde(default)]
    pub is_error: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct CompletedToolCall {
    call: PendingToolCall,
    result: ToolResult,
}

#[derive(Clone, Debug, Default, PartialEq)]
struct SettledCallIds {
    order: VecDeque<String>,
    members: BTreeSet<String>,
}

// Preserve the existing on-disk array shape so durable state written before
// this bounded ordering was introduced remains readable. New state records IDs
// from oldest to newest, which makes pruning deterministic across recovery.
impl Serialize for SettledCallIds {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        self.order.serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for SettledCallIds {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let values = VecDeque::<String>::deserialize(deserializer)?;
        let mut settled = Self::default();
        for value in values {
            if settled.members.insert(value.clone()) {
                settled.order.push_back(value);
            }
        }
        Ok(settled)
    }
}

impl SettledCallIds {
    fn clear(&mut self) {
        self.order.clear();
        self.members.clear();
    }

    fn contains(&self, call_id: &str) -> bool {
        self.members.contains(call_id)
    }

    fn is_empty(&self) -> bool {
        self.order.is_empty()
    }

    fn len(&self) -> usize {
        self.order.len()
    }

    fn iter(&self) -> impl Iterator<Item = &String> {
        self.order.iter()
    }

    fn extend_recent(
        &mut self,
        call_ids: impl IntoIterator<Item = String>,
        limit: usize,
    ) -> Vec<String> {
        for call_id in call_ids {
            if self.members.insert(call_id.clone()) {
                self.order.push_back(call_id);
            }
        }
        let mut evicted = Vec::new();
        while self.order.len() > limit {
            if let Some(call_id) = self.order.pop_front() {
                self.members.remove(&call_id);
                evicted.push(call_id);
            }
        }
        evicted
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
pub(crate) struct DurableReplayFilter {
    words: Vec<u64>,
}

impl DurableReplayFilter {
    pub(crate) fn is_empty(&self) -> bool {
        self.words.is_empty()
    }

    pub(crate) fn validate(&self) -> Result<(), ProviderBridgeError> {
        if self.words.is_empty() || self.words.len() == REPLAY_FILTER_WORDS {
            Ok(())
        } else {
            Err(ProviderBridgeError::invalid(
                "durable replay filter has an invalid size",
            ))
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderToolBridge {
    authorized: BTreeMap<String, AuthorizedTool>,
    #[serde(default)]
    catalog_operations: Vec<AuthorizedTool>,
    catalog_digest: Option<String>,
    pending: BTreeMap<String, PendingToolCall>,
    // A provider stopping is not evidence that a dispatched server operation
    // failed. Keep its input and identity pending until the authority replies.
    #[serde(default)]
    turn_closed: bool,
    #[serde(deserialize_with = "deserialize_retained_results")]
    completed: BTreeMap<String, CompletedToolCall>,
    // Keep authoritative result bodies through the provider's replay window;
    // prepare_turn releases them after settlement.
    #[serde(default, deserialize_with = "deserialize_retained_results")]
    settled_results: BTreeMap<String, CompletedToolCall>,
    // Derived from completed + settled results. It is intentionally omitted
    // from durable JSON and recomputed by attach_existing_run so old state and
    // tampered counters cannot bypass the byte envelope.
    #[serde(skip)]
    retained_result_bytes: usize,
    // Exact replay tombstones span every provider turn in the durable run.
    #[serde(default)]
    settled_call_ids: SettledCallIds,
    #[serde(default)]
    settled_call_filter: DurableReplayFilter,
    // Resource exhaustion stops the active turn. prepare_turn releases bulky
    // result payloads and recomputes this marker, but replay ambiguity remains
    // fail-closed until attach_run or a verified idle provider-process restart
    // establishes fresh replay authority.
    #[serde(
        default,
        alias = "settledHistoryResetPending",
        skip_serializing_if = "is_false"
    )]
    durable_run_receipt_limit_reached: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProviderBridgeError {
    message: String,
    safe_provider_message: Option<String>,
}

impl ProviderBridgeError {
    pub(crate) fn invalid(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            safe_provider_message: None,
        }
    }

    fn input_schema_validation(operation_id: &str, input: &Value) -> Self {
        let safe_provider_message = match operation_id {
            "paperclip_finish" => Some(COMPLETION_INPUT_SCHEMA_HINT),
            "paperclip_block" => Some(BLOCK_INPUT_SCHEMA_HINT),
            "request_human_input" => {
                Some(match input.get("interactionKind").and_then(Value::as_str) {
                    Some("confirmation" | "checkbox") => APPROVAL_INPUT_SCHEMA_HINT,
                    _ => HUMAN_INPUT_SCHEMA_HINT,
                })
            }
            "set_task_monitor" => Some(MONITOR_INPUT_SCHEMA_HINT),
            "call_api" => Some(API_INPUT_SCHEMA_HINT),
            _ => Some(TOOL_INPUT_SCHEMA_HINT),
        };
        Self {
            message: format!("provider arguments for {operation_id} failed JSON Schema validation"),
            safe_provider_message: safe_provider_message.map(str::to_owned),
        }
    }

    fn with_schema_locations(mut self, validator: &jsonschema::Validator, input: &Value) -> Self {
        if let Some(message) = self.safe_provider_message.as_mut() {
            let locations = validator
                .iter_errors(input)
                .take(3)
                .map(|error| {
                    let location = error
                        .schema_path()
                        .to_string()
                        .chars()
                        .filter(|c| c.is_ascii_alphanumeric() || "/_~.-".contains(*c))
                        .take(128)
                        .collect::<String>();
                    match error.kind() {
                        jsonschema::error::ValidationErrorKind::Required { property } => {
                            // Required property names come from the authorized schema.
                            let name = property
                                .to_string()
                                .chars()
                                .filter(|c| c.is_ascii_graphic() || *c == ' ')
                                .take(64)
                                .collect::<String>();
                            format!("{location} (missing {name})")
                        }
                        jsonschema::error::ValidationErrorKind::MaxLength { limit } => {
                            format!("{location} (maximum {limit} characters)")
                        }
                        jsonschema::error::ValidationErrorKind::Maximum { limit }
                            if limit.is_number() =>
                        {
                            format!("{location} (maximum {limit})")
                        }
                        jsonschema::error::ValidationErrorKind::Minimum { limit }
                            if limit.is_number() =>
                        {
                            format!("{location} (minimum {limit})")
                        }
                        _ => location,
                    }
                })
                .collect::<Vec<_>>();
            message.push_str(" Check these input schema locations: ");
            message.push_str(&locations.join(", "));
            message.push('.');
            message.truncate(message.len().min(512));
        }
        self
    }

    fn active_turn_receipt_limit() -> Self {
        Self::invalid(ACTIVE_TURN_RECEIPT_LIMIT_MESSAGE)
    }

    pub fn is_active_turn_receipt_limit(&self) -> bool {
        self.message == ACTIVE_TURN_RECEIPT_LIMIT_MESSAGE
    }

    fn tool_calls_in_flight() -> Self {
        Self {
            message: TOOL_CALLS_IN_FLIGHT_MESSAGE.to_owned(),
            safe_provider_message: Some(TOOL_CALLS_IN_FLIGHT_HINT.to_owned()),
        }
    }

    pub fn is_retryable(&self) -> bool {
        self.message == TOOL_CALLS_IN_FLIGHT_MESSAGE
    }

    pub fn safe_provider_message(&self) -> Option<&str> {
        self.safe_provider_message.as_deref()
    }
}

impl Display for ProviderBridgeError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl Error for ProviderBridgeError {}

fn is_false(value: &bool) -> bool {
    !*value
}

impl ProviderToolBridge {
    pub fn prepare(&mut self, tool_set: AuthorizedToolSet) -> Result<(), ProviderBridgeError> {
        self.prepare_internal(tool_set, false)
    }

    pub fn attach_run(&mut self, tool_set: AuthorizedToolSet) -> Result<(), ProviderBridgeError> {
        if !self.pending.is_empty() {
            return Err(ProviderBridgeError::invalid(
                "cannot attach a new run while provider tool calls are pending",
            ));
        }
        self.prepare_internal(tool_set, true)?;
        self.turn_closed = false;
        self.completed.clear();
        self.settled_results.clear();
        self.retained_result_bytes = 0;
        self.settled_call_ids.clear();
        self.settled_call_filter = DurableReplayFilter::default();
        self.durable_run_receipt_limit_reached = false;
        Ok(())
    }

    pub fn attach_existing_run(&mut self) -> Result<(), ProviderBridgeError> {
        // Pending calls are durable run state. Re-attaching the same run must
        // preserve them so an interrupted dispatcher can resume or replay the
        // authoritative result. `attach_run` remains the boundary that rejects
        // carrying pending calls into a different run.
        self.validate_recovered()?;
        self.retained_result_bytes =
            retained_result_bytes(self.settled_results.iter().chain(self.completed.iter()))?;
        Ok(())
    }

    pub(crate) fn update_retained_results(
        &mut self,
        mut update: impl FnMut(&mut ToolResult) -> Result<(), ProviderBridgeError>,
    ) -> Result<(), ProviderBridgeError> {
        for call in self
            .completed
            .values_mut()
            .chain(self.settled_results.values_mut())
        {
            update(&mut call.result)?;
        }
        self.retained_result_bytes =
            retained_result_bytes(self.settled_results.iter().chain(self.completed.iter()))?;
        Ok(())
    }

    fn prepare_internal(
        &mut self,
        tool_set: AuthorizedToolSet,
        allow_catalog_change: bool,
    ) -> Result<(), ProviderBridgeError> {
        if !self.pending.is_empty() {
            return Err(ProviderBridgeError::invalid(
                "cannot change authorized tools while provider calls are pending",
            ));
        }
        validate_authorized_tool_set(&tool_set)?;
        if !allow_catalog_change {
            if let Some(existing) = &self.catalog_digest {
                if existing != &tool_set.catalog_digest {
                    return Err(ProviderBridgeError::invalid(
                        "authorized tool set changed across a durable session",
                    ));
                }
            }
        }
        self.catalog_digest = Some(tool_set.catalog_digest);
        self.catalog_operations = tool_set.operations.clone();
        self.authorized = tool_set
            .operations
            .into_iter()
            .map(|tool| (tool.operation_id.clone(), tool))
            .collect();
        Ok(())
    }

    pub fn authorized_tools(&self) -> impl Iterator<Item = &AuthorizedTool> {
        self.catalog_operations.iter()
    }

    pub fn validate_recovered(&self) -> Result<(), ProviderBridgeError> {
        let Some(catalog_digest) = self.catalog_digest.clone() else {
            return if self.authorized.is_empty()
                && self.catalog_operations.is_empty()
                && self.pending.is_empty()
                && self.completed.is_empty()
                && self.settled_results.is_empty()
                && self.settled_call_ids.is_empty()
                && self.settled_call_filter.is_empty()
                && !self.durable_run_receipt_limit_reached
            {
                Ok(())
            } else {
                Err(ProviderBridgeError::invalid(
                    "recovered provider tool bridge omitted its catalog identity",
                ))
            };
        };
        let mut expected = ProviderToolBridge::default();
        expected.prepare(AuthorizedToolSet {
            schema: TOOL_SET_SCHEMA.to_owned(),
            schema_version: 1,
            catalog_digest,
            operations: self.catalog_operations.clone(),
        })?;
        if self.authorized != expected.authorized {
            return Err(ProviderBridgeError::invalid(
                "recovered provider tool bridge changed its authorized catalog",
            ));
        }
        let retained_receipts = self.pending.len().saturating_add(self.completed.len());
        if self.pending.len() > MAX_PENDING_CALLS || retained_receipts > MAX_DURABLE_CALL_RECEIPTS {
            return Err(ProviderBridgeError::invalid(
                "recovered provider tool bridge exceeds its call limit",
            ));
        }
        self.validate_retained_value_bytes()?;
        self.settled_call_filter.validate()?;
        if self.settled_call_ids.len() > MAX_SETTLED_CALL_IDS {
            return Err(ProviderBridgeError::invalid(
                "recovered provider tool bridge exceeds its settled call identity limit",
            ));
        }
        if !self.settled_identity_capacity_allows(0) {
            return Err(ProviderBridgeError::invalid(
                "recovered provider tool bridge cannot settle its active call identities",
            ));
        }
        for call_id in self.settled_call_ids.iter() {
            validate_stable_id(call_id, "settled tool call id")?;
            if self.pending.contains_key(call_id) || self.completed.contains_key(call_id) {
                return Err(ProviderBridgeError::invalid(
                    "recovered settled provider tool call identity is inconsistent",
                ));
            }
        }
        let mut pending_validator = expected.clone();
        for (call_id, call) in &self.pending {
            if call_id != &call.call_id
                || self.completed.contains_key(call_id)
                || self.settled_results.contains_key(call_id)
                || self.has_settled_call_id(call_id)
            {
                return Err(ProviderBridgeError::invalid(
                    "recovered provider tool call identity is inconsistent",
                ));
            }
            pending_validator.begin_call(
                call.call_id.clone(),
                call.operation_id.clone(),
                call.input.clone(),
            )?;
        }
        for (call_id, completed) in &self.completed {
            if call_id != &completed.call.call_id
                || call_id != &completed.result.call_id
                || completed.call.operation_id != completed.result.operation_id
                || self.settled_results.contains_key(call_id)
                || self.has_settled_call_id(call_id)
            {
                return Err(ProviderBridgeError::invalid(
                    "recovered completed tool call identity is inconsistent",
                ));
            }
            let mut completed_validator = expected.clone();
            completed_validator.begin_call(
                completed.call.call_id.clone(),
                completed.call.operation_id.clone(),
                completed.call.input.clone(),
            )?;
            completed_validator.apply_result(completed.result.clone())?;
        }
        for (call_id, settled) in &self.settled_results {
            if call_id != &settled.call.call_id
                || call_id != &settled.result.call_id
                || settled.call.operation_id != settled.result.operation_id
                || !self.settled_call_ids.contains(call_id)
                || self.pending.contains_key(call_id)
                || self.completed.contains_key(call_id)
            {
                return Err(ProviderBridgeError::invalid(
                    "recovered settled tool result identity is inconsistent",
                ));
            }
            let mut settled_validator = expected.clone();
            settled_validator.begin_call(
                settled.call.call_id.clone(),
                settled.call.operation_id.clone(),
                settled.call.input.clone(),
            )?;
            settled_validator.apply_result(settled.result.clone())?;
        }
        let retained_bytes =
            retained_result_bytes(self.settled_results.iter().chain(self.completed.iter()))?;
        ensure_settled_result_capacity(retained_bytes, self.pending.values()).map_err(|_| {
            ProviderBridgeError::invalid(
                "recovered provider tool results exceed the durable byte limit",
            )
        })?;
        Ok(())
    }

    pub fn verify_tool_set(&self, tool_set: &AuthorizedToolSet) -> Result<(), ProviderBridgeError> {
        let mut expected = ProviderToolBridge::default();
        expected.prepare(tool_set.clone())?;
        if self.catalog_digest != expected.catalog_digest
            || self.catalog_operations != expected.catalog_operations
            || self.authorized != expected.authorized
        {
            return Err(ProviderBridgeError::invalid(
                "authorized tool set changed across a durable session",
            ));
        }
        Ok(())
    }

    pub fn has_catalog(&self) -> bool {
        self.catalog_digest.is_some()
    }

    pub fn durable_run_receipt_limit_reached(&self) -> bool {
        self.durable_run_receipt_limit_reached
    }

    fn has_settled_call_id(&self, call_id: &str) -> bool {
        self.settled_call_ids.contains(call_id)
    }

    pub(crate) fn replay_history_blocks_admission(&self) -> bool {
        self.settled_call_ids.len() >= MAX_SETTLED_CALL_IDS || !self.settled_call_filter.is_empty()
    }

    pub(crate) fn has_active_receipts(&self) -> bool {
        !self.pending.is_empty() || !self.completed.is_empty()
    }

    /// Forget an exact replay epoch only after its provider process has been
    /// reaped and an idle replacement generation has been established. The
    /// process boundary is what prevents an old provider request from being
    /// admitted after its tombstone is released; callers must not use this as
    /// ordinary capacity eviction.
    pub(crate) fn rollover_replay_epoch_after_provider_restart(
        &mut self,
    ) -> Result<(), ProviderBridgeError> {
        if !self.replay_history_blocks_admission() {
            return Err(ProviderBridgeError::invalid(
                "cannot rotate provider tool replay authority before its exact capacity boundary",
            ));
        }
        if !self.pending.is_empty()
            || !self.completed.is_empty()
            || !self.settled_results.is_empty()
            || self.retained_result_bytes != 0
        {
            return Err(ProviderBridgeError::invalid(
                "cannot rotate provider tool replay authority while receipts are retained",
            ));
        }
        self.settled_call_ids.clear();
        self.settled_call_filter = DurableReplayFilter::default();
        self.durable_run_receipt_limit_reached = false;
        Ok(())
    }

    fn settled_identity_capacity_allows(&self, additional_calls: usize) -> bool {
        self.settled_call_ids
            .len()
            .checked_add(self.total_call_receipts())
            .and_then(|total| total.checked_add(additional_calls))
            .is_some_and(|total| total <= MAX_SETTLED_CALL_IDS)
    }

    pub fn prepare_turn(&mut self) -> Result<(), ProviderBridgeError> {
        if !self.pending.is_empty() || !self.completed.is_empty() {
            // Name the blocking receipts so a recovery that can never start a
            // turn identifies the stuck call. IDs and operation names only; no
            // tool input or result content leaves the bridge.
            return Err(ProviderBridgeError::invalid(format!(
                "cannot prepare the next provider turn while tool calls are active \
                 (pending: {}; completed: {})",
                describe_active_receipts(self.pending.values()),
                describe_active_receipts(self.completed.values().map(|entry| &entry.call)),
            )));
        }
        // The authoritative result bodies are needed only while the provider
        // can replay the just-settled turn. Release that bulky data at the
        // verified turn boundary, but retain every call-ID tombstone and any
        // recovered legacy filter until the owning provider process is reaped.
        self.turn_closed = false;
        self.settled_results.clear();
        self.retained_result_bytes = 0;
        self.durable_run_receipt_limit_reached = self.replay_history_blocks_admission();
        Ok(())
    }

    pub fn prepare_turn_with_closed_expiry(
        &mut self,
        expire_closed_calls: bool,
    ) -> Result<Vec<ToolResult>, ProviderBridgeError> {
        if expire_closed_calls && self.turn_closed && !self.pending.is_empty() {
            let mut next = self.clone();
            let expired = next.expire_closed_turn_calls()?;
            next.prepare_turn()?;
            *self = next;
            Ok(expired)
        } else {
            self.prepare_turn()?;
            Ok(Vec::new())
        }
    }

    /// Start a receipt epoch after the process that owned the previous epoch
    /// has been reaped and a replacement provider generation is established.
    /// Providers that continue in the same process must retain their durable
    /// call-ID tombstones through ordinary `prepare_turn` transitions.
    pub(crate) fn prepare_turn_after_provider_restart(
        &mut self,
    ) -> Result<(), ProviderBridgeError> {
        self.prepare_turn()?;
        self.settled_call_ids.clear();
        self.settled_call_filter = DurableReplayFilter::default();
        self.durable_run_receipt_limit_reached = false;
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn retained_result_bytes_for_test(&self) -> usize {
        self.retained_result_bytes
    }

    pub fn replay_result(
        &self,
        call_id: &str,
        operation_id: &str,
        input: &Value,
    ) -> Result<Option<ToolResult>, ProviderBridgeError> {
        if let Some(completed) = self
            .completed
            .get(call_id)
            .or_else(|| self.settled_results.get(call_id))
        {
            if completed.call.operation_id != operation_id || &completed.call.input != input {
                return Err(ProviderBridgeError::invalid(
                    "provider replayed a completed tool call with different input",
                ));
            }
            return Ok(Some(completed.result.clone()));
        }
        Ok(None)
    }

    pub fn has_completed_call(&self, call_id: &str) -> bool {
        self.completed.contains_key(call_id) || self.has_settled_call_id(call_id)
    }

    pub(crate) fn has_call_receipt(&self, call_id: &str) -> bool {
        self.pending.contains_key(call_id) || self.has_completed_call(call_id)
    }

    pub fn begin_call(
        &mut self,
        call_id: String,
        operation_id: String,
        input: Value,
    ) -> Result<PendingToolCall, ProviderBridgeError> {
        validate_stable_id(&call_id, "tool call id")?;
        validate_operation_id(&operation_id)?;
        let authorized = self.authorized.get(&operation_id).ok_or_else(|| {
            ProviderBridgeError::invalid(format!(
                "provider requested unauthorized tool {operation_id}"
            ))
        })?;
        let validator = jsonschema::validator_for(&authorized.input_schema).map_err(|_| {
            ProviderBridgeError::invalid(format!(
                "tool {operation_id} has an invalid durable input JSON Schema"
            ))
        })?;
        if !validator.is_valid(&input) {
            return Err(
                ProviderBridgeError::input_schema_validation(&operation_id, &input)
                    .with_schema_locations(&validator, &input),
            );
        }
        if matches!(
            operation_id.as_str(),
            "paperclip_finish" | "paperclip_block"
        ) && input
            .get("summary")
            .and_then(Value::as_str)
            .is_some_and(|summary| summary.chars().count() > MAX_COMPLETION_SUMMARY_CHARS)
        {
            return Err(ProviderBridgeError::input_schema_validation(
                &operation_id,
                &input,
            ));
        }
        bounded_json(&input, MAX_TOOL_VALUE_BYTES, "provider tool input")?;
        let call = PendingToolCall {
            call_id: call_id.clone(),
            operation_id,
            input,
        };
        validate_pending_tool_call(&self.authorized, &call)?;
        if let Some(existing) = self.pending.get(&call_id) {
            return if existing == &call {
                Ok(existing.clone())
            } else {
                Err(ProviderBridgeError::invalid(
                    "conflicting duplicate provider tool call",
                ))
            };
        }
        if self.completed.contains_key(&call_id)
            || self.settled_results.contains_key(&call_id)
            || self.has_settled_call_id(&call_id)
        {
            return Err(ProviderBridgeError::invalid(
                "provider reused a completed tool call id",
            ));
        }
        if self.turn_closed {
            return Err(ProviderBridgeError::invalid(
                "cannot admit a new tool call after the provider turn stopped",
            ));
        }
        // A durable receipt ledger may be exactly full or legacy state may
        // contain only a probabilistic summary of evicted identities. Neither
        // state can admit more work safely in this provider-process epoch. The
        // backend reaps an idle process before establishing a fresh epoch.
        if self.replay_history_blocks_admission() {
            self.durable_run_receipt_limit_reached = true;
            return Err(ProviderBridgeError::active_turn_receipt_limit());
        }
        if self.durable_run_receipt_limit_reached {
            return Err(ProviderBridgeError::active_turn_receipt_limit());
        }
        // Pending and completed calls become exact settled identities when the
        // turn terminates. Reserve that identity capacity before dispatch so
        // every admitted call can be settled without stranding active state.
        if !self.settled_identity_capacity_allows(1) {
            self.durable_run_receipt_limit_reached = true;
            return Err(ProviderBridgeError::active_turn_receipt_limit());
        }
        if self.pending.len() >= MAX_PENDING_CALLS {
            return Err(ProviderBridgeError::invalid(
                "concurrent provider tool call limit reached",
            ));
        }
        if self.total_call_receipts() >= MAX_DURABLE_CALL_RECEIPTS {
            return Err(ProviderBridgeError::active_turn_receipt_limit());
        }
        let input_bytes = json_size(&call.input, "provider tool input")?;
        let pending_bytes = self.pending_value_bytes()?;
        if pending_bytes
            .checked_add(input_bytes)
            .is_none_or(|total| total > MAX_ACCEPTED_TOOL_VALUE_BYTES)
        {
            return Err(ProviderBridgeError::invalid(
                "retained provider tool values exceed the 4 MiB acceptance limit",
            ));
        }
        let result_reserve = self
            .pending
            .len()
            .saturating_add(1)
            .checked_mul(MAX_TOOL_VALUE_BYTES)
            .ok_or_else(|| ProviderBridgeError::invalid("provider tool result reserve overflow"))?;
        let retained_value_bytes = self.retained_value_bytes()?;
        if retained_value_bytes
            .checked_add(input_bytes)
            .and_then(|total| total.checked_add(MAX_TOOL_VALUE_BYTES))
            .is_none_or(|total| total > MAX_RETAINED_TOOL_VALUE_BYTES)
        {
            self.durable_run_receipt_limit_reached = true;
            return Err(ProviderBridgeError::active_turn_receipt_limit());
        }
        if retained_value_bytes
            .checked_add(input_bytes)
            .and_then(|total| total.checked_add(result_reserve))
            .is_none_or(|total| total > MAX_RETAINED_TOOL_VALUE_BYTES)
        {
            return Err(ProviderBridgeError::tool_calls_in_flight());
        }
        // Reserve the complete encoded receipt, including this exact input and
        // a maximum-sized result, before accepting work. An admitted call can
        // therefore always retain its authoritative result at settlement.
        if ensure_settled_result_capacity(self.retained_result_bytes, std::iter::once(&call))
            .is_err()
        {
            self.durable_run_receipt_limit_reached = true;
            return Err(ProviderBridgeError::active_turn_receipt_limit());
        }
        if self.ensure_settled_result_capacity(Some(&call)).is_err() {
            return Err(ProviderBridgeError::tool_calls_in_flight());
        }
        self.pending.insert(call_id, call.clone());
        Ok(call)
    }

    pub fn apply_result(&mut self, result: ToolResult) -> Result<Value, ProviderBridgeError> {
        validate_stable_id(&result.call_id, "tool result call id")?;
        validate_operation_id(&result.operation_id)?;
        bounded_json(&result.result, MAX_TOOL_VALUE_BYTES, "provider tool result")?;
        if let Some(existing) = self.completed.get(&result.call_id) {
            return if existing.result == result {
                Ok(existing.result.result.clone())
            } else {
                Err(conflicting_tool_result(&existing.result, &result))
            };
        }
        if let Some(existing) = self.settled_results.get(&result.call_id) {
            return if existing.result == result {
                Ok(existing.result.result.clone())
            } else {
                Err(conflicting_tool_result(&existing.result, &result))
            };
        }
        if self.has_settled_call_id(&result.call_id) {
            return Err(ProviderBridgeError::invalid(
                "legacy settled tool result cannot be replayed",
            ));
        }
        let pending = self.pending.get(&result.call_id).cloned().ok_or_else(|| {
            ProviderBridgeError::invalid("tool result does not match a pending provider call")
        })?;
        if pending.operation_id != result.operation_id {
            return Err(ProviderBridgeError::invalid(
                "tool result operation does not match its call",
            ));
        }
        let authorized = self.authorized.get(&result.operation_id).ok_or_else(|| {
            ProviderBridgeError::invalid("tool result operation is no longer authorized")
        })?;
        let validator = jsonschema::validator_for(&authorized.response_schema).map_err(|_| {
            ProviderBridgeError::invalid(format!(
                "tool {} has an invalid durable response JSON Schema",
                result.operation_id
            ))
        })?;
        let response = semantic_response_value(&result)?;
        if !result.is_error {
            // Paperclip semantic dispatchers return an authoritative envelope;
            // provider contracts describe the operation-specific value inside
            // `result`. Direct values remain valid for compatibility with v1
            // peers that do not wrap their semantic result.
            if let Some(response) = response {
                if !validator.is_valid(response) {
                    return Err(ProviderBridgeError::invalid(format!(
                        "tool result for {} failed JSON Schema validation",
                        result.operation_id
                    )));
                }
            }
        }
        let result_bytes = json_size(&result.result, "provider tool result")?;
        let retained_bytes = self.retained_value_bytes()?;
        if retained_bytes
            .checked_add(result_bytes)
            .is_none_or(|total| total > MAX_RETAINED_TOOL_VALUE_BYTES)
        {
            return Err(ProviderBridgeError::invalid(
                "retained provider tool values exceed the 8 MiB aggregate limit",
            ));
        }
        let completed = CompletedToolCall {
            call: pending,
            result: result.clone(),
        };
        let receipt_bytes = retained_result_entry_bytes(&result.call_id, &completed)?;
        let next_retained_bytes = self
            .retained_result_bytes
            .checked_add(receipt_bytes)
            .ok_or_else(|| ProviderBridgeError::invalid("durable provider result size overflow"))?;
        ensure_settled_result_capacity(
            next_retained_bytes,
            self.pending
                .iter()
                .filter(|(call_id, _)| *call_id != &result.call_id)
                .map(|(_, call)| call),
        )?;
        self.pending.remove(&result.call_id);
        self.retained_result_bytes = next_retained_bytes;
        if self.turn_closed {
            self.settled_call_ids.extend_recent(
                std::iter::once(result.call_id.clone()),
                MAX_SETTLED_CALL_IDS,
            );
            self.settled_results
                .insert(result.call_id.clone(), completed);
        } else {
            self.completed.insert(result.call_id.clone(), completed);
        }
        Ok(result.result)
    }

    pub fn pending_calls(&self) -> impl Iterator<Item = &PendingToolCall> {
        self.pending.values()
    }

    /// Settle a pending call whose recorded result this bridge rejected, such
    /// as a malformed envelope or an oversized value. The provider then gets a
    /// bounded error now instead of waiting on a call nothing can answer, and
    /// the call stops blocking later turns. Returns None when the call is not
    /// pending, so a conflicting or unknown result still fails as before.
    pub fn settle_undeliverable_result(
        &mut self,
        rejected: &ToolResult,
    ) -> Result<Option<ToolResult>, ProviderBridgeError> {
        let Some(pending) = self.pending.get(&rejected.call_id) else {
            return Ok(None);
        };
        let mut settlement = runner_tool_failure(
            pending,
            UNDELIVERABLE_RESULT_CODE,
            "Paperclip ran this tool, but its result could not be returned to you. The action may already have completed; do not repeat it. Check the current state with a read tool instead.",
        );
        // Bind the settlement to the exact rejected result, so a replay of the
        // same delivery after a crash is recognized as a duplicate.
        settlement.result["error"]["rejectedResultDigest"] =
            Value::String(rejected_result_digest(rejected));
        self.apply_result(settlement.clone())?;
        Ok(Some(settlement))
    }

    /// True when this exact result was already rejected and its call settled
    /// by `settle_undeliverable_result`.
    pub fn is_settled_undeliverable_replay(&self, result: &ToolResult) -> bool {
        self.completed
            .get(&result.call_id)
            .or_else(|| self.settled_results.get(&result.call_id))
            .is_some_and(|entry| {
                let error = &entry.result.result["error"];
                entry.result.is_error
                    && entry.result.operation_id == result.operation_id
                    && error["code"] == UNDELIVERABLE_RESULT_CODE
                    && error["rejectedResultDigest"]
                        == Value::String(rejected_result_digest(result))
            })
    }

    /// Settle the calls a closed provider turn left pending. Their provider
    /// turn ended without them, and a new run's authority can never deliver
    /// the old run's result, so they would block every later run. Each is
    /// recorded as a timed-out failure with an unknown outcome.
    pub fn expire_closed_turn_calls(&mut self) -> Result<Vec<ToolResult>, ProviderBridgeError> {
        if !self.turn_closed {
            return Ok(Vec::new());
        }
        let expired = self
            .pending
            .values()
            .map(|pending| {
                runner_tool_failure(
                    pending,
                    EXPIRED_RESULT_CODE,
                    "This Paperclip tool call timed out before its result reached you. Its outcome is unknown: check the current state before repeating any change.",
                )
            })
            .collect::<Vec<_>>();
        for settlement in &expired {
            self.apply_result(settlement.clone())?;
        }
        Ok(expired)
    }

    /// Close provider admission/delivery, without inventing an operation outcome.
    /// This marker is durable, including when interruption beats result delivery.
    pub fn cancel_pending_calls(
        &mut self,
        code: &str,
    ) -> Result<Vec<ToolResult>, ProviderBridgeError> {
        self.settle_turn(code)
    }

    pub fn turn_closed(&self) -> bool {
        self.turn_closed
    }

    pub fn settle_turn(&mut self, code: &str) -> Result<Vec<ToolResult>, ProviderBridgeError> {
        validate_stable_id(code, "tool cancellation code")?;
        if !self.settled_identity_capacity_allows(0) {
            return Err(ProviderBridgeError::active_turn_receipt_limit());
        }
        let next_retained_bytes =
            retained_result_bytes(self.settled_results.iter().chain(self.completed.iter()))?;
        ensure_settled_result_capacity(next_retained_bytes, self.pending.values())?;
        let new_identity_count = self
            .completed
            .keys()
            .filter(|call_id| !self.settled_call_ids.contains(call_id))
            .count();
        if self
            .settled_call_ids
            .len()
            .checked_add(new_identity_count)
            .is_none_or(|total| total > MAX_SETTLED_CALL_IDS)
        {
            return Err(ProviderBridgeError::active_turn_receipt_limit());
        }
        let evicted = self
            .settled_call_ids
            .extend_recent(self.completed.keys().cloned(), MAX_SETTLED_CALL_IDS);
        debug_assert!(evicted.is_empty());
        self.settled_results.append(&mut self.completed);
        self.retained_result_bytes = next_retained_bytes;
        self.turn_closed = true;
        // Pending effects survive both normal turn termination and process
        // loss. They block the next turn/checkpoint, but accept a late result.
        Ok(Vec::new())
    }

    fn retained_value_bytes(&self) -> Result<usize, ProviderBridgeError> {
        let pending = self
            .pending
            .values()
            .map(|call| json_size(&call.input, "retained provider tool input"));
        let completed = self.completed.values().flat_map(|entry| {
            [
                json_size(&entry.call.input, "retained provider tool input"),
                json_size(&entry.result.result, "retained provider tool result"),
            ]
        });
        let settled = self.settled_results.values().flat_map(|entry| {
            [
                json_size(&entry.call.input, "retained provider tool input"),
                json_size(&entry.result.result, "retained provider tool result"),
            ]
        });
        pending
            .chain(completed)
            .chain(settled)
            .try_fold(0usize, |total, bytes| {
                total.checked_add(bytes?).ok_or_else(|| {
                    ProviderBridgeError::invalid("retained provider tool values overflow")
                })
            })
    }

    fn pending_value_bytes(&self) -> Result<usize, ProviderBridgeError> {
        self.pending.values().try_fold(0usize, |total, call| {
            total
                .checked_add(json_size(&call.input, "retained provider tool input")?)
                .ok_or_else(|| {
                    ProviderBridgeError::invalid("retained provider tool values overflow")
                })
        })
    }

    fn total_call_receipts(&self) -> usize {
        self.pending.len().saturating_add(self.completed.len())
    }

    fn validate_retained_value_bytes(&self) -> Result<(), ProviderBridgeError> {
        if self.retained_value_bytes()? > MAX_RETAINED_TOOL_VALUE_BYTES {
            return Err(ProviderBridgeError::invalid(
                "retained provider tool values exceed the 8 MiB aggregate limit",
            ));
        }
        Ok(())
    }

    fn ensure_settled_result_capacity(
        &self,
        additional_pending: Option<&PendingToolCall>,
    ) -> Result<(), ProviderBridgeError> {
        ensure_settled_result_capacity(
            self.retained_result_bytes,
            self.pending.values().chain(additional_pending.into_iter()),
        )
    }
}

const MAX_DESCRIBED_ACTIVE_RECEIPTS: usize = 4;

fn describe_active_receipts<'a>(
    calls: impl ExactSizeIterator<Item = &'a PendingToolCall>,
) -> String {
    let total = calls.len();
    if total == 0 {
        return "0".to_owned();
    }
    let described = calls
        .take(MAX_DESCRIBED_ACTIVE_RECEIPTS)
        .map(|call| format!("{}:{}", call.operation_id, call.call_id))
        .collect::<Vec<_>>()
        .join(", ");
    if total > MAX_DESCRIBED_ACTIVE_RECEIPTS {
        format!("{total} [{described}, ...]")
    } else {
        format!("{total} [{described}]")
    }
}

fn validate_retained_result(entry: &CompletedToolCall) -> Result<(), ProviderBridgeError> {
    validate_stable_id(&entry.call.call_id, "retained tool call id")?;
    validate_stable_id(&entry.result.call_id, "retained tool result call id")?;
    validate_operation_id(&entry.call.operation_id)?;
    validate_operation_id(&entry.result.operation_id)?;
    if entry.call.call_id != entry.result.call_id
        || entry.call.operation_id != entry.result.operation_id
    {
        return Err(ProviderBridgeError::invalid(
            "retained provider tool receipt identity is inconsistent",
        ));
    }
    bounded_json(
        &entry.call.input,
        MAX_TOOL_VALUE_BYTES,
        "retained provider tool input",
    )?;
    bounded_json(
        &entry.result.result,
        MAX_TOOL_VALUE_BYTES,
        "retained provider tool result",
    )
}

fn validate_pending_tool_call(
    authorized: &BTreeMap<String, AuthorizedTool>,
    call: &PendingToolCall,
) -> Result<(), ProviderBridgeError> {
    validate_stable_id(&call.call_id, "tool call id")?;
    validate_operation_id(&call.operation_id)?;
    let tool = authorized.get(&call.operation_id).ok_or_else(|| {
        ProviderBridgeError::invalid(format!(
            "provider requested unauthorized tool {}",
            call.operation_id
        ))
    })?;
    let validator = jsonschema::validator_for(&tool.input_schema).map_err(|_| {
        ProviderBridgeError::invalid(format!(
            "tool {} has an invalid durable input JSON Schema",
            call.operation_id
        ))
    })?;
    if !validator.is_valid(&call.input) {
        return Err(ProviderBridgeError::invalid(format!(
            "provider arguments for {} failed JSON Schema validation",
            call.operation_id
        )));
    }
    bounded_json(&call.input, MAX_TOOL_VALUE_BYTES, "provider tool input")
}

fn validate_tool_result_contract(
    authorized: &BTreeMap<String, AuthorizedTool>,
    result: &ToolResult,
) -> Result<(), ProviderBridgeError> {
    let tool = authorized.get(&result.operation_id).ok_or_else(|| {
        ProviderBridgeError::invalid("tool result operation is no longer authorized")
    })?;
    let validator = jsonschema::validator_for(&tool.response_schema).map_err(|_| {
        ProviderBridgeError::invalid(format!(
            "tool {} has an invalid durable response JSON Schema",
            result.operation_id
        ))
    })?;
    let response = semantic_response_value(result)?;
    if !result.is_error {
        // Paperclip semantic dispatchers return an authoritative envelope;
        // provider contracts describe the operation-specific value inside
        // `result`. Direct values remain valid for compatibility with v1
        // peers that do not wrap their semantic result.
        if let Some(response) = response {
            if !validator.is_valid(response) {
                return Err(ProviderBridgeError::invalid(format!(
                    "tool result for {} failed JSON Schema validation",
                    result.operation_id
                )));
            }
        }
    }
    Ok(())
}

fn validate_authorized_tool_set(tool_set: &AuthorizedToolSet) -> Result<(), ProviderBridgeError> {
    if tool_set.schema != TOOL_SET_SCHEMA || tool_set.schema_version != 1 {
        return Err(ProviderBridgeError::invalid(
            "unsupported authorized tool-set contract",
        ));
    }
    if !is_sha256_digest(&tool_set.catalog_digest) {
        return Err(ProviderBridgeError::invalid(
            "authorized tool set requires a canonical sha256 catalog digest",
        ));
    }
    if tool_set.operations.len() > MAX_AUTHORIZED_TOOLS {
        return Err(ProviderBridgeError::invalid(
            "authorized tool set exceeds the operation limit",
        ));
    }
    bounded_json(tool_set, MAX_TOOL_SET_BYTES, "authorized tool set")?;
    let mut names = BTreeSet::new();
    for tool in &tool_set.operations {
        validate_operation_id(&tool.operation_id)?;
        if tool.version != 1 {
            return Err(ProviderBridgeError::invalid(format!(
                "unsupported tool version for {}",
                tool.operation_id
            )));
        }
        if tool.description.trim().is_empty()
            || tool.description.len() > MAX_DESCRIPTION_BYTES
            || tool.description.contains('\0')
            || !tool.input_schema.is_object()
            || !tool.response_schema.is_object()
        {
            return Err(ProviderBridgeError::invalid(format!(
                "tool {} has an incomplete provider contract",
                tool.operation_id
            )));
        }
        bounded_json(
            &tool.input_schema,
            MAX_SCHEMA_BYTES,
            "tool input JSON Schema",
        )?;
        bounded_json(
            &tool.response_schema,
            MAX_SCHEMA_BYTES,
            "tool response JSON Schema",
        )?;
        jsonschema::validator_for(&tool.input_schema).map_err(|_| {
            ProviderBridgeError::invalid(format!(
                "tool {} has an invalid input JSON Schema",
                tool.operation_id
            ))
        })?;
        jsonschema::validator_for(&tool.response_schema).map_err(|_| {
            ProviderBridgeError::invalid(format!(
                "tool {} has an invalid response JSON Schema",
                tool.operation_id
            ))
        })?;
        if !names.insert(tool.operation_id.clone()) {
            return Err(ProviderBridgeError::invalid(
                "authorized tool names must be unique",
            ));
        }
    }
    let computed_digest = authorized_tool_catalog_digest(&tool_set.operations)?;
    if tool_set.catalog_digest != computed_digest {
        return Err(ProviderBridgeError::invalid(
            "authorized tool catalog digest does not match its operations",
        ));
    }
    Ok(())
}

fn retained_result_entry_bytes(
    call_id: &str,
    result: &CompletedToolCall,
) -> Result<usize, ProviderBridgeError> {
    // A two-item tuple has the same delimiter cost as a one-entry JSON map.
    // Summing tuples therefore equals one entry exactly and conservatively
    // overcounts a multi-entry map by one byte per additional receipt.
    json_size(&(call_id, result), "retained provider tool result")
}

fn retained_result_bytes<'a>(
    results: impl IntoIterator<Item = (&'a String, &'a CompletedToolCall)>,
) -> Result<usize, ProviderBridgeError> {
    results
        .into_iter()
        .try_fold(0usize, |total, (call_id, result)| {
            total
                .checked_add(retained_result_entry_bytes(call_id, result)?)
                .ok_or_else(|| {
                    ProviderBridgeError::invalid("durable provider result size overflow")
                })
        })
}

fn pending_result_reserve_bytes(call: &PendingToolCall) -> Result<usize, ProviderBridgeError> {
    let placeholder = CompletedToolCall {
        call: call.clone(),
        result: ToolResult {
            call_id: call.call_id.clone(),
            operation_id: call.operation_id.clone(),
            result: Value::Null,
            is_error: false,
        },
    };
    retained_result_entry_bytes(&call.call_id, &placeholder)?
        .checked_sub(json_size(&Value::Null, "provider tool result reserve")?)
        .and_then(|bytes| bytes.checked_add(MAX_TOOL_VALUE_BYTES))
        .ok_or_else(|| ProviderBridgeError::invalid("durable provider result size overflow"))
}

fn ensure_settled_result_capacity<'a>(
    retained_bytes: usize,
    pending: impl IntoIterator<Item = &'a PendingToolCall>,
) -> Result<(), ProviderBridgeError> {
    let reserved_bytes = pending
        .into_iter()
        .try_fold(retained_bytes, |total, call| {
            total
                .checked_add(pending_result_reserve_bytes(call)?)
                .ok_or_else(|| {
                    ProviderBridgeError::invalid("durable provider result size overflow")
                })
        })?;
    if reserved_bytes > MAX_SETTLED_RESULT_BYTES {
        return Err(ProviderBridgeError::invalid(
            "durable provider tool result byte limit reached",
        ));
    }
    Ok(())
}

fn deserialize_retained_results<'de, D>(
    deserializer: D,
) -> Result<BTreeMap<String, CompletedToolCall>, D::Error>
where
    D: Deserializer<'de>,
{
    struct RetainedResultsVisitor;

    impl<'de> Visitor<'de> for RetainedResultsVisitor {
        type Value = BTreeMap<String, CompletedToolCall>;

        fn expecting(&self, formatter: &mut Formatter<'_>) -> fmt::Result {
            formatter.write_str("a bounded map of retained provider tool results")
        }

        fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
        where
            A: MapAccess<'de>,
        {
            if map
                .size_hint()
                .is_some_and(|entries| entries > MAX_SETTLED_CALL_IDS)
            {
                return Err(de::Error::custom(
                    "retained provider tool result count exceeds the durable limit",
                ));
            }
            let mut results = BTreeMap::new();
            let mut retained_bytes = 0usize;
            while let Some((call_id, result)) = map.next_entry::<String, CompletedToolCall>()? {
                if results.len() >= MAX_SETTLED_CALL_IDS {
                    return Err(de::Error::custom(
                        "retained provider tool result count exceeds the durable limit",
                    ));
                }
                validate_retained_result(&result).map_err(de::Error::custom)?;
                if call_id != result.call.call_id || call_id != result.result.call_id {
                    return Err(de::Error::custom(
                        "retained provider tool result identity is inconsistent",
                    ));
                }
                retained_bytes = retained_bytes
                    .checked_add(
                        retained_result_entry_bytes(&call_id, &result)
                            .map_err(de::Error::custom)?,
                    )
                    .ok_or_else(|| de::Error::custom("durable provider result size overflow"))?;
                if retained_bytes > MAX_SETTLED_RESULT_BYTES {
                    return Err(de::Error::custom(
                        "retained provider tool results exceed the durable byte limit",
                    ));
                }
                if results.insert(call_id, result).is_some() {
                    return Err(de::Error::custom(
                        "retained provider tool result identities must be unique",
                    ));
                }
            }
            Ok(results)
        }
    }

    deserializer.deserialize_map(RetainedResultsVisitor)
}

pub const UNDELIVERABLE_RESULT_CODE: &str = "semantic_tool_result_undeliverable";
pub const EXPIRED_RESULT_CODE: &str = "semantic_tool_result_expired";

fn rejected_result_digest(result: &ToolResult) -> String {
    semantic_value_digest(&serde_json::json!({
        "operationId": result.operation_id, "isError": result.is_error, "result": result.result,
    }))
}

fn runner_tool_failure(pending: &PendingToolCall, code: &str, message: &str) -> ToolResult {
    ToolResult {
        call_id: pending.call_id.clone(),
        operation_id: pending.operation_id.clone(),
        result: serde_json::json!({
            "error": { "code": code, "retryable": false, "message": message },
        }),
        is_error: true,
    }
}

fn conflicting_tool_result(existing: &ToolResult, incoming: &ToolResult) -> ProviderBridgeError {
    // Correlate both receipts without leaking arguments or result content into
    // a user-visible error or diagnostic stream.
    let digest = |result: &ToolResult| {
        semantic_value_digest(&serde_json::json!({
            "operationId": result.operation_id, "isError": result.is_error, "result": result.result,
        }))
    };
    ProviderBridgeError::invalid(format!(
        "conflicting duplicate tool result: callId={} operationId={} existingDigest={} incomingDigest={}",
        incoming.call_id, incoming.operation_id, digest(existing), digest(incoming),
    ))
}

pub fn authorized_tool_catalog_digest(
    operations: &[AuthorizedTool],
) -> Result<String, ProviderBridgeError> {
    // Catalog identity is independent of projection order. Durable bridge
    // state stores tools in a BTreeMap, so hashing operation-id order here
    // keeps an accepted catalog byte-stable when it is serialized and
    // recovered.
    let mut canonical_operations = operations.iter().collect::<Vec<_>>();
    canonical_operations.sort_by(|left, right| left.operation_id.cmp(&right.operation_id));
    let value = serde_json::to_value(canonical_operations)
        .map_err(|_| ProviderBridgeError::invalid("authorized tool catalog is not serializable"))?;
    let canonical = canonical_json(&value);
    let digest = Sha256::digest(canonical.as_bytes());
    Ok(format!("sha256:{digest:x}"))
}

pub fn semantic_value_digest(value: &Value) -> String {
    let digest = Sha256::digest(canonical_json(value).as_bytes());
    format!("sha256:{digest:x}")
}

fn canonical_json(value: &Value) -> String {
    match value {
        Value::Null => "null".to_owned(),
        Value::Bool(value) => value.to_string(),
        Value::Number(value) => canonical_json_number(value),
        Value::String(value) => {
            serde_json::to_string(value).expect("serializing an in-memory JSON string cannot fail")
        }
        Value::Array(values) => format!(
            "[{}]",
            values
                .iter()
                .map(canonical_json)
                .collect::<Vec<_>>()
                .join(",")
        ),
        Value::Object(object) => {
            let mut entries = object.iter().collect::<Vec<_>>();
            entries.sort_by(|(left, _), (right, _)| left.encode_utf16().cmp(right.encode_utf16()));
            format!(
                "{{{}}}",
                entries
                    .into_iter()
                    .map(|(key, value)| format!(
                        "{}:{}",
                        serde_json::to_string(key)
                            .expect("serializing an in-memory JSON key cannot fail"),
                        canonical_json(value)
                    ))
                    .collect::<Vec<_>>()
                    .join(",")
            )
        }
    }
}

fn canonical_json_number(value: &serde_json::Number) -> String {
    if value.is_i64() || value.is_u64() {
        return value.to_string();
    }
    let Some(float) = value.as_f64() else {
        return value.to_string();
    };
    if float == 0.0 {
        return "0".to_owned();
    }

    // serde_json preserves valid lexical spellings such as `1.0`, whereas
    // JSON.stringify canonicalizes JavaScript numbers. Normalize the shortest
    // serde representation to the ECMAScript decimal/exponent thresholds so
    // the server and runner hash the same schema value.
    let encoded = value.to_string().to_ascii_lowercase();
    let (negative, unsigned) = encoded
        .strip_prefix('-')
        .map_or((false, encoded.as_str()), |rest| (true, rest));
    let (coefficient, explicit_exponent) = unsigned
        .split_once('e')
        .map_or((unsigned, 0_i32), |(coefficient, exponent)| {
            (coefficient, exponent.parse::<i32>().unwrap_or(0))
        });
    let fraction_digits = coefficient
        .split_once('.')
        .map_or(0_i32, |(_, fraction)| fraction.len() as i32);
    let mut digits = coefficient
        .bytes()
        .filter(|byte| *byte != b'.')
        .map(char::from)
        .collect::<String>();
    let mut decimal_position = digits.len() as i32 + explicit_exponent - fraction_digits;

    let leading_zeros = digits.bytes().take_while(|byte| *byte == b'0').count();
    digits.drain(..leading_zeros);
    decimal_position -= leading_zeros as i32;
    while digits.ends_with('0') {
        digits.pop();
    }
    if digits.is_empty() {
        return "0".to_owned();
    }

    let magnitude = float.abs();
    // The lower ECMAScript threshold is inclusive: JSON.stringify(1e-6)
    // produces decimal notation, while values below it use an exponent.
    // Spell both comparisons out so that the wire-digest boundary is explicit.
    let uses_decimal_notation = magnitude >= 1e-6 && magnitude < 1e21;
    let body = if uses_decimal_notation {
        if decimal_position <= 0 {
            format!("0.{}{}", "0".repeat((-decimal_position) as usize), digits)
        } else if decimal_position >= digits.len() as i32 {
            format!(
                "{}{}",
                digits,
                "0".repeat((decimal_position - digits.len() as i32) as usize)
            )
        } else {
            let split = decimal_position as usize;
            format!("{}.{}", &digits[..split], &digits[split..])
        }
    } else {
        let exponent = decimal_position - 1;
        let coefficient = if digits.len() == 1 {
            digits
        } else {
            format!("{}.{}", &digits[..1], &digits[1..])
        };
        format!(
            "{coefficient}e{}{exponent}",
            if exponent >= 0 { "+" } else { "" }
        )
    };
    if negative {
        format!("-{body}")
    } else {
        body
    }
}

fn semantic_response_value(result: &ToolResult) -> Result<Option<&Value>, ProviderBridgeError> {
    let Some(envelope) = result.result.as_object() else {
        return Ok(Some(&result.result));
    };
    let Some(ok) = envelope.get("ok").and_then(Value::as_bool) else {
        return Ok(Some(&result.result));
    };
    if !envelope.contains_key("operationId") && !envelope.contains_key("callId") {
        return Ok(Some(&result.result));
    }
    if envelope.get("operationId").and_then(Value::as_str) != Some(&result.operation_id)
        || envelope.get("callId").and_then(Value::as_str) != Some(&result.call_id)
    {
        return Err(ProviderBridgeError::invalid(
            "semantic result envelope does not match its provider call",
        ));
    }
    if ok {
        envelope
            .get("result")
            .or_else(|| envelope.get("value"))
            .map(Some)
            .ok_or_else(|| ProviderBridgeError::invalid("successful semantic result omitted value"))
    } else if envelope.get("denial").is_some() || envelope.get("error").is_some() {
        Ok(None)
    } else {
        Err(ProviderBridgeError::invalid(
            "failed semantic result omitted denial or error",
        ))
    }
}

fn validate_operation_id(value: &str) -> Result<(), ProviderBridgeError> {
    validate_stable_id(value, "tool operation id")
}

fn validate_stable_id(value: &str, label: &str) -> Result<(), ProviderBridgeError> {
    let mut chars = value.chars();
    let first = chars
        .next()
        .is_some_and(|character| character.is_ascii_alphanumeric());
    let rest = chars.all(|character| {
        character.is_ascii_alphanumeric() || matches!(character, '_' | '-' | '.' | ':')
    });
    if first && rest && value.len() <= 160 {
        Ok(())
    } else {
        Err(ProviderBridgeError::invalid(format!("{label} is invalid")))
    }
}

fn is_sha256_digest(value: &str) -> bool {
    let Some(hex) = value.strip_prefix("sha256:") else {
        return false;
    };
    hex.len() == 64
        && hex
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn bounded_json(
    value: &impl Serialize,
    max_bytes: usize,
    label: &str,
) -> Result<(), ProviderBridgeError> {
    let bytes = json_size(value, label)?;
    if bytes > max_bytes {
        return Err(ProviderBridgeError::invalid(format!(
            "{label} exceeds the {max_bytes} byte limit"
        )));
    }
    Ok(())
}

fn json_size(value: &impl Serialize, label: &str) -> Result<usize, ProviderBridgeError> {
    serde_json::to_vec(value)
        .map(|bytes| bytes.len())
        .map_err(|_| ProviderBridgeError::invalid(format!("{label} is not serializable")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn completion_bridge() -> ProviderToolBridge {
        let operation = AuthorizedTool {
            operation_id: "paperclip_finish".to_owned(),
            version: 1,
            description: "Report the completed turn.".to_owned(),
            input_schema: json!({
                "type": "object",
                "required": ["summary"],
                "properties": {"summary": {"type": "string"}},
            }),
            response_schema: json!({"type": "object"}),
        };
        let mut bridge = ProviderToolBridge::default();
        bridge
            .prepare(AuthorizedToolSet {
                schema: TOOL_SET_SCHEMA.to_owned(),
                schema_version: 1,
                catalog_digest: authorized_tool_catalog_digest(std::slice::from_ref(&operation))
                    .unwrap(),
                operations: vec![operation],
            })
            .unwrap();
        bridge
    }

    fn get_task_bridge() -> ProviderToolBridge {
        let operation = AuthorizedTool {
            operation_id: "get_task".to_owned(),
            version: 1,
            description: "Read a task.".to_owned(),
            input_schema: json!({"type": "object"}),
            response_schema: json!({"type": "object"}),
        };
        let mut bridge = ProviderToolBridge::default();
        bridge
            .prepare(AuthorizedToolSet {
                schema: TOOL_SET_SCHEMA.to_owned(),
                schema_version: 1,
                catalog_digest: authorized_tool_catalog_digest(std::slice::from_ref(&operation))
                    .unwrap(),
                operations: vec![operation],
            })
            .unwrap();
        bridge
    }

    fn settle_get_task(bridge: &mut ProviderToolBridge, call_id: &str, result_bytes: usize) {
        bridge
            .begin_call(call_id.to_owned(), "get_task".to_owned(), json!({}))
            .unwrap();
        bridge
            .apply_result(ToolResult {
                call_id: call_id.to_owned(),
                operation_id: "get_task".to_owned(),
                result: json!({"body": "x".repeat(result_bytes)}),
                is_error: false,
            })
            .unwrap();
    }

    #[test]
    fn parallel_calls_over_the_result_reserve_reject_only_the_overflow_call() {
        let mut bridge = get_task_bridge();
        settle_get_task(&mut bridge, "settled", 600 * 1024);
        for index in 0..9 {
            bridge
                .begin_call(
                    format!("parallel-{index}"),
                    "get_task".to_owned(),
                    json!({}),
                )
                .expect("calls within the result reserve are admitted");
        }
        let error = bridge
            .begin_call("parallel-9".to_owned(), "get_task".to_owned(), json!({}))
            .expect_err("the call that overflows the reserve is rejected");
        assert!(!error.is_active_turn_receipt_limit());
        assert!(error.is_retryable());
        assert_eq!(
            error.safe_provider_message(),
            Some(TOOL_CALLS_IN_FLIGHT_HINT)
        );
        assert!(!bridge.durable_run_receipt_limit_reached());
        assert!(!bridge.has_call_receipt("parallel-9"));
        assert_eq!(bridge.pending_calls().count(), 9);

        bridge
            .apply_result(ToolResult {
                call_id: "parallel-0".to_owned(),
                operation_id: "get_task".to_owned(),
                result: json!({"ok": true}),
                is_error: false,
            })
            .unwrap();
        bridge
            .begin_call("parallel-9".to_owned(), "get_task".to_owned(), json!({}))
            .expect("the rejected call is admitted once a pending result settles");
        assert!(!bridge.durable_run_receipt_limit_reached());
    }

    #[test]
    fn held_result_bytes_over_the_limit_still_stop_the_turn() {
        let mut bridge = get_task_bridge();
        let mut settled = 0;
        let error = loop {
            match bridge.begin_call(format!("held-{settled}"), "get_task".to_owned(), json!({})) {
                Ok(_) => {
                    bridge
                        .apply_result(ToolResult {
                            call_id: format!("held-{settled}"),
                            operation_id: "get_task".to_owned(),
                            result: json!({"body": "x".repeat(760 * 1024)}),
                            is_error: false,
                        })
                        .unwrap();
                    settled += 1;
                }
                Err(error) => break error,
            }
        };
        assert!(settled >= 9);
        assert_eq!(bridge.pending_calls().count(), 0);
        assert!(error.is_active_turn_receipt_limit());
        assert!(!error.is_retryable());
        assert!(bridge.durable_run_receipt_limit_reached());
    }

    #[test]
    fn completion_summary_enforces_the_canonical_unicode_character_limit() {
        let mut within_limit = completion_bridge();
        within_limit
            .begin_call(
                "call-within-limit".to_owned(),
                "paperclip_finish".to_owned(),
                json!({"summary": "🛰".repeat(MAX_COMPLETION_SUMMARY_CHARS)}),
            )
            .unwrap();

        let mut over_limit = completion_bridge();
        let error = over_limit
            .begin_call(
                "call-over-limit".to_owned(),
                "paperclip_finish".to_owned(),
                json!({"summary": "🛰".repeat(MAX_COMPLETION_SUMMARY_CHARS + 1)}),
            )
            .expect_err("an over-limit completion summary must fail before durable emission");
        assert_eq!(
            error.safe_provider_message(),
            Some(COMPLETION_INPUT_SCHEMA_HINT)
        );
        assert!(!over_limit.has_call_receipt("call-over-limit"));
    }

    #[test]
    fn completion_validation_identifies_schema_location_without_echoing_input() {
        let mut bridge = completion_bridge();
        let error = bridge
            .begin_call(
                "bad-summary".to_owned(),
                "paperclip_finish".to_owned(),
                json!({"summary": {"PRIVATE_FIELD": "PRIVATE_VALUE"}}),
            )
            .unwrap_err();
        let message = error.safe_provider_message().unwrap();
        assert!(message.contains("/properties/summary/type"), "{message}");
        assert!(!message.contains("PRIVATE_FIELD"));
        assert!(!message.contains("PRIVATE_VALUE"));
        assert!(!bridge.has_call_receipt("bad-summary"));
        bridge
            .begin_call(
                "corrected-summary".to_owned(),
                "paperclip_finish".to_owned(),
                json!({"summary": "Saved the requested output."}),
            )
            .unwrap();
    }

    #[test]
    fn completion_validation_names_missing_fields_and_bounds_feedback() {
        let mut bridge = completion_bridge();
        let error = bridge
            .begin_call(
                "missing-summary".to_owned(),
                "paperclip_finish".to_owned(),
                json!({}),
            )
            .unwrap_err();
        assert!(error
            .safe_provider_message()
            .unwrap()
            .contains("/required (missing \"summary\")"));

        let schema = json!({"type": "object", "properties": {
            "a": {"type": "string"}, "b": {"type": "string"},
            "c": {"type": "string"}, "d": {"type": "string"},
        }});
        let validator = jsonschema::validator_for(&schema).unwrap();
        let error = ProviderBridgeError::input_schema_validation("paperclip_finish", &json!({}))
            .with_schema_locations(&validator, &json!({"a": 1, "b": 2, "c": 3, "d": 4}));
        assert_eq!(
            error
                .safe_provider_message()
                .unwrap()
                .matches("/properties/")
                .count(),
            3
        );
        let other = ProviderBridgeError::input_schema_validation("some_other_tool", &json!({}))
            .with_schema_locations(&validator, &json!({"a": 1}));
        let message = other.safe_provider_message().unwrap();
        assert!(message.starts_with(TOOL_INPUT_SCHEMA_HINT));
        assert!(message.contains("/properties/a/type"));
    }

    #[test]
    fn monitor_validation_reports_nested_schema_paths_without_submitted_values() {
        let schema = json!({
            "type": "object", "required": ["idempotencyKey", "monitor"],
            "additionalProperties": false,
            "properties": {
                "idempotencyKey": {"type": "string"},
                "monitor": {
                    "type": ["object", "null"], "required": ["nextCheckAt", "notes"],
                    "properties": {"nextCheckAt": {"type": "string"}, "notes": {"type": "string", "maxLength": 500}},
                    "additionalProperties": false
                }
            }
        });
        let validator = jsonschema::validator_for(&schema).unwrap();
        for input in [
            json!({"idempotencyKey": "check-ci", "nextCheckAt": "PRIVATE_TIMESTAMP", "notes": "PRIVATE_VALUE"}),
            json!({"idempotencyKey": "check-ci", "monitor": {"nextCheckAt": "PRIVATE_TIMESTAMP", "notes": "PRIVATE_VALUE".repeat(100), "PRIVATE_FIELD": "PRIVATE_VALUE"}}),
        ] {
            let error =
                ProviderBridgeError::input_schema_validation("set_task_monitor", &json!({}))
                    .with_schema_locations(&validator, &input);
            let message = error.safe_provider_message().unwrap();
            assert!(message.contains("Put all scheduling fields inside monitor"));
            assert!(message.contains("/required") || message.contains("/properties/monitor/"));
            for private in ["PRIVATE_TIMESTAMP", "PRIVATE_FIELD", "PRIVATE_VALUE"] {
                assert!(!message.contains(private));
            }
            assert!(message.len() <= 512);
            assert!(!message.chars().any(char::is_control));
        }
    }

    #[test]
    fn monitor_notes_length_error_reports_the_authorized_numeric_limit() {
        let contract = std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../../generated/capability/semantic-tool-contracts.json"),
        )
        .unwrap();
        let tools: Value = serde_json::from_str(&contract).unwrap();
        let tool = tools
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "set_task_monitor")
            .unwrap();
        let schema = &tool["inputSchema"];
        let limit = schema["properties"]["monitor"]["properties"]["notes"]["maxLength"]
            .as_u64()
            .unwrap() as usize;
        let validator = jsonschema::validator_for(schema).unwrap();
        let valid = json!({"idempotencyKey": "check-ci", "monitor": {
            "nextCheckAt": "2030-01-01T12:00:00Z", "notes": "x".repeat(limit)
        }});
        assert!(validator.is_valid(&valid));
        let mut invalid = valid.clone();
        invalid["monitor"]["notes"] = json!("x".repeat(limit + 1));
        assert!(!validator.is_valid(&invalid));
        let operation = AuthorizedTool {
            operation_id: "set_task_monitor".to_owned(),
            version: 1,
            description: tool["description"].as_str().unwrap().to_owned(),
            input_schema: schema.clone(),
            response_schema: json!({"type": "object"}),
        };
        let mut bridge = ProviderToolBridge::default();
        bridge
            .prepare(AuthorizedToolSet {
                schema: TOOL_SET_SCHEMA.to_owned(),
                schema_version: 1,
                catalog_digest: authorized_tool_catalog_digest(std::slice::from_ref(&operation))
                    .unwrap(),
                operations: vec![operation],
            })
            .unwrap();
        bridge
            .begin_call("maximum".to_owned(), "set_task_monitor".to_owned(), valid)
            .unwrap();
        let error = bridge
            .begin_call(
                "oversized".to_owned(),
                "set_task_monitor".to_owned(),
                invalid,
            )
            .unwrap_err();
        assert!(!bridge.has_call_receipt("oversized"));
        let message = error.safe_provider_message().unwrap();
        assert!(
            message.contains("/properties/monitor/properties/notes/maxLength"),
            "{message}"
        );
        assert!(
            message.contains(&format!("maximum {limit} characters")),
            "{message}"
        );
        assert!(!message.contains(&"x".repeat(20)));
        assert!(message.len() <= 512);
    }

    #[test]
    fn canonical_number_uses_decimal_notation_at_javascript_lower_boundary() {
        for encoded in ["1e-6", "0.000001"] {
            let value: Value = serde_json::from_str(encoded).unwrap();
            assert_eq!(canonical_json(&value), "0.000001");
        }

        for encoded in ["-1e-6", "-0.000001"] {
            let value: Value = serde_json::from_str(encoded).unwrap();
            assert_eq!(canonical_json(&value), "-0.000001");
        }

        let below_boundary: Value = serde_json::from_str("9.99999e-7").unwrap();
        assert_eq!(canonical_json(&below_boundary), "9.99999e-7");
    }

    #[test]
    fn worst_case_result_identity_overhead_fits_the_admission_reserve() {
        let call_id = "x".repeat(160);
        let call = PendingToolCall {
            call_id: call_id.clone(),
            operation_id: "x".repeat(160),
            input: Value::String("x".repeat(MAX_TOOL_VALUE_BYTES - 2)),
        };
        let completed = CompletedToolCall {
            call: call.clone(),
            result: ToolResult {
                call_id: call_id.clone(),
                operation_id: call.operation_id.clone(),
                result: Value::String("x".repeat(MAX_TOOL_VALUE_BYTES - 2)),
                is_error: false,
            },
        };

        assert_eq!(
            json_size(&completed.result.result, "test result").unwrap(),
            MAX_TOOL_VALUE_BYTES
        );
        assert!(
            retained_result_entry_bytes(&call_id, &completed).unwrap()
                <= pending_result_reserve_bytes(&call).unwrap()
        );
    }

    #[test]
    fn cross_bridge_receipt_lookup_reserves_pending_call_ids() {
        let operation = AuthorizedTool {
            operation_id: "get_task_context".to_owned(),
            version: 1,
            description: "Read the active task context.".to_owned(),
            input_schema: json!({"type": "object"}),
            response_schema: json!({"type": "object"}),
        };
        let mut bridge = ProviderToolBridge::default();
        bridge
            .prepare(AuthorizedToolSet {
                schema: TOOL_SET_SCHEMA.to_owned(),
                schema_version: 1,
                catalog_digest: authorized_tool_catalog_digest(std::slice::from_ref(&operation))
                    .unwrap(),
                operations: vec![operation],
            })
            .unwrap();

        assert!(!bridge.has_call_receipt("shared-call"));
        bridge
            .begin_call(
                "shared-call".to_owned(),
                "get_task_context".to_owned(),
                json!({}),
            )
            .unwrap();
        assert!(bridge.has_call_receipt("shared-call"));
    }

    #[test]
    fn exact_completed_results_are_bounded_without_changing_replay() {
        let operation = AuthorizedTool {
            operation_id: "get_task_context".to_owned(),
            version: 1,
            description: "Read the active task context.".to_owned(),
            input_schema: json!({"type": "object"}),
            response_schema: json!({"type": "object"}),
        };
        let mut bridge = ProviderToolBridge::default();
        bridge
            .prepare(AuthorizedToolSet {
                schema: TOOL_SET_SCHEMA.to_owned(),
                schema_version: 1,
                catalog_digest: authorized_tool_catalog_digest(std::slice::from_ref(&operation))
                    .unwrap(),
                operations: vec![operation.clone()],
            })
            .unwrap();
        bridge
            .begin_call(
                "call-0".to_owned(),
                "get_task_context".to_owned(),
                json!({}),
            )
            .expect("begin the first exact call");
        bridge
            .apply_result(ToolResult {
                call_id: "call-0".to_owned(),
                operation_id: "get_task_context".to_owned(),
                result: json!({"ok": true}),
                is_error: false,
            })
            .expect("complete the first exact call");
        assert_eq!(
            bridge
                .replay_result("call-0", "get_task_context", &json!({}))
                .unwrap()
                .unwrap()
                .result,
            json!({"ok": true})
        );
        for index in 1..MAX_DURABLE_CALL_RECEIPTS {
            let call_id = format!("call-{index}");
            bridge.completed.insert(
                call_id.clone(),
                CompletedToolCall {
                    call: PendingToolCall {
                        call_id: call_id.clone(),
                        operation_id: "get_task_context".to_owned(),
                        input: json!({}),
                    },
                    result: ToolResult {
                        call_id,
                        operation_id: "get_task_context".to_owned(),
                        result: json!({"ok": true}),
                        is_error: false,
                    },
                },
            );
        }
        let error = bridge
            .begin_call(
                "call-new".to_owned(),
                "get_task_context".to_owned(),
                json!({}),
            )
            .expect_err("the exact receipt limit must stop active-turn growth");
        assert!(error.is_active_turn_receipt_limit());

        assert_eq!(
            bridge
                .replay_result("call-0", "get_task_context", &json!({}))
                .unwrap()
                .unwrap()
                .result,
            json!({"ok": true})
        );
        assert!(bridge
            .apply_result(ToolResult {
                call_id: "call-0".to_owned(),
                operation_id: "get_task_context".to_owned(),
                result: json!({"ok": false}),
                is_error: false,
            })
            .is_err());
        bridge.validate_retained_value_bytes().unwrap();
        assert!(serde_json::to_vec_pretty(&bridge).unwrap().len() < 4 * 1024 * 1024);
        let recovered: ProviderToolBridge =
            serde_json::from_str(&serde_json::to_string(&bridge).unwrap()).unwrap();
        recovered.validate_recovered().unwrap();
        assert_eq!(
            recovered
                .replay_result("call-0", "get_task_context", &json!({}))
                .unwrap()
                .unwrap()
                .result,
            json!({"ok": true})
        );

        bridge.settle_turn("provider_turn_terminated").unwrap();
        assert!(bridge
            .begin_call(
                "call-0".to_owned(),
                "get_task_context".to_owned(),
                json!({}),
            )
            .is_err());
        bridge.prepare_turn().unwrap();
        assert!(bridge
            .replay_result("call-0", "get_task_context", &json!({}))
            .unwrap()
            .is_none());
        assert!(bridge
            .begin_call(
                "call-0".to_owned(),
                "get_task_context".to_owned(),
                json!({}),
            )
            .is_err());
        bridge
            .begin_call(
                "next-turn-call".to_owned(),
                "get_task_context".to_owned(),
                json!({}),
            )
            .expect("a new identity remains admissible after bulky results are released");

        let recovered: ProviderToolBridge =
            serde_json::from_str(&serde_json::to_string(&bridge).unwrap()).unwrap();
        recovered.validate_recovered().unwrap();
        assert!(recovered.has_completed_call("call-0"));
    }

    #[test]
    fn admission_reserves_exact_identity_capacity_for_settlement() {
        let operation = AuthorizedTool {
            operation_id: "get_task_context".to_owned(),
            version: 1,
            description: "Read the active task context.".to_owned(),
            input_schema: json!({"type": "object"}),
            response_schema: json!({"type": "object"}),
        };
        let mut bridge = ProviderToolBridge::default();
        bridge
            .prepare(AuthorizedToolSet {
                schema: TOOL_SET_SCHEMA.to_owned(),
                schema_version: 1,
                catalog_digest: authorized_tool_catalog_digest(std::slice::from_ref(&operation))
                    .unwrap(),
                operations: vec![operation.clone()],
            })
            .unwrap();
        for index in 0..MAX_SETTLED_CALL_IDS - 1 {
            let call_id = format!("settled-call-{index}");
            bridge.settled_call_ids.order.push_back(call_id.clone());
            bridge.settled_call_ids.members.insert(call_id);
        }

        bridge
            .begin_call(
                "final-call".to_owned(),
                "get_task_context".to_owned(),
                json!({}),
            )
            .expect("the final exact identity slot remains usable");
        let mut pending_at_capacity = bridge.clone();
        let error = pending_at_capacity
            .begin_call(
                "rejected-while-pending".to_owned(),
                "get_task_context".to_owned(),
                json!({}),
            )
            .expect_err("a pending call must reserve its eventual settled identity");
        assert!(error.is_active_turn_receipt_limit());
        assert!(pending_at_capacity.durable_run_receipt_limit_reached);
        assert_eq!(pending_at_capacity.pending.len(), 1);
        assert!(pending_at_capacity.pending.contains_key("final-call"));
        assert!(!pending_at_capacity
            .pending
            .contains_key("rejected-while-pending"));
        pending_at_capacity
            .begin_call(
                "final-call".to_owned(),
                "get_task_context".to_owned(),
                json!({}),
            )
            .expect("an idempotent retry remains valid at capacity");
        let cancelled = pending_at_capacity
            .settle_turn("semantic_tool_turn_receipt_limit")
            .unwrap();
        assert!(cancelled.is_empty());
        assert_eq!(pending_at_capacity.pending_calls().count(), 1);
        assert_eq!(
            pending_at_capacity.settled_call_ids.len(),
            MAX_SETTLED_CALL_IDS - 1
        );
        assert!(pending_at_capacity.prepare_turn().is_err());

        bridge
            .apply_result(ToolResult {
                call_id: "final-call".to_owned(),
                operation_id: "get_task_context".to_owned(),
                result: json!({"ok": true}),
                is_error: false,
            })
            .expect("complete the call admitted into the final identity slot");

        let mut overcommitted = bridge.clone();
        overcommitted.pending.insert(
            "unsettleable-call".to_owned(),
            PendingToolCall {
                call_id: "unsettleable-call".to_owned(),
                operation_id: "get_task_context".to_owned(),
                input: json!({}),
            },
        );
        assert_eq!(
            overcommitted.validate_recovered().unwrap_err().to_string(),
            "recovered provider tool bridge cannot settle its active call identities"
        );
        let overcommitted_snapshot = overcommitted.clone();
        let error = overcommitted
            .settle_turn("semantic_tool_turn_receipt_limit")
            .expect_err("defensive settlement must reject an overcommitted recovered state");
        assert!(error.is_active_turn_receipt_limit());
        assert_eq!(overcommitted, overcommitted_snapshot);

        let error = bridge
            .begin_call(
                "rejected-call".to_owned(),
                "get_task_context".to_owned(),
                json!({}),
            )
            .expect_err("admission must reserve space for every active identity");
        assert!(error.is_active_turn_receipt_limit());
        assert!(bridge.durable_run_receipt_limit_reached);
        assert!(!bridge.pending.contains_key("rejected-call"));
        assert!(bridge.completed.contains_key("final-call"));

        assert!(bridge
            .settle_turn("semantic_tool_turn_receipt_limit")
            .unwrap()
            .is_empty());
        assert!(bridge.pending.is_empty());
        assert!(bridge.completed.is_empty());
        assert_eq!(bridge.settled_call_ids.len(), MAX_SETTLED_CALL_IDS);
        assert!(bridge.settled_results.contains_key("final-call"));

        bridge.prepare_turn().unwrap();
        assert_eq!(bridge.settled_call_ids.len(), MAX_SETTLED_CALL_IDS);
        assert!(bridge.settled_results.is_empty());
        assert!(bridge.durable_run_receipt_limit_reached);
        let error = bridge
            .begin_call(
                "next-turn-call".to_owned(),
                "get_task_context".to_owned(),
                json!({}),
            )
            .expect_err("a turn boundary must not reopen a saturated durable run");
        assert!(error.is_active_turn_receipt_limit());

        let encoded = serde_json::to_string(&bridge).unwrap();
        let mut recovered: ProviderToolBridge = serde_json::from_str(&encoded).unwrap();
        recovered.attach_existing_run().unwrap();
        assert_eq!(recovered.settled_call_ids.len(), MAX_SETTLED_CALL_IDS);
        assert!(recovered.durable_run_receipt_limit_reached);
        let error = recovered
            .begin_call(
                "recovered-call".to_owned(),
                "get_task_context".to_owned(),
                json!({}),
            )
            .expect_err("recovery must preserve saturated replay authority");
        assert!(error.is_active_turn_receipt_limit());

        recovered
            .attach_run(AuthorizedToolSet {
                schema: TOOL_SET_SCHEMA.to_owned(),
                schema_version: 1,
                catalog_digest: authorized_tool_catalog_digest(std::slice::from_ref(&operation))
                    .unwrap(),
                operations: vec![operation.clone()],
            })
            .unwrap();
        assert!(recovered.settled_call_ids.is_empty());
        assert!(!recovered.durable_run_receipt_limit_reached);
        recovered
            .begin_call(
                "settled-call-0".to_owned(),
                "get_task_context".to_owned(),
                json!({}),
            )
            .expect("a new durable run receives fresh replay authority");
    }

    #[test]
    fn legacy_replay_filter_quarantines_the_durable_run() {
        let operation = AuthorizedTool {
            operation_id: "get_task_context".to_owned(),
            version: 1,
            description: "Read the active task context.".to_owned(),
            input_schema: json!({"type": "object"}),
            response_schema: json!({"type": "object"}),
        };
        let mut bridge = ProviderToolBridge::default();
        bridge
            .prepare(AuthorizedToolSet {
                schema: TOOL_SET_SCHEMA.to_owned(),
                schema_version: 1,
                catalog_digest: authorized_tool_catalog_digest(std::slice::from_ref(&operation))
                    .unwrap(),
                operations: vec![operation.clone()],
            })
            .unwrap();
        bridge.settled_call_filter.words = vec![0; REPLAY_FILTER_WORDS];
        bridge.settled_call_filter.words[0] = 1;

        let error = bridge
            .begin_call(
                "legacy-evicted-or-fresh".to_owned(),
                "get_task_context".to_owned(),
                json!({}),
            )
            .expect_err("a legacy probabilistic epoch cannot dispatch more work");
        assert!(error.is_active_turn_receipt_limit());
        assert!(bridge.pending.is_empty());
        assert!(bridge.durable_run_receipt_limit_reached);

        bridge.prepare_turn().unwrap();
        assert!(!bridge.settled_call_filter.is_empty());
        assert!(bridge.durable_run_receipt_limit_reached);
        let error = bridge
            .begin_call(
                "legacy-evicted-or-fresh".to_owned(),
                "get_task_context".to_owned(),
                json!({}),
            )
            .expect_err("a turn boundary cannot make legacy ambiguity safe");
        assert!(error.is_active_turn_receipt_limit());

        let encoded = serde_json::to_string(&bridge).unwrap();
        let mut recovered: ProviderToolBridge = serde_json::from_str(&encoded).unwrap();
        recovered.attach_existing_run().unwrap();
        assert!(!recovered.settled_call_filter.is_empty());
        assert!(recovered.durable_run_receipt_limit_reached);

        recovered
            .attach_run(AuthorizedToolSet {
                schema: TOOL_SET_SCHEMA.to_owned(),
                schema_version: 1,
                catalog_digest: authorized_tool_catalog_digest(std::slice::from_ref(&operation))
                    .unwrap(),
                operations: vec![operation],
            })
            .unwrap();
        assert!(recovered.settled_call_filter.is_empty());
        assert!(!recovered.durable_run_receipt_limit_reached);
        recovered
            .begin_call(
                "legacy-evicted-or-fresh".to_owned(),
                "get_task_context".to_owned(),
                json!({}),
            )
            .expect("a new durable run starts a fresh exact receipt ledger");
    }

    #[test]
    fn legacy_full_exact_receipt_epoch_is_quarantined_before_dispatch() {
        let operation = AuthorizedTool {
            operation_id: "get_task_context".to_owned(),
            version: 1,
            description: "Read the active task context.".to_owned(),
            input_schema: json!({"type": "object"}),
            response_schema: json!({"type": "object"}),
        };
        let mut bridge = ProviderToolBridge::default();
        bridge
            .prepare(AuthorizedToolSet {
                schema: TOOL_SET_SCHEMA.to_owned(),
                schema_version: 1,
                catalog_digest: authorized_tool_catalog_digest(std::slice::from_ref(&operation))
                    .unwrap(),
                operations: vec![operation.clone()],
            })
            .unwrap();
        for index in 0..MAX_SETTLED_CALL_IDS {
            let call_id = format!("legacy-call-{index}");
            bridge.settled_call_ids.order.push_back(call_id.clone());
            bridge.settled_call_ids.members.insert(call_id);
        }

        let error = bridge
            .begin_call(
                "fresh-call".to_owned(),
                "get_task_context".to_owned(),
                json!({}),
            )
            .expect_err("a full legacy exact epoch cannot dispatch more work");
        assert!(error.is_active_turn_receipt_limit());
        assert!(bridge.pending.is_empty());

        bridge.prepare_turn().unwrap();
        let error = bridge
            .begin_call(
                "fresh-call".to_owned(),
                "get_task_context".to_owned(),
                json!({}),
            )
            .expect_err("a turn boundary must preserve the full durable ledger");
        assert!(error.is_active_turn_receipt_limit());

        bridge
            .attach_run(AuthorizedToolSet {
                schema: TOOL_SET_SCHEMA.to_owned(),
                schema_version: 1,
                catalog_digest: authorized_tool_catalog_digest(std::slice::from_ref(&operation))
                    .unwrap(),
                operations: vec![operation],
            })
            .unwrap();
        bridge
            .begin_call(
                "fresh-call".to_owned(),
                "get_task_context".to_owned(),
                json!({}),
            )
            .expect("a new durable run resets the full legacy ledger");
    }

    fn parallel_read_bridge() -> ProviderToolBridge {
        let operations = ["list_documents", "list_agents"]
            .map(|operation_id| AuthorizedTool {
                operation_id: operation_id.to_owned(),
                version: 1,
                description: "Read company records.".to_owned(),
                input_schema: json!({"type": "object"}),
                response_schema: json!({"type": "object", "additionalProperties": true}),
            })
            .to_vec();
        let mut bridge = ProviderToolBridge::default();
        bridge
            .prepare(AuthorizedToolSet {
                schema: TOOL_SET_SCHEMA.to_owned(),
                schema_version: 1,
                catalog_digest: authorized_tool_catalog_digest(&operations).unwrap(),
                operations,
            })
            .unwrap();
        for (call_id, operation_id) in [("4", "list_documents"), ("5", "list_agents")] {
            bridge
                .begin_call(call_id.to_owned(), operation_id.to_owned(), json!({}))
                .unwrap();
        }
        bridge
    }

    #[test]
    fn a_rejected_result_in_a_parallel_pair_still_settles_its_own_call() {
        // When a parallel read result names its REST route as `operationId`,
        // the bridge reads it as a mismatched semantic envelope and settles that call.
        let mut bridge = parallel_read_bridge();
        bridge
            .apply_result(ToolResult {
                call_id: "4".to_owned(),
                operation_id: "list_documents".to_owned(),
                result: json!({"documents": []}),
                is_error: false,
            })
            .unwrap();
        let rejected = ToolResult {
            call_id: "5".to_owned(),
            operation_id: "list_agents".to_owned(),
            result: json!({"ok": true, "status": 200,
                "operationId": "GET /api/companies/{companyId}/agents", "data": []}),
            is_error: false,
        };
        let error = bridge.apply_result(rejected.clone()).unwrap_err();
        assert!(error.to_string().contains("envelope does not match"));
        assert_eq!(bridge.pending_calls().count(), 1);

        let settlement = bridge
            .settle_undeliverable_result(&rejected)
            .unwrap()
            .expect("the pending call settles");
        assert!(settlement.is_error);
        assert_eq!(settlement.operation_id, "list_agents");
        assert_eq!(
            settlement.result["error"]["code"],
            UNDELIVERABLE_RESULT_CODE
        );
        assert_eq!(bridge.pending_calls().count(), 0);
        // Its sibling keeps its own result, and a settled call is not settled twice.
        assert_eq!(
            bridge
                .replay_result("4", "list_documents", &json!({}))
                .unwrap()
                .unwrap()
                .result,
            json!({"documents": []})
        );
        assert!(bridge
            .settle_undeliverable_result(&rejected)
            .unwrap()
            .is_none());
        assert!(bridge.is_settled_undeliverable_replay(&rejected));
        let mut different = rejected.clone();
        different.result["data"] = json!(["other"]);
        assert!(!bridge.is_settled_undeliverable_replay(&different));
        bridge.settle_turn("provider_turn_terminated").unwrap();
        assert!(bridge.is_settled_undeliverable_replay(&rejected));
        bridge.prepare_turn().expect("the next turn starts");
    }

    #[test]
    fn only_a_closed_turn_expires_its_pending_calls() {
        let mut bridge = parallel_read_bridge();
        assert!(bridge.expire_closed_turn_calls().unwrap().is_empty());
        assert_eq!(bridge.pending_calls().count(), 2);

        bridge.settle_turn("provider_turn_terminated").unwrap();
        let expired = bridge.expire_closed_turn_calls().unwrap();
        assert_eq!(
            expired
                .iter()
                .map(|call| call.call_id.as_str())
                .collect::<Vec<_>>(),
            ["4", "5"]
        );
        assert!(expired
            .iter()
            .all(|call| call.is_error && call.result["error"]["code"] == EXPIRED_RESULT_CODE));
        assert_eq!(bridge.pending_calls().count(), 0);
        let operations = bridge.authorized_tools().cloned().collect::<Vec<_>>();
        bridge
            .attach_run(AuthorizedToolSet {
                schema: TOOL_SET_SCHEMA.to_owned(),
                schema_version: 1,
                catalog_digest: authorized_tool_catalog_digest(&operations).unwrap(),
                operations,
            })
            .expect("the next run attaches");
    }

    #[test]
    fn active_receipts_that_block_the_next_turn_are_named() {
        let mut bridge = completion_bridge();
        bridge
            .begin_call(
                "stuck-call".to_owned(),
                "paperclip_finish".to_owned(),
                json!({"summary": "private summary text"}),
            )
            .unwrap();

        let message = bridge
            .prepare_turn()
            .expect_err("a pending call blocks the next turn")
            .to_string();
        assert!(message.contains("tool calls are active"));
        assert!(message.contains("pending: 1 [paperclip_finish:stuck-call]"));
        assert!(message.contains("completed: 0"));
        assert!(!message.contains("private summary text"));

        bridge
            .apply_result(ToolResult {
                call_id: "stuck-call".to_owned(),
                operation_id: "paperclip_finish".to_owned(),
                result: json!({"ok": true}),
                is_error: false,
            })
            .unwrap();
        let message = bridge
            .prepare_turn()
            .expect_err("an unsettled completed call blocks the next turn")
            .to_string();
        assert!(message.contains("pending: 0;"));
        assert!(message.contains("completed: 1 [paperclip_finish:stuck-call]"));

        bridge.settle_turn("provider_turn_terminated").unwrap();
        bridge
            .prepare_turn()
            .expect("settled receipts no longer block the turn");
    }

    #[test]
    fn provider_restart_rotates_only_an_idle_replay_epoch() {
        let operation = AuthorizedTool {
            operation_id: "get_task_context".to_owned(),
            version: 1,
            description: "Read the active task context.".to_owned(),
            input_schema: json!({"type": "object"}),
            response_schema: json!({"type": "object"}),
        };
        let mut bridge = ProviderToolBridge::default();
        bridge
            .prepare(AuthorizedToolSet {
                schema: TOOL_SET_SCHEMA.to_owned(),
                schema_version: 1,
                catalog_digest: authorized_tool_catalog_digest(std::slice::from_ref(&operation))
                    .unwrap(),
                operations: vec![operation],
            })
            .unwrap();
        bridge
            .begin_call(
                "old-epoch-call".to_owned(),
                "get_task_context".to_owned(),
                json!({}),
            )
            .unwrap();
        bridge
            .apply_result(ToolResult {
                call_id: "old-epoch-call".to_owned(),
                operation_id: "get_task_context".to_owned(),
                result: json!({"ok": true}),
                is_error: false,
            })
            .unwrap();
        bridge.settle_turn("provider_turn_terminated").unwrap();
        bridge.settled_call_filter.words = vec![0; REPLAY_FILTER_WORDS];
        bridge.settled_call_filter.words[0] = 1;

        let error = bridge
            .rollover_replay_epoch_after_provider_restart()
            .expect_err("retained replay results keep the current epoch authoritative");
        assert!(error.to_string().contains("receipts are retained"));
        assert!(bridge
            .begin_call(
                "old-epoch-call".to_owned(),
                "get_task_context".to_owned(),
                json!({}),
            )
            .is_err());

        bridge.prepare_turn().unwrap();
        bridge
            .rollover_replay_epoch_after_provider_restart()
            .expect("an idle replacement process establishes fresh replay authority");
        bridge
            .begin_call(
                "old-epoch-call".to_owned(),
                "get_task_context".to_owned(),
                json!({}),
            )
            .expect("the fresh process generation remains live after bounded rotation");
    }

    #[test]
    fn prepare_turn_with_closed_expiry_preserves_active_and_live_guards() {
        let mut active = parallel_read_bridge();
        let active_snapshot = active.clone();
        assert!(active.prepare_turn_with_closed_expiry(true).is_err());
        assert_eq!(active, active_snapshot);

        active.settle_turn("provider_turn_terminated").unwrap();
        let closed_snapshot = active.clone();
        assert!(active.prepare_turn_with_closed_expiry(false).is_err());
        assert_eq!(active, closed_snapshot);

        let expired = active.prepare_turn_with_closed_expiry(true).unwrap();
        assert_eq!(expired.len(), 2);
        assert!(active.pending.is_empty());
        assert!(!active.turn_closed());
        assert_eq!(active.retained_result_bytes_for_test(), 0);
        assert!(active.has_completed_call("4"));
        assert!(active.has_completed_call("5"));
    }
}
