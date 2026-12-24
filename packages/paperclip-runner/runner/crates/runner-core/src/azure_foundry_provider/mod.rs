//! Microsoft Foundry (Azure) hired custom application agent provider.
//!
//! Boundary C / Layer 2 (`C2`): streams directly to a customer-owned Foundry
//! agent over `/endpoint/protocols/openai/responses` (SSE) or
//! `/endpoint/protocols/a2a` (JSON-RPC 2.0) with zero middleman VM hop.
//!
//! Security invariants:
//! - Bearer tokens (`AZURE_FOUNDRY_BEARER_TOKEN`) and run-scoped MCP tokens
//!   (`PAPERCLIP_FOUNDRY_MCP_BEARER_TOKEN`, `PAPERCLIP_FOUNDRY_MCP_URL`) are
//!   read exclusively from the sanitized process environment and are NEVER
//!   persisted to `managed-provider-state.json`.
//! - OpenAI Responses `tools: [{ type: "mcp", ... }]` is attached ONLY when
//!   `enable_paperclip_mcp` is enabled and `PAPERCLIP_FOUNDRY_MCP_URL` is a
//!   non-loopback `https://` URL so cloud Azure Foundry never rejects
//!   `http://127.0.0.1` callback URLs with HTTP 400.

use std::collections::VecDeque;
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use reqwest::header::{HeaderValue, ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use reqwest::Client;
use serde_json::{json, Value};
use tokio::sync::watch;
use uuid::Uuid;

use crate::local_runner::LocalRunnerError;
use crate::managed_provider::{
    AzureFoundryProviderConfig, Provider, ProviderEvent, ProviderKind, ProviderRuntimeIdentity,
};
use crate::provider_bridge::ToolResult;

pub(crate) const MAX_AZURE_FOUNDRY_TOOLS: usize = crate::provider_bridge::MAX_AUTHORIZED_TOOLS;
pub(super) const MAX_STREAM_CHUNK_SLICE_BYTES: usize = 8 * 1024;
pub(super) const MAX_ERROR_BODY_BYTES: usize = 8 * 1024;
pub(super) const MAX_CONVERSATION_BODY_BYTES: usize = 64 * 1024;
pub(super) const MAX_SSE_LINE_BYTES: usize = 4 * 1024 * 1024;
pub(super) const MAX_RESPONSE_BODY_BYTES: usize = 8 * 1024 * 1024;
pub(super) const MAX_ACCUMULATED_OUTPUT_BYTES: usize = 8 * 1024 * 1024;
pub(super) const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
pub(super) const DEFAULT_CONVERSATION_CREATE_TIMEOUT: Duration = Duration::from_secs(10);
pub(super) const DEFAULT_READ_IDLE_TIMEOUT: Duration = Duration::from_secs(90);
pub(super) const RESPONSES_API_VERSION: &str = "v1";
const A2A_VERSION: &str = "1.0";
const FOUNDRY_A2A_FEATURES: &str = "A2AAgents=V1Preview";

const ALLOWED_FOUNDRY_HOST_SUFFIXES: &[&str] = &[
    ".services.ai.azure.com",
    ".cognitiveservices.azure.com",
    ".openai.azure.com",
];

// Conservative blended token estimate (USD per 1M tokens) when the remote
// black-box agent reports token counts without a currency line item.
const ESTIMATED_INPUT_USD_PER_MTOK: f64 = 3.0;
const ESTIMATED_OUTPUT_USD_PER_MTOK: f64 = 15.0;

pub(super) struct SensitiveCredential(String);

impl Drop for SensitiveCredential {
    fn drop(&mut self) {
        self.0.clear();
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum FoundryAuthMode {
    Bearer,
    ApiKey,
}

#[derive(Clone, Debug)]
pub(super) struct TransientMcpBinding {
    url: String,
    bearer_token: String,
}

impl Drop for TransientMcpBinding {
    fn drop(&mut self) {
        self.url.clear();
        self.bearer_token.clear();
    }
}

#[derive(Clone, Debug)]
pub(super) struct TransientTokenRefreshBinding {
    pub(super) url: String,
    pub(super) bearer_token: String,
}

impl Drop for TransientTokenRefreshBinding {
    fn drop(&mut self) {
        self.url.clear();
        self.bearer_token.clear();
    }
}

pub(super) struct FoundryDynamicAuth {
    pub(super) credential: SensitiveCredential,
    pub(super) auth_mode: FoundryAuthMode,
    pub(super) expires_at_unix: Option<u64>,
    pub(super) refresh: Option<TransientTokenRefreshBinding>,
    pub(super) refresh_client: Option<Client>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum FoundrySessionRef {
    Pending(String),
    Conversation(String),
    Response(String),
    A2aContext(String),
}

impl FoundrySessionRef {
    fn parse(raw: &str) -> Self {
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

    fn as_wire_identity(&self) -> String {
        match self {
            Self::Pending(id) => format!("pending:{id}"),
            Self::Conversation(id) => format!("conv:{id}"),
            Self::Response(id) => format!("resp:{id}"),
            Self::A2aContext(id) => format!("a2a:{id}"),
        }
    }
}

pub(super) enum WorkerEvent {
    Delta {
        turn_id: String,
        item_id: String,
        delta: String,
    },
    Completed {
        turn_id: String,
        item_id: String,
        text: String,
        new_session_ref: Option<FoundrySessionRef>,
        usage: Option<(u64, u64, u64)>,
        interrupted: bool,
    },
    Failed {
        turn_id: String,
        code: String,
        message: String,
        retryable: bool,
    },
}

#[derive(Clone, Debug)]
pub(super) struct UsageTotals {
    input_tokens: u64,
    output_tokens: u64,
    cache_read_input_tokens: u64,
    cache_write_input_tokens: u64,
    request_count: u64,
    measured_request_count: u64,
    has_unmeasured_turns: bool,
    measured_cost_usd: f64,
}

impl UsageTotals {
    fn from_snapshot(snapshot: Option<&Value>) -> Result<Self, LocalRunnerError> {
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

    fn record_turn(&mut self, usage: Option<(u64, u64, u64)>) {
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

    fn is_unmeasured(&self) -> bool {
        self.has_unmeasured_turns || (self.request_count > 0 && self.measured_request_count == 0)
    }

    fn as_value(&self) -> Value {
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

pub(crate) fn is_valid_foundry_project_endpoint(raw: &str, allow_loopback: bool) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 || trimmed.chars().any(char::is_control) {
        return false;
    }
    let Ok(url) = reqwest::Url::parse(trimmed) else {
        return false;
    };
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let lower_host = host.to_ascii_lowercase();
    let is_loopback = matches!(lower_host.as_str(), "localhost" | "127.0.0.1" | "[::1]");
    if is_loopback {
        if !allow_loopback {
            return false;
        }
        if !matches!(url.scheme(), "http" | "https") {
            return false;
        }
    } else {
        if url.scheme() != "https" {
            return false;
        }
        if !ALLOWED_FOUNDRY_HOST_SUFFIXES
            .iter()
            .any(|suffix| lower_host.ends_with(suffix))
        {
            return false;
        }
    }
    let path = url.path().trim_end_matches('/');
    let Some(project) = path.strip_prefix("/api/projects/") else {
        return false;
    };
    !project.is_empty()
        && !project.contains('/')
        && project.len() <= 128
        && project
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

pub(crate) fn is_public_https_mcp_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    let Ok(url) = reqwest::Url::parse(trimmed) else {
        return false;
    };
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let lower = host.to_ascii_lowercase();
    !matches!(
        lower.as_str(),
        "localhost" | "127.0.0.1" | "[::1]" | "0.0.0.0"
    ) && !lower.ends_with(".local")
}

pub(crate) fn loopback_foundry_endpoint_allowed() -> bool {
    cfg!(test)
        || std::env::var("PAPERCLIP_ALLOW_LOOPBACK_FOUNDRY_ENDPOINT")
            .ok()
            .is_some_and(|value| value == "1" || value.eq_ignore_ascii_case("true"))
}

pub(super) fn percent_encode_path_segment(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            encoded.push(char::from(byte));
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

mod turns;
use self::turns::*;

pub struct AzureFoundryProvider {
    config: AzureFoundryProviderConfig,
    client: Client,
    auth_state: Arc<Mutex<FoundryDynamicAuth>>,
    mcp: Option<TransientMcpBinding>,
    session_ref: FoundrySessionRef,
    session_identity_wire: String,
    durable_cursor_wire: Option<String>,
    keep_stable_session_identity: bool,
    usage: UsageTotals,
    max_estimated_session_cost_usd: f64,
    read_idle_timeout: Duration,
    active_turn_id: Option<String>,
    active_cancel: Option<watch::Sender<bool>>,
    active_rx: Option<Receiver<WorkerEvent>>,
    active_join: Option<JoinHandle<()>>,
    queued_events: VecDeque<ProviderEvent>,
}

impl AzureFoundryProvider {
    pub fn start(
        config: &AzureFoundryProviderConfig,
        resume_session_id: Option<&str>,
        resume_usage: Option<&Value>,
    ) -> Result<Self, LocalRunnerError> {
        Self::start_durable(config, resume_session_id, None, resume_usage)
    }

    pub fn start_durable(
        config: &AzureFoundryProviderConfig,
        resume_session_id: Option<&str>,
        resume_event_cursor: Option<&str>,
        resume_usage: Option<&Value>,
    ) -> Result<Self, LocalRunnerError> {
        let allow_loopback = loopback_foundry_endpoint_allowed();
        let (credential, auth_mode) = if let Some(token) =
            std::env::var("AZURE_FOUNDRY_BEARER_TOKEN")
                .ok()
                .map(|value| value.trim().to_owned())
                .filter(|value| !value.is_empty())
        {
            let mode = match std::env::var("AZURE_FOUNDRY_AUTH_MODE").ok().as_deref() {
                Some("api_key") => FoundryAuthMode::ApiKey,
                _ => FoundryAuthMode::Bearer,
            };
            (SensitiveCredential(token), mode)
        } else {
            return Err(LocalRunnerError::invalid(
                "AZURE_FOUNDRY_BEARER_TOKEN is required to invoke a Microsoft Foundry agent",
            ));
        };

        let expires_at_unix = std::env::var("AZURE_FOUNDRY_TOKEN_EXPIRES_AT_UNIX")
            .ok()
            .and_then(|raw| raw.trim().parse::<u64>().ok())
            .filter(|val| *val > 0);

        let token_refresh = if auth_mode == FoundryAuthMode::Bearer {
            match (
                std::env::var("AZURE_FOUNDRY_TOKEN_REFRESH_URL")
                    .ok()
                    .map(|v| v.trim().to_owned())
                    .filter(|v| !v.is_empty()),
                std::env::var("AZURE_FOUNDRY_TOKEN_REFRESH_BEARER")
                    .ok()
                    .map(|v| v.trim().to_owned())
                    .filter(|v| !v.is_empty()),
            ) {
                (Some(url), Some(bearer_token)) => {
                    Some(TransientTokenRefreshBinding { url, bearer_token })
                }
                _ => None,
            }
        } else {
            None
        };

        let mcp = match (
            std::env::var("PAPERCLIP_FOUNDRY_MCP_URL")
                .ok()
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty()),
            std::env::var("PAPERCLIP_FOUNDRY_MCP_BEARER_TOKEN")
                .ok()
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty()),
        ) {
            (Some(url), Some(bearer_token)) => Some(TransientMcpBinding { url, bearer_token }),
            _ => None,
        };

        Self::start_with_credentials_and_refresh_internal(
            config,
            credential,
            auth_mode,
            expires_at_unix,
            token_refresh,
            mcp,
            resume_session_id,
            resume_event_cursor,
            true,
            resume_usage,
            allow_loopback,
            DEFAULT_READ_IDLE_TIMEOUT,
        )
    }

    fn start_with_credentials(
        config: &AzureFoundryProviderConfig,
        credential: SensitiveCredential,
        auth_mode: FoundryAuthMode,
        mcp: Option<TransientMcpBinding>,
        resume_session_id: Option<&str>,
        resume_usage: Option<&Value>,
        allow_loopback: bool,
    ) -> Result<Self, LocalRunnerError> {
        Self::start_with_credentials_and_timeout(
            config,
            credential,
            auth_mode,
            mcp,
            resume_session_id,
            resume_usage,
            allow_loopback,
            DEFAULT_READ_IDLE_TIMEOUT,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn start_with_credentials_and_timeout(
        config: &AzureFoundryProviderConfig,
        credential: SensitiveCredential,
        auth_mode: FoundryAuthMode,
        mcp: Option<TransientMcpBinding>,
        resume_session_id: Option<&str>,
        resume_usage: Option<&Value>,
        allow_loopback: bool,
        read_idle_timeout: Duration,
    ) -> Result<Self, LocalRunnerError> {
        Self::start_with_credentials_and_refresh(
            config,
            credential,
            auth_mode,
            None,
            None,
            mcp,
            resume_session_id,
            resume_usage,
            allow_loopback,
            read_idle_timeout,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn start_with_credentials_and_refresh(
        config: &AzureFoundryProviderConfig,
        credential: SensitiveCredential,
        auth_mode: FoundryAuthMode,
        expires_at_unix: Option<u64>,
        token_refresh: Option<TransientTokenRefreshBinding>,
        mcp: Option<TransientMcpBinding>,
        resume_session_id: Option<&str>,
        resume_usage: Option<&Value>,
        allow_loopback: bool,
        read_idle_timeout: Duration,
    ) -> Result<Self, LocalRunnerError> {
        Self::start_with_credentials_and_refresh_internal(
            config,
            credential,
            auth_mode,
            expires_at_unix,
            token_refresh,
            mcp,
            resume_session_id,
            None,
            false,
            resume_usage,
            allow_loopback,
            read_idle_timeout,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn start_with_credentials_and_refresh_internal(
        config: &AzureFoundryProviderConfig,
        credential: SensitiveCredential,
        auth_mode: FoundryAuthMode,
        expires_at_unix: Option<u64>,
        token_refresh: Option<TransientTokenRefreshBinding>,
        mcp: Option<TransientMcpBinding>,
        resume_session_id: Option<&str>,
        resume_event_cursor: Option<&str>,
        keep_stable_session_identity: bool,
        resume_usage: Option<&Value>,
        allow_loopback: bool,
        read_idle_timeout: Duration,
    ) -> Result<Self, LocalRunnerError> {
        if !is_valid_foundry_project_endpoint(&config.project_endpoint, allow_loopback) {
            return Err(LocalRunnerError::invalid(
                "Azure Foundry projectEndpoint is invalid or not an admitted Azure Foundry origin",
            ));
        }
        if !matches!(config.protocol.as_str(), "responses" | "a2a") {
            return Err(LocalRunnerError::invalid(
                "Azure Foundry protocol must be responses or a2a",
            ));
        }
        let _ = build_auth_header_value(&credential, auth_mode)?;
        let require_https = config.project_endpoint.starts_with("https://");
        let client = build_http_client(require_https)?;

        let (validated_refresh, refresh_client) = match token_refresh {
            Some(binding) if auth_mode == FoundryAuthMode::Bearer => {
                match classify_token_refresh_url(&binding.url, true) {
                    Some(is_loopback)
                        if HeaderValue::from_str(&format!("Bearer {}", binding.bearer_token))
                            .is_ok() =>
                    {
                        let r_client = build_http_client(!is_loopback)?;
                        (Some(binding), Some(r_client))
                    }
                    _ => (None, None),
                }
            }
            _ => (None, None),
        };

        let auth_state = Arc::new(Mutex::new(FoundryDynamicAuth {
            credential,
            auth_mode,
            expires_at_unix,
            refresh: validated_refresh,
            refresh_client,
        }));

        let (session_ref, session_identity_wire, durable_cursor_wire) =
            match resume_session_id.map(str::trim).filter(|s| !s.is_empty()) {
                Some(existing_identity) => {
                    let cursor = resume_event_cursor.map(str::trim).filter(|s| !s.is_empty());
                    let restored_ref = match cursor {
                        Some(cursor_wire) => FoundrySessionRef::parse(cursor_wire),
                        None => FoundrySessionRef::parse(existing_identity),
                    };
                    (
                        restored_ref,
                        existing_identity.to_owned(),
                        cursor.map(str::to_owned),
                    )
                }
                None => {
                    if config.protocol == "responses" {
                        match create_foundry_conversation(
                            &client,
                            &auth_state,
                            &config.project_endpoint,
                            DEFAULT_CONVERSATION_CREATE_TIMEOUT.min(read_idle_timeout),
                        ) {
                            Some(conv_ref) => {
                                let wire = conv_ref.as_wire_identity();
                                (conv_ref, wire, None)
                            }
                            None => {
                                let uid = Uuid::new_v4().to_string();
                                let pending = FoundrySessionRef::Pending(uid.clone());
                                let wire = if keep_stable_session_identity {
                                    format!("resp:session-{uid}")
                                } else {
                                    pending.as_wire_identity()
                                };
                                (pending, wire, None)
                            }
                        }
                    } else {
                        let uid = Uuid::new_v4().to_string();
                        let pending = FoundrySessionRef::Pending(uid.clone());
                        let wire = if keep_stable_session_identity {
                            format!("a2a:session-{uid}")
                        } else {
                            pending.as_wire_identity()
                        };
                        (pending, wire, None)
                    }
                }
            };
        let usage = UsageTotals::from_snapshot(resume_usage)?;
        Ok(Self {
            config: config.clone(),
            client,
            auth_state,
            mcp,
            session_ref,
            session_identity_wire,
            durable_cursor_wire,
            keep_stable_session_identity,
            usage,
            max_estimated_session_cost_usd: config.max_estimated_session_cost_usd,
            read_idle_timeout,
            active_turn_id: None,
            active_cancel: None,
            active_rx: None,
            active_join: None,
            queued_events: VecDeque::new(),
        })
    }

    fn join_worker(&mut self) {
        if let Some(cancel) = self.active_cancel.take() {
            let _ = cancel.send(true);
        }
        self.active_rx = None;
        if let Some(handle) = self.active_join.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for AzureFoundryProvider {
    fn drop(&mut self) {
        self.join_worker();
    }
}

impl Provider for AzureFoundryProvider {
    fn kind(&self) -> ProviderKind {
        ProviderKind::AzureFoundry
    }

    fn runtime_identity(&self) -> ProviderRuntimeIdentity {
        ProviderRuntimeIdentity::RemoteService {
            service: "azure_foundry_agent".to_owned(),
            provider_session_id: self.session_identity_wire.clone(),
            process_id: None,
        }
    }

    fn session_identity(&self) -> &str {
        &self.session_identity_wire
    }

    fn provider_session_id(&self) -> Option<&str> {
        Some(&self.session_identity_wire)
    }

    fn durable_event_cursor(&self) -> Option<&str> {
        self.durable_cursor_wire.as_deref()
    }

    fn model_request_count(&self) -> Option<u64> {
        Some(self.usage.request_count)
    }

    fn usage_snapshot(&self) -> Option<Value> {
        Some(self.usage.as_value())
    }

    fn increase_budget(&mut self, maximum_cost_usd: f64) -> Result<Value, LocalRunnerError> {
        if !maximum_cost_usd.is_finite() || maximum_cost_usd <= self.max_estimated_session_cost_usd
        {
            return Err(LocalRunnerError::invalid(
                "Azure Foundry session budget ceiling must strictly increase",
            ));
        }
        self.max_estimated_session_cost_usd = maximum_cost_usd;
        Ok(json!({ "maxEstimatedSessionCostUsd": maximum_cost_usd }))
    }

    fn preflight_turn(&mut self) -> Result<(), LocalRunnerError> {
        if self.usage.measured_cost_usd >= self.max_estimated_session_cost_usd {
            return Err(LocalRunnerError::invalid(
                "Azure Foundry estimated session spend ceiling reached; raise it explicitly before continuing",
            ));
        }
        Ok(())
    }

    fn start_turn(
        &mut self,
        message: &str,
        _cwd: &str,
        turn_id: &str,
    ) -> Result<Value, LocalRunnerError> {
        if self.active_turn_id.is_some() {
            return Err(LocalRunnerError::invalid(
                "Azure Foundry provider already has an active turn",
            ));
        }
        let item_id = format!("foundry-item-{}", Uuid::new_v4());
        let (tx, rx) = mpsc::sync_channel::<WorkerEvent>(256);
        let (cancel_tx, mut cancel_rx) = watch::channel(false);
        let client = self.client.clone();
        let auth_state = Arc::clone(&self.auth_state);
        let config = self.config.clone();
        let session_ref = self.session_ref.clone();
        let mcp = self.mcp.clone();
        let msg = message.to_owned();
        let turn = turn_id.to_owned();
        let item = item_id.clone();
        let read_idle_timeout = self.read_idle_timeout;

        let handle = thread::Builder::new()
            .name("paperclip-azure-foundry-turn".to_owned())
            .spawn(move || {
                let runtime = match tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                {
                    Ok(rt) => rt,
                    Err(error) => {
                        let _ = tx.send(WorkerEvent::Failed {
                            turn_id: turn,
                            code: "azure_foundry_runtime_error".to_owned(),
                            message: format!("Failed to initialize Foundry async runtime: {error}"),
                            retryable: true,
                        });
                        return;
                    }
                };
                runtime.block_on(async move {
                    match config.protocol.as_str() {
                        "a2a" => {
                            run_a2a_turn(
                                &client,
                                &auth_state,
                                &config,
                                &session_ref,
                                &msg,
                                &turn,
                                &item,
                                mcp.as_ref(),
                                read_idle_timeout,
                                &mut cancel_rx,
                                &tx,
                            )
                            .await
                        }
                        _ => {
                            run_responses_turn(
                                &client,
                                &auth_state,
                                &config,
                                &session_ref,
                                &msg,
                                &turn,
                                &item,
                                mcp.as_ref(),
                                read_idle_timeout,
                                &mut cancel_rx,
                                &tx,
                            )
                            .await
                        }
                    }
                });
            })
            .map_err(|error| {
                LocalRunnerError::invalid(format!(
                    "failed to spawn Azure Foundry streaming worker: {error}"
                ))
            })?;

        self.active_turn_id = Some(turn_id.to_owned());
        self.active_cancel = Some(cancel_tx);
        self.active_rx = Some(rx);
        self.active_join = Some(handle);
        self.queued_events.push_back(ProviderEvent::Notification {
            method: "turn/started".to_owned(),
            params: json!({
                "turnId": turn_id,
                "turn": { "id": turn_id, "status": "inProgress" },
            }),
        });
        self.queued_events.push_back(ProviderEvent::Notification {
            method: "item/started".to_owned(),
            params: json!({
                "turnId": turn_id,
                "item": {
                    "id": item_id,
                    "type": "agentMessage",
                    "provisional": true,
                },
            }),
        });
        Ok(json!({
            "started": true,
            "protocol": self.config.protocol,
            "agentName": self.config.agent_name,
        }))
    }

    fn interrupt_turn(&mut self, _turn_id: &str) -> Result<Value, LocalRunnerError> {
        if let Some(cancel) = self.active_cancel.as_ref() {
            let _ = cancel.send(true);
        }
        Ok(json!({ "interrupted": true }))
    }

    fn read(&mut self) -> Result<Value, LocalRunnerError> {
        Ok(json!({
            "provider": "azure_foundry",
            "agentName": self.config.agent_name,
            "protocol": self.config.protocol,
            "providerSessionId": self.session_identity_wire,
        }))
    }

    fn poll(&mut self) -> Result<Option<ProviderEvent>, LocalRunnerError> {
        if let Some(event) = self.queued_events.pop_front() {
            return Ok(Some(event));
        }
        let Some(rx) = self.active_rx.as_ref() else {
            return Ok(None);
        };
        let worker_event = match rx.try_recv() {
            Ok(ev) => ev,
            Err(mpsc::TryRecvError::Empty) => return Ok(None),
            Err(mpsc::TryRecvError::Disconnected) => {
                let turn_id = self.active_turn_id.take();
                self.join_worker();
                return Ok(turn_id.map(|id| ProviderEvent::Notification {
                    method: "turn/completed".to_owned(),
                    params: json!({
                        "turnId": id,
                        "turn": { "id": id, "status": "failed" },
                        "error": {
                            "code": "azure_foundry_worker_disconnected",
                            "message": "Azure Foundry worker exited before completing the turn",
                            "retryable": true,
                        },
                    }),
                }));
            }
        };

        match worker_event {
            WorkerEvent::Delta {
                turn_id,
                item_id,
                delta,
            } => Ok(Some(ProviderEvent::Notification {
                method: "item/agentMessage/delta".to_owned(),
                params: json!({
                    "turnId": turn_id,
                    "itemId": item_id,
                    "delta": delta,
                    "provisional": true,
                }),
            })),
            WorkerEvent::Completed {
                turn_id,
                item_id,
                text,
                new_session_ref,
                usage,
                interrupted,
            } => {
                if let Some(updated) = new_session_ref {
                    let wire = updated.as_wire_identity();
                    self.durable_cursor_wire = Some(wire.clone());
                    if !self.keep_stable_session_identity {
                        self.session_identity_wire = wire;
                    }
                    self.session_ref = updated;
                }
                self.usage.record_turn(usage);
                self.active_turn_id = None;
                self.join_worker();

                let item_completed = ProviderEvent::Notification {
                    method: "item/completed".to_owned(),
                    params: json!({
                        "turnId": turn_id,
                        "item": {
                            "id": item_id,
                            "type": "agentMessage",
                            "phase": if interrupted { "commentary" } else { "final_answer" },
                            "text": text,
                            "authoritative": true,
                        },
                    }),
                };
                let usage_event = ProviderEvent::Notification {
                    method: "thread/tokenUsage/updated".to_owned(),
                    params: json!({
                        "turnId": turn_id,
                        "usage": self.usage.as_value(),
                    }),
                };
                let turn_completed = ProviderEvent::Notification {
                    method: "turn/completed".to_owned(),
                    params: json!({
                        "turnId": turn_id,
                        "turn": {
                            "id": turn_id,
                            "status": if interrupted { "interrupted" } else { "completed" },
                        },
                    }),
                };
                self.queued_events.push_back(usage_event);
                self.queued_events.push_back(turn_completed);
                Ok(Some(item_completed))
            }
            WorkerEvent::Failed {
                turn_id,
                code,
                message,
                retryable,
            } => {
                self.active_turn_id = None;
                self.join_worker();
                Ok(Some(ProviderEvent::Notification {
                    method: "turn/completed".to_owned(),
                    params: json!({
                        "turnId": turn_id,
                        "turn": { "id": turn_id, "status": "failed" },
                        "error": {
                            "code": code,
                            "message": message,
                            "retryable": retryable,
                        },
                    }),
                }))
            }
        }
    }

    fn deliver_tool_result(&mut self, _result: &ToolResult) -> Result<(), LocalRunnerError> {
        // C2 hired application agents execute tools over scoped MCP rather than
        // inline PRP custom tool calls.
        Ok(())
    }

    fn shutdown(&mut self) -> Result<(), LocalRunnerError> {
        self.join_worker();
        Ok(())
    }
}

#[cfg(test)]
mod tests;
