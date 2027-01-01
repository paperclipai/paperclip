use std::sync::{Arc, Mutex};
use std::time::Duration;

use reqwest::Client;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::local_runner::LocalRunnerError;
use crate::managed_provider::AzureFoundryProviderConfig;

use super::turns::create_foundry_conversation;
use super::{
    FoundryAuthMode, FoundryDynamicAuth, SensitiveCredential, TransientMcpBinding,
    TransientTokenRefreshBinding, DEFAULT_CONVERSATION_CREATE_TIMEOUT,
    ESTIMATED_INPUT_USD_PER_MTOK, ESTIMATED_OUTPUT_USD_PER_MTOK,
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum FoundrySessionRef {
    Pending(String),
    Conversation(String),
    Response(String),
    A2aContext(String),
}

impl FoundrySessionRef {
    pub(super) fn parse(raw: &str) -> Self {
        if let Some(id) = raw.strip_prefix("conv:") {
            if !id.is_empty() {
                return Self::Conversation(id.to_owned());
            }
        }
        if let Some(id) = raw.strip_prefix("resp:") {
            if !id.is_empty() {
                return Self::Response(id.to_owned());
            }
        }
        if let Some(id) = raw.strip_prefix("a2a:") {
            if !id.is_empty() {
                return Self::A2aContext(id.to_owned());
            }
        }
        if let Some(id) = raw.strip_prefix("pending:") {
            if !id.is_empty() {
                return Self::Pending(id.to_owned());
            }
        }
        Self::Pending(raw.to_owned())
    }

    pub(super) fn as_wire_identity(&self) -> String {
        match self {
            Self::Pending(id) => format!("pending:{id}"),
            Self::Conversation(id) => format!("conv:{id}"),
            Self::Response(id) => format!("resp:{id}"),
            Self::A2aContext(id) => format!("a2a:{id}"),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum FoundryIdentityPolicy {
    /// Durable runner mode: `provider_session_id` minted at `session.open` stays
    /// immutable across turns and cold run rotations (`"conv:<id>"` or
    /// `"pending:a2a-session-<uuid>"` / `"pending:resp-session-<uuid>"`), while
    /// remote continuation cursors (`"a2a:<ctx>"` / `"resp:<id>"`) persist in
    /// `durable_event_cursor`.
    DurableImmutable,
    /// Direct provider harness mode: `provider_session_id` advances directly to
    /// the latest remote cursor wire string.
    DirectWire,
}

pub(super) struct AzureFoundryStartOptions<'a> {
    pub(super) credential: SensitiveCredential,
    pub(super) auth_mode: FoundryAuthMode,
    pub(super) expires_at_unix: Option<u64>,
    pub(super) token_refresh: Option<TransientTokenRefreshBinding>,
    pub(super) mcp: Option<TransientMcpBinding>,
    pub(super) resume_session_id: Option<&'a str>,
    pub(super) resume_event_cursor: Option<&'a str>,
    pub(super) identity_policy: FoundryIdentityPolicy,
    pub(super) resume_usage: Option<&'a Value>,
    pub(super) allow_loopback: bool,
    pub(super) read_idle_timeout: Duration,
}

pub(super) struct ResolvedFoundrySessionBootstrap {
    pub(super) session_ref: FoundrySessionRef,
    pub(super) session_identity_wire: String,
    pub(super) durable_cursor_wire: Option<String>,
}

pub(super) fn has_completed_remote_turns(
    session_ref: &FoundrySessionRef,
    durable_cursor_wire: Option<&str>,
    resume_usage: Option<&Value>,
    usage: &UsageTotals,
) -> bool {
    if usage.request_count > 0 {
        return true;
    }
    if resume_usage.is_some() {
        return false;
    }
    durable_cursor_wire.is_some()
        || matches!(
            session_ref,
            FoundrySessionRef::Response(_) | FoundrySessionRef::A2aContext(_)
        )
}

pub(super) fn bootstrap_foundry_session(
    config: &AzureFoundryProviderConfig,
    client: &Client,
    auth_state: &Arc<Mutex<FoundryDynamicAuth>>,
    resume_session_id: Option<&str>,
    resume_event_cursor: Option<&str>,
    identity_policy: FoundryIdentityPolicy,
    read_idle_timeout: Duration,
) -> ResolvedFoundrySessionBootstrap {
    match resume_session_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(existing_identity) => {
            let cursor = resume_event_cursor.map(str::trim).filter(|s| !s.is_empty());
            // When `durable_event_cursor` is absent (e.g., restart before Turn 1
            // completed, or a checkpoint saved by an earlier release), parse
            // `existing_identity`. Durable pre-turn identities live under the
            // `"pending:"` namespace, so they resolve to `FoundrySessionRef::Pending`
            // and never send an invented `contextId` or `previous_response_id`
            // upstream, while previous-release `"conv:<id>"`, `"a2a:<ctx>"`, and
            // `"resp:<id>"` identities still resume their remote cursor cleanly.
            let restored_ref = match cursor {
                Some(cursor_wire) => FoundrySessionRef::parse(cursor_wire),
                None => FoundrySessionRef::parse(existing_identity),
            };
            ResolvedFoundrySessionBootstrap {
                session_ref: restored_ref,
                session_identity_wire: existing_identity.to_owned(),
                durable_cursor_wire: cursor.map(str::to_owned),
            }
        }
        None => {
            if config.protocol == "responses" {
                if let Some(conv_ref) = create_foundry_conversation(
                    client,
                    auth_state,
                    &config.project_endpoint,
                    DEFAULT_CONVERSATION_CREATE_TIMEOUT.min(read_idle_timeout),
                ) {
                    let wire = conv_ref.as_wire_identity();
                    return ResolvedFoundrySessionBootstrap {
                        session_ref: conv_ref,
                        session_identity_wire: wire,
                        durable_cursor_wire: None,
                    };
                }
            }
            let uid = Uuid::new_v4().to_string();
            let pending_id = match (identity_policy, config.protocol.as_str()) {
                (FoundryIdentityPolicy::DurableImmutable, "a2a") => format!("a2a-session-{uid}"),
                (FoundryIdentityPolicy::DurableImmutable, _) => format!("resp-session-{uid}"),
                (FoundryIdentityPolicy::DirectWire, _) => uid,
            };
            let pending = FoundrySessionRef::Pending(pending_id);
            let wire = pending.as_wire_identity();
            ResolvedFoundrySessionBootstrap {
                session_ref: pending,
                session_identity_wire: wire,
                durable_cursor_wire: None,
            }
        }
    }
}

#[derive(Clone, Debug)]
pub(super) struct UsageTotals {
    pub(super) input_tokens: u64,
    pub(super) output_tokens: u64,
    pub(super) cache_read_input_tokens: u64,
    pub(super) cache_write_input_tokens: u64,
    pub(super) request_count: u64,
    pub(super) measured_request_count: u64,
    pub(super) has_unmeasured_turns: bool,
    pub(super) measured_cost_usd: f64,
}

impl UsageTotals {
    pub(super) fn from_snapshot(snapshot: Option<&Value>) -> Result<Self, LocalRunnerError> {
        let Some(snapshot) = snapshot else {
            return Ok(Self {
                input_tokens: 0,
                output_tokens: 0,
                cache_read_input_tokens: 0,
                cache_write_input_tokens: 0,
                request_count: 0,
                measured_request_count: 0,
                has_unmeasured_turns: false,
                measured_cost_usd: 0.0,
            });
        };
        let object = snapshot.as_object().ok_or_else(|| {
            LocalRunnerError::invalid("Azure Foundry durable usage snapshot must be an object")
        })?;
        let read_u64 = |key: &str| {
            object.get(key).and_then(Value::as_u64).ok_or_else(|| {
                LocalRunnerError::invalid(format!(
                    "Azure Foundry durable usage snapshot has invalid {key}"
                ))
            })
        };
        let request_count = read_u64("requestCount")?;
        let (measured_cost_usd, cost_was_null) = match object.get("estimatedCostUsd") {
            Some(Value::Null) => {
                let fallback = match object.get("measuredCostUsd") {
                    Some(val) => val
                        .as_f64()
                        .filter(|value| value.is_finite() && *value >= 0.0)
                        .ok_or_else(|| {
                            LocalRunnerError::invalid(
                                "Azure Foundry durable usage snapshot has invalid measuredCostUsd",
                            )
                        })?,
                    None => 0.0,
                };
                (fallback, true)
            }
            Some(val) => {
                let num = val
                    .as_f64()
                    .filter(|value| value.is_finite() && *value >= 0.0)
                    .ok_or_else(|| {
                        LocalRunnerError::invalid(
                            "Azure Foundry durable usage snapshot has invalid estimatedCostUsd",
                        )
                    })?;
                (num, false)
            }
            None => {
                return Err(LocalRunnerError::invalid(
                    "Azure Foundry durable usage snapshot has invalid estimatedCostUsd",
                ));
            }
        };
        let measured_request_count = match object.get("measuredRequestCount") {
            Some(val) => val
                .as_u64()
                .filter(|count| *count <= request_count)
                .ok_or_else(|| {
                    LocalRunnerError::invalid(
                        "Azure Foundry durable usage snapshot has invalid measuredRequestCount",
                    )
                })?,
            None => {
                if cost_was_null {
                    0
                } else {
                    request_count
                }
            }
        };
        let lower_bound_flag = object
            .get("tokenCountsLowerBound")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let has_unmeasured_turns = object
            .get("hasUnmeasuredTurns")
            .and_then(Value::as_bool)
            .unwrap_or(cost_was_null || lower_bound_flag || measured_request_count < request_count);
        Ok(Self {
            input_tokens: read_u64("inputTokens")?,
            output_tokens: read_u64("outputTokens")?,
            cache_read_input_tokens: read_u64("cacheReadInputTokens")?,
            cache_write_input_tokens: read_u64("cacheWriteInputTokens")?,
            request_count,
            measured_request_count,
            has_unmeasured_turns,
            measured_cost_usd,
        })
    }

    pub(super) fn record_turn(&mut self, usage: Option<(u64, u64, u64)>) {
        self.request_count = self.request_count.saturating_add(1);
        if let Some((input_tokens, output_tokens, cache_read_tokens)) = usage {
            self.input_tokens = self.input_tokens.saturating_add(input_tokens);
            self.output_tokens = self.output_tokens.saturating_add(output_tokens);
            self.cache_read_input_tokens = self
                .cache_read_input_tokens
                .saturating_add(cache_read_tokens);
            self.measured_request_count = self.measured_request_count.saturating_add(1);
            let turn_cost = (input_tokens as f64 / 1_000_000.0) * ESTIMATED_INPUT_USD_PER_MTOK
                + (output_tokens as f64 / 1_000_000.0) * ESTIMATED_OUTPUT_USD_PER_MTOK;
            self.measured_cost_usd = (self.measured_cost_usd + turn_cost).max(0.0);
        } else {
            self.has_unmeasured_turns = true;
        }
    }

    pub(super) fn is_unmeasured(&self) -> bool {
        self.has_unmeasured_turns || (self.request_count > 0 && self.measured_request_count == 0)
    }

    pub(super) fn as_value(&self) -> Value {
        if self.is_unmeasured() {
            json!({
                "inputTokens": self.input_tokens,
                "outputTokens": self.output_tokens,
                "cacheReadInputTokens": self.cache_read_input_tokens,
                "cacheWriteInputTokens": self.cache_write_input_tokens,
                "requestCount": self.request_count,
                "measuredRequestCount": self.measured_request_count,
                "hasUnmeasuredTurns": true,
                "measuredCostUsd": self.measured_cost_usd,
                "estimatedCostUsd": Value::Null,
                "tokenCountsLowerBound": true,
                "costSource": "paperclip_estimate",
            })
        } else {
            json!({
                "inputTokens": self.input_tokens,
                "outputTokens": self.output_tokens,
                "cacheReadInputTokens": self.cache_read_input_tokens,
                "cacheWriteInputTokens": self.cache_write_input_tokens,
                "requestCount": self.request_count,
                "measuredRequestCount": self.measured_request_count,
                "hasUnmeasuredTurns": false,
                "estimatedCostUsd": self.measured_cost_usd,
                "costSource": "paperclip_estimate",
            })
        }
    }
}
