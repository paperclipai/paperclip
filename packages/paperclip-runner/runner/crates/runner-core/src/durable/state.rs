use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
#[cfg(test)]
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::attachment_download::{DOWNLOAD_COMMAND, DOWNLOAD_RESULT_EVENT};
use crate::provider_bridge::{semantic_value_digest, MAX_COMPLETION_SUMMARY_CHARS};

use super::ordinary_label_values::{
    closing_emphasis_length, is_ordinary_adjacent_value, is_ordinary_labelled_value,
    is_ordinary_list_item, is_ordinary_quoted_list_item, is_ordinary_quoted_title,
    list_marker_length,
};
use super::{DurableRunnerConfig, DurableRunnerError, PROTOCOL, PROTOCOL_VERSION};

const STATE_SCHEMA: &str = "paperclip.runner.durable.state.v1";
pub(crate) const TRANSITION_STATE_SCHEMA: &str =
    "paperclip.runner.durable.state.warm-transition.v1";
const STATE_FILE: &str = "runner-state.json";
const MAX_RECENT_COMMANDS: usize = 128;
const MAX_DIAGNOSTICS: usize = 32;
const MAX_COMMAND_RESULT_BYTES: usize = 64 * 1024;
const MAX_EXECUTOR_EVENT_RECEIPTS: usize = 256;
const MAX_V2_REPLAY_EVENTS: usize = 2;
const STATE_OVERHEAD_BYTES: usize = 16 * 1024 * 1024;
const TEMP_FILE_ATTEMPTS: usize = 32;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EventPriority {
    P0,
    P1,
    P2,
}

impl EventPriority {
    fn number(self) -> u8 {
        match self {
            Self::P0 => 0,
            Self::P1 => 1,
            Self::P2 => 2,
        }
    }
}

fn v2_replay_key(event_type: &str) -> Option<&'static str> {
    match event_type {
        "session.capabilities.updated" => Some("session.capabilities"),
        "session.goal.snapshot" | "session.goal.updated" | "session.goal.cleared" => {
            Some("session.goal")
        }
        _ => None,
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Command {
    pub schema: String,
    pub command_id: String,
    pub controller_seq: u64,
    #[serde(rename = "type")]
    pub command_type: String,
    pub issued_at: String,
    #[serde(default)]
    pub deadline_at: Option<String>,
    #[serde(default)]
    pub precondition: Option<Value>,
    #[serde(default)]
    pub payload: Value,
}

impl Command {
    pub fn validate(&self) -> Result<(), DurableRunnerError> {
        let schema_version = match self.schema.as_str() {
            "paperclip.prp.command.v1" => 1,
            "paperclip.prp.command.v2" => 2,
            "paperclip.prp.command.v3" => 3,
            _ => {
                return Err(DurableRunnerError::invalid(
                    "command requires a supported paperclip.prp.command schema",
                ));
            }
        };
        if self.command_type == "external_provider.operation" && schema_version < 3 {
            return Err(DurableRunnerError::invalid(
                "external provider operations require PRP v3",
            ));
        }
        if self.command_type == DOWNLOAD_COMMAND && schema_version < 3 {
            return Err(DurableRunnerError::invalid(
                "attachment downloads require PRP v3",
            ));
        }
        if schema_version == 1 && self.command_type.starts_with("session.goal.") {
            return Err(DurableRunnerError::invalid(
                "session goal commands require the paperclip.prp.command.v2 schema",
            ));
        }
        if self.command_id.is_empty()
            || self.command_id.len() > 160
            || self.command_id.chars().any(char::is_control)
        {
            return Err(DurableRunnerError::invalid(
                "commandId is empty, oversized, or contains control characters",
            ));
        }
        if self.issued_at.is_empty()
            || self.issued_at.len() > 64
            || self.issued_at.chars().any(char::is_control)
            || self.deadline_at.as_ref().is_some_and(|deadline| {
                deadline.is_empty() || deadline.len() > 64 || deadline.chars().any(char::is_control)
            })
        {
            return Err(DurableRunnerError::invalid(
                "command timestamps are empty, oversized, or contain control characters",
            ));
        }
        if self.controller_seq == 0 {
            return Err(DurableRunnerError::invalid(
                "command controllerSeq must be positive",
            ));
        }
        if !self.payload.is_object() {
            return Err(DurableRunnerError::invalid(
                "command payload must be an object",
            ));
        }
        if self
            .precondition
            .as_ref()
            .is_some_and(|precondition| !precondition.is_object())
        {
            return Err(DurableRunnerError::invalid(
                "command precondition must be an object",
            ));
        }
        if !matches!(
            self.command_type.as_str(),
            "run.prepare"
                | "run.attach"
                | "session.open"
                | "turn.start"
                | "turn.steer"
                | "turn.interrupt"
                | "turn.stop"
                | "request.resolve"
                | "interaction.receipt"
                | "semantic_tool.result"
                | "session.snapshot"
                | "session.close"
                | "session.budget.increase"
                | "session.destroy"
                | "run.cancel"
                | "runner.drain"
                | "runner.suspend"
                | "runner.shutdown"
                | "session.goal.get"
                | "session.goal.set"
                | "session.goal.clear"
                | "external_provider.operation"
                | DOWNLOAD_COMMAND
        ) {
            return Err(DurableRunnerError::invalid(format!(
                "command type is not supported by PRP v{schema_version}"
            )));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredOutboxEvent {
    pub source_seq: u64,
    pub priority: u8,
    pub event_type: String,
    pub envelope: Value,
    pub byte_size: usize,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredV2ReplayEvent {
    pub source_seq: u64,
    pub priority: u8,
    pub event_type: String,
    pub payload: Value,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredCommandResult {
    pub command_id: String,
    pub controller_seq: u64,
    pub command_type: String,
    pub status: String,
    pub result: Value,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PendingTerminalDelivery {
    pub(crate) command_id: String,
    pub(crate) controller_seq: u64,
    pub(crate) command_type: String,
    pub(crate) lifecycle: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct WarmRunIdentity {
    pub runner_instance_id: String,
    pub environment_lease_id: String,
    pub run_id: String,
    pub normalized_session_id: String,
    pub turn_id: String,
    pub item_id: String,
}

impl WarmRunIdentity {
    pub(crate) fn from_config(config: &DurableRunnerConfig) -> Self {
        Self {
            runner_instance_id: config.runner_instance_id.clone(),
            environment_lease_id: config.environment_lease_id.clone(),
            run_id: config.run_id.clone(),
            normalized_session_id: config.normalized_session_id.clone(),
            turn_id: config.turn_id.clone(),
            item_id: config.item_id.clone(),
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct WarmRunTransition {
    pub schema: String,
    pub transition_id: String,
    pub old_identity: WarmRunIdentity,
    pub new_identity: WarmRunIdentity,
    pub command_id: String,
    pub controller_seq: u64,
    pub command_fingerprint: String,
    pub result_digest: String,
    pub old_acked_source_seq: u64,
    pub connection: Value,
    pub runner_version: String,
    pub runner_digest: String,
    pub lease_id: String,
    pub lease_expires_at_unix_ms: u64,
    pub lease_revocation_epoch: u64,
}

impl WarmRunTransition {
    pub(crate) fn new(
        config: &DurableRunnerConfig,
        next: &DurableRunnerConfig,
        command: &Command,
        result: &StoredCommandResult,
        ack: u64,
        lease_id: String,
        lease_expires_at_unix_ms: u64,
        lease_revocation_epoch: u64,
    ) -> Result<Self, DurableRunnerError> {
        let mut receipt = Self {
            schema: "paperclip.runner.warm-transition.v1".to_owned(),
            transition_id: String::new(),
            old_identity: WarmRunIdentity::from_config(config),
            new_identity: WarmRunIdentity::from_config(next),
            command_id: command.command_id.clone(),
            controller_seq: command.controller_seq,
            command_fingerprint: command_fingerprint(command)?,
            result_digest: canonical_digest(
                &serde_json::to_value(result)
                    .map_err(|error| DurableRunnerError::invalid(error.to_string()))?,
            ),
            old_acked_source_seq: ack,
            connection: command
                .payload
                .pointer("/paperclipNextAuthority/connection")
                .cloned()
                .ok_or_else(|| DurableRunnerError::invalid("warm transition connection missing"))?,
            runner_version: config.runner_version.clone(),
            runner_digest: config.runner_digest.clone(),
            lease_id,
            lease_expires_at_unix_ms,
            lease_revocation_epoch,
        };
        let mut body = serde_json::to_value(&receipt)
            .map_err(|error| DurableRunnerError::invalid(error.to_string()))?;
        body.as_object_mut()
            .expect("receipt object")
            .remove("transitionId");
        receipt.transition_id = canonical_digest(&body);
        Ok(receipt)
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PendingWarmRunTransition {
    pub receipt: WarmRunTransition,
    pub phase: String,
    pub command: Command,
    pub result: StoredCommandResult,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExecutorEventReceipt {
    fingerprint: String,
    source_seq: u64,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    full_assignment_text: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub enum CommandDisposition {
    Execute,
    Replay(StoredCommandResult),
    Reject(StoredCommandResult),
}

fn listener_address_from_connect_url(connect_url: &str) -> Option<String> {
    let remainder = connect_url.strip_prefix("listen://")?;
    let (authority, _) = remainder.split_once('/')?;
    if authority.is_empty() {
        None
    } else {
        Some(authority.to_owned())
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DurableState {
    #[serde(skip)]
    identity_output: IdentityOutputBuffer,
    pub schema: String,
    pub runner_instance_id: String,
    pub environment_lease_id: String,
    pub run_id: String,
    pub normalized_session_id: String,
    pub turn_id: String,
    pub item_id: String,
    pub lifecycle: String,
    pub next_source_seq: u64,
    pub acked_source_seq: u64,
    pub last_controller_command_seq: u64,
    pub compacted_through_controller_seq: u64,
    pub reconnect_count: u64,
    pub max_outbox_bytes: usize,
    pub p0_reserve_bytes: usize,
    pub peak_outbox_bytes: usize,
    pub outbox: Vec<StoredOutboxEvent>,
    pub processed_commands: BTreeMap<String, StoredCommandResult>,
    #[serde(default)]
    pub processed_command_fingerprints: BTreeMap<String, String>,
    #[serde(default)]
    pub(crate) pending_terminal_delivery: Option<PendingTerminalDelivery>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) pending_provider_cleanup: Option<PendingTerminalDelivery>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) warm_transition: Option<PendingWarmRunTransition>,
    #[serde(default)]
    executor_event_receipts: BTreeMap<String, ExecutorEventReceipt>,
    #[serde(default)]
    v2_replay_events: BTreeMap<String, StoredV2ReplayEvent>,
    #[serde(default)]
    pub last_connection_protocol_version: Option<u64>,
    /// The runner process generation that emits events (durable-ownership
    /// plan, section G). Each runner process that loads existing state starts
    /// the next generation, and every event envelope carries it, so a consumer
    /// can record an earlier generation's events as history. State saved
    /// before this field existed loads as generation 0.
    #[serde(default)]
    pub generation: u64,
    pub diagnostics: Vec<String>,
    pub backpressure: bool,
    pub recoverable_failure: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub listener_address: Option<String>,
}

impl DurableState {
    pub(crate) fn recovery_pending_effects(&self) -> usize {
        self.processed_commands
            .values()
            .filter(|command| {
                matches!(command.status.as_str(), "pending" | "indeterminate")
                    && !matches!(
                        command.command_type.as_str(),
                        "session.snapshot"
                            | "session.goal.get"
                            | "runner.drain"
                            | "runner.suspend"
                            | "runner.shutdown"
                            | "turn.stop"
                    )
            })
            .count()
    }

    pub(crate) fn new(config: &DurableRunnerConfig) -> Self {
        Self {
            identity_output: IdentityOutputBuffer::default(),
            schema: STATE_SCHEMA.to_owned(),
            runner_instance_id: config.runner_instance_id.clone(),
            environment_lease_id: config.environment_lease_id.clone(),
            run_id: config.run_id.clone(),
            normalized_session_id: config.normalized_session_id.clone(),
            turn_id: config.turn_id.clone(),
            item_id: config.item_id.clone(),
            lifecycle: "connecting".to_owned(),
            next_source_seq: 1,
            acked_source_seq: 0,
            last_controller_command_seq: 0,
            compacted_through_controller_seq: 0,
            reconnect_count: 0,
            max_outbox_bytes: config.max_outbox_bytes,
            p0_reserve_bytes: config.p0_reserve_bytes,
            peak_outbox_bytes: 0,
            outbox: Vec::new(),
            processed_commands: BTreeMap::new(),
            processed_command_fingerprints: BTreeMap::new(),
            pending_terminal_delivery: None,
            pending_provider_cleanup: None,
            warm_transition: None,
            executor_event_receipts: BTreeMap::new(),
            v2_replay_events: BTreeMap::new(),
            last_connection_protocol_version: None,
            generation: 1,
            diagnostics: Vec::new(),
            backpressure: false,
            recoverable_failure: None,
            listener_address: listener_address_from_connect_url(&config.connect_url),
        }
    }

    /// Starts the next event generation for a runner process that recovered
    /// existing state. It is persisted with the next save, so recovery adds no
    /// write before the first turn.
    pub fn begin_recovered_generation(&mut self) {
        self.generation = self.generation.saturating_add(1);
    }

    pub fn outbox_bytes(&self) -> usize {
        self.outbox.iter().map(|event| event.byte_size).sum()
    }

    pub fn highest_source_seq(&self) -> u64 {
        self.next_source_seq.saturating_sub(1)
    }

    pub fn enqueue_event(
        &mut self,
        config: &DurableRunnerConfig,
        event_type: impl Into<String>,
        priority: EventPriority,
        payload: Value,
    ) -> Result<u64, DurableRunnerError> {
        let source_event_id = format!(
            "event_{}_{:016}",
            self.runner_instance_id, self.next_source_seq
        );
        self.enqueue_event_with_source_event_id(
            config,
            source_event_id,
            event_type,
            priority,
            payload,
        )
    }

    fn source_event_id_for_executor(
        &self,
        executor_event_id: &str,
    ) -> Result<String, DurableRunnerError> {
        if executor_event_id.is_empty()
            || executor_event_id.len() > 160
            || executor_event_id.chars().any(char::is_control)
        {
            return Err(DurableRunnerError::invalid(
                "executor event identity is empty, oversized, or contains control characters",
            ));
        }
        let mut hasher = Sha256::new();
        hasher.update(b"paperclip.executor-event.v1\0");
        hasher.update(self.runner_instance_id.as_bytes());
        hasher.update(b"\0");
        hasher.update(executor_event_id.as_bytes());
        Ok(format!("event_executor_{:x}", hasher.finalize()))
    }

    fn has_source_event_id(&self, source_event_id: &str) -> bool {
        self.outbox.iter().any(|event| {
            event
                .envelope
                .pointer("/payload/sourceEventId")
                .and_then(Value::as_str)
                == Some(source_event_id)
        })
    }

    pub(crate) fn has_executor_event_receipt(
        &self,
        executor_event_id: &str,
        event_type: &str,
        priority: EventPriority,
        payload: &Value,
    ) -> Result<bool, DurableRunnerError> {
        self.source_event_id_for_executor(executor_event_id)?;
        validate_semantic_tool_input_digest(event_type, payload)?;
        let Some(existing) = self.executor_event_receipts.get(executor_event_id) else {
            return Ok(false);
        };
        if existing.fingerprint
            != executor_event_fingerprint(
                event_type,
                priority,
                payload,
                existing.full_assignment_text,
            )
        {
            return Err(DurableRunnerError::invalid(
                "executor event identity was reused with different event data",
            ));
        }
        Ok(true)
    }

    pub(crate) fn enqueue_executor_event(
        &mut self,
        config: &DurableRunnerConfig,
        executor_event_id: String,
        event_type: String,
        priority: EventPriority,
        payload: Value,
    ) -> Result<u64, DurableRunnerError> {
        if self.has_executor_event_receipt(&executor_event_id, &event_type, priority, &payload)? {
            return Err(DurableRunnerError::invalid(
                "executor event identity is already committed",
            ));
        }
        let source_event_id = self.source_event_id_for_executor(&executor_event_id)?;
        let full_assignment_text = is_external_assignment(&event_type, &payload);
        let fingerprint =
            executor_event_fingerprint(&event_type, priority, &payload, full_assignment_text);
        let source_seq = self.enqueue_event_with_source_event_id(
            config,
            source_event_id,
            event_type,
            priority,
            payload,
        )?;
        self.executor_event_receipts.insert(
            executor_event_id,
            ExecutorEventReceipt {
                fingerprint,
                source_seq,
                full_assignment_text,
            },
        );
        self.compact_executor_event_receipts();
        Ok(source_seq)
    }

    pub(crate) fn enqueue_event_with_source_event_id(
        &mut self,
        config: &DurableRunnerConfig,
        source_event_id: String,
        event_type: impl Into<String>,
        priority: EventPriority,
        payload: Value,
    ) -> Result<u64, DurableRunnerError> {
        let event_type = event_type.into();
        if source_event_id.is_empty()
            || source_event_id.len() > 160
            || source_event_id.chars().any(char::is_control)
            || self.has_source_event_id(&source_event_id)
        {
            return Err(DurableRunnerError::invalid(
                "source event identity is malformed or already queued",
            ));
        }
        if event_type.is_empty()
            || event_type.len() > 160
            || event_type.chars().any(char::is_control)
        {
            return Err(DurableRunnerError::invalid(
                "event type is empty, oversized, or contains control characters",
            ));
        }
        if !payload.is_object() {
            return Err(DurableRunnerError::invalid(
                "durable event payload must be an object",
            ));
        }
        validate_semantic_tool_input_digest(event_type.as_str(), &payload)?;

        // Clone until enqueue succeeds: rejected writes must not consume output.
        // Pending secret fragments are memory-only and never enter durable state.
        let mut identity_output = self.identity_output.clone();
        let payload = if event_type == "item.delta" {
            identity_output.redact(
                &format!("{}:{}", self.turn_id, self.item_id),
                &payload,
                &self.item_id,
            )
        } else if matches!(
            event_type.as_str(),
            "item.completed" | "item.failed" | "item.cancelled"
        ) {
            identity_output.settle(
                &format!("{}:{}", self.turn_id, self.item_id),
                &payload,
                false,
            )
        } else if matches!(
            event_type.as_str(),
            "turn.completed"
                | "turn.failed"
                | "turn.cancelled"
                | "turn.interrupted"
                | "session.closed"
        ) {
            identity_output.settle(&format!("{}:", self.turn_id), &payload, true)
        } else {
            payload
        };

        let is_assignment = is_external_assignment(&event_type, &payload);
        let sanitized_payload = preserve_bounded_display_content(
            event_type.as_str(),
            &payload,
            sanitize_event_payload(&payload, is_assignment),
        )?;
        let sanitized_payload = preserve_final_agent_message_text(
            event_type.as_str(),
            &payload,
            sanitized_payload,
            config.max_frame_bytes,
        );
        // Restore authoritative tool arguments before checking protocol identities.
        // Their contents are execution data, not a redacted diagnostic preview.
        let sanitized_payload =
            finalize_semantic_tool_input_payload(event_type.as_str(), &payload, sanitized_payload)?;
        if durable_semantics_changed_by_sanitization(&payload, &sanitized_payload) {
            return Err(DurableRunnerError::invalid(
                "durable identity or validation semantics contain credential-shaped material",
            ));
        }

        let source_seq = self.next_source_seq;
        let emitted_at = current_timestamp()?;
        let schema_version = if event_type.starts_with("external_provider.")
            || event_type == DOWNLOAD_RESULT_EVENT
        {
            3
        } else if matches!(
            event_type.as_str(),
            "session.capabilities.updated"
                | "session.goal.snapshot"
                | "session.goal.updated"
                | "session.goal.cleared"
        ) {
            2
        } else {
            1
        };
        let envelope = json!({
            "protocol": PROTOCOL,
            "version": PROTOCOL_VERSION,
            "kind": "event",
            "runnerInstanceId": self.runner_instance_id,
            "environmentLeaseId": self.environment_lease_id,
            "runId": self.run_id,
            "normalizedSessionId": self.normalized_session_id,
            "turnId": self.turn_id,
            "itemId": self.item_id,
            "payload": {
                "schema": format!("paperclip.prp.event.v{schema_version}"),
                "sourceEventId": source_event_id,
                "sourceSeq": source_seq,
                "sourceInstanceId": self.runner_instance_id,
                "sourceKind": "runner",
                "generation": self.generation,
                "runId": self.run_id,
                "normalizedSessionId": self.normalized_session_id,
                "turnId": self.turn_id,
                "itemId": self.item_id,
                "eventType": event_type,
                "schemaVersion": schema_version,
                "priority": priority.number(),
                "emittedAt": emitted_at,
                "payload": sanitized_payload,
            },
        });
        let byte_size = serde_json::to_vec(&envelope)
            .map_err(|error| DurableRunnerError::invalid(error.to_string()))?
            .len();
        if byte_size > config.max_frame_bytes {
            return Err(DurableRunnerError::invalid(
                "durable event exceeds the transport frame limit",
            ));
        }
        let projected = self.outbox_bytes().saturating_add(byte_size);
        let non_p0_limit = config
            .max_outbox_bytes
            .saturating_sub(config.p0_reserve_bytes);

        if priority != EventPriority::P0 && projected > non_p0_limit {
            self.backpressure = true;
            self.lifecycle = "backpressure".to_owned();
            self.record_diagnostic("outbox soft limit reached; non-P0 event rejected");
            return Err(DurableRunnerError::invalid(
                "outbox soft limit reached; reserved storage is available only to P0 events",
            )
            .with_classification("outbox_backpressure"));
        }
        if projected > config.max_outbox_bytes {
            self.lifecycle = "unrecoverable".to_owned();
            self.record_diagnostic("P0 outbox reserve exhausted; operator recovery is required");
            return Err(DurableRunnerError::invalid(
                "durable outbox limit exhausted",
            ));
        }

        self.next_source_seq = self
            .next_source_seq
            .checked_add(1)
            .ok_or_else(|| DurableRunnerError::invalid("source sequence exhausted"))?;
        self.outbox.push(StoredOutboxEvent {
            source_seq,
            priority: priority.number(),
            event_type: event_type.clone(),
            envelope,
            byte_size,
        });
        if let Some(replay_key) = v2_replay_key(&event_type) {
            self.v2_replay_events.insert(
                replay_key.to_owned(),
                StoredV2ReplayEvent {
                    source_seq,
                    priority: priority.number(),
                    event_type,
                    payload: sanitize_value(&payload),
                },
            );
        }
        self.peak_outbox_bytes = self.peak_outbox_bytes.max(projected);
        self.identity_output = identity_output;
        Ok(source_seq)
    }

    pub fn apply_ack(
        &mut self,
        acked_source_seq: u64,
        protocol_version: u64,
    ) -> Result<(), DurableRunnerError> {
        if acked_source_seq < self.acked_source_seq {
            return Err(DurableRunnerError::invalid(
                "cumulative ACK cannot move behind the durable cursor",
            ));
        }
        if acked_source_seq > self.highest_source_seq() {
            return Err(DurableRunnerError::invalid(
                "cumulative ACK cannot move beyond the produced source cursor",
            ));
        }
        self.acked_source_seq = acked_source_seq;
        self.outbox
            .retain(|event| event.source_seq > acked_source_seq);
        if protocol_version >= 2 {
            self.v2_replay_events
                .retain(|_, event| event.source_seq > acked_source_seq);
        }
        if self.backpressure
            && self.outbox_bytes() < self.max_outbox_bytes.saturating_sub(self.p0_reserve_bytes)
        {
            self.backpressure = false;
            if self.lifecycle == "backpressure" {
                self.lifecycle = "ready".to_owned();
            }
        }
        Ok(())
    }

    pub(crate) fn has_unobserved_v2_session_state(&self) -> bool {
        !self.v2_replay_events.is_empty()
    }

    pub(crate) fn restore_v2_replay_events(
        &mut self,
        config: &DurableRunnerConfig,
    ) -> Result<(), DurableRunnerError> {
        let replay = self
            .v2_replay_events
            .values()
            .filter(|event| event.source_seq <= self.acked_source_seq)
            .cloned()
            .collect::<Vec<_>>();
        for event in replay {
            let priority = match event.priority {
                0 => EventPriority::P0,
                1 => EventPriority::P1,
                2 => EventPriority::P2,
                _ => {
                    return Err(DurableRunnerError::invalid(
                        "v2 replay event priority is invalid",
                    ));
                }
            };
            self.enqueue_event(config, event.event_type, priority, event.payload)?;
        }
        Ok(())
    }

    pub fn begin_command(
        &mut self,
        command: &Command,
    ) -> Result<CommandDisposition, DurableRunnerError> {
        command.validate()?;
        let fingerprint = command_fingerprint(command)?;
        if let Some(previous) = self.processed_commands.get(&command.command_id) {
            let previous_fingerprint = self
                .processed_command_fingerprints
                .get(&command.command_id)
                .ok_or_else(|| {
                    DurableRunnerError::invalid(
                        "durable command journal is missing its identity fingerprint",
                    )
                })?;
            if previous_fingerprint != &fingerprint {
                return Err(DurableRunnerError::invalid(
                    "commandId was reused with different command data",
                ));
            }
            return Ok(CommandDisposition::Replay(previous.clone()));
        }
        if command.controller_seq <= self.compacted_through_controller_seq {
            return Ok(CommandDisposition::Reject(command_result(
                command,
                "rejected",
                json!({
                    "code": "command_history_compacted",
                    "message": "command is older than the bounded replay journal and was not re-executed",
                }),
            )));
        }
        let expected = self
            .last_controller_command_seq
            .checked_add(1)
            .ok_or_else(|| DurableRunnerError::invalid("controller sequence exhausted"))?;
        if command.controller_seq != expected {
            return Ok(CommandDisposition::Reject(command_result(
                command,
                "rejected",
                json!({
                    "code": "controller_sequence_mismatch",
                    "message": format!(
                        "controller sequence must be contiguous: expected {expected}, received {}",
                        command.controller_seq
                    ),
                    "expectedControllerSeq": expected,
                    "receivedControllerSeq": command.controller_seq,
                }),
            )));
        }

        if self.processed_commands.len() >= MAX_RECENT_COMMANDS
            && self
                .pending_provider_cleanup
                .as_ref()
                .is_some_and(|pending| {
                    self.processed_commands
                        .values()
                        .min_by_key(|result| result.controller_seq)
                        .is_some_and(|oldest| oldest.command_id == pending.command_id)
                })
        {
            // The marker's exact failed terminal receipt is still authority.
            // Refuse before journaling/effects instead of evicting that receipt
            // or allowing an unbounded sequence of unsuccessful cleanup stops.
            return Err(DurableRunnerError::invalid(
                "provider cleanup exhausted its bounded command journal; operator recovery is required",
            ));
        }

        self.last_controller_command_seq = command.controller_seq;
        self.processed_commands.insert(
            command.command_id.clone(),
            command_result(
                command,
                "pending",
                json!({
                    "code": "execution_indeterminate",
                    "message": "command was journaled before its effect",
                }),
            ),
        );
        self.processed_command_fingerprints
            .insert(command.command_id.clone(), fingerprint);
        self.compact_command_history();
        Ok(CommandDisposition::Execute)
    }

    pub(crate) fn resume_result_delivery(
        &mut self,
        command: &Command,
    ) -> Result<(), DurableRunnerError> {
        if command.command_type != "semantic_tool.result"
            || !matches!(self.begin_command(command)?, CommandDisposition::Replay(ref prior) if prior.status == "indeterminate")
        {
            return Err(DurableRunnerError::invalid(
                "only exact indeterminate result delivery can resume",
            ));
        }
        self.processed_commands
            .get_mut(&command.command_id)
            .expect("validated retained delivery receipt")
            .status = "pending".to_owned();
        self.record_diagnostic(format!(
            "reconciling semantic result delivery command {}",
            command.command_id
        ));
        Ok(())
    }

    pub fn complete_command(
        &mut self,
        command: &Command,
        result: Value,
    ) -> Result<StoredCommandResult, DurableRunnerError> {
        self.finish_command(command, "completed", result)
    }

    pub fn fail_command(
        &mut self,
        command: &Command,
        result: Value,
    ) -> Result<StoredCommandResult, DurableRunnerError> {
        self.finish_command(command, "failed", result)
    }

    fn finish_command(
        &mut self,
        command: &Command,
        status: &str,
        result: Value,
    ) -> Result<StoredCommandResult, DurableRunnerError> {
        if status != "completed" && status != "failed" {
            return Err(DurableRunnerError::invalid(
                "durable command terminal status is unsupported",
            ));
        }
        {
            let stored = self
                .processed_commands
                .get(&command.command_id)
                .ok_or_else(|| {
                    DurableRunnerError::invalid("command was not journaled before completion")
                })?;
            if stored.controller_seq != command.controller_seq || stored.status != "pending" {
                return Err(DurableRunnerError::invalid(
                    "command completion does not match a pending journal entry",
                ));
            }
        }
        let sanitized_result = sanitize_value(&result);
        if durable_semantics_changed_by_sanitization(&result, &sanitized_result) {
            return Err(DurableRunnerError::invalid(
                "durable command result identity or validation semantics contain credential-shaped material",
            ));
        }
        let result_bytes = serde_json::to_vec(&sanitized_result)
            .map_err(|error| DurableRunnerError::invalid(error.to_string()))?
            .len();
        if result_bytes > MAX_COMMAND_RESULT_BYTES {
            return Err(DurableRunnerError::invalid(
                "command result exceeds the 64 KiB durable journal limit",
            ));
        }
        let stored = self
            .processed_commands
            .get_mut(&command.command_id)
            .expect("pending command was checked above");
        stored.status = status.to_owned();
        stored.result = sanitized_result;
        Ok(stored.clone())
    }

    pub fn reconcile_pending_commands(&mut self) -> bool {
        let mut changed = false;
        for command in self.processed_commands.values_mut() {
            if command.status == "pending" {
                command.status = "indeterminate".to_owned();
                command.result = json!({
                    "code": "execution_indeterminate",
                    "message": "runner recovered after journaling this command; it will not execute twice",
                });
                changed = true;
            }
        }
        changed
    }

    fn has_legacy_command_journal(&self) -> bool {
        !self.processed_commands.is_empty() && self.processed_command_fingerprints.is_empty()
    }

    fn compact_legacy_command_journal(&mut self) {
        self.processed_commands.clear();
        self.processed_command_fingerprints.clear();
        self.compacted_through_controller_seq = self.last_controller_command_seq;
        self.record_diagnostic(
            "pre-fingerprint command journal was compacted; prior commands remain non-reexecutable",
        );
    }

    pub(crate) fn record_diagnostic(&mut self, message: impl Into<String>) {
        self.diagnostics.push(redact_text(&message.into()));
        if self.diagnostics.len() > MAX_DIAGNOSTICS {
            self.diagnostics.remove(0);
        }
    }

    fn compact_command_history(&mut self) {
        while self.processed_commands.len() > MAX_RECENT_COMMANDS {
            let Some(oldest_id) = self
                .processed_commands
                .values()
                .min_by_key(|command| command.controller_seq)
                .map(|command| command.command_id.clone())
            else {
                break;
            };
            if let Some(oldest) = self.processed_commands.remove(&oldest_id) {
                self.processed_command_fingerprints.remove(&oldest_id);
                self.compacted_through_controller_seq = self
                    .compacted_through_controller_seq
                    .max(oldest.controller_seq);
            }
        }
    }

    fn compact_executor_event_receipts(&mut self) {
        while self.executor_event_receipts.len() > MAX_EXECUTOR_EVENT_RECEIPTS {
            let Some(oldest_id) = self
                .executor_event_receipts
                .iter()
                .min_by_key(|(_, receipt)| receipt.source_seq)
                .map(|(event_id, _)| event_id.clone())
            else {
                break;
            };
            self.executor_event_receipts.remove(&oldest_id);
        }
    }
}

fn command_result(command: &Command, status: &str, result: Value) -> StoredCommandResult {
    StoredCommandResult {
        command_id: command.command_id.clone(),
        controller_seq: command.controller_seq,
        command_type: command.command_type.clone(),
        status: status.to_owned(),
        result,
    }
}

pub(crate) fn command_fingerprint(command: &Command) -> Result<String, DurableRunnerError> {
    let value = serde_json::to_value(command).map_err(|error| {
        DurableRunnerError::invalid(format!("failed to fingerprint durable command: {error}"))
    })?;
    let digest = Sha256::digest(canonical_json(&value).as_bytes());
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut fingerprint = String::with_capacity(digest.len() * 2);
    for byte in digest {
        fingerprint.push(HEX[usize::from(byte >> 4)] as char);
        fingerprint.push(HEX[usize::from(byte & 0x0f)] as char);
    }
    Ok(fingerprint)
}

pub(crate) fn canonical_digest(value: &Value) -> String {
    format!("{:x}", Sha256::digest(canonical_json(value).as_bytes()))
}

fn executor_event_fingerprint(
    event_type: &str,
    priority: EventPriority,
    payload: &Value,
    full_assignment_text: bool,
) -> String {
    let identity = json!({
        "eventType": event_type,
        "priority": priority.number(),
        "payload": sanitize_event_payload(payload, full_assignment_text),
    });
    format!("{:x}", Sha256::digest(canonical_json(&identity).as_bytes()))
}

fn canonical_json(value: &Value) -> String {
    match value {
        Value::Array(values) => format!(
            "[{}]",
            values
                .iter()
                .map(canonical_json)
                .collect::<Vec<_>>()
                .join(",")
        ),
        Value::Object(values) => {
            let mut keys = values.keys().collect::<Vec<_>>();
            keys.sort();
            format!(
                "{{{}}}",
                keys.into_iter()
                    .map(|key| format!(
                        "{}:{}",
                        serde_json::to_string(key).expect("JSON object key should serialize"),
                        canonical_json(&values[key])
                    ))
                    .collect::<Vec<_>>()
                    .join(",")
            )
        }
        _ => value.to_string(),
    }
}

type StateDigest = [u8; 32];

fn state_digest(bytes: &[u8]) -> StateDigest {
    Sha256::digest(bytes).into()
}

fn lock_digest(digest: &Mutex<Option<StateDigest>>) -> MutexGuard<'_, Option<StateDigest>> {
    digest.lock().unwrap_or_else(PoisonError::into_inner)
}

#[derive(Clone, Debug)]
pub struct DurableStateStore {
    path: PathBuf,
    /// Content this process last read from or wrote to `path`.
    owned: Arc<Mutex<Option<StateDigest>>>,
    #[cfg(test)]
    saves: Arc<AtomicUsize>,
}

impl DurableStateStore {
    pub fn exists(&self) -> bool {
        fs::symlink_metadata(&self.path).is_ok()
    }

    pub fn new(state_dir: &Path) -> Result<Self, DurableRunnerError> {
        if let Ok(metadata) = fs::symlink_metadata(state_dir) {
            if metadata.file_type().is_symlink() || !metadata.is_dir() {
                return Err(DurableRunnerError::invalid(format!(
                    "runner state directory {} must be a real directory",
                    state_dir.display()
                )));
            }
        }
        fs::create_dir_all(state_dir).map_err(|error| {
            DurableRunnerError::invalid(format!(
                "failed to create runner state directory {}: {error}",
                state_dir.display()
            ))
        })?;
        #[cfg(unix)]
        fs::set_permissions(state_dir, fs::Permissions::from_mode(0o700)).map_err(|error| {
            DurableRunnerError::invalid(format!(
                "failed to secure runner state directory {}: {error}",
                state_dir.display()
            ))
        })?;
        verify_private_directory(state_dir)?;
        Ok(Self {
            path: state_dir.join(STATE_FILE),
            owned: Arc::default(),
            #[cfg(test)]
            saves: Arc::default(),
        })
    }

    #[cfg(test)]
    pub(crate) fn save_count(&self) -> usize {
        self.saves.load(Ordering::Acquire)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn load_or_create(
        &self,
        config: &DurableRunnerConfig,
    ) -> Result<(DurableState, bool), DurableRunnerError> {
        let mut bytes = Vec::new();
        match open_private_regular_file(&self.path) {
            Ok(mut file) => {
                let maximum_state_bytes =
                    config.max_outbox_bytes.saturating_add(STATE_OVERHEAD_BYTES);
                let file_bytes = usize::try_from(
                    file.metadata()
                        .map_err(|error| DurableRunnerError::invalid(error.to_string()))?
                        .len(),
                )
                .map_err(|_| DurableRunnerError::invalid("durable state length overflowed"))?;
                if file_bytes > maximum_state_bytes {
                    return Err(DurableRunnerError::invalid(
                        "durable state exceeds its configured storage bound",
                    ));
                }
                file.read_to_end(&mut bytes).map_err(|error| {
                    DurableRunnerError::invalid(format!(
                        "failed to read durable state {}: {error}",
                        self.path.display()
                    ))
                })?
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                let state = DurableState::new(config);
                self.save(&state)?;
                return Ok((state, false));
            }
            Err(error) => {
                return Err(DurableRunnerError::invalid(format!(
                    "failed to open durable state {}: {error}",
                    self.path.display()
                )))
            }
        };
        let mut state: DurableState = serde_json::from_slice(&bytes).map_err(|error| {
            DurableRunnerError::invalid(format!(
                "durable state is malformed and cannot be recovered: {error}"
            ))
        })?;
        let has_legacy_command_journal = state.has_legacy_command_journal();
        validate_binding(&state, config, has_legacy_command_journal)?;
        *lock_digest(&self.owned) = Some(state_digest(&bytes));
        let mut changed = false;
        if has_legacy_command_journal {
            state.compact_legacy_command_journal();
            validate_binding(&state, config, false)?;
            changed = true;
        }
        if state.reconcile_pending_commands() {
            changed = true;
        }
        let current_listener_address = listener_address_from_connect_url(&config.connect_url);
        if state.listener_address != current_listener_address {
            state.listener_address = current_listener_address;
            changed = true;
        }
        if changed {
            self.save(&state)?;
        }
        Ok((state, true))
    }

    /// Notes why the Runner ended with an error. Its stderr does not reach the
    /// controller on every host; the saved state does. Best effort: the error
    /// itself is what the caller reports.
    ///
    /// No lock keeps another Runner out of this directory, and a Runner can end
    /// because another one replaced it. So the note goes only onto the exact
    /// bytes this Runner last read or wrote, and never onto a warm transition,
    /// whose bytes its recovery fingerprints.
    pub(crate) fn record_exit_reason(&self, error: &DurableRunnerError) {
        let Some(owned) = *lock_digest(&self.owned) else {
            return;
        };
        let Some(bytes) = self.read_if_owned(&owned) else {
            return;
        };
        let Ok(mut state) = serde_json::from_slice::<DurableState>(&bytes) else {
            return;
        };
        if state.warm_transition.is_some() {
            return;
        }
        state.record_diagnostic(format!("runner stopped after an error: {error}"));
        let _ = self.replace(&state, Some(&owned));
    }

    #[cfg(test)]
    pub(crate) fn save_over_owned(&self, state: &DurableState) -> Result<(), DurableRunnerError> {
        let owned = (*lock_digest(&self.owned)).expect("the store read or wrote a state");
        self.replace(state, Some(&owned))
    }

    fn read_if_owned(&self, owned: &StateDigest) -> Option<Vec<u8>> {
        let mut bytes = Vec::new();
        open_private_regular_file(&self.path)
            .ok()?
            .read_to_end(&mut bytes)
            .ok()?;
        (state_digest(&bytes) == *owned).then_some(bytes)
    }

    pub fn save(&self, state: &DurableState) -> Result<(), DurableRunnerError> {
        self.replace(state, None)
    }

    /// With `only_over`, replaces the saved state only while it still has that
    /// content.
    fn replace(
        &self,
        state: &DurableState,
        only_over: Option<&StateDigest>,
    ) -> Result<(), DurableRunnerError> {
        let bytes = serde_json::to_vec_pretty(state).map_err(|error| {
            DurableRunnerError::invalid(format!("failed to serialize durable state: {error}"))
        })?;
        if bytes.len() > state.max_outbox_bytes.saturating_add(STATE_OVERHEAD_BYTES) {
            return Err(DurableRunnerError::invalid(
                "durable state exceeds its configured storage bound",
            ));
        }
        let (temporary, mut file) = create_private_temporary_file(&self.path)?;
        let result = (|| -> Result<(), DurableRunnerError> {
            file.write_all(&bytes)
                .and_then(|_| file.sync_all())
                .map_err(|error| {
                    DurableRunnerError::invalid(format!("failed to commit durable state: {error}"))
                })?;
            drop(file);
            if only_over.is_some_and(|owned| self.read_if_owned(owned).is_none()) {
                return Err(DurableRunnerError::invalid(
                    "durable state now belongs to another writer",
                ));
            }
            fs::rename(&temporary, &self.path).map_err(|error| {
                DurableRunnerError::invalid(format!(
                    "failed to atomically replace durable state: {error}"
                ))
            })?;
            *lock_digest(&self.owned) = Some(state_digest(&bytes));
            #[cfg(unix)]
            if let Some(parent) = self.path.parent() {
                File::open(parent)
                    .and_then(|directory| directory.sync_all())
                    .map_err(|error| {
                        DurableRunnerError::invalid(format!(
                            "failed to sync durable state directory: {error}"
                        ))
                    })?;
            }
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(&temporary);
        } else {
            #[cfg(test)]
            self.saves.fetch_add(1, Ordering::AcqRel);
        }
        result
    }
}

fn validate_binding(
    state: &DurableState,
    config: &DurableRunnerConfig,
    allow_legacy_command_journal: bool,
) -> Result<(), DurableRunnerError> {
    if (state.schema != STATE_SCHEMA && state.schema != TRANSITION_STATE_SCHEMA)
        || state.runner_instance_id != config.runner_instance_id
        || state.environment_lease_id != config.environment_lease_id
        || state.run_id != config.run_id
        || state.normalized_session_id != config.normalized_session_id
        || state.turn_id != config.turn_id
        || state.item_id != config.item_id
        || state.max_outbox_bytes != config.max_outbox_bytes
        || state.p0_reserve_bytes != config.p0_reserve_bytes
    {
        return Err(DurableRunnerError::invalid(
            "durable state binding does not match this runner invocation",
        ));
    }
    match &state.warm_transition {
        None if state.schema == STATE_SCHEMA => {}
        Some(transition) if state.schema == TRANSITION_STATE_SCHEMA => {
            if !matches!(transition.phase.as_str(), "prepared" | "activating")
                || state.pending_terminal_delivery.is_some()
                || state.pending_provider_cleanup.is_some()
                || !state.outbox.is_empty()
                || transition.result.status != "completed"
                || transition.result.command_id != transition.command.command_id
                || transition.result.controller_seq != transition.command.controller_seq
                || transition.result.command_type != "run.attach"
            {
                return Err(DurableRunnerError::invalid(
                    "warm transition state is inconsistent",
                ));
            }
            transition.command.validate()?;
            let mut old = config.clone();
            let identity = &transition.receipt.old_identity;
            old.runner_instance_id = identity.runner_instance_id.clone();
            old.environment_lease_id = identity.environment_lease_id.clone();
            old.run_id = identity.run_id.clone();
            old.normalized_session_id = identity.normalized_session_id.clone();
            old.turn_id = identity.turn_id.clone();
            old.item_id = identity.item_id.clone();
            old.validate()?;
            let next = super::runner::next_authority_config(&transition.command, &old)?
                .ok_or_else(|| DurableRunnerError::invalid("warm transition has no target"))?;
            let expected = WarmRunTransition::new(
                &old,
                &next,
                &transition.command,
                &transition.result,
                transition.receipt.old_acked_source_seq,
                transition.receipt.lease_id.clone(),
                transition.receipt.lease_expires_at_unix_ms,
                transition.receipt.lease_revocation_epoch,
            )?;
            if expected != transition.receipt
                || WarmRunIdentity::from_config(config)
                    != if transition.phase == "prepared" {
                        expected.old_identity
                    } else {
                        expected.new_identity
                    }
                || (transition.phase == "prepared"
                    && (state.acked_source_seq != expected.old_acked_source_seq
                        || state.processed_commands.get(&transition.command.command_id)
                            != Some(&transition.result)))
            {
                return Err(DurableRunnerError::invalid(
                    "warm transition receipt binding is invalid",
                ));
            }
        }
        _ => {
            return Err(DurableRunnerError::invalid(
                "warm transition schema fence is invalid",
            ))
        }
    }
    let outbox_bytes = state.outbox.iter().try_fold(0_usize, |total, event| {
        let serialized = serde_json::to_vec(&event.envelope)
            .map_err(|error| DurableRunnerError::invalid(error.to_string()))?;
        if event.byte_size != serialized.len()
            || event
                .envelope
                .pointer("/payload/sourceSeq")
                .and_then(Value::as_u64)
                != Some(event.source_seq)
            || event.priority > 2
        {
            return Err(DurableRunnerError::invalid(
                "durable outbox metadata does not match its envelope",
            ));
        }
        total
            .checked_add(event.byte_size)
            .ok_or_else(|| DurableRunnerError::invalid("durable outbox size overflowed"))
    })?;
    let outbox_cursors_are_valid = match (state.outbox.first(), state.outbox.last()) {
        (None, None) => state.acked_source_seq == state.highest_source_seq(),
        (Some(first), Some(last)) => {
            state.acked_source_seq.checked_add(1) == Some(first.source_seq)
                && last.source_seq == state.highest_source_seq()
        }
        _ => false,
    };
    let mut command_sequences = state
        .processed_commands
        .iter()
        .map(|(key, command)| {
            if key != &command.command_id
                || command.controller_seq <= state.compacted_through_controller_seq
                || command.controller_seq > state.last_controller_command_seq
                || !matches!(
                    command.status.as_str(),
                    "pending" | "completed" | "failed" | "indeterminate"
                )
            {
                return Err(DurableRunnerError::invalid(
                    "durable command journal metadata is inconsistent",
                ));
            }
            Ok(command.controller_seq)
        })
        .collect::<Result<Vec<_>, _>>()?;
    let command_fingerprints_are_valid = (state.processed_command_fingerprints.len()
        == state.processed_commands.len()
        && state
            .processed_command_fingerprints
            .iter()
            .all(|(key, value)| {
                state.processed_commands.contains_key(key)
                    && value.len() == 64
                    && value.bytes().all(|byte| byte.is_ascii_hexdigit())
            }))
        || (allow_legacy_command_journal
            && !state.processed_commands.is_empty()
            && state.processed_command_fingerprints.is_empty());
    let mut executor_receipt_sequences = HashSet::new();
    let executor_event_receipts_are_valid = state.executor_event_receipts.len()
        <= MAX_EXECUTOR_EVENT_RECEIPTS
        && state
            .executor_event_receipts
            .iter()
            .all(|(event_id, receipt)| {
                state.source_event_id_for_executor(event_id).is_ok()
                    && receipt.fingerprint.len() == 64
                    && receipt
                        .fingerprint
                        .bytes()
                        .all(|byte| byte.is_ascii_hexdigit())
                    && receipt.source_seq > 0
                    && receipt.source_seq <= state.highest_source_seq()
                    && executor_receipt_sequences.insert(receipt.source_seq)
            });
    let v2_replay_events_are_valid = state.v2_replay_events.len() <= MAX_V2_REPLAY_EVENTS
        && state.v2_replay_events.iter().all(|(key, replay)| {
            v2_replay_key(&replay.event_type) == Some(key.as_str())
                && replay.source_seq > 0
                && replay.source_seq <= state.highest_source_seq()
                && replay.priority <= 2
                && replay.payload.is_object()
                && (replay.source_seq <= state.acked_source_seq
                    || state.outbox.iter().any(|event| {
                        event.source_seq == replay.source_seq
                            && event.priority == replay.priority
                            && event.event_type == replay.event_type
                            && event.envelope.pointer("/payload/payload") == Some(&replay.payload)
                    }))
        });
    let pending_terminal_delivery_is_valid =
        state
            .pending_terminal_delivery
            .as_ref()
            .map_or(true, |pending| {
                let expected_lifecycle = match pending.command_type.as_str() {
                    "runner.suspend" => "suspended",
                    "runner.shutdown" => "stopped",
                    _ => return false,
                };
                pending.lifecycle == expected_lifecycle
                    && state.lifecycle == expected_lifecycle
                    && pending.controller_seq == state.last_controller_command_seq
                    && state
                        .processed_commands
                        .get(&pending.command_id)
                        .is_some_and(|result| {
                            result.command_id == pending.command_id
                                && result.controller_seq == pending.controller_seq
                                && result.command_type == pending.command_type
                                && result.status != "pending"
                        })
            });
    let pending_provider_cleanup_is_valid =
        state
            .pending_provider_cleanup
            .as_ref()
            .is_none_or(|pending| {
                let lifecycle = match pending.command_type.as_str() {
                    "runner.suspend" => "suspended",
                    "runner.shutdown" => "stopped",
                    _ => return false,
                };
                pending.lifecycle == lifecycle
                    && pending.controller_seq <= state.last_controller_command_seq
                    && state
                        .processed_commands
                        .get(&pending.command_id)
                        .is_some_and(|result| {
                            result.command_id == pending.command_id
                                && result.controller_seq == pending.controller_seq
                                && result.command_type == pending.command_type
                                && result.status != "pending"
                        })
            });
    command_sequences.sort_unstable();
    let command_cursors_are_valid = match (command_sequences.first(), command_sequences.last()) {
        (None, None) => state.compacted_through_controller_seq == state.last_controller_command_seq,
        (Some(first), Some(last)) => {
            state.compacted_through_controller_seq.checked_add(1) == Some(*first)
                && *last == state.last_controller_command_seq
                && command_sequences
                    .windows(2)
                    .all(|pair| pair[0].checked_add(1) == Some(pair[1]))
        }
        _ => false,
    };

    if state.next_source_seq == 0
        || state.acked_source_seq > state.highest_source_seq()
        || !outbox_cursors_are_valid
        || state
            .outbox
            .windows(2)
            .any(|pair| pair[0].source_seq.checked_add(1) != Some(pair[1].source_seq))
        || outbox_bytes > state.max_outbox_bytes
        || state.peak_outbox_bytes < outbox_bytes
        || state.compacted_through_controller_seq > state.last_controller_command_seq
        || !command_cursors_are_valid
        || !command_fingerprints_are_valid
        || !executor_event_receipts_are_valid
        || !v2_replay_events_are_valid
        || state
            .last_connection_protocol_version
            .is_some_and(|version| !(1..=PROTOCOL_VERSION).contains(&version))
        || !pending_terminal_delivery_is_valid
        || !pending_provider_cleanup_is_valid
    {
        return Err(DurableRunnerError::invalid(
            "durable state cursors, bounds, or journals are inconsistent",
        ));
    }
    Ok(())
}

pub(crate) fn verify_private_directory(path: &Path) -> Result<(), DurableRunnerError> {
    let metadata = fs::symlink_metadata(path)
        .map_err(|error| DurableRunnerError::invalid(error.to_string()))?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(DurableRunnerError::invalid(
            "durable state directory must not be a symlink",
        ));
    }
    #[cfg(unix)]
    if metadata.permissions().mode() & 0o077 != 0 {
        return Err(DurableRunnerError::invalid(
            "durable state directory must not be accessible by group or other users",
        ));
    }
    Ok(())
}

pub(crate) fn open_private_regular_file(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    options.custom_flags(no_follow_flag());
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "durable state path is not a regular file",
        ));
    }
    #[cfg(unix)]
    if metadata.permissions().mode() & 0o077 != 0 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "durable state file is accessible by group or other users",
        ));
    }
    Ok(file)
}

#[cfg(any(target_os = "linux", target_os = "android"))]
const fn no_follow_flag() -> i32 {
    0o400000
}

#[cfg(any(target_os = "macos", target_os = "ios", target_os = "freebsd"))]
const fn no_follow_flag() -> i32 {
    0x00000100
}

#[cfg(all(
    unix,
    not(any(
        target_os = "linux",
        target_os = "android",
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd"
    ))
))]
const fn no_follow_flag() -> i32 {
    0
}

pub(crate) fn create_private_temporary_file(
    path: &Path,
) -> Result<(PathBuf, File), DurableRunnerError> {
    let parent = path
        .parent()
        .ok_or_else(|| DurableRunnerError::invalid("durable state path has no parent"))?;
    let process_id = std::process::id();
    for attempt in 0..TEMP_FILE_ATTEMPTS {
        let temporary = parent.join(format!(".{STATE_FILE}.{process_id}.{attempt}.tmp"));
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options.mode(0o600).custom_flags(no_follow_flag());
        match options.open(&temporary) {
            Ok(file) => return Ok((temporary, file)),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                return Err(DurableRunnerError::invalid(format!(
                    "failed to create private durable state temporary file: {error}"
                )))
            }
        }
    }
    Err(DurableRunnerError::invalid(
        "failed to allocate a private durable state temporary file",
    ))
}

fn sensitive_key(key: &str, value: &Value) -> bool {
    let normalized = key.to_ascii_lowercase().replace(['-', '_'], "");
    if normalized == "tokenbudgetcontrol" {
        return !value.is_boolean();
    }
    if matches!(
        normalized.as_str(),
        "tokenbudget" | "tokensused" | "pretokens" | "posttokens"
    ) {
        return !value.is_number() && !value.is_null();
    }
    if matches!(
        normalized.as_str(),
        "inputtokens"
            | "outputtokens"
            | "cachereadtokens"
            | "cachewritetokens"
            // The qualified ACPX sidecar uses these numeric billing aliases.
            // Strings under the same names remain credentials, not counters.
            | "cachedreadtokens"
            | "cachedwritetokens"
            | "thoughttokens"
            | "totaltokens"
    ) {
        return !value.is_number();
    }
    let credential_name = [
        "value",
        "header",
        "production",
        "prod",
        "development",
        "dev",
        "test",
        "staging",
        "primary",
        "secondary",
    ]
    .iter()
    .find_map(|suffix| normalized.strip_suffix(suffix))
    .unwrap_or(&normalized);
    [
        "authorization",
        "authorizationcode",
        "bearer",
        "browsercode",
        "cookie",
        "connectionstring",
        "jwt",
        "loginurl",
        "password",
        "passwords",
        "passwd",
        "privatekey",
        "secret",
        "secrets",
        "token",
        "ticket",
        "apikey",
        "credential",
        "credentials",
    ]
    .iter()
    .any(|needle| credential_name.ends_with(needle))
}

fn protocol_authorization_boundary(key: &str, value: &Value) -> bool {
    key.eq_ignore_ascii_case("authorizationBoundary")
        && value.as_str().is_some_and(|boundary| {
            matches!(
                boundary,
                "company"
                    | "actor"
                    | "active_task"
                    | "grant"
                    | "governed_action"
                    | "lock"
                    | "revision"
            )
        })
}

fn sanitized_object_field(key: &str, value: &Value) -> Value {
    if protocol_authorization_boundary(key, value) {
        value.clone()
    } else if sensitive_key(key, value) {
        Value::String("[REDACTED]".to_owned())
    } else {
        sanitize_value(value)
    }
}

fn durable_semantics_changed_by_sanitization(original: &Value, sanitized: &Value) -> bool {
    match (original, sanitized) {
        (Value::Object(original), Value::Object(sanitized)) => {
            original.iter().any(|(key, value)| {
                let Some(sanitized_value) = sanitized.get(key) else {
                    return true;
                };
                let identity_or_validation_field = key == "id"
                    || key.ends_with("Id")
                    || key.ends_with("Ids")
                    || key.ends_with("Ref")
                    || key.ends_with("Refs")
                    || matches!(
                        key.as_str(),
                        "channel"
                            | "eventType"
                            | "idempotencyKey"
                            | "kind"
                            | "requestKind"
                            | "revision"
                            | "schema"
                            | "schemaVersion"
                            | "status"
                            | "textValidation"
                            | "type"
                    );
                if identity_or_validation_field && value != sanitized_value {
                    return true;
                }
                durable_semantics_changed_by_sanitization(value, sanitized_value)
            })
        }
        (Value::Array(original), Value::Array(sanitized)) => {
            original.len() != sanitized.len()
                || original.iter().zip(sanitized).any(|(original, sanitized)| {
                    durable_semantics_changed_by_sanitization(original, sanitized)
                })
        }
        _ => false,
    }
}

#[derive(Clone, Default, PartialEq)]
struct IdentityOutputBuffer {
    pending: BTreeMap<String, String>,
    streams: BTreeMap<String, IdentityOutputStream>,
}

#[derive(Clone, PartialEq)]
struct IdentityOutputStream {
    scope: String,
    item_id: Option<Value>,
    payload: Value,
    paths: Vec<String>,
}

impl std::fmt::Debug for IdentityOutputBuffer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("IdentityOutputBuffer { [REDACTED] }")
    }
}

impl IdentityOutputBuffer {
    fn redact(&mut self, stream: &str, payload: &Value, item_id: &str) -> Value {
        let Ok(key) = std::env::var("PAPERCLIP_AGENT_PRIVATE_KEY") else {
            return payload.clone();
        };
        if key.is_empty() {
            return payload.clone();
        }
        let result = self.redact_with_key(stream, payload, &key);
        if let Some(descriptor) = self.streams.get_mut(&Self::stream_key(stream, payload)) {
            descriptor.item_id = Some(json!(item_id));
        }
        result
    }

    fn stream_key(stream: &str, payload: &Value) -> String {
        json!([
            stream,
            payload.get("itemId"),
            payload.get("providerItemId"),
            payload.get("channel"),
            payload.get("stream")
        ])
        .to_string()
    }

    fn redact_with_key(&mut self, stream: &str, payload: &Value, key: &str) -> Value {
        let scope = stream.to_owned();
        let stream = Self::stream_key(stream, payload);
        let mut values = vec![key.to_owned(), key.trim().to_owned()];
        values.extend(
            key.lines()
                .filter(|line| !line.is_empty() && !line.starts_with("-----"))
                .map(str::to_owned),
        );
        values.sort_by_key(|value| std::cmp::Reverse(value.len()));
        let result = self.visit(&stream, "", payload, &values);
        let prefix = format!("{stream}.");
        let paths: Vec<String> = self
            .pending
            .keys()
            .filter(|path| path.starts_with(&prefix))
            .cloned()
            .collect();
        if paths.is_empty() {
            self.streams.remove(&stream);
        } else {
            let metadata = ["itemId", "providerItemId", "kind", "channel", "stream"]
                .iter()
                .filter_map(|key| {
                    payload
                        .get(*key)
                        .filter(|value| value.is_string())
                        .map(|value| ((*key).to_owned(), sanitize_value(value)))
                })
                .collect();
            self.streams.insert(
                stream,
                IdentityOutputStream {
                    scope,
                    item_id: None,
                    payload: Value::Object(metadata),
                    paths,
                },
            );
        }
        result
    }

    fn settle(&mut self, scope: &str, payload: &Value, whole_turn: bool) -> Value {
        let streams: Vec<String> = self
            .streams
            .iter()
            .filter(|(_, descriptor)| {
                (if whole_turn {
                    descriptor.scope.starts_with(scope)
                } else {
                    descriptor.scope == scope
                }) && (whole_turn
                    || payload.get("itemId").is_none()
                    || descriptor.payload.get("itemId").is_none()
                    || payload.get("itemId") == descriptor.payload.get("itemId"))
            })
            .map(|(stream, _)| stream.clone())
            .collect();
        let mut tails = Vec::new();
        for stream in streams {
            let descriptor = self.streams.remove(&stream).unwrap();
            let primary = descriptor
                .paths
                .iter()
                .find(|path| **path == format!("{stream}.text"))
                .or_else(|| descriptor.paths.first())
                .cloned();
            let mut text = String::new();
            for path in descriptor.paths {
                if let Some(held) = self.pending.remove(&path) {
                    if Some(&path) == primary.as_ref() {
                        text = if held.len() < 8 {
                            held
                        } else {
                            "[REDACTED]".to_owned()
                        };
                    }
                }
            }
            if !text.is_empty() {
                let mut tail_payload = descriptor.payload;
                tail_payload["text"] = json!(text);
                tails.push(json!({"itemId": descriptor.item_id, "payload": tail_payload}));
            }
        }
        let mut result = payload.clone();
        if !tails.is_empty() {
            let mut existing = result
                .get("outputTails")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            existing.extend(tails);
            result["outputTails"] = json!(existing);
        }
        result
    }

    fn visit(&mut self, path: &str, field: &str, value: &Value, secrets: &[String]) -> Value {
        match value {
            Value::Object(object) => Value::Object(
                object
                    .iter()
                    .map(|(key, child)| {
                        (
                            key.clone(),
                            self.visit(&format!("{path}.{key}"), key, child, secrets),
                        )
                    })
                    .collect(),
            ),
            Value::Array(array) => Value::Array(
                array
                    .iter()
                    .enumerate()
                    .map(|(index, child)| {
                        self.visit(&format!("{path}.{index}"), field, child, secrets)
                    })
                    .collect(),
            ),
            Value::String(chunk) if matches!(field, "text" | "delta" | "output" | "patch") => {
                let mut text = self.pending.remove(path).unwrap_or_default();
                text.push_str(chunk);
                for secret in secrets {
                    text = text.replace(secret, "[REDACTED]");
                }
                let mut held = 0;
                for secret in secrets {
                    for size in (held + 1..secret.len().min(text.len() + 1)).rev() {
                        if secret.is_char_boundary(size) && text.ends_with(&secret[..size]) {
                            held = size;
                            break;
                        }
                    }
                }
                if held > 0 {
                    let tail = text.split_off(text.len() - held);
                    self.pending.insert(path.to_owned(), tail);
                }
                Value::String(text)
            }
            other => other.clone(),
        }
    }
}

pub(crate) fn sanitize_value(value: &Value) -> Value {
    match value {
        Value::Object(object) => Value::Object(
            object
                .iter()
                .map(|(key, value)| (key.clone(), sanitized_object_field(key, value)))
                .collect(),
        ),
        Value::Array(values) => Value::Array(values.iter().map(sanitize_value).collect()),
        Value::String(value) => Value::String(redact_text(value)),
        value => value.clone(),
    }
}

fn is_external_assignment(event_type: &str, payload: &Value) -> bool {
    event_type == "external_provider.dispatch_requested"
        && payload.get("text").is_some_and(Value::is_string)
}

fn sanitize_event_payload(payload: &Value, full_assignment_text: bool) -> Value {
    let mut sanitized = sanitize_value(payload);
    if full_assignment_text {
        for field in ["text", "instructions"] {
            if let Some(text) = payload.get(field).and_then(Value::as_str) {
                sanitized[field] = Value::String(redact_sensitive_text_values(text));
            }
        }
    }
    sanitized
}

pub(crate) fn validate_external_assignment_payload(
    payload: &Value,
    max_frame_bytes: usize,
) -> Result<(), DurableRunnerError> {
    let redacted = sanitize_event_payload(payload, true);
    let bytes = serde_json::to_vec(&redacted)
        .map_err(|error| DurableRunnerError::invalid(error.to_string()))?
        .len();
    let budget = (max_frame_bytes / 2).saturating_sub(SECURE_EVENT_FRAME_HEADROOM_BYTES);
    if bytes > budget {
        return Err(DurableRunnerError::invalid(
            "External assignment exceeds the secure transport frame limit",
        ));
    }
    Ok(())
}

fn sanitize_bounded_display_value(value: &Value) -> Value {
    match value {
        Value::Object(object) => Value::Object(
            object
                .iter()
                .map(|(key, value)| {
                    let value = if protocol_authorization_boundary(key, value) {
                        value.clone()
                    } else if sensitive_key(key, value) {
                        Value::String("[REDACTED]".to_owned())
                    } else {
                        sanitize_bounded_display_value(value)
                    };
                    (key.clone(), value)
                })
                .collect(),
        ),
        Value::Array(values) => {
            Value::Array(values.iter().map(sanitize_bounded_display_value).collect())
        }
        Value::String(text) => Value::String(redact_sensitive_text_values(text)),
        value => value.clone(),
    }
}

fn preserve_bounded_display_content(
    event_type: &str,
    original: &Value,
    mut sanitized: Value,
) -> Result<Value, DurableRunnerError> {
    use crate::acpx_event_payload::{
        fit_redacted_display_to_length_bounds, has_bounded_rich_display_shape,
        validate_question_set,
    };

    // Rich display payloads are already closed and byte-bounded by their exact
    // protocol schemas. Applying a diagnostic preview cap again would silently
    // change complete output into a truncated artifact without its metadata.
    if has_bounded_rich_display_shape(event_type, original) {
        let mut preserved = sanitize_bounded_display_value(original);
        fit_redacted_display_to_length_bounds(event_type, &mut preserved);
        if !has_bounded_rich_display_shape(event_type, &preserved) {
            return Err(DurableRunnerError::invalid(
                "redacted display activity exceeds its schema bounds",
            ));
        }
        return Ok(preserved);
    }
    if matches!(
        event_type,
        "runtime_request.created" | "runtime_request.expired" | "runtime_request.cancelled"
    ) {
        if let Some(input) = original.pointer("/request/input") {
            if input.get("schema").and_then(Value::as_str) == Some("paperclip.question_set.v1") {
                validate_question_set(input)
                    .map_err(|error| DurableRunnerError::invalid(error.to_string()))?;
                let mut preserved = sanitize_bounded_display_value(input);
                if &preserved != input {
                    let description = preserved
                        .get("description")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    preserved["description"] = Value::String(format!(
                        "Sensitive values were redacted from this request.\n\n{description}"
                    ));
                }
                validate_question_set(&preserved)
                    .map_err(|error| DurableRunnerError::invalid(error.to_string()))?;
                if let Some(target) = sanitized.pointer_mut("/request/input") {
                    *target = preserved;
                }
            }
        }
    }
    Ok(sanitized)
}

/// A completed final answer is the reply the person receives. The generic
/// diagnostic preview cap would turn it into a cut-off copy, so keep its
/// complete redacted text when it fits comfortably inside one transport frame.
/// Otherwise the bounded preview remains, still marked as truncated.
fn preserve_final_agent_message_text(
    event_type: &str,
    original: &Value,
    sanitized: Value,
    max_frame_bytes: usize,
) -> Value {
    if event_type != "item.completed"
        || !matches!(
            original.get("kind").and_then(Value::as_str),
            Some("agentMessage" | "assistant_message")
        )
        || original.get("channel").and_then(Value::as_str) != Some("final")
    {
        return sanitized;
    }
    let Some(text) = original.get("text").and_then(Value::as_str) else {
        return sanitized;
    };
    let mut candidate = sanitized.clone();
    let Some(object) = candidate.as_object_mut() else {
        return sanitized;
    };
    object.insert(
        "text".to_owned(),
        Value::String(redact_sensitive_text_values(text)),
    );
    // Size the serialized payload, not the raw text: JSON escaping can double
    // the text, and the secure frame hex-encodes the encrypted envelope,
    // doubling it again. Keep the bounded preview unless the complete payload,
    // its envelope and the secure-frame wrapper all fit in one frame.
    let Ok(serialized_bytes) = serde_json::to_vec(&candidate).map(|bytes| bytes.len()) else {
        return sanitized;
    };
    let budget = (max_frame_bytes / 2).saturating_sub(SECURE_EVENT_FRAME_HEADROOM_BYTES);
    if serialized_bytes > budget {
        return sanitized;
    }
    candidate
}

/// Plaintext reserved for event envelope fields and the secure-frame wrapper.
const SECURE_EVENT_FRAME_HEADROOM_BYTES: usize = 4_096;
/// Must stay aligned with `MAX_SEMANTIC_INPUT_JSON_DEPTH` and `MAX_SEMANTIC_INPUT_JSON_NODES`
/// in `packages/paperclip-runner/src/contracts/semantic-input-bounds.ts`.
const MAX_SEMANTIC_INPUT_JSON_BYTES: usize = 480 * 1024;
const MAX_SEMANTIC_INPUT_JSON_DEPTH: usize = 64;
const MAX_SEMANTIC_INPUT_JSON_NODES: usize = 250_000;

fn validate_semantic_input_json_bounds(value: &Value) -> Result<(), DurableRunnerError> {
    let mut stack = vec![(0_usize, value)];
    let mut nodes: usize = 0;
    while let Some((depth, current)) = stack.pop() {
        nodes += 1;
        if depth > MAX_SEMANTIC_INPUT_JSON_DEPTH {
            return Err(DurableRunnerError::invalid(
                "semantic tool input exceeds the 64-level canonical JSON depth limit",
            ));
        }
        if nodes > MAX_SEMANTIC_INPUT_JSON_NODES {
            return Err(DurableRunnerError::invalid(
                "semantic tool input exceeds the 250,000 canonical JSON node limit",
            ));
        }
        match current {
            Value::Array(items) => {
                for item in items {
                    stack.push((depth + 1, item));
                }
            }
            Value::Object(map) => {
                for child in map.values() {
                    stack.push((depth + 1, child));
                }
            }
            _ => {}
        }
    }
    Ok(())
}

pub(crate) fn validate_semantic_tool_input(
    operation_id: &str,
    input: &Value,
) -> Result<Value, DurableRunnerError> {
    // This value is executed by the authority. Diagnostic preview limits and
    // redaction must never turn it into a different, apparently valid write.
    // Hex-encoded authenticated frames double JSON bytes. Reserve envelope
    // space below the 1 MiB wire cap before any effect can start.
    // Credential policy belongs to the harness. Only transport and canonical-JSON
    // bounds are enforced here; executed arguments must retain their original bytes.
    if serde_json::to_vec(input)
        .map_err(|_| DurableRunnerError::invalid("semantic tool input is not serializable"))?
        .len()
        > MAX_SEMANTIC_INPUT_JSON_BYTES
    {
        return Err(DurableRunnerError::invalid(
            "semantic tool input exceeds the 480 KiB encrypted transport limit",
        ));
    }
    validate_semantic_input_json_bounds(input)?;
    if matches!(operation_id, "paperclip_finish" | "paperclip_block")
        && input
            .get("summary")
            .and_then(Value::as_str)
            .is_some_and(|summary| summary.chars().count() > MAX_COMPLETION_SUMMARY_CHARS)
    {
        return Err(DurableRunnerError::invalid(
            "semantic completion summary exceeds the 12,000 character limit",
        ));
    }
    Ok(input.clone())
}

fn finalize_semantic_tool_input_payload(
    event_type: &str,
    original: &Value,
    mut sanitized: Value,
) -> Result<Value, DurableRunnerError> {
    if event_type != "semantic_tool.input" {
        return Ok(sanitized);
    }
    let Some(original_tool) = original.get("semantic_tool") else {
        return Ok(sanitized);
    };
    if original_tool.get("schema").and_then(Value::as_str) != Some("paperclip.prp.semantic_tool.v1")
        || original_tool.get("schemaVersion").and_then(Value::as_u64) != Some(1)
        || original_tool.get("phase").and_then(Value::as_str) != Some("input")
    {
        return Ok(sanitized);
    }
    let Some(operation_id) = original_tool.get("operationId").and_then(Value::as_str) else {
        return Ok(sanitized);
    };
    let Some(original_input) = original_tool.get("input") else {
        return Ok(sanitized);
    };
    let finalized_input = validate_semantic_tool_input(operation_id, original_input)?;
    let Some(sanitized_tool) = sanitized
        .get_mut("semantic_tool")
        .and_then(Value::as_object_mut)
    else {
        return Ok(sanitized);
    };
    let Some(content) = sanitized_tool
        .get_mut("content")
        .and_then(Value::as_object_mut)
    else {
        return Ok(sanitized);
    };
    content.insert(
        "digest".to_owned(),
        Value::String(semantic_value_digest(&finalized_input)),
    );
    sanitized_tool.insert("input".to_owned(), finalized_input);
    Ok(sanitized)
}

fn validate_semantic_tool_input_digest(
    event_type: &str,
    payload: &Value,
) -> Result<(), DurableRunnerError> {
    if event_type != "semantic_tool.input" {
        return Ok(());
    }
    let Some(semantic_tool) = payload.get("semantic_tool") else {
        return Ok(());
    };
    if semantic_tool.get("schema").and_then(Value::as_str) != Some("paperclip.prp.semantic_tool.v1")
        || semantic_tool.get("schemaVersion").and_then(Value::as_u64) != Some(1)
        || semantic_tool.get("phase").and_then(Value::as_str) != Some("input")
    {
        return Ok(());
    }
    let input = semantic_tool.get("input").ok_or_else(|| {
        DurableRunnerError::invalid("semantic tool input event omitted its input")
    })?;
    let digest = semantic_tool
        .get("content")
        .and_then(|content| content.get("digest"))
        .and_then(Value::as_str)
        .ok_or_else(|| {
            DurableRunnerError::invalid("semantic tool input event omitted its content digest")
        })?;
    if digest != semantic_value_digest(input) {
        return Err(DurableRunnerError::invalid(
            "semantic tool input content digest does not match its transmitted input",
        ));
    }
    Ok(())
}

pub(crate) fn redact_text(input: &str) -> String {
    // Cutting a secret first leaves an unmatchable plaintext fragment.
    let redacted = redact_sensitive_text_values(input);
    let input = redacted.as_str();
    let (bounded, truncated) = if input.len() > 4096 {
        let boundary = input
            .char_indices()
            .map(|(index, _)| index)
            .take_while(|index| *index <= 4096)
            .last()
            .unwrap_or(0);
        (&input[..boundary], true)
    } else {
        (input, false)
    };
    let mut redacted = bounded.to_owned();
    if truncated {
        redacted.push_str("…[truncated]");
    }
    redacted
}

pub(crate) fn redact_agent_identity_text(input: &str) -> String {
    let Ok(key) = std::env::var("PAPERCLIP_AGENT_PRIVATE_KEY") else {
        return input.to_owned();
    };
    if key.is_empty() {
        return input.to_owned();
    }
    let escaped = serde_json::to_string(&key).unwrap_or_default();
    let mut result = input.replace(&key, "[REDACTED]");
    if escaped.len() > 2 {
        result = result.replace(&escaped[1..escaped.len() - 1], "[REDACTED]");
    }
    for line in key
        .lines()
        .filter(|line| !line.is_empty() && !line.starts_with("-----"))
    {
        result = result.replace(line, "[REDACTED]");
    }
    result
}

pub(crate) fn redact_sensitive_text_values(input: &str) -> String {
    let identity_redacted = redact_agent_identity_text(input);
    let input = identity_redacted.as_str();
    let normalized = input.to_ascii_lowercase();
    let bytes = normalized.as_bytes();
    let mut ranges: Vec<(usize, usize)> = Vec::new();

    let is_name_byte = |value: u8| value.is_ascii_alphanumeric() || value == b'_' || value == b'-';
    let is_value_end = |value: u8| {
        value.is_ascii_whitespace() || matches!(value, b',' | b';' | b'&' | b')' | b']' | b'}')
    };
    // Preserve one sentence-final period, never an embedded/repeated dot or
    // quoted value content. Even a credential ending here remains fully masked
    // apart from this punctuation character. JWT validation uses this same
    // boundary so a sentence period cannot hide an otherwise valid JWT.
    let without_sentence_period = |start: usize, end: usize| {
        if end > start + 1
            && bytes[end - 1] == b'.'
            && bytes[end - 2] != b'.'
            && bytes
                .get(end)
                .is_none_or(|value| value.is_ascii_whitespace())
        {
            end - 1
        } else {
            end
        }
    };
    let value_end = |start: usize| {
        let mut end = start;
        while end < bytes.len() && !is_value_end(bytes[end]) {
            end += 1;
        }
        without_sentence_period(start, end)
    };
    let quoted_value_start = |start: usize| {
        let mut quote_index = start;
        while quote_index < bytes.len() && bytes[quote_index] == b'\\' {
            quote_index += 1;
        }
        if quote_index < bytes.len() && matches!(bytes[quote_index], b'\'' | b'"') {
            (
                quote_index + 1,
                Some((bytes[quote_index], quote_index - start)),
            )
        } else {
            (start, None)
        }
    };
    let quoted_value_end = |start: usize, quote: (u8, usize)| {
        let (quote, delimiter_backslashes) = quote;
        let scan_end = bytes.len();
        let starts_independent_credential_line = |index: usize| {
            if !bytes
                .get(index)
                .is_some_and(|value| matches!(value, b'\r' | b'\n'))
            {
                return false;
            }
            let mut line_start = index + 1;
            if bytes[index] == b'\r' && bytes.get(line_start) == Some(&b'\n') {
                line_start += 1;
            }
            let line_end = (line_start..scan_end)
                .find(|candidate| matches!(bytes[*candidate], b'\r' | b'\n'))
                .unwrap_or(scan_end);
            let words = normalized[line_start..line_end]
                .split_ascii_whitespace()
                .collect::<Vec<_>>();
            (words.first() == Some(&"bearer") && words.len() >= 2)
                || (words.first() == Some(&"request")
                    && words.get(1) == Some(&"failed")
                    && words.get(2) == Some(&"with")
                    && words.get(3) == Some(&"bearer")
                    && words.len() >= 5)
        };
        let mut end = start;
        let mut provisional_end = None;
        let mut unsafe_after_provisional = false;
        while end < scan_end {
            if bytes[end] == quote {
                let preceding_backslashes = bytes[..end]
                    .iter()
                    .rev()
                    .take_while(|value| **value == b'\\')
                    .count();
                let after_delimiter = end.saturating_add(1);
                if preceding_backslashes == delimiter_backslashes {
                    let candidate_end = end - delimiter_backslashes;
                    if after_delimiter >= scan_end
                        || matches!(
                            bytes[after_delimiter],
                            b',' | b';' | b'&' | b')' | b']' | b'}'
                        )
                    {
                        return candidate_end;
                    }
                    if starts_independent_credential_line(after_delimiter) {
                        return candidate_end;
                    }
                    if matches!(bytes[after_delimiter], b'\r' | b'\n') {
                        // A quote immediately before a literal newline can be
                        // an embedded fragment rather than the true delimiter.
                        // Keep scanning for a later same-depth close and fail
                        // closed through the bounded diagnostic if none exists.
                        provisional_end = None;
                        unsafe_after_provisional = true;
                    } else if bytes[after_delimiter].is_ascii_whitespace() {
                        provisional_end = Some(candidate_end);
                        unsafe_after_provisional = false;
                    } else {
                        unsafe_after_provisional = true;
                    }
                }
            }
            end += 1;
        }
        // A quote followed by whitespace normally closes a value and preserves
        // useful trailing context. Keep it only when no later same-depth quote
        // contradicts it. Literal newlines can occur inside provider-controlled
        // credentials, so an unterminated malformed value fails closed through
        // the complete bounded diagnostic rather than exposing a later line.
        provisional_end
            .filter(|_| !unsafe_after_provisional)
            .unwrap_or(scan_end)
    };
    let is_redaction_marker = |start: usize, quote: Option<(u8, usize)>| {
        let marker_len = if normalized[start..].starts_with("[redacted]") {
            "[redacted]".len()
        } else if normalized[start..].starts_with("***redacted***") {
            "***redacted***".len()
        } else {
            return false;
        };
        let after = start + marker_len;
        if after == bytes.len() {
            return true;
        }
        match quote {
            Some((delimiter, backslashes)) => {
                let quote_pos = after.saturating_add(backslashes);
                quote_pos < bytes.len()
                    && bytes[after..quote_pos].iter().all(|value| *value == b'\\')
                    && bytes[quote_pos] == delimiter
                    && bytes
                        .get(quote_pos + 1)
                        .is_none_or(|value| is_value_end(*value))
            }
            None => {
                if is_value_end(bytes[after])
                    || (bytes[after] == b'.'
                        && bytes
                            .get(after + 1)
                            .is_none_or(|next| next.is_ascii_whitespace()))
                {
                    return true;
                }
                let mut quote_pos = after;
                while quote_pos < bytes.len() && bytes[quote_pos] == b'\\' {
                    quote_pos += 1;
                }
                quote_pos < bytes.len()
                    && matches!(bytes[quote_pos], b'\'' | b'"')
                    && bytes
                        .get(quote_pos + 1)
                        .is_none_or(|value| is_value_end(*value))
            }
        }
    };

    // PEM private keys are multiline values, so the ordinary assignment scanner
    // cannot safely stop at whitespace. Redact the complete block, including an
    // unterminated block whose remaining bytes must be treated as key material.
    let mut pem_search_start = 0;
    while let Some(relative_start) = normalized[pem_search_start..].find("-----begin ") {
        let begin = pem_search_start + relative_start;
        let header_end = (begin..bytes.len())
            .find(|index| {
                matches!(bytes[*index], b'\n' | b'\r')
                    || (bytes[*index] == b'\\'
                        && bytes
                            .get((*index).saturating_add(1))
                            .is_some_and(|value| matches!(value, b'n' | b'r')))
            })
            .unwrap_or(bytes.len());
        let label_start = begin + "-----begin ".len();
        let Some(label) = normalized[label_start..header_end]
            .trim_end()
            .strip_suffix("-----")
            .map(str::trim)
            .filter(|label| label.contains("private key"))
        else {
            pem_search_start = header_end.saturating_add(1).min(bytes.len());
            continue;
        };
        let end_marker = format!("-----end {label}-----");
        let end = normalized[header_end..]
            .find(&end_marker)
            .map(|offset| header_end + offset + end_marker.len())
            .unwrap_or(bytes.len());
        ranges.push((begin, end));
        pem_search_start = end;
    }

    // Provider errors sometimes echo a credential without a field name.
    // Retain only high-confidence public token prefixes here; generic dotted
    // strings are handled schema-aware at the server boundary so PRP
    // discriminators are never mistaken for credentials in durable state.
    for (prefix, minimum_suffix_length) in [
        ("sk-", 12),
        ("ghp_", 20),
        ("gho_", 20),
        ("ghu_", 20),
        ("ghs_", 20),
        ("ghr_", 20),
        ("github_pat_", 20),
    ] {
        for (start, _) in normalized.match_indices(prefix) {
            if start > 0 && is_name_byte(bytes[start - 1]) {
                continue;
            }
            let mut end = start + prefix.len();
            while end < bytes.len() && is_name_byte(bytes[end]) {
                end += 1;
            }
            if end - (start + prefix.len()) >= minimum_suffix_length {
                ranges.push((start, end));
            }
        }
    }

    let is_jwt_byte = |value: u8| is_name_byte(value) || value == b'.';
    let mut jwt_start = 0;
    while jwt_start < bytes.len() {
        while jwt_start < bytes.len() && !is_jwt_byte(bytes[jwt_start]) {
            jwt_start += 1;
        }
        let mut jwt_end = jwt_start;
        while jwt_end < bytes.len() && is_jwt_byte(bytes[jwt_end]) {
            jwt_end += 1;
        }
        let candidate_end = without_sentence_period(jwt_start, jwt_end);
        if candidate_end > jwt_start {
            let candidate = &input[jwt_start..candidate_end];
            let segments = candidate.split('.').collect::<Vec<_>>();
            let json_header = URL_SAFE_NO_PAD
                .decode(segments[0])
                .ok()
                .and_then(|decoded| serde_json::from_slice::<Value>(&decoded).ok())
                .is_some_and(|header| header.get("alg").is_some_and(Value::is_string));
            if (candidate.starts_with("eyJ") || json_header)
                && matches!(segments.len(), 3 | 5)
                && segments.iter().all(|segment| {
                    segment.len() >= 8
                        && segment.bytes().all(|value| {
                            value.is_ascii_alphanumeric() || matches!(value, b'_' | b'-')
                        })
                })
            {
                ranges.push((jwt_start, candidate_end));
            }
        }
        jwt_start = jwt_end.saturating_add(1);
    }

    // Bearer credentials can appear outside a named header in provider errors.
    for (start, _) in normalized.match_indices("bearer") {
        let before_is_name = start > 0 && is_name_byte(bytes[start - 1]);
        let mut value_start = start + "bearer".len();
        if before_is_name || value_start >= bytes.len() || !bytes[value_start].is_ascii_whitespace()
        {
            continue;
        }
        while value_start < bytes.len() && bytes[value_start].is_ascii_whitespace() {
            value_start += 1;
        }
        let (value_start, quote) = quoted_value_start(value_start);
        if is_redaction_marker(value_start, quote) {
            continue;
        }
        let end = quote.map_or_else(
            || {
                let end = value_end(value_start);
                if end > value_start && matches!(bytes[end - 1], b'\'' | b'"') {
                    let mut delimiter_start = end - 1;
                    while delimiter_start > value_start && bytes[delimiter_start - 1] == b'\\' {
                        delimiter_start -= 1;
                    }
                    delimiter_start
                } else {
                    end
                }
            },
            |quote| quoted_value_end(value_start, quote),
        );
        let candidate = &input[value_start..end];
        // A bare "bearer token" or "bearer authentication" is ordinary prose.
        // Quoted values, opaque formats, and long values indicate credentials;
        // explicit Authorization fields are independently redacted below.
        let prose_term = matches!(
            candidate
                .trim_end_matches(['.', ',', ';', ':', '!', '?'])
                .to_ascii_lowercase()
                .as_str(),
            "token"
                | "tokens"
                | "authentication"
                | "authorization"
                | "credential"
                | "credentials"
                | "scheme"
                | "schemes"
                | "flow"
                | "flows"
        );
        if end > value_start && (quote.is_some() || !prose_term) {
            ranges.push((value_start, end));
        }
    }

    // Redact only assignment values. Words such as "authorization" in a
    // provider diagnostic are useful context and are not secrets by themselves.
    let sensitive_keys = [
        "authorization",
        "authorization code",
        "authorization-code",
        "authorization_code",
        "authorizationcode",
        "api key",
        "api-key",
        "api_key",
        "apikey",
        "browser code",
        "browser-code",
        "browser_code",
        "browsercode",
        "connection string",
        "connection-string",
        "connection_string",
        "connectionstring",
        "cookie",
        "credential",
        "jwt",
        "login url",
        "login-url",
        "login_url",
        "loginurl",
        "password",
        "passwd",
        "private key",
        "private-key",
        "private_key",
        "privatekey",
        "secret",
        "ticket",
        "token",
    ];
    let mut sensitive_key_matches = Vec::new();
    for key in sensitive_keys {
        for (start, _) in normalized.match_indices(key) {
            sensitive_key_matches.push((start, key));
        }
    }
    // Process candidates in diagnostic order rather than key-list order. Once
    // an earlier field claims its value range, credential-shaped text inside
    // that value cannot be reinterpreted as another field on this pass.
    sensitive_key_matches.sort_unstable_by(|(left_start, left_key), (right_start, right_key)| {
        left_start
            .cmp(right_start)
            .then_with(|| right_key.len().cmp(&left_key.len()))
    });
    for (start, key) in sensitive_key_matches {
        if ranges
            .iter()
            .any(|(range_start, range_end)| start >= *range_start && start < *range_end)
        {
            continue;
        }
        let key_is_compound = start > 0 && is_name_byte(bytes[start - 1]);
        let mut separator = start + key.len();
        // Match the full sensitive name or a compound identifier that ends
        // with it (for example OPENAI_API_KEY or proxyAuthorization).
        if separator < bytes.len() && is_name_byte(bytes[separator]) {
            continue;
        }
        // Serialized diagnostics commonly quote object keys before the
        // assignment separator: {"access_token":"..."}.
        while separator < bytes.len() && bytes[separator] == b'\\' {
            separator += 1;
        }
        if separator < bytes.len() && matches!(bytes[separator], b'\'' | b'"') {
            separator += 1;
        }
        let key_is_quoted = separator > start + key.len();
        let whitespace_start = separator;
        while separator < bytes.len() && bytes[separator].is_ascii_whitespace() {
            separator += 1;
        }
        let has_assignment_separator =
            separator < bytes.len() && matches!(bytes[separator], b':' | b'=');
        // Provider diagnostics also use shell-style `token value` pairs.
        // Keep free-form authorization prose visible; only explicit Bearer
        // and Basic scheme/value pairs use whitespace as their separator.
        let authorization_scheme_start = quoted_value_start(separator).0;
        let has_authorization_scheme = ["bearer", "basic"].iter().any(|scheme| {
            normalized[authorization_scheme_start..].starts_with(scheme)
                && authorization_scheme_start + scheme.len() < bytes.len()
                && bytes[authorization_scheme_start + scheme.len()].is_ascii_whitespace()
        });
        // Whitespace alone in prose is not an assignment: "secret storage"
        // and "credential handling" describe work, not credential values.
        // Shell options, compound field names, and authorization schemes still
        // have an unambiguous field/value relationship.
        let mut name_start = start;
        while name_start > 0 && is_name_byte(bytes[name_start - 1]) {
            name_start -= 1;
        }
        let full_name = &input[name_start..start + key.len()];
        let is_cli_key = full_name.starts_with('-')
            && (name_start == 0 || bytes[name_start - 1].is_ascii_whitespace());
        let is_compound_field = key_is_compound
            && (full_name.contains('_')
                || full_name.chars().any(|value| value.is_ascii_uppercase()));
        // Opaque values in diagnostic key/value pairs remain masked. Plain
        // words such as "secret manager" do not establish an assignment.
        let (candidate_start, candidate_quote) = quoted_value_start(separator);
        let candidate_end = value_end(candidate_start);
        // Uppercase symbolic acceptance markers in prose are not evidence of
        // credentials. Explicit assignments and flags still mask any value.
        let opaque_value = !input[candidate_start..candidate_end]
            .bytes()
            .any(|value| value.is_ascii_uppercase())
            && (candidate_quote.is_some()
                || (candidate_end.saturating_sub(candidate_start) >= 8
                    && bytes[candidate_start..candidate_end].iter().any(|value| {
                        value.is_ascii_digit() || matches!(value, b'_' | b'-' | b'/' | b'+' | b'=')
                    })))
            && !match candidate_quote {
                Some((quote, 0)) => {
                    is_ordinary_quoted_title(key, &input[candidate_start..], char::from(quote))
                }
                Some(_) => false,
                None => is_ordinary_adjacent_value(key, &input[candidate_start..candidate_end]),
            };
        let has_whitespace_separator = separator > whitespace_start
            && (is_compound_field
                || is_cli_key
                || opaque_value
                || (key == "authorization" && has_authorization_scheme));
        if !has_assignment_separator && !has_whitespace_separator {
            continue;
        }
        let is_prose_label =
            has_assignment_separator && bytes[separator] == b':' && !key_is_quoted && !is_cli_key;
        let mut value_start = if has_assignment_separator {
            separator + 1
        } else {
            separator
        };
        if is_prose_label {
            value_start += closing_emphasis_length(&input[value_start..]);
        }
        let label_end = value_start;
        while value_start < bytes.len() && bytes[value_start].is_ascii_whitespace() {
            value_start += 1;
        }
        let marker_length = if is_prose_label && value_start > label_end {
            list_marker_length(
                &input[value_start..],
                input[label_end..value_start].contains(['\n', '\r']),
            )
        } else {
            0
        };
        value_start += marker_length;
        let (next_value_start, mut quote) = quoted_value_start(value_start);
        value_start = next_value_start;
        if is_prose_label
            && quote.is_none()
            && input[label_end..].starts_with(char::is_whitespace)
            && if marker_length > 0 {
                is_ordinary_list_item(key, key_is_compound, &input[value_start..])
            } else {
                is_ordinary_labelled_value(key, key_is_compound, &input[value_start..])
            }
        {
            continue;
        }
        if marker_length > 0
            && quote.is_some_and(|(quote, backslashes)| {
                backslashes == 0
                    && is_ordinary_quoted_list_item(key, &input[value_start..], char::from(quote))
            })
        {
            continue;
        }
        let mut recognized_authorization_scheme = false;
        if key == "authorization" {
            for scheme in ["bearer", "basic"] {
                if !normalized[value_start..].starts_with(scheme) {
                    continue;
                }
                let after_scheme = value_start + scheme.len();
                if after_scheme >= bytes.len() || !bytes[after_scheme].is_ascii_whitespace() {
                    continue;
                }
                recognized_authorization_scheme = true;
                value_start = after_scheme;
                while value_start < bytes.len() && bytes[value_start].is_ascii_whitespace() {
                    value_start += 1;
                }
                if quote.is_none() {
                    (value_start, quote) = quoted_value_start(value_start);
                }
                break;
            }
        }
        if is_redaction_marker(value_start, quote) {
            continue;
        }
        let end = if let Some(quote) = quote {
            quoted_value_end(value_start, quote)
        } else if key == "authorization"
            && has_assignment_separator
            && !recognized_authorization_scheme
        {
            let mut end = value_start;
            while end < bytes.len() && !matches!(bytes[end], b'\n' | b'\r' | b',' | b';' | b'&') {
                end += 1;
            }
            without_sentence_period(value_start, end)
        } else {
            value_end(value_start)
        };
        if end > value_start {
            ranges.push((value_start, end));
        }
    }

    if ranges.is_empty() {
        return input.to_owned();
    }
    ranges.sort_unstable();
    let mut merged: Vec<(usize, usize)> = Vec::with_capacity(ranges.len());
    for (start, end) in ranges {
        if let Some((_, previous_end)) = merged.last_mut() {
            if start <= *previous_end {
                *previous_end = (*previous_end).max(end);
                continue;
            }
        }
        merged.push((start, end));
    }
    let mut output = String::with_capacity(input.len());
    let mut cursor = 0;
    for (start, end) in merged {
        output.push_str(&input[cursor..start]);
        output.push_str("[REDACTED]");
        cursor = end;
    }
    output.push_str(&input[cursor..]);
    output
}

fn current_timestamp() -> Result<String, DurableRunnerError> {
    let duration = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| {
            DurableRunnerError::invalid(format!("system clock is invalid: {error}"))
        })?;
    let total_seconds = i64::try_from(duration.as_secs())
        .map_err(|_| DurableRunnerError::invalid("system clock value overflowed"))?;
    let days = total_seconds.div_euclid(86_400);
    let second_of_day = total_seconds.rem_euclid(86_400);
    let shifted = days + 719_468;
    let era = shifted.div_euclid(146_097);
    let day_of_era = shifted - era * 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let mut year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_prime = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_prime + 2) / 5 + 1;
    let month = month_prime + if month_prime < 10 { 3 } else { -9 };
    year += i64::from(month <= 2);
    if !(0..=9999).contains(&year) {
        return Err(DurableRunnerError::invalid(
            "system clock is outside the supported RFC 3339 range",
        ));
    }
    let hour = second_of_day / 3600;
    let minute = second_of_day % 3600 / 60;
    let second = second_of_day % 60;
    Ok(format!(
        "{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{:03}Z",
        duration.subsec_millis()
    ))
}

#[cfg(test)]
mod tests {
    #[test]
    fn keeps_a_long_plan_proposal_whole_past_the_display_preview_bound() {
        use super::*;
        let markdown = format!("# Plan\n{}", "- step\n".repeat(2_000).trim_end());
        assert!(markdown.len() > 4096);
        let payload = json!({
            "schema": "paperclip.plan.proposed.v1",
            "proposalId": "plan-1",
            "status": "completed",
            "markdown": markdown,
            "source": "codex_plan_item",
        });
        let stored =
            preserve_bounded_display_content("plan.proposed", &payload, sanitize_value(&payload))
                .unwrap();
        assert_eq!(stored["markdown"].as_str(), Some(markdown.as_str()));
    }

    #[test]
    fn governance_display_records_survive_the_durable_writer_unchanged() {
        use super::*;
        let review = crate::governance_events::codex_safety_review_payload(
            "item/autoApprovalReview/completed",
            &json!({
                "reviewId": "review-1",
                "targetItemId": "exec-1",
                "decisionSource": "agent",
                "review": {"status": "approved", "riskLevel": "low", "userAuthorization": "high", "rationale": "Generated output."},
                "action": {"type": "command", "source": "shell", "command": "rm -rf build", "cwd": "/work"},
            }),
        );
        let hook = crate::governance_events::codex_hook_payload(
            "hook/completed",
            &json!({"run": {
                "id": "pre-tool-use:0:/x/config.toml", "eventName": "preToolUse", "executionMode": "sync",
                "scope": "turn", "sourcePath": "/x/config.toml", "source": "user", "status": "blocked",
                "startedAt": 1, "durationMs": 41, "entries": [{"kind": "feedback", "text": "Append-only."}],
            }}),
        );
        for (event_type, payload) in [
            ("safety.review.completed", review),
            ("hook.completed", hook),
        ] {
            // Native Codex records also carry the provider label.
            let mut labelled = payload.clone();
            labelled["provider"] = json!("codex");
            for candidate in [payload, labelled] {
                let preserved = preserve_bounded_display_content(
                    event_type,
                    &candidate,
                    sanitize_value(&candidate),
                )
                .unwrap_or_else(|error| panic!("{event_type} was rejected: {error:?}"));
                assert_eq!(
                    preserved, candidate,
                    "{event_type} changed in the durable writer"
                );
                assert!(!durable_semantics_changed_by_sanitization(
                    &candidate, &preserved
                ));
            }
        }
    }

    #[test]
    fn identity_delta_redaction_buffers_every_split_and_never_serializes_pending_material() {
        use super::*;
        let key = "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIExamplePrivateMaterial\n-----END PRIVATE KEY-----\n";
        let body = key.lines().nth(1).unwrap();
        for split in 1..body.len() {
            let mut buffer = IdentityOutputBuffer::default();
            let first = buffer.redact_with_key(
                "envelope-item",
                &json!({"itemId": "item-1", "text": &body[..split], "update": {"delta": &body[..split]}}),
                key,
            );
            let other = buffer.redact_with_key(
                "envelope-item",
                &json!({"itemId": "item-2", "text": "ordinary output\n"}),
                key,
            );
            assert_eq!(other["text"], "ordinary output\n");
            let second = buffer.redact_with_key(
                "envelope-item",
                &json!({"itemId": "item-1", "text": &body[split..], "update": {"delta": &body[split..]}}),
                key,
            );
            assert_eq!(first["text"], "");
            assert_eq!(second["text"], "[REDACTED]");
            assert_eq!(second["update"]["delta"], "[REDACTED]");
        }
        let mut state = DurableState::new(&config(PathBuf::from("/unused")));
        state
            .identity_output
            .redact_with_key("item", &json!({"text": &body[..20]}), key);
        assert!(!serde_json::to_string(&state).unwrap().contains(&body[..20]));
        assert!(!format!("{state:?}").contains(&body[..20]));
    }

    #[test]
    fn identity_output_settles_item_and_turn_tails_without_retaining_fragments() {
        let key = "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEITestSecretMaterialForAnAgentIdentity\n-----END PRIVATE KEY-----\n";
        let mut output = IdentityOutputBuffer::default();
        assert_eq!(
            output.redact_with_key(
                "turn:item",
                &json!({"itemId": "one", "kind": "reasoning", "text": "Thinking-"}),
                key
            )["text"],
            "Thinking"
        );
        let settled = output.settle("turn:item", &json!({"itemId": "one"}), false);
        assert_eq!(settled["outputTails"][0]["payload"]["text"], "-");
        assert!(output.pending.is_empty());
        assert!(output.streams.is_empty());
        output.redact_with_key("turn:other", &json!({"text": &key[..42]}), key);
        let settled = output.settle("turn:", &json!({"status": "completed"}), true);
        assert_eq!(settled["outputTails"][0]["payload"]["text"], "[REDACTED]");
        assert!(output.pending.is_empty());
        assert!(output.streams.is_empty());
    }

    use std::time::Duration;

    use super::*;

    fn config(state_dir: PathBuf) -> DurableRunnerConfig {
        DurableRunnerConfig {
            connect_url: "ws://127.0.0.1:3000/api/runner/v1/connect/run_1".to_owned(),
            ca_bundle_path: None,
            state_dir,
            runner_instance_id: "runner_1".to_owned(),
            environment_lease_id: "environment_1".to_owned(),
            run_id: "run_1".to_owned(),
            normalized_session_id: "session_1".to_owned(),
            turn_id: "turn_1".to_owned(),
            item_id: "item_1".to_owned(),
            runner_version: "0.0.0".to_owned(),
            runner_digest: "sha256:test".to_owned(),
            acpx_launch_profile: None,
            opencode_launch_profile: None,
            cursor_cloud_launch_profile: None,
            max_outbox_bytes: 16_384,
            p0_reserve_bytes: 4096,
            max_frame_bytes: 65_536,
            reconnect_delay: Duration::from_millis(1),
            reconnect_grace: None,
            max_runtime: Duration::from_secs(1),
            turn_scoped: false,
            controller_silence: crate::durable::DEFAULT_CONTROLLER_SILENCE,
        }
    }

    fn command(id: &str, sequence: u64) -> Command {
        Command {
            schema: "paperclip.prp.command.v1".to_owned(),
            command_id: id.to_owned(),
            controller_seq: sequence,
            command_type: "session.open".to_owned(),
            issued_at: "2026-08-24T00:00:00.000Z".to_owned(),
            deadline_at: None,
            precondition: None,
            payload: json!({}),
        }
    }

    #[test]
    fn external_assignment_text_is_redacted_and_bound_to_its_event_receipt() {
        let config = config(PathBuf::from("unused"));
        let mut state = DurableState::new(&config);
        let event_type = "external_provider.dispatch_requested";
        let payload = json!({
            "text": format!("{}\nCurrent request.", "Previous message. ".repeat(300)),
            "instructions": format!("{}\nAuthorization: Bearer synthetic-provider-secret\nFinish the assignment.", "Background. ".repeat(420)),
        });
        state
            .enqueue_executor_event(
                &config,
                "offer-1".to_owned(),
                event_type.to_owned(),
                EventPriority::P0,
                payload.clone(),
            )
            .unwrap();

        let saved = &state.outbox[0].envelope["payload"]["payload"];
        assert_eq!(saved["text"], payload["text"]);
        assert!(saved["instructions"]
            .as_str()
            .unwrap()
            .ends_with("Authorization: Bearer [REDACTED]\nFinish the assignment."));
        assert!(state
            .has_executor_event_receipt("offer-1", event_type, EventPriority::P0, &payload)
            .unwrap());

        let mut changed = payload.clone();
        changed["text"] = json!(format!(
            "{}\nDifferent request.",
            "Previous message. ".repeat(300)
        ));
        assert!(state
            .has_executor_event_receipt("offer-1", event_type, EventPriority::P0, &changed)
            .is_err());

        let legacy = json!({
            "fingerprint": executor_event_fingerprint(event_type, EventPriority::P0, &payload, false),
            "sourceSeq": 1,
        });
        state.executor_event_receipts.insert(
            "offer-1".to_owned(),
            serde_json::from_value(legacy).unwrap(),
        );
        assert!(state
            .has_executor_event_receipt("offer-1", event_type, EventPriority::P0, &payload)
            .unwrap());
    }

    // Section G: every runner event carries the runner process generation, so
    // a consumer can record an earlier generation's events as history.
    #[test]
    fn stamps_every_event_with_the_runner_process_generation() {
        let directory = temporary_directory("event-generation");
        let _ = fs::remove_dir_all(&directory);
        let config = config(directory.clone());
        let store = DurableStateStore::new(&directory).unwrap();
        let (mut first, recovered) = store.load_or_create(&config).unwrap();
        assert!(!recovered);
        assert_eq!(first.generation, 1);
        first
            .enqueue_event(&config, "harness.ready", EventPriority::P1, json!({}))
            .unwrap();
        assert_eq!(first.outbox[0].envelope["payload"]["generation"], 1);
        store.save(&first).unwrap();

        // A restarted runner process starts the next generation. Events it
        // still has to deliver keep the generation that emitted them.
        let (mut second, recovered) = store.load_or_create(&config).unwrap();
        assert!(recovered);
        // Loading alone never changes state; the runner starts the generation.
        assert_eq!(second.generation, 1);
        second.begin_recovered_generation();
        assert_eq!(second.generation, 2);
        second
            .enqueue_event(&config, "harness.ready", EventPriority::P1, json!({}))
            .unwrap();
        assert_eq!(second.outbox[0].envelope["payload"]["generation"], 1);
        assert_eq!(second.outbox[1].envelope["payload"]["generation"], 2);

        // State saved before the field existed loads as generation 0, so its
        // next process is generation 1.
        let mut legacy = serde_json::to_value(&second).unwrap();
        legacy.as_object_mut().unwrap().remove("generation");
        store
            .save(&serde_json::from_value::<DurableState>(legacy).unwrap())
            .unwrap();
        let (mut upgraded, _) = store.load_or_create(&config).unwrap();
        assert_eq!(upgraded.generation, 0);
        upgraded.begin_recovered_generation();
        assert_eq!(upgraded.generation, 1);
        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn diagnostic_credentials_remain_masked_without_prose_false_positives() {
        let jwt = format!(
            "{}.abcdefghijk.abcdefghijkl",
            URL_SAFE_NO_PAD.encode(br#" {"alg":"HS256","typ":"JWT"}"#)
        );
        assert_eq!(redact_text(&jwt), "[REDACTED]");
        assert_eq!(redact_text("Bearer abcdefghijkl"), "Bearer [REDACTED]");
        assert_eq!(
            redact_text("request failed token secret-value"),
            "request failed token [REDACTED]"
        );
        assert_eq!(
            redact_text("Use a secret manager for credential handling and bearer authentication."),
            "Use a secret manager for credential handling and bearer authentication."
        );
        assert_eq!(
            sanitize_value(
                &json!({"authorizationHeader": "abcdefghijkl", "apiKeyProduction": "sensitivevalue", "credentialHandling": "harness"})
            ),
            json!({"authorizationHeader": "[REDACTED]", "apiKeyProduction": "[REDACTED]", "credentialHandling": "harness"})
        );
    }

    #[test]
    fn session_goal_commands_require_and_accept_the_v2_schema() {
        let mut goal = command("goal-command", 1);
        goal.command_type = "session.goal.set".to_owned();
        assert!(goal.validate().is_err());
        goal.schema = "paperclip.prp.command.v2".to_owned();
        assert!(goal.validate().is_ok());
    }

    fn temporary_directory(label: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "paperclip-runner-durable-{label}-{}",
            std::process::id()
        ))
    }

    #[test]
    fn warm_transition_snapshot_is_exact_and_never_a_legacy_state() {
        let directory = temporary_directory("warm-transition-binding");
        let _ = fs::remove_dir_all(&directory);
        let mut old = config(directory.clone());
        old.runner_digest = format!("sha256:{}", "a".repeat(64));
        let mut next = old.clone();
        next.run_id = "run_2".to_owned();
        next.turn_id = "turn_2".to_owned();
        next.item_id = "item_2".to_owned();
        let mut attach = command("attach_exact", 1);
        attach.command_type = "run.attach".to_owned();
        attach.payload = json!({"paperclipNextAuthority": {
            "identity": WarmRunIdentity::from_config(&next),
            "connection": {"mode": "connect", "connectUrl": next.connect_url},
        }});
        let mut state = DurableState::new(&old);
        state.begin_command(&attach).unwrap();
        let result = state
            .complete_command(&attach, json!({"status": "attached"}))
            .unwrap();
        let receipt = WarmRunTransition::new(
            &old,
            &next,
            &attach,
            &result,
            0,
            "lease_exact".to_owned(),
            1_800_000_000_000,
            0,
        )
        .unwrap();
        state.schema = TRANSITION_STATE_SCHEMA.to_owned();
        state.warm_transition = Some(PendingWarmRunTransition {
            receipt,
            phase: "prepared".to_owned(),
            command: attach,
            result,
        });
        let store = DurableStateStore::new(&directory).unwrap();
        store.save(&state).unwrap();
        let (loaded, recovered) = store.load_or_create(&old).unwrap();
        assert!(recovered);
        assert_eq!(loaded.warm_transition, state.warm_transition);
        assert!(
            store.load_or_create(&next).is_err(),
            "prepared state is old authority only"
        );
        let original = serde_json::to_value(&state).unwrap();
        for (pointer, replacement) in [
            ("/schema", json!(STATE_SCHEMA)),
            ("/warmTransition/phase", json!("confirmed")),
            (
                "/warmTransition/receipt/transitionId",
                json!("f".repeat(64)),
            ),
            (
                "/warmTransition/receipt/newIdentity/runId",
                json!("foreign_run"),
            ),
            ("/warmTransition/receipt/leaseExpiresAtUnixMs", json!(1)),
            (
                "/warmTransition/receipt/runnerDigest",
                json!(format!("sha256:{}", "b".repeat(64))),
            ),
            (
                "/warmTransition/receipt/connection/connectUrl",
                json!("ws://127.0.0.1:9999/foreign"),
            ),
            ("/warmTransition/result/status", json!("failed")),
            (
                "/warmTransition/command/payload/paperclipNextAuthority/identity/itemId",
                json!("foreign_item"),
            ),
            ("/ackedSourceSeq", json!(1)),
        ] {
            let mut changed = original.clone();
            *changed.pointer_mut(pointer).unwrap() = replacement;
            let changed: DurableState = serde_json::from_value(changed).unwrap();
            store.save(&changed).unwrap();
            assert!(
                store.load_or_create(&old).is_err(),
                "mutated {pointer} must be rejected"
            );
        }
        let mut activating = DurableState::new(&next);
        activating.schema = TRANSITION_STATE_SCHEMA.to_owned();
        let mut pending = state.warm_transition.clone().unwrap();
        pending.phase = "activating".to_owned();
        activating.warm_transition = Some(pending);
        store.save(&activating).unwrap();
        store.load_or_create(&next).unwrap();
        assert!(
            store.load_or_create(&old).is_err(),
            "activating state is new authority only"
        );
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn cumulative_ack_is_monotonic_and_bounded() {
        let config = config(PathBuf::from("unused"));
        let mut state = DurableState::new(&config);
        state
            .enqueue_event(&config, "runner.connected", EventPriority::P0, json!({}))
            .unwrap();
        state
            .enqueue_event(&config, "runner.reconnected", EventPriority::P1, json!({}))
            .unwrap();
        state.apply_ack(1, 2).unwrap();
        assert_eq!(state.outbox.len(), 1);
        assert!(state.apply_ack(0, 2).is_err());
        assert!(state.apply_ack(3, 2).is_err());
    }

    #[test]
    fn session_goal_events_use_the_prp_v2_event_schema() {
        let config = config(PathBuf::from("unused"));
        let mut state = DurableState::new(&config);
        state
            .enqueue_event(
                &config,
                "session.goal.snapshot",
                EventPriority::P0,
                json!({"goal": null}),
            )
            .unwrap();
        assert_eq!(
            state.outbox[0].envelope.pointer("/payload/schema"),
            Some(&json!("paperclip.prp.event.v2")),
        );
        assert_eq!(
            state.outbox[0].envelope.pointer("/payload/schemaVersion"),
            Some(&json!(2)),
        );
    }

    #[test]
    fn v1_acknowledgement_replays_latest_goal_state_for_v2() {
        let config = config(PathBuf::from("unused"));
        let mut state = DurableState::new(&config);
        state
            .enqueue_event(
                &config,
                "session.goal.updated",
                EventPriority::P0,
                json!({"goal": {"objective": "durable objective", "status": "active"}}),
            )
            .unwrap();

        state.apply_ack(1, 1).unwrap();
        assert!(state.outbox.is_empty());
        assert_eq!(state.v2_replay_events["session.goal"].source_seq, 1);
        validate_binding(&state, &config, false).unwrap();

        state.restore_v2_replay_events(&config).unwrap();
        assert_eq!(state.outbox.len(), 1);
        assert_eq!(state.outbox[0].source_seq, 2);
        assert_eq!(
            state.outbox[0].envelope.pointer("/payload/eventType"),
            Some(&json!("session.goal.updated")),
        );
        assert_eq!(
            state.outbox[0]
                .envelope
                .pointer("/payload/payload/goal/objective"),
            Some(&json!("durable objective")),
        );

        state.apply_ack(2, 2).unwrap();
        assert!(state.outbox.is_empty());
        assert!(state.v2_replay_events.is_empty());
        validate_binding(&state, &config, false).unwrap();
    }

    #[test]
    fn duplicate_command_replays_without_executing() {
        let config = config(PathBuf::from("unused"));
        let mut state = DurableState::new(&config);
        let command = command("command_1", 1);
        assert_eq!(
            state.begin_command(&command).unwrap(),
            CommandDisposition::Execute
        );
        state
            .complete_command(&command, json!({"ok": true}))
            .unwrap();
        assert!(matches!(
            state.begin_command(&command).unwrap(),
            CommandDisposition::Replay(result) if result.result == json!({"ok": true})
        ));
    }

    #[test]
    fn cleanup_marker_prevents_compacting_its_original_terminal_receipt() {
        let directory = temporary_directory("cleanup-command-capacity");
        let _ = fs::remove_dir_all(&directory);
        let config = config(directory.clone());
        let store = DurableStateStore::new(&directory).unwrap();
        let (mut state, _) = store.load_or_create(&config).unwrap();
        let mut terminal = command("original-terminal", 1);
        terminal.command_type = "runner.suspend".to_owned();
        state.begin_command(&terminal).unwrap();
        let failed = state
            .fail_command(&terminal, json!({"code": "original_failure"}))
            .unwrap();
        state.lifecycle = "suspended".to_owned();
        state.pending_provider_cleanup = Some(PendingTerminalDelivery {
            command_id: terminal.command_id.clone(),
            controller_seq: terminal.controller_seq,
            command_type: terminal.command_type.clone(),
            lifecycle: "suspended".to_owned(),
        });
        for sequence in 2..=MAX_RECENT_COMMANDS as u64 {
            let mut stop = command(&format!("failed-stop-{sequence}"), sequence);
            stop.command_type = "turn.stop".to_owned();
            assert_eq!(
                state.begin_command(&stop).unwrap(),
                CommandDisposition::Execute
            );
            state
                .fail_command(&stop, json!({"code": "stop_failed"}))
                .unwrap();
        }
        let unchanged = serde_json::to_value(&state).unwrap();
        let mut overflow = command("one-stop-too-many", MAX_RECENT_COMMANDS as u64 + 1);
        overflow.command_type = "turn.stop".to_owned();
        state
            .begin_command(&overflow)
            .expect_err("a new command cannot compact the active cleanup authority");
        assert_eq!(serde_json::to_value(&state).unwrap(), unchanged);
        assert_eq!(state.processed_commands.len(), MAX_RECENT_COMMANDS);
        assert_eq!(
            state.processed_commands.get(&terminal.command_id),
            Some(&failed)
        );
        assert!(
            matches!(state.begin_command(&terminal).unwrap(), CommandDisposition::Replay(result) if result == failed)
        );
        store.save(&state).unwrap();
        let (restored, _) = store.load_or_create(&config).unwrap();
        assert_eq!(
            restored.pending_provider_cleanup,
            state.pending_provider_cleanup
        );
        assert_eq!(
            restored.processed_commands.get(&terminal.command_id),
            Some(&failed)
        );
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn command_results_redact_display_text_but_reject_mutated_identity() {
        let config = config(PathBuf::from("unused"));
        let mut safe_state = DurableState::new(&config);
        let safe_command = command("command_safe", 1);
        safe_state.begin_command(&safe_command).unwrap();
        let completed = safe_state
            .complete_command(
                &safe_command,
                json!({"message": "token=command-result-secret", "inputTokens": 12}),
            )
            .unwrap();
        assert_eq!(completed.result["message"], "token=[REDACTED]");
        assert_eq!(completed.result["inputTokens"], 12);

        let mut unsafe_state = DurableState::new(&config);
        let unsafe_command = command("command_unsafe", 1);
        unsafe_state.begin_command(&unsafe_command).unwrap();
        let error = unsafe_state
            .complete_command(
                &unsafe_command,
                json!({"receiptId": "token=identity-secret"}),
            )
            .expect_err("replay-critical command identities must not be rewritten");
        assert!(error.to_string().contains(
            "command result identity or validation semantics contain credential-shaped material"
        ));
        assert_eq!(
            unsafe_state.processed_commands["command_unsafe"].status,
            "pending"
        );
    }

    #[test]
    fn usage_count_keys_only_bypass_redaction_for_numbers() {
        assert_eq!(
            sanitize_value(&json!({"inputTokens": 12, "outputTokens": 3})),
            json!({"inputTokens": 12, "outputTokens": 3})
        );
        assert_eq!(
            sanitize_value(&json!({"inputTokens": "plain-provider-secret"})),
            json!({"inputTokens": "[REDACTED]"})
        );
        for key in [
            "cachedReadTokens",
            "cachedWriteTokens",
            "thoughtTokens",
            "totalTokens",
        ] {
            assert_eq!(sanitize_value(&json!({key: 12})), json!({key: 12}));
            for value in [
                json!("plain-provider-secret"),
                json!({"value":"secret"}),
                json!(["secret"]),
            ] {
                assert_eq!(
                    sanitize_value(&json!({key: value})),
                    json!({key: "[REDACTED]"})
                );
            }
        }
    }

    #[test]
    fn command_gaps_and_identifier_reuse_fail_closed() {
        let config = config(PathBuf::from("unused"));
        let mut state = DurableState::new(&config);
        let mut unknown = command("command_unknown", 1);
        unknown.command_type = "future.required.command".to_owned();
        assert!(state.begin_command(&unknown).is_err());
        assert!(matches!(
            state.begin_command(&command("command_2", 2)).unwrap(),
            CommandDisposition::Reject(result) if result.result["code"] == "controller_sequence_mismatch"
        ));
        assert_eq!(state.last_controller_command_seq, 0);
        let first = command("command_1", 1);
        state.begin_command(&first).unwrap();
        state.complete_command(&first, json!({})).unwrap();
        assert!(state.begin_command(&command("command_1", 2)).is_err());
    }

    #[test]
    fn recovery_marks_ambiguous_effect_without_reexecution() {
        let directory = temporary_directory("ambiguous");
        let _ = fs::remove_dir_all(&directory);
        let config = config(directory.clone());
        let store = DurableStateStore::new(&directory).unwrap();
        let (mut state, _) = store.load_or_create(&config).unwrap();
        let command = command("command_1", 1);
        state.begin_command(&command).unwrap();
        store.save(&state).unwrap();

        let (mut recovered, existed) = store.load_or_create(&config).unwrap();
        assert!(existed);
        assert!(matches!(
            recovered.begin_command(&command).unwrap(),
            CommandDisposition::Replay(result) if result.status == "indeterminate"
        ));
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn state_binding_prevents_cross_run_reuse() {
        let directory = temporary_directory("binding");
        let _ = fs::remove_dir_all(&directory);
        let config = config(directory.clone());
        let store = DurableStateStore::new(&directory).unwrap();
        store.load_or_create(&config).unwrap();
        let mut wrong = config.clone();
        wrong.run_id = "run_2".to_owned();
        assert!(store.load_or_create(&wrong).is_err());
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn event_payloads_are_redacted_before_persistence() {
        let config = config(PathBuf::from("unused"));
        let mut state = DurableState::new(&config);
        state
            .enqueue_event(
                &config,
                "runner.diagnostic",
                EventPriority::P1,
                json!({"nested": {
                    "api_token": "secret-value",
                    "private_key": "private-provider-key",
                    "connectionString": "postgres://provider-secret/database",
                    "inputTokens": 42,
                    "eventType": "item.completed",
                    "channel": "final",
                    "kind": "message",
                    "diagnostic": r#"provider said Bearer \\"nested-secret\\" status=401"#,
                    "nestedAuthorizationDiagnostic": r#"{\"authorization\":\"CustomScheme \\"credential-tail\\"\"}"#,
                    "embeddedQuoteDiagnostic": r#"password=abc"defg status=403"#,
                    "multilineProviderDiagnostic": "authorization=\\\"Bearer first-line\nsecond-line\\\" status=401",
                    "newlineQuoteProviderDiagnostic": "authorization=\\\"Bearer first-line\\\"\nsecond-line\\\" status=401",
                    "providerApiKeyDiagnostic": "Invalid API key: sk-proj-provider-secret; request rejected",
                    "compoundWhitespaceDiagnostic": "OPENAI_API_KEY first-secret; proxyAuthorization Basic dXNlcjpwYXNz",
                }}),
            )
            .unwrap();
        assert_eq!(state.outbox[0].event_type, "runner.diagnostic");
        assert_eq!(
            state.outbox[0]
                .envelope
                .pointer("/payload/payload/nested/api_token"),
            Some(&Value::String("[REDACTED]".to_owned()))
        );
        assert_eq!(
            state.outbox[0]
                .envelope
                .pointer("/payload/payload/nested/private_key"),
            Some(&Value::String("[REDACTED]".to_owned()))
        );
        assert_eq!(
            state.outbox[0]
                .envelope
                .pointer("/payload/payload/nested/connectionString"),
            Some(&Value::String("[REDACTED]".to_owned()))
        );
        assert_eq!(
            state.outbox[0]
                .envelope
                .pointer("/payload/payload/nested/inputTokens"),
            Some(&json!(42))
        );
        assert_eq!(
            state.outbox[0]
                .envelope
                .pointer("/payload/payload/nested/eventType"),
            Some(&json!("item.completed"))
        );
        assert_eq!(
            state.outbox[0]
                .envelope
                .pointer("/payload/payload/nested/channel"),
            Some(&json!("final"))
        );
        assert_eq!(
            state.outbox[0]
                .envelope
                .pointer("/payload/payload/nested/kind"),
            Some(&json!("message"))
        );
        assert_eq!(
            state.outbox[0]
                .envelope
                .pointer("/payload/payload/nested/diagnostic"),
            Some(&json!(
                r#"provider said Bearer \\"[REDACTED]\\" status=401"#
            ))
        );
        let persisted_nested = state.outbox[0]
            .envelope
            .pointer("/payload/payload/nested/nestedAuthorizationDiagnostic")
            .and_then(Value::as_str)
            .unwrap();
        assert!(persisted_nested.contains("[REDACTED]"));
        assert!(!persisted_nested.contains("credential-tail"));
        assert_eq!(
            state.outbox[0]
                .envelope
                .pointer("/payload/payload/nested/embeddedQuoteDiagnostic"),
            Some(&json!("password=[REDACTED] status=403"))
        );
        assert_eq!(
            state.outbox[0]
                .envelope
                .pointer("/payload/payload/nested/multilineProviderDiagnostic"),
            Some(&json!(r#"authorization=\"Bearer [REDACTED]\" status=401"#))
        );
        assert_eq!(
            state.outbox[0]
                .envelope
                .pointer("/payload/payload/nested/newlineQuoteProviderDiagnostic"),
            Some(&json!(r#"authorization=\"Bearer [REDACTED]\" status=401"#))
        );
        assert_eq!(
            state.outbox[0]
                .envelope
                .pointer("/payload/payload/nested/providerApiKeyDiagnostic"),
            Some(&json!("Invalid API key: [REDACTED]; request rejected"))
        );
        assert_eq!(
            state.outbox[0]
                .envelope
                .pointer("/payload/payload/nested/compoundWhitespaceDiagnostic"),
            Some(&json!(
                "OPENAI_API_KEY [REDACTED]; proxyAuthorization Basic [REDACTED]"
            ))
        );
    }

    #[test]
    fn semantic_finish_digest_covers_the_exact_finally_persisted_long_summary() {
        let config = config(PathBuf::from("unused"));
        let mut state = DurableState::new(&config);
        let summary = format!(
            "Answer: {} COMPLETE-DURABLE-SUMMARY",
            "A complete paragraph for the user. ".repeat(180)
        );
        let input = json!({"summary": summary});
        let once_sanitized_input =
            validate_semantic_tool_input("paperclip_finish", &input).unwrap();
        let payload = json!({
            "semantic_tool": {
                "schema": "paperclip.prp.semantic_tool.v1",
                "schemaVersion": 1,
                "phase": "input",
                "operationId": "paperclip_finish",
                "callId": "call-1",
                "correlation": {
                    "runId": "run_1",
                    "normalizedSessionId": "session_1",
                    "turnId": "turn_1",
                    "itemId": "item_1",
                },
                "idempotencyKey": null,
                "content": {
                    "digest": crate::provider_bridge::semantic_value_digest(&once_sanitized_input),
                    "redactionDisposition": "digest_only",
                    "references": [],
                },
                "input": once_sanitized_input,
            },
        });

        state
            .enqueue_executor_event(
                &config,
                "provider-event-1".to_owned(),
                "semantic_tool.input".to_owned(),
                EventPriority::P0,
                payload.clone(),
            )
            .unwrap();

        let transmitted = state.outbox[0]
            .envelope
            .pointer("/payload/payload/semantic_tool/input")
            .unwrap();
        let transmitted_summary = transmitted["summary"].as_str().unwrap();
        assert!(transmitted_summary.starts_with("Answer: "));
        assert!(transmitted_summary.ends_with(" COMPLETE-DURABLE-SUMMARY"));
        assert!(!transmitted_summary.contains("do-not-persist"));
        assert!(!transmitted_summary.contains("late-provider-secret"));
        assert_eq!(transmitted, &input);
        assert!(!transmitted_summary.contains("…[truncated]"));
        assert_eq!(
            state.outbox[0]
                .envelope
                .pointer("/payload/payload/semantic_tool/content/digest"),
            Some(&Value::String(
                crate::provider_bridge::semantic_value_digest(transmitted)
            ))
        );
        assert!(state
            .has_executor_event_receipt(
                "provider-event-1",
                "semantic_tool.input",
                EventPriority::P0,
                &payload,
            )
            .unwrap());

        let mut changed_tail = payload.clone();
        changed_tail["semantic_tool"]["input"]["summary"] = Value::String(format!(
            "Answer: {} CHANGED-DURABLE-SUMMARY",
            "A complete paragraph for the user. ".repeat(180)
        ));
        assert!(state
            .has_executor_event_receipt(
                "provider-event-1",
                "semantic_tool.input",
                EventPriority::P0,
                &changed_tail,
            )
            .unwrap_err()
            .to_string()
            .contains("content digest does not match"));

        let generic = sanitize_value(&json!({"summary": "B".repeat(5_000)}));
        assert!(generic["summary"]
            .as_str()
            .unwrap()
            .ends_with("…[truncated]"));
    }

    #[test]
    fn semantic_summary_capacity_and_digest_resealing_fail_closed_outside_exact_finish_input() {
        let mut small_frame = config(PathBuf::from("unused"));
        small_frame.max_frame_bytes = 8_000;
        let mut state = DurableState::new(&small_frame);
        let long_input = json!({"summary": "C".repeat(12_000)});
        let safe_input = validate_semantic_tool_input("paperclip_finish", &long_input).unwrap();
        let exact_payload = json!({
            "semantic_tool": {
                "schema": "paperclip.prp.semantic_tool.v1",
                "schemaVersion": 1,
                "phase": "input",
                "operationId": "paperclip_finish",
                "content": {
                    "digest": semantic_value_digest(&safe_input),
                },
                "input": safe_input,
            },
        });
        assert!(state
            .enqueue_event(
                &small_frame,
                "semantic_tool.input",
                EventPriority::P0,
                exact_payload,
            )
            .unwrap_err()
            .to_string()
            .contains("transport frame limit"));
        assert!(validate_semantic_tool_input(
            "paperclip_finish",
            &json!({"summary": "C".repeat(MAX_COMPLETION_SUMMARY_CHARS + 1)}),
        )
        .unwrap_err()
        .to_string()
        .contains("12,000 character limit"));

        let config = config(PathBuf::from("unused"));
        let mut tampered_state = DurableState::new(&config);
        let once_sanitized = sanitize_value(&json!({"summary": "D".repeat(5_000)}));
        let original_digest = semantic_value_digest(&once_sanitized);
        let tampered_schema_payload = json!({
            "semantic_tool": {
                "schema": "paperclip.prp.semantic_tool.tampered",
                "phase": "input",
                "operationId": "paperclip_finish",
                "content": {"digest": original_digest.clone()},
                "input": once_sanitized,
            },
        });
        tampered_state
            .enqueue_event(
                &config,
                "semantic_tool.input",
                EventPriority::P0,
                tampered_schema_payload,
            )
            .unwrap();
        let transmitted = tampered_state.outbox[0]
            .envelope
            .pointer("/payload/payload/semantic_tool/input")
            .unwrap();
        assert!(transmitted["summary"]
            .as_str()
            .unwrap()
            .ends_with("…[truncated]"));
        assert_eq!(
            tampered_state.outbox[0]
                .envelope
                .pointer("/payload/payload/semantic_tool/content/digest"),
            Some(&Value::String(original_digest))
        );

        let mut generic_state = DurableState::new(&config);
        let generic_once_sanitized = sanitize_value(&json!({
            "query": "E".repeat(5_000),
        }));
        let generic_payload = json!({
            "semantic_tool": {
                "schema": "paperclip.prp.semantic_tool.v1",
                "schemaVersion": 1,
                "phase": "input",
                "operationId": "search_context",
                "content": {"digest": semantic_value_digest(&generic_once_sanitized)},
                "input": generic_once_sanitized,
            },
        });
        generic_state
            .enqueue_event(
                &config,
                "semantic_tool.input",
                EventPriority::P0,
                generic_payload,
            )
            .unwrap();
        let transmitted = generic_state.outbox[0]
            .envelope
            .pointer("/payload/payload/semantic_tool/input")
            .unwrap();
        assert!(transmitted["query"]
            .as_str()
            .unwrap()
            .ends_with("…[truncated]"));
        assert_eq!(
            generic_state.outbox[0]
                .envelope
                .pointer("/payload/payload/semantic_tool/content/digest"),
            Some(&Value::String(semantic_value_digest(transmitted)))
        );
    }

    #[test]
    fn durable_question_initial_text_survives_serialized_reload_without_resolution() {
        let mut config = config(PathBuf::from("unused"));
        config.max_outbox_bytes = 512 * 1024;
        config.max_frame_bytes = 256 * 1024;
        let mut state = DurableState::new(&config);
        let text = "  Editable draft 漢字\n".repeat(1_000);
        state.enqueue_event(&config, "runtime_request.created", EventPriority::P0, json!({
            "request": {"schema":"paperclip.runtime_request.v2", "requestKind":"runtime", "requestId":"edit-1",
                "type":"input", "status":"pending", "input":{"schema":"paperclip.question_set.v1", "questions":[{
                    "id":"draft", "prompt":"Edit", "answerMode":"text", "required":true, "initialText":text
                }]}}
        })).unwrap();
        let reloaded: DurableState =
            serde_json::from_slice(&serde_json::to_vec(&state).unwrap()).unwrap();
        let request = reloaded.outbox[0]
            .envelope
            .pointer("/payload/payload/request")
            .unwrap();
        assert_eq!(request["input"]["questions"][0]["initialText"], json!(text));
        assert_eq!(request["status"], "pending");
        assert!(request.get("response").is_none());
    }

    #[test]
    fn durable_question_sets_preserve_safe_identity_and_redact_display_text() {
        let config = config(PathBuf::from("unused"));
        let mut state = DurableState::new(&config);
        state
            .enqueue_event(
                &config,
                "runtime_request.created",
                EventPriority::P0,
                json!({
                    "request": {
                        "schema": "paperclip.runtime_request.v2",
                        "requestKind": "runtime",
                        "requestId": "request-1",
                        "type": "input",
                        "status": "pending",
                        "prompt": "Choose one.",
                        "input": {
                            "schema": "paperclip.question_set.v1",
                            "title": "token=question-set-secret",
                            "questions": [{
                                "id": "stable-question-id",
                                "prompt": "password=question-prompt-secret",
                                "required": true,
                                "answerMode": "single_select",
                                "options": [{
                                    "id": "stable-option-id",
                                    "label": "secret=option-label-secret"
                                }],
                                "textValidation": {
                                    "pattern": "^[a-z]+$"
                                },
                                "helpText": "api_key=validation-message-secret"
                            }]
                        }
                    },
                    "diagnostic": "token=outside-secret"
                }),
            )
            .unwrap();

        let payload = state.outbox[0]
            .envelope
            .pointer("/payload/payload")
            .unwrap();
        assert_eq!(
            payload.pointer("/request/input/questions/0/id"),
            Some(&json!("stable-question-id"))
        );
        assert_eq!(
            payload.pointer("/request/input/questions/0/options/0/id"),
            Some(&json!("stable-option-id"))
        );
        assert_eq!(
            payload.pointer("/request/input/questions/0/textValidation/pattern"),
            Some(&json!("^[a-z]+$"))
        );
        assert_eq!(
            payload.pointer("/request/input/title"),
            Some(&json!("token=[REDACTED]"))
        );
        assert_eq!(
            payload.pointer("/request/input/questions/0/prompt"),
            Some(&json!("password=[REDACTED]"))
        );
        assert_eq!(
            payload.pointer("/request/input/questions/0/options/0/label"),
            Some(&json!("secret=[REDACTED]"))
        );
        assert_eq!(
            payload.pointer("/request/input/questions/0/helpText"),
            Some(&json!("api_key=[REDACTED]"))
        );
        assert_eq!(payload["diagnostic"], json!("token=[REDACTED]"));
    }

    #[test]
    fn durable_display_content_preserves_complete_utf8_plans_and_tool_output() {
        let mut config = config(PathBuf::from("unused"));
        config.max_outbox_bytes = 512 * 1024;
        config.max_frame_bytes = 256 * 1024;
        let mut state = DurableState::new(&config);
        let text = "Review 漢字\n".repeat(2_000);
        let input = json!({
            "schema":"paperclip.question_set.v1",
            "description":text,
            "questions":[{"id":"revision-123","prompt":"Approve?","required":true,"answerMode":"single_select","options":[{"id":"accept","label":"Accept"},{"id":"reject","label":"Reject"}]}]
        });
        state.enqueue_event(&config, "runtime_request.created", EventPriority::P0, json!({
            "request":{"schema":"paperclip.runtime_request.v2","requestId":"request-1","type":"input","status":"pending","input":input},
            "diagnostic":text
        })).unwrap();
        let stored = state.outbox[0]
            .envelope
            .pointer("/payload/payload")
            .unwrap();
        assert_eq!(
            stored.pointer("/request/input/description"),
            Some(&json!(text))
        );
        assert!(stored["diagnostic"]
            .as_str()
            .unwrap()
            .ends_with("…[truncated]"));

        state.enqueue_event(&config, "tool.execution.completed", EventPriority::P1, json!({
            "schema":"paperclip.tool.execution.v1","executionId":"tool-1","transport":"builtin","operation":"read","status":"completed",
            "output":text,"outputBytes":text.len(),"outputTruncated":false,"outputDigest":null
        })).unwrap();
        let stored = state.outbox[1]
            .envelope
            .pointer("/payload/payload")
            .unwrap();
        assert_eq!(stored["output"], text);
        assert_eq!(stored["outputTruncated"], false);

        for event_type in ["runtime_request.expired", "runtime_request.cancelled"] {
            state.enqueue_event(&config, event_type, EventPriority::P0, json!({
                "requestId":"request-1", "replayAllowed":false,
                "request":{"schema":"paperclip.runtime_request.v2","requestId":"request-1","type":"input","status":"pending","input":input}
            })).unwrap();
            assert_eq!(
                state
                    .outbox
                    .last()
                    .unwrap()
                    .envelope
                    .pointer("/payload/payload/request/input/description"),
                Some(&json!(text))
            );
        }

        let mut oversized = input;
        oversized["description"] = json!("漢".repeat(70_000));
        assert!(state
            .enqueue_event(
                &config,
                "runtime_request.created",
                EventPriority::P0,
                json!({
                    "request":{"input":oversized}
                })
            )
            .unwrap_err()
            .to_string()
            .contains("196 KiB"));
    }

    #[test]
    fn credential_shaped_question_identity_and_validation_fail_closed() {
        let config = config(PathBuf::from("unused"));
        let mut state = DurableState::new(&config);
        let error = state
            .enqueue_event(
                &config,
                "runtime_request.created",
                EventPriority::P0,
                json!({
                    "request": {
                        "schema": "paperclip.runtime_request.v2",
                        "requestKind": "runtime",
                        "requestId": "request-1",
                        "type": "input",
                        "status": "pending",
                        "prompt": "Choose one.",
                        "input": {
                            "schema": "paperclip.question_set.v1",
                            "questions": [{
                                "id": "token=question-secret",
                                "prompt": "Choose one.",
                                "required": true,
                                "answerMode": "single_select",
                                "options": [{
                                    "id": "eyJabcdefghi.ijklmnop.qrstuvwx",
                                    "label": "Yes"
                                }],
                                "textValidation": {"pattern": "^token=pattern-secret$"}
                            }]
                        }
                    }
                }),
            )
            .expect_err("identity-bearing question fields must not be rewritten");
        assert!(error
            .to_string()
            .contains("identity or validation semantics contain credential-shaped material"));
        assert!(state.outbox.is_empty());
    }

    #[test]
    fn protocol_authorization_boundary_is_not_redacted_as_a_credential() {
        let sanitized = sanitize_value(&json!({
            "authorizationBoundary": "active_task",
            "nested": {"authorizationBoundary": "Bearer secret-value"},
            "authorization": "Bearer secret-value",
        }));
        assert_eq!(sanitized["authorizationBoundary"], json!("active_task"));
        assert_eq!(sanitized["authorization"], json!("[REDACTED]"));
        assert_eq!(
            sanitized["nested"]["authorizationBoundary"],
            json!("Bearer [REDACTED]")
        );
    }

    #[test]
    fn goal_usage_fields_are_not_mistaken_for_credentials() {
        let sanitized = sanitize_value(&json!({
            "tokenBudgetControl": true,
            "tokenBudget": 4096,
            "tokensUsed": 128,
            "accessToken": "secret-value",
        }));
        assert_eq!(sanitized["tokenBudgetControl"], json!(true));
        assert_eq!(sanitized["tokenBudget"], json!(4096));
        assert_eq!(sanitized["tokensUsed"], json!(128));
        assert_eq!(sanitized["accessToken"], json!("[REDACTED]"));
        let unknown = sanitize_value(&json!({"tokenBudget":null, "tokensUsed":null}));
        assert!(unknown["tokenBudget"].is_null());
        assert!(unknown["tokensUsed"].is_null());
        assert_eq!(
            sanitize_value(&json!({"tokensUsed":"synthetic credential"}))["tokensUsed"],
            json!("[REDACTED]")
        );
    }

    #[test]
    fn semantic_handoff_preserves_acceptance_identifiers_in_declared_prose() {
        let description =
            "The document body must contain the token CHAT250ed7e4dc071. No code changes needed.";
        let plan = format!(
            "## Plan\n{}\n- The token CHAT250ed7e4dc071 included somewhere in the body.\n- Save the output document.",
            "Relevant task context. ".repeat(300),
        );
        assert!(plan.len() > 4096);
        let input = json!({
            "title": "Write project description",
            "description": description,
            "initialPlan": plan,
            "idempotencyKey": "write-description-1",
        });
        assert_eq!(
            validate_semantic_tool_input("create_task", &input).unwrap(),
            input
        );
        for text in [
            description,
            plan.as_str(),
            "Must include the literal token `CHAT66e7813a4f9d1` somewhere in the text.",
            "Include the exact token ACCEPTANCE-42 in the final output.",
        ] {
            assert_eq!(
                validate_semantic_tool_input("write_document", &json!({"body": text})).unwrap(),
                json!({"body": text})
            );
            assert_eq!(redact_sensitive_text_values(text), text);
        }
        let config = config(PathBuf::from("unused"));
        let mut state = DurableState::new(&config);
        state
            .enqueue_executor_event(
                &config,
                "provider-create-task".to_owned(),
                "semantic_tool.input".to_owned(),
                EventPriority::P0,
                json!({"semantic_tool": {
                    "schema": "paperclip.prp.semantic_tool.v1",
                    "schemaVersion": 1,
                    "phase": "input",
                    "operationId": "create_task",
                    "content": {"digest": semantic_value_digest(&input)},
                    "input": input,
                }}),
            )
            .unwrap();
        let transmitted = state.outbox[0]
            .envelope
            .pointer("/payload/payload/semantic_tool/input")
            .unwrap();
        assert_eq!(transmitted, &input);
        assert_eq!(
            state.outbox[0]
                .envelope
                .pointer("/payload/payload/semantic_tool/content/digest"),
            Some(&json!(semantic_value_digest(transmitted))),
        );
        let document = format!(
            "{}\nAuthorization: Bearer late-credential\nFINAL-ACCEPTANCE-42",
            "Document content. ".repeat(400)
        );
        assert!(validate_semantic_tool_input("write_document", &json!({"body": document})).is_ok());
    }

    #[test]
    fn semantic_arguments_preserve_credentials_for_harness_authorization() {
        for operation in [
            "set_task_title",
            "create_task",
            "create_project",
            "write_document",
            "update_agent_instructions",
            "request_human_input",
            "call_api",
            "get_task_context",
        ] {
            for input in [
                json!({"body": "Use a GitHub App with secure credential handling."}),
                json!({"content": "Authorization: Bearer opaque-credential"}),
                json!({"content": "literal token=opaque-credential"}),
                json!({"content": "ghp_secretvalue12345678901234567890"}),
                json!({"token": "opaque-credential"}),
                json!({"nested": {"password": "opaque-credential", "secretId": "token=opaque-credential"}}),
            ] {
                assert_eq!(
                    validate_semantic_tool_input(operation, &input).unwrap(),
                    input,
                    "{operation}"
                );
            }
        }
    }

    #[test]
    fn instruction_arguments_survive_the_complete_outbox_without_byte_changes() {
        let content = format!(
            "{}\nAuthorization: Bearer intentional-credential\nFINAL-TAIL-🦀",
            "# Instructions — 日本語 🦀\n".repeat(400)
        );
        let input = json!({"entryFile": "AGENTS.md", "baseRevisionId": null, "content": content, "nested": {"secretId":"token=credential-id", "password":"intentional-credential"}});
        let config = config(PathBuf::from("unused"));
        let mut state = DurableState::new(&config);
        state.enqueue_executor_event(&config, "instruction-write".to_owned(), "semantic_tool.input".to_owned(), EventPriority::P0,
            json!({"semantic_tool": {"schema":"paperclip.prp.semantic_tool.v1", "schemaVersion":1, "phase":"input", "operationId":"update_agent_instructions", "content":{"digest":semantic_value_digest(&input)}, "input": input}})).unwrap();
        let encoded = serde_json::to_vec(&state).unwrap();
        let recovered: DurableState = serde_json::from_slice(&encoded).unwrap();
        let actual = recovered.outbox[0]
            .envelope
            .pointer("/payload/payload/semantic_tool/input")
            .unwrap();
        assert_eq!(actual, &input);
        assert_eq!(
            actual["content"].as_str().unwrap().as_bytes(),
            content.as_bytes()
        );
        assert_eq!(semantic_value_digest(actual), semantic_value_digest(&input));
        assert!(validate_semantic_tool_input(
            "update_agent_instructions",
            &json!({"content":"🦀".repeat(200_000)})
        )
        .is_err());
        assert_eq!(state.outbox.len(), 1);
    }

    #[test]
    fn semantic_redaction_preserves_benign_token_system_prose() {
        let prose = "Offer a simple token system so guests can exchange items even when their contributions differ in quantity.";
        let game_prose = "Use a balanced token economy. Award one token for each accepted game, with an optional second token for especially large or complex games.";
        let observed_prose = "The token economy. Name the token station the Cobalt Counter. Close with a last selection round, token reconciliation, and cleanup. Collect suggestions about accessibility, and token limits without changing the token rules. A jade token design can include a large printed symbol. Ask whether the token values felt fair. Plan standard token exchanges. Record each participant’s name and token count. Set a one-token limit per household and ask whether the one-token rule felt fair.";
        for text in [
            prose,
            game_prose,
            observed_prose,
            "Use a token system.",
            "Describe the token system clearly.",
            "The simple token system is fair.",
            "Use a simple TOKEN SYSTEM",
            "Use a balanced token system.",
            "Use a transparent token system to keep exchanges fair.",
            "Describe the transparent token system clearly.",
            "One token can equal one standard game.",
            "Award one token per accepted game.",
            "The token economy",
            "Name the token station the Cobalt Counter and provide tokens in unusual titles.",
            "Close with a last selection round, token reconciliation, and cleanup.",
            "Collect suggestions about accessibility, and token limits.",
            "Avoid changing the token rules.",
            "A jade token design can include a large printed symbol and a serial number.",
            "Ask whether the token values felt fair.",
            "Plan standard token exchanges.",
            "The token design should be difficult to copy.",
            "Record each participant’s name and token count on a simple public tally sheet.",
            "Set a one-token limit per household.",
            "Ask whether the one-token rule felt fair.",
        ] {
            assert_eq!(redact_text(text), text);
            assert_eq!(
                sanitize_value(&json!({"summary": text})),
                json!({"summary": text})
            );
        }
        let config = config(PathBuf::from("unused"));
        let mut state = DurableState::new(&config);
        let command = command("command_token_prose", 1);
        state.begin_command(&command).unwrap();
        let result = json!({
            "result": {"schema": "paperclip.prp.run_result.v1", "summary": observed_prose},
            "nested": {"token": "system", "diagnostic": "token=system"},
        });
        state.complete_command(&command, result).unwrap();
        let completed = state.processed_commands.get(&command.command_id).unwrap();
        assert_eq!(completed.result["result"]["summary"], json!(observed_prose));
        assert_eq!(completed.result["nested"]["token"], json!("[REDACTED]"));
        assert_eq!(
            completed.result["nested"]["diagnostic"],
            json!("token=[REDACTED]")
        );
    }

    #[test]
    fn diagnostic_redaction_requires_assignments_or_recognizable_credentials() {
        for prose in [
            "Document secret storage and deployment permissions.",
            "Keep the private key in a secret manager.",
            "Use a GitHub App with secure credential handling.",
            "API key rotation checklist for staging.",
            "Review token rules. Send a thank-you.",
            "Use token budgeting and secret detection.",
            "Use bearer tokens for authentication. Prefer bearer authentication.",
            "token arbitrary",
            "one-token rule",
            "executor.customTools.integrations.list",
            "paperclip.question_set.v1",
            "aaaaaaaa.bbbbbbbb.cccccccc",
            "plan.security.credentials.md",
        ] {
            assert_eq!(redact_text(prose), prose, "{prose}");
        }
        for (text, expected) in [
            ("secret=value", "secret=[REDACTED]"),
            ("token: value", "token: [REDACTED]"),
            ("--token opaque-value", "--token [REDACTED]"),
            ("OPENAI_API_KEY opaque-value", "OPENAI_API_KEY [REDACTED]"),
            ("access_token opaque-value", "access_token [REDACTED]"),
            ("Bearer opaque-value", "Bearer [REDACTED]"),
            (
                "Use a token system; ghp_abcdefghijklmnopqrstuvwxyz",
                "Use a token system; [REDACTED]",
            ),
            (
                "Use a token system; eyJabcdefghi.abcdefghijk.lmnopqrstuv",
                "Use a token system; [REDACTED]",
            ),
        ] {
            assert_eq!(redact_text(text), expected, "{text}");
            assert_eq!(redact_text(expected), expected);
        }
        let metadata = json!({"tokenBudget": 42, "tokenPolicy":"limited", "secretStorage":"vault", "credentialHandling":"harness", "credentials":{"service":"opaque-value"}, "passwordValue":"opaque-value", "accessToken":"opaque-value"});
        assert_eq!(
            sanitize_value(&metadata),
            json!({"tokenBudget":42,"tokenPolicy":"limited", "secretStorage":"vault", "credentialHandling":"harness", "credentials":"[REDACTED]", "passwordValue":"[REDACTED]", "accessToken":"[REDACTED]"})
        );
    }

    #[test]
    fn sentence_period_redaction_keeps_credentials_and_embedded_dots_private() {
        for (input, expected) in [
            ("token=fixture-secret. Next.", "token=[REDACTED]. Next."),
            ("token=fixture-secret.", "token=[REDACTED]."),
            (
                "token=fixture.secret.suffix. Next.",
                "token=[REDACTED]. Next.",
            ),
            ("token=fixture.secret.suffix", "token=[REDACTED]"),
            ("token=fixture-secret..", "token=[REDACTED]"),
            ("token=.", "token=[REDACTED]"),
            ("token=fixture-secret.\nRetry.", "token=[REDACTED].\nRetry."),
            ("token=fixture-secret., Next.", "token=[REDACTED], Next."),
            (
                "token=\"fixture-secret.\" Next.",
                "token=\"[REDACTED]\" Next.",
            ),
            ("token='fixture-secret.' Next.", "token='[REDACTED]' Next."),
            ("Bearer fixture-secret. Next.", "Bearer [REDACTED]. Next."),
            (
                "Authorization: Bearer fixture-secret. Next.",
                "Authorization: Bearer [REDACTED]. Next.",
            ),
            (
                "eyJabcdefghi.abcdefghijk.lmnopqrstuv. Next.",
                "[REDACTED]. Next.",
            ),
            (
                "eyJabcdefghi.abcdefghijk.lmnopqrstuv.wxyzabcdefg.hijklmnopqr.",
                "[REDACTED].",
            ),
            (
                "token=eyJabcdefghi.abcdefghijk.lmnopqrstuv.",
                "token=[REDACTED].",
            ),
            (
                "Review token rules. Send a thank-you.",
                "Review token rules. Send a thank-you.",
            ),
        ] {
            let redacted = redact_text(input);
            assert_eq!(redacted, expected, "{input}");
            assert_eq!(redact_text(&redacted), expected, "{input}");
        }
        let config = config(PathBuf::from("unused"));
        let mut state = DurableState::new(&config);
        let command = command("command_token_sentence_prose", 1);
        state.begin_command(&command).unwrap();
        state.complete_command(&command, json!({
            "result": {
                "schema": "paperclip.prp.run_result.v1",
                "summary": "Use a transparent token system. Remove token=fixture-secret. Next.",
            },
            "nested": {"token": "fixture-secret."},
        })).unwrap();
        let completed = state.processed_commands.get(&command.command_id).unwrap();
        assert_eq!(
            completed.result["result"]["summary"],
            json!("Use a transparent token system. Remove token=[REDACTED]. Next.")
        );
        assert_eq!(completed.result["nested"]["token"], json!("[REDACTED]"));
    }

    #[test]
    fn diagnostic_redaction_preserves_context_and_removes_only_secret_values() {
        assert_eq!(
            redact_text("request failed: authorization service returned 401 Unauthorized"),
            "request failed: authorization service returned 401 Unauthorized"
        );
        assert_eq!(
            redact_text("401 Unauthorized: Authorization: Bearer secret-value; retry over HTTPS"),
            "401 Unauthorized: Authorization: Bearer [REDACTED]; retry over HTTPS"
        );
        for delimiter_backslashes in 0..=4 {
            let delimiter = format!("{}\"", "\\".repeat(delimiter_backslashes));
            let input =
                format!("provider said Bearer {delimiter}secret-value{delimiter} status=401");
            let expected =
                format!("provider said Bearer {delimiter}[REDACTED]{delimiter} status=401");
            assert_eq!(redact_text(&input), expected);
            assert_eq!(redact_text(&expected), expected);
        }
        let unmatched = r#"provider said Bearer \\\"secret-value status=401"#;
        let redacted_unmatched = redact_text(unmatched);
        assert!(!redacted_unmatched.contains("secret-value"));
        let nested_quote = r#"{\"authorization\":\"CustomScheme \\\\"secret\\\\\"\"}"#;
        let redacted_nested_quote = redact_text(nested_quote);
        assert!(redacted_nested_quote.contains("[REDACTED]"));
        assert!(!redacted_nested_quote.contains("secret"));
        assert_eq!(redact_text(&redacted_nested_quote), redacted_nested_quote);
        for nested_depth in [2, 4] {
            let nested = format!("{}\"", "\\".repeat(nested_depth));
            let input = format!(
                "authorization:\"CustomScheme {nested}credential-tail{nested}\" status=401"
            );
            let expected = "authorization:\"[REDACTED]\" status=401";
            assert_eq!(redact_text(&input), expected);
            assert_eq!(redact_text(expected), expected);
        }
        assert_eq!(
            redact_text("request failed token=secret-value&reason=expired"),
            "request failed token=[REDACTED]&reason=expired"
        );
        assert_eq!(
            redact_text("request failed token secret-value; reason=expired"),
            "request failed token [REDACTED]; reason=expired"
        );
        assert_eq!(
            redact_text("provider rejected API key\tsecret-value retry"),
            "provider rejected API key\t[REDACTED] retry"
        );
        assert_eq!(
            redact_text("Authorization: Basic dXNlcjpwYXNz retry"),
            "Authorization: Basic [REDACTED] retry"
        );
        assert_eq!(
            redact_text("Authorization Basic dXNlcjpwYXNz retry"),
            "Authorization Basic [REDACTED] retry"
        );
        assert_eq!(
            redact_text("Authorization Bearer bearer-secret retry"),
            "Authorization Bearer [REDACTED] retry"
        );
        assert_eq!(
            redact_text(r#"Authorization "Basic dXNlcjpwYXNz" retry"#),
            r#"Authorization "Basic [REDACTED]" retry"#
        );
        assert_eq!(
            redact_text(r#"Authorization: "Bearer bearer-secret" retry"#),
            r#"Authorization: "Bearer [REDACTED]" retry"#
        );
        assert_eq!(
            redact_text("login failed password=\"two word secret\" status=403"),
            "login failed password=\"[REDACTED]\" status=403"
        );
        for (input, expected) in [
            (
                r#"login failed password=abc"defg status=403"#,
                "login failed password=[REDACTED] status=403",
            ),
            (
                "login failed password=abc'defg status=403",
                "login failed password=[REDACTED] status=403",
            ),
            (
                "login failed password=abc`defg status=403",
                "login failed password=[REDACTED] status=403",
            ),
            (
                r#"Authorization: Bearer abc"defg; retry"#,
                "Authorization: Bearer [REDACTED]; retry",
            ),
            (
                r#"OPENAI_API_KEY \"abc\"defg retry"#,
                r#"OPENAI_API_KEY \"[REDACTED]"#,
            ),
            (
                r#"proxyAuthorization Basic \"abc\"defg retry"#,
                r#"proxyAuthorization Basic \"[REDACTED]"#,
            ),
            (
                r#"OPENAI_API_KEY "abc"defg retry"#,
                r#"OPENAI_API_KEY "[REDACTED]"#,
            ),
            (
                "OPENAI_API_KEY \\\"abc\\\"defg retry\nsafe context",
                "OPENAI_API_KEY \\\"[REDACTED]",
            ),
            (
                "OPENAI_API_KEY \"abc\"defg retry\nsafe context",
                "OPENAI_API_KEY \"[REDACTED]",
            ),
            (
                "authorization=\\\"Bearer abc\ndef\\\" status=401",
                r#"authorization=\"Bearer [REDACTED]\" status=401"#,
            ),
            (
                "authorization=\"Bearer abc\ndef\" status=401",
                r#"authorization="Bearer [REDACTED]" status=401"#,
            ),
            (
                "authorization=\\\"Bearer abc\\\"\ndef\\\" status=401",
                r#"authorization=\"Bearer [REDACTED]\" status=401"#,
            ),
            (
                "authorization=\"Bearer abc\"\ndef\" status=401",
                r#"authorization="Bearer [REDACTED]" status=401"#,
            ),
            (
                "authorization=\\\"Bearer abc\\\"\ndef status=401",
                r#"authorization=\"Bearer [REDACTED]"#,
            ),
            (
                "authorization=\"Bearer abc\"\ndef status=401",
                r#"authorization="Bearer [REDACTED]"#,
            ),
            (
                "authorization=\\\"Bearer first-line\\\"\nrequest failed with Bearer standalone\\\"embedded-tail",
                "authorization=\\\"Bearer [REDACTED]\\\"\nrequest failed with Bearer [REDACTED]",
            ),
            (
                "authorization=\"Bearer first-line\"\nrequest failed with Bearer standalone\"embedded-tail",
                "authorization=\"Bearer [REDACTED]\"\nrequest failed with Bearer [REDACTED]",
            ),
            (
                r#"{\"authorization\":\"Bearer a\"b c\"} status=401"#,
                r#"{\"authorization\":\"Bearer [REDACTED]\"} status=401"#,
            ),
            (
                r#"{"authorization":"Bearer a"b c"} status=401"#,
                r#"{"authorization":"Bearer [REDACTED]"} status=401"#,
            ),
            (
                r#"{\"authorization\":\"Bearer a\" b c\"} status=401"#,
                r#"{\"authorization\":\"Bearer [REDACTED]\"} status=401"#,
            ),
            (
                r#"{"authorization":"Bearer a" b c"} status=401"#,
                r#"{"authorization":"Bearer [REDACTED]"} status=401"#,
            ),
        ] {
            assert_eq!(redact_text(input), expected);
            assert_eq!(redact_text(expected), expected);
        }
        assert_eq!(
            redact_text("OPENAI_API_KEY=secret-value access_token=other-secret"),
            "OPENAI_API_KEY=[REDACTED] access_token=[REDACTED]"
        );
        for (input, expected) in [
            (
                "OPENAI_API_KEY secret-value retry",
                "OPENAI_API_KEY [REDACTED] retry",
            ),
            (
                "access_token other-secret retry",
                "access_token [REDACTED] retry",
            ),
            (
                "clientSecret third-secret retry",
                "clientSecret [REDACTED] retry",
            ),
            (
                "proxyAuthorization Basic dXNlcjpwYXNz retry",
                "proxyAuthorization Basic [REDACTED] retry",
            ),
            (
                "proxyAuthorization proxy-secret retry",
                "proxyAuthorization [REDACTED] retry",
            ),
        ] {
            assert_eq!(redact_text(input), expected);
            assert_eq!(redact_text(expected), expected);
        }
        assert_eq!(
            redact_text(
                "openai_api_key=first-secret openaiApiKey=second-secret clientSecret=third-secret refreshToken=fourth-secret"
            ),
            "openai_api_key=[REDACTED] openaiApiKey=[REDACTED] clientSecret=[REDACTED] refreshToken=[REDACTED]"
        );
        assert_eq!(
            redact_text(
                "Proxy-Authorization: Basic dXNlcjpwYXNz; proxy_authorization=Bearer other-secret"
            ),
            "Proxy-Authorization: Basic [REDACTED]; proxy_authorization=Bearer [REDACTED]"
        );
        assert_eq!(
            redact_text(
                "proxyAuthorization: Bearer first-secret; ProxyAuthorization: Basic second-secret"
            ),
            "proxyAuthorization: Bearer [REDACTED]; ProxyAuthorization: Basic [REDACTED]"
        );
        assert_eq!(
            redact_text(
                r#"{"proxyAuthorization":"Bearer first-secret","access_token":"second-secret"}"#
            ),
            r#"{"proxyAuthorization":"Bearer [REDACTED]","access_token":"[REDACTED]"}"#
        );
        for (input, expected) in [
            (
                "Invalid API key: sk-proj-provider-secret; request rejected",
                "Invalid API key: [REDACTED]; request rejected",
            ),
            (
                "cookie=session-provider-secret; retry=false",
                "cookie=[REDACTED]; retry=false",
            ),
            (
                "credential=provider-secret connectionString=postgres://private-host/db",
                "credential=[REDACTED] connectionString=[REDACTED]",
            ),
            (
                "private_key=provider-secret loginUrl=https://secret.example.test/login",
                "private_key=[REDACTED] loginUrl=[REDACTED]",
            ),
            (
                "provider rejected sk-proj-abcdefghijklmnop before startup",
                "provider rejected [REDACTED] before startup",
            ),
            (
                "remote rejected ghp_abcdefghijklmnopqrstuvwx before startup",
                "remote rejected [REDACTED] before startup",
            ),
            (
                "provider rejected abcdefgh.ijklmnop.qrstuvwx before startup",
                "provider rejected abcdefgh.ijklmnop.qrstuvwx before startup",
            ),
        ] {
            assert_eq!(redact_text(input), expected);
            assert_eq!(redact_text(expected), expected);
        }
    }

    #[test]
    fn diagnostic_redaction_removes_complete_private_key_pem_blocks() {
        let complete = concat!(
            "provider rejected private key: -----BEGIN PRIVATE KEY-----\n",
            "cHJpdmF0ZS1rZXktbWF0ZXJpYWw=\n",
            "-----END PRIVATE KEY-----\n",
            "status=401",
        );
        assert_eq!(
            redact_text(complete),
            "provider rejected private key: [REDACTED]\nstatus=401"
        );

        let escaped = concat!(
            "provider rejected -----BEGIN RSA PRIVATE KEY-----\\n",
            "cHJpdmF0ZS1rZXktbWF0ZXJpYWw=\\n",
            "-----END RSA PRIVATE KEY----- status=401",
        );
        assert_eq!(
            redact_text(escaped),
            "provider rejected [REDACTED] status=401"
        );

        let padded_header = concat!(
            "provider rejected -----BEGIN PRIVATE KEY----- \t\n",
            "cHJpdmF0ZS1rZXktbWF0ZXJpYWw=\n",
            "-----END PRIVATE KEY----- status=401",
        );
        assert_eq!(
            redact_text(padded_header),
            "provider rejected [REDACTED] status=401"
        );

        let escaped_padded_header = concat!(
            "provider rejected -----BEGIN RSA PRIVATE KEY----- \t\\n",
            "cHJpdmF0ZS1rZXktbWF0ZXJpYWw=\\n",
            "-----END RSA PRIVATE KEY----- status=401",
        );
        assert_eq!(
            redact_text(escaped_padded_header),
            "provider rejected [REDACTED] status=401"
        );

        let unterminated = concat!(
            "provider rejected -----BEGIN OPENSSH PRIVATE KEY-----\n",
            "cHJpdmF0ZS1rZXktbWF0ZXJpYWw=",
        );
        assert_eq!(redact_text(unterminated), "provider rejected [REDACTED]");
    }

    #[test]
    fn diagnostic_redaction_is_idempotent() {
        for input in [
            "Missing bearer secret-value",
            "Authorization: Bearer secret-value; retry",
            "token=secret-value&reason=expired",
            "token secret-value; reason=expired",
            "password=\"two word secret\" status=403",
        ] {
            let once = redact_text(input);
            assert_eq!(redact_text(&once), once);
        }
        assert_eq!(
            redact_text("Missing bearer [REDACTED]"),
            "Missing bearer [REDACTED]"
        );
        for already_redacted in [
            r#"{"upload_headers":{"authorization":"***REDACTED***"}}"#,
            r#"{\"upload_headers\":{\"authorization\":\"***REDACTED***\"}}"#,
            "{\n  \"upload_headers\": {\n    \"authorization\": \"***REDACTED***\"\n  }\n}",
            "Authorization: Bearer ***REDACTED***; retry",
        ] {
            assert_eq!(redact_text(already_redacted), already_redacted);
            assert!(!redact_text(already_redacted).contains("[REDACTED]***"));
        }
        let smuggled = r#"{"authorization":"***REDACTED***real-secret"}"#;
        assert_eq!(redact_text(smuggled), r#"{"authorization":"[REDACTED]"}"#);
    }

    #[test]
    fn durable_sanitization_keeps_short_lived_upload_grants_redacted() {
        let upload_token = "notion_file_upload_grant_0123456789abcdef";
        let payload = json!({
            "upload_url": "https://api.notion.com/v1/mcp/file_uploads/12345678-1234-4123-8123-123456789abc/send",
            "upload_headers": { "authorization": format!("Bearer {upload_token}") },
            "gcs_url": "https://storage.googleapis.com/bucket/file.pdf?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Credential=uploader%40proj.iam.gserviceaccount.com%2F20261204%2Fauto%2Fstorage%2Fgoog4_request&X-Goog-Signature=0123456789abcdef",
            "text": format!(r#"{{"upload_headers":{{"authorization":"Bearer {upload_token}"}}}}"#),
        });
        let sanitized = sanitize_value(&payload);
        let serialized = sanitized.to_string();
        assert!(!serialized.contains(upload_token));
        assert!(!serialized.contains("uploader%40proj"));
        assert_eq!(sanitized["upload_headers"]["authorization"], "[REDACTED]");
    }

    #[test]
    fn identity_redaction_precedes_multibyte_truncation() {
        let prefix = "MC4CAQAwBQYDK2VwBCIEIA";
        let body = format!("{prefix}{}", "A".repeat(64 - prefix.len()));
        let key = format!("-----BEGIN PRIVATE KEY-----\n{body}\n-----END PRIVATE KEY-----\n");
        // Give only this subprocess the key; do not race other tests' environment.
        if std::env::var_os("PAPERCLIP_IDENTITY_TRUNCATION_TEST").is_none() {
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "durable::state::tests::identity_redaction_precedes_multibyte_truncation",
                    "--nocapture",
                ])
                .env("PAPERCLIP_IDENTITY_TRUNCATION_TEST", "1")
                .env("PAPERCLIP_AGENT_PRIVATE_KEY", &key)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        }
        for material in [&body, &key] {
            let input = format!("{}{material}", "é".repeat(2025));
            let output = redact_text(&input);
            assert!(!output.contains(prefix));
            assert!(output.contains("[REDACTED]"));
            assert!(output.len() <= 4096);
            let persisted = sanitize_value(&json!({"text": input}));
            assert!(!persisted.to_string().contains(prefix));
        }
    }

    #[test]
    fn keeps_the_complete_final_answer_instead_of_a_display_preview() {
        let config = config(PathBuf::from("unused"));
        let mut state = DurableState::new(&config);
        let answer = format!("token=secret-value {}", "Every open task. ".repeat(400));
        assert!(answer.len() > 4_096);
        for (channel, complete) in [("final", true), ("progress", false)] {
            state
                .enqueue_event(
                    &config,
                    "item.completed",
                    EventPriority::P1,
                    json!({"kind": "agentMessage", "channel": channel, "text": answer}),
                )
                .unwrap();
            let text = state
                .outbox
                .last()
                .unwrap()
                .envelope
                .pointer("/payload/payload/text")
                .and_then(Value::as_str)
                .unwrap()
                .to_owned();
            assert!(text.starts_with("token=[REDACTED] "), "{channel}");
            assert!(!text.contains("secret-value"), "{channel}");
            assert_eq!(!text.ends_with("…[truncated]"), complete, "{channel}");
            if complete {
                assert_eq!(text, answer.replace("secret-value", "[REDACTED]"));
            }
        }

        // A frame too small for the complete answer keeps the marked preview.
        let mut small_frame = config.clone();
        small_frame.max_frame_bytes = 8_000;
        let mut small = DurableState::new(&small_frame);
        small
            .enqueue_event(
                &small_frame,
                "item.completed",
                EventPriority::P1,
                json!({"kind": "agentMessage", "channel": "final", "text": answer}),
            )
            .unwrap();
        assert!(small.outbox[0]
            .envelope
            .pointer("/payload/payload/text")
            .and_then(Value::as_str)
            .unwrap()
            .ends_with("…[truncated]"));
    }

    #[test]
    fn final_answer_frame_check_counts_json_escaping_and_hex_encoding() {
        let mut frame = config(PathBuf::from("unused"));
        frame.max_frame_bytes = 64 * 1024;
        frame.max_outbox_bytes = 1024 * 1024;
        let final_text = |answer: &str| {
            let mut state = DurableState::new(&frame);
            state
                .enqueue_event(
                    &frame,
                    "item.completed",
                    EventPriority::P1,
                    json!({"kind": "agentMessage", "channel": "final", "text": answer}),
                )
                .unwrap();
            let envelope = state.outbox[0].envelope.clone();
            // The wire frame hex-encodes the encrypted envelope.
            let envelope_bytes = serde_json::to_vec(&envelope).unwrap().len();
            assert!(
                envelope_bytes * 2 < frame.max_frame_bytes,
                "{envelope_bytes}"
            );
            envelope
                .pointer("/payload/payload/text")
                .and_then(Value::as_str)
                .unwrap()
                .to_owned()
        };

        // 20,000 raw bytes, but about 40,000 once JSON-escaped: keep the preview.
        let quotes = "\"".repeat(20_000);
        assert!(final_text(&quotes).ends_with("…[truncated]"));

        // The same length of plain prose fits and is kept complete.
        let prose = "a".repeat(20_000);
        assert_eq!(final_text(&prose), prose);
    }

    #[test]
    fn diagnostic_redaction_still_bounds_retained_text() {
        let output = redact_text(&format!("token=secret-value {}", "x".repeat(4_096)));
        assert!(output.starts_with("token=[REDACTED] "));
        assert!(output.ends_with("…[truncated]"));
        assert!(!output.contains("secret-value"));
    }

    #[test]
    fn outbox_reserves_capacity_for_p0_and_bounds_frames() {
        let mut bounds_config = config(PathBuf::from("unused"));
        bounds_config.max_outbox_bytes = 1800;
        bounds_config.p0_reserve_bytes = 600;
        let mut state = DurableState::new(&bounds_config);
        while state
            .enqueue_event(
                &bounds_config,
                "item.delta",
                EventPriority::P1,
                json!({"text": "x".repeat(200)}),
            )
            .is_ok()
        {}
        assert!(state.backpressure);
        assert!(state
            .enqueue_event(
                &bounds_config,
                "runner.diagnostic",
                EventPriority::P0,
                json!({"message": "storage pressure"}),
            )
            .is_ok());

        let mut frame_limited = config(PathBuf::from("unused"));
        frame_limited.max_frame_bytes = 1024;
        let mut state = DurableState::new(&frame_limited);
        assert!(state
            .enqueue_event(
                &frame_limited,
                "item.delta",
                EventPriority::P1,
                json!({"text": "x".repeat(2048)}),
            )
            .is_err());
        assert!(state.outbox.is_empty());
    }

    #[test]
    fn durable_state_persists_listener_address_only_for_listen_transports() {
        let dir = temporary_directory("listener-address-listen");
        let store = DurableStateStore::new(&dir).unwrap();
        let mut listen_config = config(dir.clone());
        listen_config.connect_url =
            "listen://127.0.0.1:43210/api/runner/v1/connect/run_1".to_owned();
        let (created, recovered) = store.load_or_create(&listen_config).unwrap();
        assert!(!recovered);
        assert_eq!(created.listener_address.as_deref(), Some("127.0.0.1:43210"));
        let saved: Value = serde_json::from_slice(&fs::read(store.path()).unwrap()).unwrap();
        assert_eq!(saved["listenerAddress"], json!("127.0.0.1:43210"));

        let mut replacement = listen_config.clone();
        replacement.connect_url = "listen://127.0.0.1:43211/api/runner/v1/connect/run_1".to_owned();
        let (reloaded, recovered) = store.load_or_create(&replacement).unwrap();
        assert!(recovered);
        assert_eq!(
            reloaded.listener_address.as_deref(),
            Some("127.0.0.1:43211")
        );
        let resaved: Value = serde_json::from_slice(&fs::read(store.path()).unwrap()).unwrap();
        assert_eq!(resaved["listenerAddress"], json!("127.0.0.1:43211"));

        let dial_dir = temporary_directory("listener-address-dial");
        let dial_store = DurableStateStore::new(&dial_dir).unwrap();
        let dial_config = config(dial_dir.clone());
        let (dial_state, _) = dial_store.load_or_create(&dial_config).unwrap();
        assert_eq!(dial_state.listener_address, None);
        let dial_saved: Value =
            serde_json::from_slice(&fs::read(dial_store.path()).unwrap()).unwrap();
        assert!(dial_saved.get("listenerAddress").is_none());

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&dial_dir);
    }

    #[test]
    fn previous_release_runner_state_without_listener_address_resumes_cleanly() {
        let legacy_json = |cfg: &DurableRunnerConfig| {
            serde_json::to_vec_pretty(&json!({
                "schema": STATE_SCHEMA,
                "runnerInstanceId": cfg.runner_instance_id,
                "environmentLeaseId": cfg.environment_lease_id,
                "runId": cfg.run_id,
                "normalizedSessionId": cfg.normalized_session_id,
                "turnId": cfg.turn_id,
                "itemId": cfg.item_id,
                "lifecycle": "suspended",
                "nextSourceSeq": 4,
                "ackedSourceSeq": 3,
                "lastControllerCommandSeq": 2,
                "compactedThroughControllerSeq": 2,
                "reconnectCount": 2,
                "maxOutboxBytes": cfg.max_outbox_bytes,
                "p0ReserveBytes": cfg.p0_reserve_bytes,
                "peakOutboxBytes": 128,
                "outbox": [],
                "processedCommands": {},
                "processedCommandFingerprints": {},
                "pendingTerminalDelivery": null,
                "executorEventReceipts": {},
                "v2ReplayEvents": {},
                "lastConnectionProtocolVersion": 3,
                "generation": 1,
                "diagnostics": [],
                "backpressure": false,
                "recoverableFailure": null
            }))
            .unwrap()
        };

        let listen_dir = temporary_directory("legacy-resume-listen");
        let listen_store = DurableStateStore::new(&listen_dir).unwrap();
        let mut listen_config = config(listen_dir.clone());
        listen_config.connect_url =
            "listen://127.0.0.1:43215/api/runner/v1/connect/run_1".to_owned();
        fs::write(listen_store.path(), legacy_json(&listen_config)).unwrap();
        #[cfg(unix)]
        fs::set_permissions(listen_store.path(), fs::Permissions::from_mode(0o600)).unwrap();

        let (resumed_listen, recovered) = listen_store.load_or_create(&listen_config).unwrap();
        assert!(recovered);
        assert_eq!(resumed_listen.next_source_seq, 4);
        assert_eq!(resumed_listen.acked_source_seq, 3);
        assert_eq!(resumed_listen.reconnect_count, 2);
        assert_eq!(
            resumed_listen.listener_address.as_deref(),
            Some("127.0.0.1:43215")
        );
        let saved_listen: Value =
            serde_json::from_slice(&fs::read(listen_store.path()).unwrap()).unwrap();
        assert_eq!(saved_listen["listenerAddress"], json!("127.0.0.1:43215"));

        let dial_dir = temporary_directory("legacy-resume-dial");
        let dial_store = DurableStateStore::new(&dial_dir).unwrap();
        let dial_config = config(dial_dir.clone());
        fs::write(dial_store.path(), legacy_json(&dial_config)).unwrap();
        #[cfg(unix)]
        fs::set_permissions(dial_store.path(), fs::Permissions::from_mode(0o600)).unwrap();

        let (resumed_dial, recovered) = dial_store.load_or_create(&dial_config).unwrap();
        assert!(recovered);
        assert_eq!(resumed_dial.next_source_seq, 4);
        assert_eq!(resumed_dial.acked_source_seq, 3);
        assert_eq!(resumed_dial.listener_address, None);
        let saved_dial: Value =
            serde_json::from_slice(&fs::read(dial_store.path()).unwrap()).unwrap();
        assert!(saved_dial.get("listenerAddress").is_none());

        let _ = fs::remove_dir_all(&listen_dir);
        let _ = fs::remove_dir_all(&dial_dir);
    }

    #[test]
    fn semantic_tool_input_enforces_canonical_json_depth_and_node_bounds() {
        let mut depth_64 = json!({});
        for _ in 0..64 {
            depth_64 = json!({ "child": depth_64 });
        }
        assert!(validate_semantic_tool_input("run_paperclip_script", &depth_64).is_ok());

        let depth_65 = json!({ "child": depth_64 });
        assert!(validate_semantic_tool_input("run_paperclip_script", &depth_65).is_err());

        let rows: Vec<Value> = (0..1_500)
            .map(|index| {
                json!([
                    format!("issue-{index}"),
                    format!("TASK-{}", 10_000 + index),
                    "user-1",
                    "chat_channel",
                    "origin-1",
                    null,
                    "done",
                    "2026-12-19T08:00:00.000Z"
                ])
            })
            .collect();
        let batch_input = json!({
            "args": { "rows": rows },
            "code": "return args.rows.length;",
            "readOnly": true,
            "timeoutMs": 60_000
        });
        assert!(validate_semantic_tool_input("run_paperclip_script", &batch_input).is_ok());

        let nodes_250k = Value::Array(vec![Value::Null; MAX_SEMANTIC_INPUT_JSON_NODES - 1]);
        assert!(validate_semantic_input_json_bounds(&nodes_250k).is_ok());
        let nodes_250k_plus_1 = Value::Array(vec![Value::Null; MAX_SEMANTIC_INPUT_JSON_NODES]);
        assert!(validate_semantic_input_json_bounds(&nodes_250k_plus_1).is_err());
    }

    include!("tests/redaction_display_bounds.rs");
    include!("tests/ordinary_label_values.rs");
}
