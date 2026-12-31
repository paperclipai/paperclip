//! AWS Bedrock AgentCore Runtime hired custom application agent provider (`C2`).
//!
//! Boundary C / Layer 2 (`C2`): streams directly to a customer-owned AgentCore
//! Runtime agent (AWS Strands, LangGraph, or A2A container) via SigV4-signed
//! `POST https://bedrock-agentcore.<region>.amazonaws.com/runtimes/{encodedArn}/invocations`
//! with zero middleman VM hop.
//!
//! Security invariants:
//! - Transient AWS STS credentials (`AWS_AGENTCORE_ACCESS_KEY_ID`,
//!   `AWS_AGENTCORE_SECRET_ACCESS_KEY`, `AWS_AGENTCORE_SESSION_TOKEN`) and
//!   run-scoped Paperclip MCP tokens (`PAPERCLIP_AGENTCORE_MCP_URL`,
//!   `PAPERCLIP_AGENTCORE_MCP_BEARER_TOKEN`) are read exclusively from the
//!   sanitized process environment and are NEVER persisted to
//!   `managed-provider-state.json`.
//! - Run-scoped MCP credentials are passed in the invocation payload ONLY when
//!   `enable_paperclip_mcp` is enabled and `PAPERCLIP_AGENTCORE_MCP_URL` is a
//!   non-loopback `https://` URL (or when a loopback test endpoint override is
//!   explicitly active outside production).

mod sigv4;

use std::collections::VecDeque;
use std::future::{poll_fn, Future};
use std::pin::pin;
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::sync::{Arc, Mutex};
use std::task::Poll;
use std::thread::{self, JoinHandle};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use reqwest::header::{HeaderName, HeaderValue, AUTHORIZATION, CONTENT_TYPE};
use reqwest::Client;
use serde_json::{json, Value};
use tokio::sync::watch;
use uuid::Uuid;

use crate::azure_foundry_provider::{
    extract_clean_foundry_turn_input_with_context, is_public_https_mcp_url,
};
use crate::local_runner::LocalRunnerError;
use crate::managed_provider::{
    AwsAgentCoreRuntimeProviderConfig, Provider, ProviderEvent, ProviderKind,
    ProviderRuntimeIdentity,
};
use crate::provider_bridge::ToolResult;

use self::sigv4::{encode_rfc3986, sign_bedrock_agentcore_post, AwsSigV4Credentials};

pub(crate) const MAX_AWS_AGENTCORE_RUNTIME_TOOLS: usize =
    crate::provider_bridge::MAX_AUTHORIZED_TOOLS;

const MAX_STREAM_CHUNK_SLICE_BYTES: usize = 8 * 1024;
const MAX_ERROR_BODY_BYTES: usize = 8 * 1024;
const MAX_SSE_LINE_BYTES: usize = 4 * 1024 * 1024;
const MAX_RESPONSE_BODY_BYTES: usize = 8 * 1024 * 1024;
const MAX_ACCUMULATED_OUTPUT_BYTES: usize = 8 * 1024 * 1024;
const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const DEFAULT_READ_IDLE_TIMEOUT: Duration = Duration::from_secs(120);
const CREDENTIAL_REFRESH_PROACTIVE_SKEW_SECS: u64 = 120;
const MAX_CREDENTIAL_REFRESH_BODY_BYTES: usize = 32 * 1024;
const CREDENTIAL_REFRESH_ACTION_HEADER: &str = "x-paperclip-agentcore-action";
const CREDENTIAL_REFRESH_ACTION_VALUE: &str = "refresh_aws_credentials";

const ESTIMATED_INPUT_USD_PER_MTOK: f64 = 3.0;
const ESTIMATED_OUTPUT_USD_PER_MTOK: f64 = 15.0;

#[derive(Clone, Debug)]
struct TransientMcpBinding {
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
struct TransientRefreshBinding {
    url: String,
    bearer_token: String,
}

impl Drop for TransientRefreshBinding {
    fn drop(&mut self) {
        self.url.clear();
        self.bearer_token.clear();
    }
}

struct AwsDynamicAuth {
    credentials: AwsSigV4Credentials,
    expires_at_unix: Option<u64>,
    refresh: Option<TransientRefreshBinding>,
    refresh_client: Option<Client>,
}

enum WorkerEvent {
    Delta {
        turn_id: String,
        item_id: String,
        delta: String,
    },
    Completed {
        turn_id: String,
        item_id: String,
        text: String,
        new_cursor: Option<String>,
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

pub(crate) fn is_valid_aws_region(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.len() < 9 || trimmed.len() > 32 {
        return false;
    }
    let parts: Vec<&str> = trimmed.split('-').collect();
    if parts.len() < 3 {
        return false;
    }
    let Some((last, prefix)) = parts.split_last() else {
        return false;
    };
    !last.is_empty()
        && last.bytes().all(|b| b.is_ascii_digit())
        && prefix[0].len() >= 2
        && prefix
            .iter()
            .all(|seg| !seg.is_empty() && seg.bytes().all(|b| b.is_ascii_lowercase()))
}

pub(crate) fn is_valid_agentcore_runtime_arn_for_region(arn: &str, expected_region: &str) -> bool {
    let trimmed = arn.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 || trimmed.chars().any(char::is_control) {
        return false;
    }
    if !is_valid_aws_region(expected_region) {
        return false;
    }
    let parts: Vec<&str> = trimmed.splitn(6, ':').collect();
    if parts.len() != 6 {
        return false;
    }
    if parts[0] != "arn"
        || !matches!(parts[1], "aws" | "aws-cn" | "aws-us-gov")
        || parts[2] != "bedrock-agentcore"
        || parts[3] != expected_region.trim()
        || parts[4].len() != 12
        || !parts[4].bytes().all(|b| b.is_ascii_digit())
    {
        return false;
    }
    let Some(runtime_id) = parts[5].strip_prefix("runtime/") else {
        return false;
    };
    !runtime_id.is_empty()
        && runtime_id.len() <= 256
        && !runtime_id.contains('/')
        && runtime_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

pub(crate) fn is_valid_agentcore_session_id(raw: &str) -> bool {
    let len = raw.len();
    (33..=256).contains(&len)
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

pub(crate) fn loopback_agentcore_endpoint_allowed_with_env(
    node_env: Option<&str>,
    flag: Option<&str>,
) -> bool {
    if node_env.is_some_and(|val| val.trim().eq_ignore_ascii_case("production")) {
        return false;
    }
    flag.is_some_and(|value| {
        let trimmed = value.trim();
        trimmed == "1" || trimmed.eq_ignore_ascii_case("true")
    })
}

pub(crate) fn loopback_agentcore_endpoint_allowed() -> bool {
    if !cfg!(test) {
        return loopback_agentcore_endpoint_allowed_with_env(
            std::env::var("NODE_ENV").ok().as_deref(),
            std::env::var("PAPERCLIP_ALLOW_LOOPBACK_AGENTCORE_ENDPOINT")
                .ok()
                .as_deref(),
        );
    }
    true
}

fn validate_loopback_endpoint_override(
    raw: &str,
    allow_loopback: bool,
) -> Result<String, LocalRunnerError> {
    if !allow_loopback {
        return Err(LocalRunnerError::invalid(
            "AWS_AGENTCORE_ENDPOINT_OVERRIDE is permitted only in non-production loopback tests",
        ));
    }
    let trimmed = raw.trim().trim_end_matches('/');
    let url = reqwest::Url::parse(trimmed).map_err(|_| {
        LocalRunnerError::invalid("AWS_AGENTCORE_ENDPOINT_OVERRIDE is not a valid URL")
    })?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(LocalRunnerError::invalid(
            "AWS_AGENTCORE_ENDPOINT_OVERRIDE contains unsupported URL components",
        ));
    }
    let Some(host) = url.host_str() else {
        return Err(LocalRunnerError::invalid(
            "AWS_AGENTCORE_ENDPOINT_OVERRIDE requires a loopback host",
        ));
    };
    if !matches!(
        host.to_ascii_lowercase().as_str(),
        "localhost" | "127.0.0.1" | "[::1]"
    ) {
        return Err(LocalRunnerError::invalid(
            "AWS_AGENTCORE_ENDPOINT_OVERRIDE must target localhost, 127.0.0.1, or [::1]",
        ));
    }
    Ok(trimmed.to_owned())
}

fn classify_refresh_url(raw: &str, allow_loopback: bool) -> Option<bool> {
    let url = reqwest::Url::parse(raw.trim()).ok()?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let host = url.host_str()?.to_ascii_lowercase();
    let is_loopback = matches!(host.as_str(), "localhost" | "127.0.0.1" | "[::1]");
    if is_loopback {
        if !allow_loopback || !matches!(url.scheme(), "http" | "https") {
            return None;
        }
        Some(true)
    } else if url.scheme() == "https" {
        Some(false)
    } else {
        None
    }
}

fn build_http_client(https_only: bool) -> Result<Client, LocalRunnerError> {
    Client::builder()
        .https_only(https_only)
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(DEFAULT_CONNECT_TIMEOUT)
        .build()
        .map_err(|error| {
            LocalRunnerError::invalid(format!(
                "failed to build AWS AgentCore Runtime HTTP client: {error}"
            ))
        })
}

#[derive(Clone, Debug)]
struct UsageTotals {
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
            LocalRunnerError::invalid(
                "AWS AgentCore Runtime durable usage snapshot must be an object",
            )
        })?;
        let read_u64 = |key: &str| {
            object.get(key).and_then(Value::as_u64).ok_or_else(|| {
                LocalRunnerError::invalid(format!(
                    "AWS AgentCore Runtime durable usage snapshot has invalid {key}"
                ))
            })
        };
        let request_count = read_u64("requestCount")?;
        let (measured_cost_usd, cost_was_null) = match object.get("estimatedCostUsd") {
            Some(Value::Null) => {
                let fallback = match object.get("measuredCostUsd") {
                    Some(val) => val
                        .as_f64()
                        .filter(|v| v.is_finite() && *v >= 0.0)
                        .ok_or_else(|| {
                            LocalRunnerError::invalid(
                                "AWS AgentCore Runtime durable usage snapshot has invalid measuredCostUsd",
                            )
                        })?,
                    None => 0.0,
                };
                (fallback, true)
            }
            Some(val) => {
                let num = val
                    .as_f64()
                    .filter(|v| v.is_finite() && *v >= 0.0)
                    .ok_or_else(|| {
                        LocalRunnerError::invalid(
                            "AWS AgentCore Runtime durable usage snapshot has invalid estimatedCostUsd",
                        )
                    })?;
                (num, false)
            }
            None => {
                return Err(LocalRunnerError::invalid(
                    "AWS AgentCore Runtime durable usage snapshot has invalid estimatedCostUsd",
                ));
            }
        };
        let measured_request_count = match object.get("measuredRequestCount") {
            Some(val) => val
                .as_u64()
                .filter(|count| *count <= request_count)
                .ok_or_else(|| {
                    LocalRunnerError::invalid(
                        "AWS AgentCore Runtime durable usage snapshot has invalid measuredRequestCount",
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

pub struct AwsAgentCoreRuntimeProvider {
    config: AwsAgentCoreRuntimeProviderConfig,
    client: Client,
    endpoint_base_url: String,
    endpoint_is_loopback: bool,
    auth_state: Arc<Mutex<AwsDynamicAuth>>,
    mcp: Option<TransientMcpBinding>,
    runtime_session_id: String,
    durable_cursor_wire: Option<String>,
    has_remote_turn_history: bool,
    usage: UsageTotals,
    max_estimated_session_cost_usd: f64,
    read_idle_timeout: Duration,
    active_turn_id: Option<String>,
    active_cancel: Option<watch::Sender<bool>>,
    active_rx: Option<Receiver<WorkerEvent>>,
    active_join: Option<JoinHandle<()>>,
    queued_events: VecDeque<ProviderEvent>,
}

struct AwsAgentCoreRuntimeStartOptions<'a> {
    credentials: AwsSigV4Credentials,
    expires_at_unix: Option<u64>,
    refresh: Option<TransientRefreshBinding>,
    mcp: Option<TransientMcpBinding>,
    endpoint_override: Option<String>,
    resume_session_id: Option<&'a str>,
    resume_event_cursor: Option<&'a str>,
    resume_usage: Option<&'a Value>,
    allow_loopback: bool,
    read_idle_timeout: Duration,
}

impl AwsAgentCoreRuntimeProvider {
    pub fn start_durable(
        config: &AwsAgentCoreRuntimeProviderConfig,
        resume_session_id: Option<&str>,
        resume_event_cursor: Option<&str>,
        resume_usage: Option<&Value>,
    ) -> Result<Self, LocalRunnerError> {
        let allow_loopback = loopback_agentcore_endpoint_allowed();
        let access_key_id = std::env::var("AWS_AGENTCORE_ACCESS_KEY_ID")
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty())
            .ok_or_else(|| {
                LocalRunnerError::invalid(
                    "AWS_AGENTCORE_ACCESS_KEY_ID is required to invoke an AWS AgentCore Runtime agent",
                )
            })?;
        let secret_access_key = std::env::var("AWS_AGENTCORE_SECRET_ACCESS_KEY")
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty())
            .ok_or_else(|| {
                LocalRunnerError::invalid(
                    "AWS_AGENTCORE_SECRET_ACCESS_KEY is required to invoke an AWS AgentCore Runtime agent",
                )
            })?;
        let session_token = std::env::var("AWS_AGENTCORE_SESSION_TOKEN")
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty());
        let expires_at_unix = std::env::var("AWS_AGENTCORE_CREDENTIALS_EXPIRES_AT_UNIX")
            .ok()
            .and_then(|raw| raw.trim().parse::<u64>().ok())
            .filter(|val| *val > 0);
        let refresh = match (
            std::env::var("AWS_AGENTCORE_CREDENTIALS_REFRESH_URL")
                .ok()
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty()),
            std::env::var("AWS_AGENTCORE_CREDENTIALS_REFRESH_BEARER")
                .ok()
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty()),
        ) {
            (Some(url), Some(bearer_token)) => Some(TransientRefreshBinding { url, bearer_token }),
            _ => None,
        };
        let mcp = match (
            std::env::var("PAPERCLIP_AGENTCORE_MCP_URL")
                .ok()
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty()),
            std::env::var("PAPERCLIP_AGENTCORE_MCP_BEARER_TOKEN")
                .ok()
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty()),
        ) {
            (Some(url), Some(bearer_token)) => Some(TransientMcpBinding { url, bearer_token }),
            _ => None,
        };
        let endpoint_override = std::env::var("AWS_AGENTCORE_ENDPOINT_OVERRIDE")
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty());

        Self::start_with_options(
            config,
            AwsAgentCoreRuntimeStartOptions {
                credentials: AwsSigV4Credentials {
                    access_key_id,
                    secret_access_key,
                    session_token,
                },
                expires_at_unix,
                refresh,
                mcp,
                endpoint_override,
                resume_session_id,
                resume_event_cursor,
                resume_usage,
                allow_loopback,
                read_idle_timeout: DEFAULT_READ_IDLE_TIMEOUT,
            },
        )
    }

    fn start_with_options(
        config: &AwsAgentCoreRuntimeProviderConfig,
        options: AwsAgentCoreRuntimeStartOptions<'_>,
    ) -> Result<Self, LocalRunnerError> {
        if !is_valid_agentcore_runtime_arn_for_region(&config.runtime_arn, &config.region) {
            return Err(LocalRunnerError::invalid(
                "AWS AgentCore Runtime runtimeArn is invalid or does not match the configured AWS region",
            ));
        }
        if !matches!(config.protocol.as_str(), "invocations" | "a2a") {
            return Err(LocalRunnerError::invalid(
                "AWS AgentCore Runtime protocol must be invocations or a2a",
            ));
        }
        let (endpoint_base_url, endpoint_is_loopback) = match options.endpoint_override {
            Some(raw) => {
                let validated = validate_loopback_endpoint_override(&raw, options.allow_loopback)?;
                (validated, true)
            }
            None => (
                format!(
                    "https://bedrock-agentcore.{}.amazonaws.com",
                    config.region.trim()
                ),
                false,
            ),
        };
        let require_https = endpoint_base_url.starts_with("https://");
        let client = build_http_client(require_https)?;

        let (validated_refresh, refresh_client) = match options.refresh {
            Some(binding) => match classify_refresh_url(&binding.url, true) {
                Some(is_loopback)
                    if HeaderValue::from_str(&format!("Bearer {}", binding.bearer_token))
                        .is_ok() =>
                {
                    let r_client = build_http_client(!is_loopback)?;
                    (Some(binding), Some(r_client))
                }
                _ => (None, None),
            },
            None => (None, None),
        };

        let runtime_session_id = match options
            .resume_session_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(existing) => {
                if !is_valid_agentcore_session_id(existing) {
                    return Err(LocalRunnerError::invalid(
                        "AWS AgentCore Runtime resumed session ID must be 33..=256 characters of [A-Za-z0-9_-]",
                    ));
                }
                existing.to_owned()
            }
            None => format!("paperclip-ac-{}-{}", Uuid::new_v4(), Uuid::new_v4()),
        };

        let durable_cursor_wire = options
            .resume_event_cursor
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let usage = UsageTotals::from_snapshot(options.resume_usage)?;
        let has_remote_turn_history = usage.request_count > 0
            || (options.resume_usage.is_none() && durable_cursor_wire.is_some());

        let auth_state = Arc::new(Mutex::new(AwsDynamicAuth {
            credentials: options.credentials,
            expires_at_unix: options.expires_at_unix,
            refresh: validated_refresh,
            refresh_client,
        }));

        Ok(Self {
            config: config.clone(),
            client,
            endpoint_base_url,
            endpoint_is_loopback,
            auth_state,
            mcp: options.mcp,
            runtime_session_id,
            durable_cursor_wire,
            has_remote_turn_history,
            usage,
            max_estimated_session_cost_usd: config.max_estimated_session_cost_usd,
            read_idle_timeout: options.read_idle_timeout,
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

impl Drop for AwsAgentCoreRuntimeProvider {
    fn drop(&mut self) {
        self.join_worker();
    }
}

impl Provider for AwsAgentCoreRuntimeProvider {
    fn kind(&self) -> ProviderKind {
        ProviderKind::AwsAgentcore
    }

    fn runtime_identity(&self) -> ProviderRuntimeIdentity {
        ProviderRuntimeIdentity::RemoteService {
            service: "aws_bedrock_agentcore_runtime".to_owned(),
            provider_session_id: self.runtime_session_id.clone(),
            process_id: None,
        }
    }

    fn session_identity(&self) -> &str {
        &self.runtime_session_id
    }

    fn provider_session_id(&self) -> Option<&str> {
        Some(&self.runtime_session_id)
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
                "AWS AgentCore Runtime session budget ceiling must strictly increase",
            ));
        }
        self.max_estimated_session_cost_usd = maximum_cost_usd;
        Ok(json!({ "maxEstimatedSessionCostUsd": maximum_cost_usd }))
    }

    fn preflight_turn(&mut self) -> Result<(), LocalRunnerError> {
        if self.usage.measured_cost_usd >= self.max_estimated_session_cost_usd {
            return Err(LocalRunnerError::invalid(
                "AWS AgentCore Runtime estimated session spend ceiling reached; raise it explicitly before continuing",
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
                "AWS AgentCore Runtime provider already has an active turn",
            ));
        }
        let item_id = format!("agentcore-item-{}", Uuid::new_v4());
        let (tx, rx) = mpsc::sync_channel::<WorkerEvent>(256);
        let (cancel_tx, mut cancel_rx) = watch::channel(false);

        let client = self.client.clone();
        let endpoint_base_url = self.endpoint_base_url.clone();
        let endpoint_is_loopback = self.endpoint_is_loopback;
        let auth_state = Arc::clone(&self.auth_state);
        let config = self.config.clone();
        let runtime_session_id = self.runtime_session_id.clone();
        let current_cursor = self.durable_cursor_wire.clone();
        let has_remote_turn_history = self.has_remote_turn_history;
        let mcp = self.mcp.clone();
        let msg = message.to_owned();
        let turn = turn_id.to_owned();
        let item = item_id.clone();
        let read_idle_timeout = self.read_idle_timeout;

        let handle = thread::Builder::new()
            .name("paperclip-aws-agentcore-turn".to_owned())
            .spawn(move || {
                let runtime = match tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                {
                    Ok(rt) => rt,
                    Err(error) => {
                        let _ = tx.send(WorkerEvent::Failed {
                            turn_id: turn,
                            code: "aws_agentcore_runtime_error".to_owned(),
                            message: format!(
                                "Failed to initialize AgentCore async runtime: {error}"
                            ),
                            retryable: true,
                        });
                        return;
                    }
                };
                runtime.block_on(async move {
                    run_agentcore_turn(
                        &client,
                        &endpoint_base_url,
                        endpoint_is_loopback,
                        &auth_state,
                        &config,
                        &runtime_session_id,
                        current_cursor.as_deref(),
                        has_remote_turn_history,
                        &msg,
                        &turn,
                        &item,
                        mcp.as_ref(),
                        read_idle_timeout,
                        &mut cancel_rx,
                        &tx,
                    )
                    .await;
                });
            })
            .map_err(|error| {
                LocalRunnerError::invalid(format!(
                    "failed to spawn AWS AgentCore Runtime streaming worker: {error}"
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
            "provider": "aws_agentcore",
            "agentName": self.config.agent_name,
            "runtimeArn": self.config.runtime_arn,
            "protocol": self.config.protocol,
            "providerSessionId": self.runtime_session_id,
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
                            "code": "aws_agentcore_worker_disconnected",
                            "message": "AWS AgentCore Runtime worker exited before completing the turn",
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
                new_cursor,
                usage,
                interrupted,
            } => {
                if let Some(cursor) = new_cursor {
                    self.durable_cursor_wire = Some(cursor);
                } else if !interrupted && self.durable_cursor_wire.is_none() {
                    self.durable_cursor_wire = Some(format!("turn:{turn_id}"));
                }
                if !interrupted {
                    self.has_remote_turn_history = true;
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
        Err(LocalRunnerError::invalid(
            "AWS AgentCore Runtime custom agents execute tools via scoped Paperclip MCP",
        ))
    }

    fn shutdown(&mut self) -> Result<(), LocalRunnerError> {
        self.join_worker();
        Ok(())
    }
}

enum WaitOutcome<T> {
    Ready(T),
    Cancelled,
    TimedOut,
}

async fn await_with_cancel_and_timeout<F: Future>(
    fut: F,
    timeout_duration: Duration,
    cancel_rx: &mut watch::Receiver<bool>,
) -> WaitOutcome<F::Output> {
    let mut fut = pin!(fut);
    let mut deadline = pin!(tokio::time::sleep(timeout_duration));
    loop {
        if *cancel_rx.borrow() {
            return WaitOutcome::Cancelled;
        }
        let step = {
            let mut changed = pin!(cancel_rx.changed());
            poll_fn(|cx| {
                if let Poll::Ready(output) = fut.as_mut().poll(cx) {
                    return Poll::Ready(Some(Ok(output)));
                }
                if let Poll::Ready(res) = changed.as_mut().poll(cx) {
                    return Poll::Ready(if res.is_ok() { None } else { Some(Err(false)) });
                }
                if deadline.as_mut().poll(cx).is_ready() {
                    return Poll::Ready(Some(Err(true)));
                }
                Poll::Pending
            })
            .await
        };
        match step {
            Some(Ok(output)) => return WaitOutcome::Ready(output),
            None => continue,
            Some(Err(true)) => return WaitOutcome::TimedOut,
            Some(Err(false)) => {
                return match tokio::time::timeout_at(deadline.deadline(), fut).await {
                    Ok(output) => WaitOutcome::Ready(output),
                    Err(_) => WaitOutcome::TimedOut,
                };
            }
        }
    }
}

#[derive(Debug)]
enum BoundedReadError {
    Cancelled,
    TimedOut,
    TooLarge,
    Transport(String),
}

async fn read_bounded_body(
    response: &mut reqwest::Response,
    max_bytes: usize,
    truncate_instead_of_error: bool,
    read_idle_timeout: Duration,
    cancel_rx: &mut watch::Receiver<bool>,
) -> Result<Vec<u8>, BoundedReadError> {
    if !truncate_instead_of_error {
        if let Some(len) = response.content_length() {
            if len > max_bytes as u64 {
                return Err(BoundedReadError::TooLarge);
            }
        }
    }
    let mut out = Vec::new();
    loop {
        match await_with_cancel_and_timeout(response.chunk(), read_idle_timeout, cancel_rx).await {
            WaitOutcome::Cancelled => return Err(BoundedReadError::Cancelled),
            WaitOutcome::TimedOut => return Err(BoundedReadError::TimedOut),
            WaitOutcome::Ready(Err(error)) => {
                return Err(BoundedReadError::Transport(error.to_string()));
            }
            WaitOutcome::Ready(Ok(None)) => break,
            WaitOutcome::Ready(Ok(Some(chunk))) => {
                for slice in chunk.chunks(MAX_STREAM_CHUNK_SLICE_BYTES) {
                    if *cancel_rx.borrow() {
                        return Err(BoundedReadError::Cancelled);
                    }
                    if out.len().saturating_add(slice.len()) > max_bytes {
                        if truncate_instead_of_error {
                            let remaining = max_bytes.saturating_sub(out.len());
                            out.extend_from_slice(&slice[..remaining]);
                            return Ok(out);
                        }
                        return Err(BoundedReadError::TooLarge);
                    }
                    out.extend_from_slice(slice);
                }
            }
        }
    }
    Ok(out)
}

async fn read_error_snippet(
    response: &mut reqwest::Response,
    read_idle_timeout: Duration,
    cancel_rx: &mut watch::Receiver<bool>,
) -> String {
    let Ok(bytes) = read_bounded_body(
        response,
        MAX_ERROR_BODY_BYTES,
        true,
        read_idle_timeout.min(Duration::from_secs(5)),
        cancel_rx,
    )
    .await
    else {
        return String::new();
    };
    String::from_utf8_lossy(&bytes)
        .chars()
        .take(500)
        .collect::<String>()
}

fn classify_http_error(status: u16, snippet: &str) -> (&'static str, bool) {
    let lower = snippet.to_ascii_lowercase();
    if status == 429
        || lower.contains("throttlingexception")
        || lower.contains("toomanyrequestsexception")
    {
        return ("aws_agentcore_rate_limited", true);
    }
    match status {
        401 => ("aws_agentcore_unauthorized", false),
        403 => ("aws_agentcore_forbidden", false),
        404 => ("aws_agentcore_runtime_not_found", false),
        408 | 504 => ("aws_agentcore_timeout", true),
        500 | 502 | 503 => ("aws_agentcore_upstream_unavailable", true),
        _ => ("aws_agentcore_http_error", status >= 500),
    }
}

async fn refresh_aws_credentials(
    auth_state: &Arc<Mutex<AwsDynamicAuth>>,
    read_idle_timeout: Duration,
    cancel_rx: &mut watch::Receiver<bool>,
) -> bool {
    let (refresh_binding, refresh_client) = {
        let Ok(guard) = auth_state.lock() else {
            return false;
        };
        match (guard.refresh.clone(), guard.refresh_client.clone()) {
            (Some(binding), Some(client)) => (binding, client),
            _ => return false,
        }
    };
    let req_timeout = read_idle_timeout.min(Duration::from_secs(15));
    let send_fut = refresh_client
        .post(&refresh_binding.url)
        .header(
            AUTHORIZATION,
            format!("Bearer {}", refresh_binding.bearer_token),
        )
        .header(CONTENT_TYPE, "application/json")
        .header(
            CREDENTIAL_REFRESH_ACTION_HEADER,
            CREDENTIAL_REFRESH_ACTION_VALUE,
        )
        .body("{}")
        .send();

    let mut response = match await_with_cancel_and_timeout(send_fut, req_timeout, cancel_rx).await {
        WaitOutcome::Ready(Ok(resp)) if resp.status().is_success() => resp,
        _ => return false,
    };
    let Ok(bytes) = read_bounded_body(
        &mut response,
        MAX_CREDENTIAL_REFRESH_BODY_BYTES,
        false,
        req_timeout,
        cancel_rx,
    )
    .await
    else {
        return false;
    };
    let Ok(parsed) = serde_json::from_slice::<Value>(&bytes) else {
        return false;
    };
    let Some(access_key_id) = parsed
        .get("accessKeyId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return false;
    };
    let Some(secret_access_key) = parsed
        .get("secretAccessKey")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return false;
    };
    let session_token = parsed
        .get("sessionToken")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let expires_at_unix = parsed.get("expiresAtUnix").and_then(Value::as_u64);

    let Ok(mut guard) = auth_state.lock() else {
        return false;
    };
    guard.credentials = AwsSigV4Credentials {
        access_key_id: access_key_id.to_owned(),
        secret_access_key: secret_access_key.to_owned(),
        session_token,
    };
    guard.expires_at_unix = expires_at_unix;
    true
}

async fn resolve_turn_credentials(
    auth_state: &Arc<Mutex<AwsDynamicAuth>>,
    read_idle_timeout: Duration,
    cancel_rx: &mut watch::Receiver<bool>,
) -> Option<AwsSigV4Credentials> {
    let now_unix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let needs_proactive_refresh = {
        let Ok(guard) = auth_state.lock() else {
            return None;
        };
        guard.refresh.is_some()
            && guard.expires_at_unix.is_some_and(|exp| {
                now_unix.saturating_add(CREDENTIAL_REFRESH_PROACTIVE_SKEW_SECS) >= exp
            })
    };
    if needs_proactive_refresh {
        let _ = refresh_aws_credentials(auth_state, read_idle_timeout, cancel_rx).await;
    }
    let Ok(guard) = auth_state.lock() else {
        return None;
    };
    Some(guard.credentials.clone())
}

fn compose_agentcore_instructions(
    config: &AwsAgentCoreRuntimeProviderConfig,
    mcp: Option<&TransientMcpBinding>,
    allow_mcp: bool,
) -> Option<String> {
    let mut parts: Vec<String> = Vec::new();
    if !config.company_context_instructions.trim().is_empty() {
        parts.push(config.company_context_instructions.trim().to_owned());
    }
    if config.protocol == "invocations" && config.enable_paperclip_mcp && allow_mcp {
        if let Some(binding) = mcp {
            parts.push(format!(
                "[PAPERCLIP_MCP_ENDPOINT]\nPaperclip MCP tools are available via `mcp` ({url}). You may call paperclip_get_task, paperclip_comment_on_task, paperclip_create_subtask, paperclip_update_task_status, paperclip_list_record_databases, paperclip_query_records, and paperclip_upsert_record.",
                url = binding.url
            ));
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("\n\n"))
    }
}

fn build_invocation_url(
    endpoint_base_url: &str,
    config: &AwsAgentCoreRuntimeProviderConfig,
) -> Result<reqwest::Url, String> {
    let base = endpoint_base_url.trim_end_matches('/');
    let encoded_arn = encode_rfc3986(&config.runtime_arn);
    let mut url = reqwest::Url::parse(&format!("{base}/runtimes/{encoded_arn}/invocations"))
        .map_err(|e| format!("Invalid AgentCore invocation URL: {e}"))?;
    if let Some(qualifier) = config
        .qualifier
        .as_deref()
        .map(str::trim)
        .filter(|q| !q.is_empty())
    {
        url.query_pairs_mut().append_pair("qualifier", qualifier);
    }
    Ok(url)
}

fn build_invocations_request_body(
    config: &AwsAgentCoreRuntimeProviderConfig,
    runtime_session_id: &str,
    has_remote_turn_history: bool,
    message: &str,
    turn_id: &str,
    mcp: Option<&TransientMcpBinding>,
    endpoint_is_loopback: bool,
) -> Value {
    let clean_input =
        extract_clean_foundry_turn_input_with_context(message, has_remote_turn_history);
    let allow_mcp = config.enable_paperclip_mcp
        && mcp.is_some_and(|b| {
            !b.bearer_token.trim().is_empty()
                && (is_public_https_mcp_url(&b.url) || endpoint_is_loopback)
        });
    let mut body = json!({
        "prompt": clean_input,
        "input": clean_input,
        "session_id": runtime_session_id,
        "turn_id": turn_id,
    });
    let obj = body.as_object_mut().expect("object");
    if let Some(instructions) = compose_agentcore_instructions(config, mcp, allow_mcp) {
        obj.insert("instructions".to_owned(), Value::String(instructions));
    }
    if !config.company_context_instructions.trim().is_empty() {
        obj.insert(
            "company_context_instructions".to_owned(),
            Value::String(config.company_context_instructions.trim().to_owned()),
        );
    }
    if allow_mcp {
        if let Some(binding) = mcp {
            obj.insert(
                "mcp".to_owned(),
                json!({
                    "server_label": "paperclip",
                    "url": binding.url,
                    "bearer_token": binding.bearer_token,
                }),
            );
        }
    }
    body
}

fn build_a2a_request_body(
    config: &AwsAgentCoreRuntimeProviderConfig,
    current_cursor: Option<&str>,
    has_remote_turn_history: bool,
    message: &str,
    turn_id: &str,
) -> Value {
    let clean_message =
        extract_clean_foundry_turn_input_with_context(message, has_remote_turn_history);
    let context_id = current_cursor
        .and_then(|c| c.strip_prefix("a2a:"))
        .filter(|s| !s.is_empty());
    let text = match compose_agentcore_instructions(config, None, false) {
        Some(instructions) if context_id.is_none() && !has_remote_turn_history => {
            format!("{instructions}\n\n{clean_message}")
        }
        _ => clean_message,
    };
    let mut msg = json!({
        "messageId": format!("msg-{turn_id}"),
        "role": "ROLE_USER",
        "parts": [
            {
                "text": text,
            }
        ],
    });
    if let Some(ctx) = context_id {
        msg.as_object_mut()
            .expect("object")
            .insert("contextId".to_owned(), Value::String(ctx.to_owned()));
    }
    json!({
        "jsonrpc": "2.0",
        "id": turn_id,
        "method": "SendMessage",
        "params": {
            "message": msg,
            "configuration": {
                "returnImmediately": false,
            },
        },
    })
}

fn extract_usage_tuple(value: &Value) -> Option<(u64, u64, u64)> {
    let candidates = [
        value.get("usage"),
        value.pointer("/event/metadata/usage"),
        value.pointer("/metadata/usage"),
        value.pointer("/result/usage"),
        value.pointer("/result/metadata/usage"),
    ];
    for candidate in candidates.into_iter().flatten() {
        let Some(obj) = candidate.as_object() else {
            continue;
        };
        let input = obj
            .get("input_tokens")
            .or_else(|| obj.get("inputTokens"))
            .or_else(|| obj.get("prompt_tokens"))
            .and_then(Value::as_u64);
        let output = obj
            .get("output_tokens")
            .or_else(|| obj.get("outputTokens"))
            .or_else(|| obj.get("completion_tokens"))
            .and_then(Value::as_u64);
        let cached = obj
            .get("cache_read_input_tokens")
            .or_else(|| obj.get("cacheReadInputTokens"))
            .or_else(|| candidate.pointer("/input_tokens_details/cached_tokens"))
            .and_then(Value::as_u64)
            .unwrap_or(0);
        if let (Some(inp), Some(out)) = (input, output) {
            return Some((inp, out, cached));
        }
    }
    None
}

enum ParsedAgentCoreChunk {
    Delta(String),
    FinalText(String),
    Error { code: String, message: String },
    Empty,
}

fn parse_agentcore_json_event(parsed: &Value) -> (ParsedAgentCoreChunk, Option<(u64, u64, u64)>) {
    let usage = extract_usage_tuple(parsed);
    if let Value::String(text) = parsed {
        return (
            if text.is_empty() {
                ParsedAgentCoreChunk::Empty
            } else {
                ParsedAgentCoreChunk::Delta(text.clone())
            },
            None,
        );
    }
    let Some(obj) = parsed.as_object() else {
        return (ParsedAgentCoreChunk::Empty, usage);
    };
    if let Some(err) = obj.get("error").filter(|v| !v.is_null()) {
        if let Some(err_obj) = err.as_object() {
            let code = err_obj
                .get("code")
                .and_then(Value::as_str)
                .unwrap_or("aws_agentcore_stream_error")
                .to_owned();
            let message = err_obj
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("AWS AgentCore Runtime returned an error")
                .to_owned();
            return (ParsedAgentCoreChunk::Error { code, message }, usage);
        }
        if let Some(msg) = err.as_str() {
            return (
                ParsedAgentCoreChunk::Error {
                    code: "aws_agentcore_stream_error".to_owned(),
                    message: msg.to_owned(),
                },
                usage,
            );
        }
    }
    let event_type = obj.get("type").and_then(Value::as_str).unwrap_or("");
    if event_type == "error" {
        let message = obj
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("AWS AgentCore Runtime stream error")
            .to_owned();
        return (
            ParsedAgentCoreChunk::Error {
                code: "aws_agentcore_stream_error".to_owned(),
                message,
            },
            usage,
        );
    }

    // AWS Strands `stream_async` & Converse-shaped delta events
    if let Some(strands_delta) = parsed
        .pointer("/event/contentBlockDelta/delta/text")
        .or_else(|| parsed.pointer("/contentBlockDelta/delta/text"))
        .and_then(Value::as_str)
    {
        return (
            if strands_delta.is_empty() {
                ParsedAgentCoreChunk::Empty
            } else {
                ParsedAgentCoreChunk::Delta(strands_delta.to_owned())
            },
            usage,
        );
    }

    // Explicit delta fields (`{"delta": "..."}` or `{"delta": {"text": "..."}}`)
    if let Some(delta_val) = obj.get("delta") {
        if let Some(s) = delta_val.as_str() {
            return (
                if s.is_empty() {
                    ParsedAgentCoreChunk::Empty
                } else {
                    ParsedAgentCoreChunk::Delta(s.to_owned())
                },
                usage,
            );
        }
        if let Some(s) = delta_val.get("text").and_then(Value::as_str) {
            return (
                if s.is_empty() {
                    ParsedAgentCoreChunk::Empty
                } else {
                    ParsedAgentCoreChunk::Delta(s.to_owned())
                },
                usage,
            );
        }
    }

    if let Some(token) = obj.get("token").and_then(Value::as_str) {
        return (
            if token.is_empty() {
                ParsedAgentCoreChunk::Empty
            } else {
                ParsedAgentCoreChunk::Delta(token.to_owned())
            },
            usage,
        );
    }

    if let Some(data_str) = obj.get("data").and_then(Value::as_str) {
        return (
            if data_str.is_empty() {
                ParsedAgentCoreChunk::Empty
            } else {
                ParsedAgentCoreChunk::Delta(data_str.to_owned())
            },
            usage,
        );
    }

    // Completion / single-shot JSON payload fields
    for field in ["output", "response", "result", "text", "content", "message"] {
        if let Some(val) = obj.get(field) {
            if let Some(s) = val.as_str() {
                if !s.is_empty() {
                    return (
                        if matches!(event_type, "delta" | "chunk" | "content_block_delta") {
                            ParsedAgentCoreChunk::Delta(s.to_owned())
                        } else {
                            ParsedAgentCoreChunk::FinalText(s.to_owned())
                        },
                        usage,
                    );
                }
            }
            if let Some(nested_text) = val
                .pointer("/content/0/text")
                .or_else(|| val.get("text"))
                .and_then(Value::as_str)
            {
                if !nested_text.is_empty() {
                    return (
                        ParsedAgentCoreChunk::FinalText(nested_text.to_owned()),
                        usage,
                    );
                }
            }
        }
    }

    (ParsedAgentCoreChunk::Empty, usage)
}

fn extract_a2a_parts_text(parts: Option<&Vec<Value>>, out: &mut Vec<String>) {
    let Some(parts) = parts else {
        return;
    };
    for part in parts {
        if let Some(text) = part.get("text").and_then(Value::as_str) {
            if !text.is_empty() {
                out.push(text.to_owned());
            }
        }
    }
}

fn extract_a2a_text_and_context(parsed: &Value) -> (String, Option<String>) {
    let result = parsed.get("result").unwrap_or(parsed);
    let context_id = result
        .get("contextId")
        .or_else(|| result.pointer("/task/contextId"))
        .or_else(|| result.pointer("/message/contextId"))
        .or_else(|| result.pointer("/status/message/contextId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    let mut texts: Vec<String> = Vec::new();
    extract_a2a_parts_text(result.get("parts").and_then(Value::as_array), &mut texts);
    extract_a2a_parts_text(
        result.pointer("/message/parts").and_then(Value::as_array),
        &mut texts,
    );
    if texts.is_empty() {
        if let Some(artifacts) = result
            .get("artifacts")
            .or_else(|| result.pointer("/task/artifacts"))
            .and_then(Value::as_array)
        {
            for artifact in artifacts {
                extract_a2a_parts_text(artifact.get("parts").and_then(Value::as_array), &mut texts);
            }
        }
    }
    if texts.is_empty() {
        extract_a2a_parts_text(
            result
                .pointer("/status/message/parts")
                .or_else(|| result.pointer("/task/status/message/parts"))
                .and_then(Value::as_array),
            &mut texts,
        );
    }
    (texts.join("\n"), context_id)
}

async fn send_signed_invocation(
    client: &Client,
    url: &reqwest::Url,
    region: &str,
    runtime_session_id: &str,
    accept_value: &str,
    body_bytes: &[u8],
    credentials: &AwsSigV4Credentials,
    read_idle_timeout: Duration,
    cancel_rx: &mut watch::Receiver<bool>,
) -> WaitOutcome<Result<reqwest::Response, reqwest::Error>> {
    let signed_headers = sign_bedrock_agentcore_post(
        url,
        region,
        credentials,
        &[
            ("content-type", "application/json"),
            ("accept", accept_value),
            (
                "x-amzn-bedrock-agentcore-runtime-session-id",
                runtime_session_id,
            ),
        ],
        body_bytes,
        None,
    );

    let mut builder = client.post(url.clone());
    for (name, val) in signed_headers {
        if let (Ok(hname), Ok(hval)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(&val),
        ) {
            builder = builder.header(hname, hval);
        }
    }
    let fut = builder.body(body_bytes.to_vec()).send();
    await_with_cancel_and_timeout(fut, read_idle_timeout, cancel_rx).await
}

#[allow(clippy::too_many_arguments)]
async fn run_agentcore_turn(
    client: &Client,
    endpoint_base_url: &str,
    endpoint_is_loopback: bool,
    auth_state: &Arc<Mutex<AwsDynamicAuth>>,
    config: &AwsAgentCoreRuntimeProviderConfig,
    runtime_session_id: &str,
    current_cursor: Option<&str>,
    has_remote_turn_history: bool,
    message: &str,
    turn_id: &str,
    item_id: &str,
    mcp: Option<&TransientMcpBinding>,
    read_idle_timeout: Duration,
    cancel_rx: &mut watch::Receiver<bool>,
    tx: &SyncSender<WorkerEvent>,
) {
    let url = match build_invocation_url(endpoint_base_url, config) {
        Ok(u) => u,
        Err(msg) => {
            let _ = tx.send(WorkerEvent::Failed {
                turn_id: turn_id.to_owned(),
                code: "aws_agentcore_invalid_url".to_owned(),
                message: msg,
                retryable: false,
            });
            return;
        }
    };
    let is_a2a = config.protocol == "a2a";
    let body_json = if is_a2a {
        build_a2a_request_body(
            config,
            current_cursor,
            has_remote_turn_history,
            message,
            turn_id,
        )
    } else {
        build_invocations_request_body(
            config,
            runtime_session_id,
            has_remote_turn_history,
            message,
            turn_id,
            mcp,
            endpoint_is_loopback,
        )
    };
    let body_bytes = match serde_json::to_vec(&body_json) {
        Ok(b) => b,
        Err(error) => {
            let _ = tx.send(WorkerEvent::Failed {
                turn_id: turn_id.to_owned(),
                code: "aws_agentcore_serialize_failed".to_owned(),
                message: format!("Failed to serialize AgentCore request payload: {error}"),
                retryable: false,
            });
            return;
        }
    };
    let accept_value = if is_a2a {
        "application/json"
    } else {
        "text/event-stream, application/json"
    };

    let Some(creds) = resolve_turn_credentials(auth_state, read_idle_timeout, cancel_rx).await
    else {
        let _ = tx.send(WorkerEvent::Failed {
            turn_id: turn_id.to_owned(),
            code: "aws_agentcore_auth_failed".to_owned(),
            message: "AWS AgentCore credentials are unavailable".to_owned(),
            retryable: false,
        });
        return;
    };

    let mut response = match send_signed_invocation(
        client,
        &url,
        &config.region,
        runtime_session_id,
        accept_value,
        &body_bytes,
        &creds,
        read_idle_timeout,
        cancel_rx,
    )
    .await
    {
        WaitOutcome::Cancelled => {
            let _ = tx.send(WorkerEvent::Completed {
                turn_id: turn_id.to_owned(),
                item_id: item_id.to_owned(),
                text: String::new(),
                new_cursor: None,
                usage: None,
                interrupted: true,
            });
            return;
        }
        WaitOutcome::TimedOut => {
            let _ = tx.send(WorkerEvent::Failed {
                turn_id: turn_id.to_owned(),
                code: "aws_agentcore_timeout".to_owned(),
                message: "Timed out waiting for AWS AgentCore Runtime response".to_owned(),
                retryable: true,
            });
            return;
        }
        WaitOutcome::Ready(Err(error)) => {
            let _ = tx.send(WorkerEvent::Failed {
                turn_id: turn_id.to_owned(),
                code: "aws_agentcore_transport_error".to_owned(),
                message: format!("Failed to reach AWS AgentCore Runtime endpoint: {error}"),
                retryable: true,
            });
            return;
        }
        WaitOutcome::Ready(Ok(resp)) => resp,
    };

    // Reactive STS refresh on 401 or 403 ExpiredToken
    if matches!(
        response.status(),
        reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN
    ) {
        let initial_status = response.status();
        let initial_snippet = read_error_snippet(&mut response, read_idle_timeout, cancel_rx).await;
        let looks_expired = initial_status == reqwest::StatusCode::UNAUTHORIZED
            || initial_snippet
                .to_ascii_lowercase()
                .contains("expiredtoken")
            || initial_snippet
                .to_ascii_lowercase()
                .contains("security token included in the request is expired");
        if looks_expired && refresh_aws_credentials(auth_state, read_idle_timeout, cancel_rx).await
        {
            if let Some(refreshed_creds) = auth_state.lock().ok().map(|g| g.credentials.clone()) {
                match send_signed_invocation(
                    client,
                    &url,
                    &config.region,
                    runtime_session_id,
                    accept_value,
                    &body_bytes,
                    &refreshed_creds,
                    read_idle_timeout,
                    cancel_rx,
                )
                .await
                {
                    WaitOutcome::Cancelled => {
                        let _ = tx.send(WorkerEvent::Completed {
                            turn_id: turn_id.to_owned(),
                            item_id: item_id.to_owned(),
                            text: String::new(),
                            new_cursor: None,
                            usage: None,
                            interrupted: true,
                        });
                        return;
                    }
                    WaitOutcome::TimedOut => {
                        let _ = tx.send(WorkerEvent::Failed {
                            turn_id: turn_id.to_owned(),
                            code: "aws_agentcore_timeout".to_owned(),
                            message: "Timed out waiting for AWS AgentCore Runtime response"
                                .to_owned(),
                            retryable: true,
                        });
                        return;
                    }
                    WaitOutcome::Ready(Err(error)) => {
                        let _ = tx.send(WorkerEvent::Failed {
                            turn_id: turn_id.to_owned(),
                            code: "aws_agentcore_transport_error".to_owned(),
                            message: format!(
                                "Failed to reach AWS AgentCore Runtime endpoint: {error}"
                            ),
                            retryable: true,
                        });
                        return;
                    }
                    WaitOutcome::Ready(Ok(resp)) => response = resp,
                }
            }
        } else {
            let code_u16 = initial_status.as_u16();
            let (code, retryable) = classify_http_error(code_u16, &initial_snippet);
            let _ = tx.send(WorkerEvent::Failed {
                turn_id: turn_id.to_owned(),
                code: code.to_owned(),
                message: format!(
                    "AWS AgentCore Runtime returned HTTP {code_u16}: {initial_snippet}"
                ),
                retryable,
            });
            return;
        }
    }

    if !response.status().is_success() {
        let code_u16 = response.status().as_u16();
        let snippet = read_error_snippet(&mut response, read_idle_timeout, cancel_rx).await;
        let (code, retryable) = classify_http_error(code_u16, &snippet);
        let _ = tx.send(WorkerEvent::Failed {
            turn_id: turn_id.to_owned(),
            code: code.to_owned(),
            message: format!("AWS AgentCore Runtime returned HTTP {code_u16}: {snippet}"),
            retryable,
        });
        return;
    }

    if is_a2a {
        finish_a2a_response(
            &mut response,
            turn_id,
            item_id,
            read_idle_timeout,
            cancel_rx,
            tx,
        )
        .await;
        return;
    }

    let content_type = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();

    if content_type.contains("text/event-stream") {
        stream_sse_response(
            &mut response,
            turn_id,
            item_id,
            read_idle_timeout,
            cancel_rx,
            tx,
        )
        .await;
    } else {
        finish_json_or_ndjson_response(
            &mut response,
            turn_id,
            item_id,
            read_idle_timeout,
            cancel_rx,
            tx,
        )
        .await;
    }
}

async fn stream_sse_response(
    response: &mut reqwest::Response,
    turn_id: &str,
    item_id: &str,
    read_idle_timeout: Duration,
    cancel_rx: &mut watch::Receiver<bool>,
    tx: &SyncSender<WorkerEvent>,
) {
    let mut line_buf: Vec<u8> = Vec::new();
    let mut data_lines: Vec<String> = Vec::new();
    let mut data_event_bytes: usize = 0;
    let mut accumulated = String::new();
    let mut fallback_final: Option<String> = None;
    let mut observed_usage: Option<(u64, u64, u64)> = None;
    let mut saw_done = false;

    let mut process_event = |lines: &mut Vec<String>| -> Result<bool, (String, String)> {
        if lines.is_empty() {
            return Ok(false);
        }
        let payload = lines.join("\n");
        lines.clear();
        let trimmed = payload.trim();
        if trimmed.is_empty() {
            return Ok(false);
        }
        if trimmed == "[DONE]" {
            return Ok(true);
        }
        if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
            let (chunk_kind, usage) = parse_agentcore_json_event(&parsed);
            if let Some(u) = usage {
                observed_usage = Some(u);
            }
            match chunk_kind {
                ParsedAgentCoreChunk::Delta(delta) => {
                    if accumulated.len().saturating_add(delta.len()) > MAX_ACCUMULATED_OUTPUT_BYTES
                    {
                        return Err((
                            "aws_agentcore_response_too_large".to_owned(),
                            "AWS AgentCore Runtime streamed output exceeded maximum size limit"
                                .to_owned(),
                        ));
                    }
                    accumulated.push_str(&delta);
                    let _ = tx.send(WorkerEvent::Delta {
                        turn_id: turn_id.to_owned(),
                        item_id: item_id.to_owned(),
                        delta,
                    });
                }
                ParsedAgentCoreChunk::FinalText(final_str) => {
                    if final_str.len() > MAX_ACCUMULATED_OUTPUT_BYTES {
                        return Err((
                            "aws_agentcore_response_too_large".to_owned(),
                            "AWS AgentCore Runtime output exceeded maximum size limit".to_owned(),
                        ));
                    }
                    fallback_final = Some(final_str);
                }
                ParsedAgentCoreChunk::Error { code, message } => {
                    return Err((code, message));
                }
                ParsedAgentCoreChunk::Empty => {}
            }
        } else {
            if accumulated.len().saturating_add(payload.len()) > MAX_ACCUMULATED_OUTPUT_BYTES {
                return Err((
                    "aws_agentcore_response_too_large".to_owned(),
                    "AWS AgentCore Runtime streamed output exceeded maximum size limit".to_owned(),
                ));
            }
            accumulated.push_str(&payload);
            let _ = tx.send(WorkerEvent::Delta {
                turn_id: turn_id.to_owned(),
                item_id: item_id.to_owned(),
                delta: payload,
            });
        }
        Ok(false)
    };

    while !saw_done {
        match await_with_cancel_and_timeout(response.chunk(), read_idle_timeout, cancel_rx).await {
            WaitOutcome::Cancelled => {
                let _ = tx.send(WorkerEvent::Completed {
                    turn_id: turn_id.to_owned(),
                    item_id: item_id.to_owned(),
                    text: accumulated,
                    new_cursor: None,
                    usage: observed_usage,
                    interrupted: true,
                });
                return;
            }
            WaitOutcome::TimedOut => {
                let _ = tx.send(WorkerEvent::Failed {
                    turn_id: turn_id.to_owned(),
                    code: "aws_agentcore_timeout".to_owned(),
                    message: "Timed out reading AWS AgentCore Runtime SSE stream".to_owned(),
                    retryable: true,
                });
                return;
            }
            WaitOutcome::Ready(Err(error)) => {
                let _ = tx.send(WorkerEvent::Failed {
                    turn_id: turn_id.to_owned(),
                    code: "aws_agentcore_stream_read_error".to_owned(),
                    message: format!("Failed reading AWS AgentCore Runtime SSE stream: {error}"),
                    retryable: true,
                });
                return;
            }
            WaitOutcome::Ready(Ok(None)) => break,
            WaitOutcome::Ready(Ok(Some(chunk))) => {
                for &byte in chunk.as_ref() {
                    if *cancel_rx.borrow() {
                        let _ = tx.send(WorkerEvent::Completed {
                            turn_id: turn_id.to_owned(),
                            item_id: item_id.to_owned(),
                            text: accumulated,
                            new_cursor: None,
                            usage: observed_usage,
                            interrupted: true,
                        });
                        return;
                    }
                    if byte == b'\n' {
                        if line_buf.last() == Some(&b'\r') {
                            line_buf.pop();
                        }
                        let line = String::from_utf8_lossy(&line_buf).into_owned();
                        line_buf.clear();
                        if line.is_empty() {
                            data_event_bytes = 0;
                            match process_event(&mut data_lines) {
                                Ok(true) => {
                                    saw_done = true;
                                    break;
                                }
                                Ok(false) => {}
                                Err((code, message)) => {
                                    let _ = tx.send(WorkerEvent::Failed {
                                        turn_id: turn_id.to_owned(),
                                        code,
                                        message,
                                        retryable: false,
                                    });
                                    return;
                                }
                            }
                        } else if let Some(rest) = line.strip_prefix("data:") {
                            let content = rest.strip_prefix(' ').unwrap_or(rest);
                            let added = content
                                .len()
                                .saturating_add(usize::from(!data_lines.is_empty()));
                            if data_event_bytes.saturating_add(added) > MAX_RESPONSE_BODY_BYTES {
                                let _ = tx.send(WorkerEvent::Failed {
                                    turn_id: turn_id.to_owned(),
                                    code: "aws_agentcore_response_too_large".to_owned(),
                                    message:
                                        "AWS AgentCore Runtime SSE event exceeded maximum size limit"
                                            .to_owned(),
                                    retryable: false,
                                });
                                return;
                            }
                            data_event_bytes = data_event_bytes.saturating_add(added);
                            data_lines.push(content.to_owned());
                        }
                    } else {
                        if line_buf.len() >= MAX_SSE_LINE_BYTES {
                            let _ = tx.send(WorkerEvent::Failed {
                                turn_id: turn_id.to_owned(),
                                code: "aws_agentcore_response_too_large".to_owned(),
                                message: "AWS AgentCore Runtime SSE frame exceeded line limit"
                                    .to_owned(),
                                retryable: false,
                            });
                            return;
                        }
                        line_buf.push(byte);
                    }
                }
            }
        }
    }

    if !saw_done {
        if !line_buf.is_empty() {
            if line_buf.last() == Some(&b'\r') {
                line_buf.pop();
            }
            let line = String::from_utf8_lossy(&line_buf).into_owned();
            if let Some(rest) = line.strip_prefix("data:") {
                let content = rest.strip_prefix(' ').unwrap_or(rest);
                let added = content
                    .len()
                    .saturating_add(usize::from(!data_lines.is_empty()));
                if data_event_bytes.saturating_add(added) > MAX_RESPONSE_BODY_BYTES {
                    let _ = tx.send(WorkerEvent::Failed {
                        turn_id: turn_id.to_owned(),
                        code: "aws_agentcore_response_too_large".to_owned(),
                        message: "AWS AgentCore Runtime SSE event exceeded maximum size limit"
                            .to_owned(),
                        retryable: false,
                    });
                    return;
                }
                data_lines.push(content.to_owned());
            }
        }
        if let Err((code, message)) = process_event(&mut data_lines) {
            let _ = tx.send(WorkerEvent::Failed {
                turn_id: turn_id.to_owned(),
                code,
                message,
                retryable: false,
            });
            return;
        }
    }

    let final_text = if accumulated.is_empty() {
        if let Some(fallback) = fallback_final {
            if !fallback.is_empty() {
                let _ = tx.send(WorkerEvent::Delta {
                    turn_id: turn_id.to_owned(),
                    item_id: item_id.to_owned(),
                    delta: fallback.clone(),
                });
            }
            fallback
        } else {
            String::new()
        }
    } else {
        accumulated
    };

    let _ = tx.send(WorkerEvent::Completed {
        turn_id: turn_id.to_owned(),
        item_id: item_id.to_owned(),
        text: final_text,
        new_cursor: Some(format!("turn:{turn_id}")),
        usage: observed_usage,
        interrupted: *cancel_rx.borrow(),
    });
}

async fn finish_json_or_ndjson_response(
    response: &mut reqwest::Response,
    turn_id: &str,
    item_id: &str,
    read_idle_timeout: Duration,
    cancel_rx: &mut watch::Receiver<bool>,
    tx: &SyncSender<WorkerEvent>,
) {
    let raw = match read_bounded_body(
        response,
        MAX_RESPONSE_BODY_BYTES,
        false,
        read_idle_timeout,
        cancel_rx,
    )
    .await
    {
        Ok(bytes) => bytes,
        Err(BoundedReadError::Cancelled) => {
            let _ = tx.send(WorkerEvent::Completed {
                turn_id: turn_id.to_owned(),
                item_id: item_id.to_owned(),
                text: String::new(),
                new_cursor: None,
                usage: None,
                interrupted: true,
            });
            return;
        }
        Err(BoundedReadError::TimedOut) => {
            let _ = tx.send(WorkerEvent::Failed {
                turn_id: turn_id.to_owned(),
                code: "aws_agentcore_timeout".to_owned(),
                message: "Timed out reading AWS AgentCore Runtime response body".to_owned(),
                retryable: true,
            });
            return;
        }
        Err(BoundedReadError::TooLarge) => {
            let _ = tx.send(WorkerEvent::Failed {
                turn_id: turn_id.to_owned(),
                code: "aws_agentcore_response_too_large".to_owned(),
                message: "AWS AgentCore Runtime response exceeded maximum size limit".to_owned(),
                retryable: false,
            });
            return;
        }
        Err(BoundedReadError::Transport(error)) => {
            let _ = tx.send(WorkerEvent::Failed {
                turn_id: turn_id.to_owned(),
                code: "aws_agentcore_stream_read_error".to_owned(),
                message: format!("Failed reading AWS AgentCore Runtime response: {error}"),
                retryable: true,
            });
            return;
        }
    };

    let body_str = String::from_utf8_lossy(&raw);
    let mut accumulated = String::new();
    let mut final_fallback: Option<String> = None;
    let mut observed_usage: Option<(u64, u64, u64)> = None;

    if let Ok(single) = serde_json::from_slice::<Value>(&raw) {
        let (chunk_kind, usage) = parse_agentcore_json_event(&single);
        observed_usage = usage;
        match chunk_kind {
            ParsedAgentCoreChunk::Delta(d) | ParsedAgentCoreChunk::FinalText(d) => {
                accumulated = d;
            }
            ParsedAgentCoreChunk::Error { code, message } => {
                let _ = tx.send(WorkerEvent::Failed {
                    turn_id: turn_id.to_owned(),
                    code,
                    message,
                    retryable: false,
                });
                return;
            }
            ParsedAgentCoreChunk::Empty => {}
        }
    } else {
        let mut parsed_any = false;
        for line in body_str.lines().map(str::trim).filter(|l| !l.is_empty()) {
            let stripped = line.strip_prefix("data:").map(str::trim).unwrap_or(line);
            if stripped == "[DONE]" {
                parsed_any = true;
                break;
            }
            if let Ok(val) = serde_json::from_str::<Value>(stripped) {
                parsed_any = true;
                let (chunk_kind, usage) = parse_agentcore_json_event(&val);
                if let Some(u) = usage {
                    observed_usage = Some(u);
                }
                match chunk_kind {
                    ParsedAgentCoreChunk::Delta(d) => accumulated.push_str(&d),
                    ParsedAgentCoreChunk::FinalText(f) => final_fallback = Some(f),
                    ParsedAgentCoreChunk::Error { code, message } => {
                        let _ = tx.send(WorkerEvent::Failed {
                            turn_id: turn_id.to_owned(),
                            code,
                            message,
                            retryable: false,
                        });
                        return;
                    }
                    ParsedAgentCoreChunk::Empty => {}
                }
            }
        }
        if !parsed_any {
            accumulated = body_str.trim().to_owned();
        } else if accumulated.is_empty() {
            if let Some(f) = final_fallback {
                accumulated = f;
            }
        }
    }

    if !accumulated.is_empty() {
        let _ = tx.send(WorkerEvent::Delta {
            turn_id: turn_id.to_owned(),
            item_id: item_id.to_owned(),
            delta: accumulated.clone(),
        });
    }
    let _ = tx.send(WorkerEvent::Completed {
        turn_id: turn_id.to_owned(),
        item_id: item_id.to_owned(),
        text: accumulated,
        new_cursor: Some(format!("turn:{turn_id}")),
        usage: observed_usage,
        interrupted: *cancel_rx.borrow(),
    });
}

async fn finish_a2a_response(
    response: &mut reqwest::Response,
    turn_id: &str,
    item_id: &str,
    read_idle_timeout: Duration,
    cancel_rx: &mut watch::Receiver<bool>,
    tx: &SyncSender<WorkerEvent>,
) {
    let raw = match read_bounded_body(
        response,
        MAX_RESPONSE_BODY_BYTES,
        false,
        read_idle_timeout,
        cancel_rx,
    )
    .await
    {
        Ok(bytes) => bytes,
        Err(BoundedReadError::Cancelled) => {
            let _ = tx.send(WorkerEvent::Completed {
                turn_id: turn_id.to_owned(),
                item_id: item_id.to_owned(),
                text: String::new(),
                new_cursor: None,
                usage: None,
                interrupted: true,
            });
            return;
        }
        Err(BoundedReadError::TimedOut) => {
            let _ = tx.send(WorkerEvent::Failed {
                turn_id: turn_id.to_owned(),
                code: "aws_agentcore_timeout".to_owned(),
                message: "Timed out reading AWS AgentCore A2A response body".to_owned(),
                retryable: true,
            });
            return;
        }
        Err(BoundedReadError::TooLarge) => {
            let _ = tx.send(WorkerEvent::Failed {
                turn_id: turn_id.to_owned(),
                code: "aws_agentcore_response_too_large".to_owned(),
                message: "AWS AgentCore A2A response exceeded maximum size limit".to_owned(),
                retryable: false,
            });
            return;
        }
        Err(BoundedReadError::Transport(error)) => {
            let _ = tx.send(WorkerEvent::Failed {
                turn_id: turn_id.to_owned(),
                code: "aws_agentcore_stream_read_error".to_owned(),
                message: format!("Failed reading AWS AgentCore A2A response: {error}"),
                retryable: true,
            });
            return;
        }
    };

    let parsed: Value = match serde_json::from_slice(&raw) {
        Ok(val) => val,
        Err(error) => {
            let _ = tx.send(WorkerEvent::Failed {
                turn_id: turn_id.to_owned(),
                code: "aws_agentcore_malformed_response".to_owned(),
                message: format!("AWS AgentCore A2A returned invalid JSON: {error}"),
                retryable: false,
            });
            return;
        }
    };

    if let Some(error) = parsed.get("error").filter(|v| !v.is_null()) {
        let msg = error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("AWS AgentCore A2A JSON-RPC error");
        let _ = tx.send(WorkerEvent::Failed {
            turn_id: turn_id.to_owned(),
            code: "aws_agentcore_a2a_error".to_owned(),
            message: msg.to_owned(),
            retryable: false,
        });
        return;
    }

    let result = parsed.get("result").unwrap_or(&parsed);
    let (text, context_id) = extract_a2a_text_and_context(&parsed);
    if let Some(raw_state) = result
        .pointer("/status/state")
        .or_else(|| result.get("state"))
        .or_else(|| result.pointer("/task/status/state"))
        .and_then(Value::as_str)
    {
        let normalized = raw_state.trim().to_ascii_lowercase();
        if !matches!(
            normalized.as_str(),
            "completed" | "task_state_completed" | "succeeded"
        ) {
            let retryable = matches!(
                normalized.as_str(),
                "submitted" | "working" | "task_state_working" | "task_state_submitted"
            );
            let _ = tx.send(WorkerEvent::Failed {
                turn_id: turn_id.to_owned(),
                code: "aws_agentcore_a2a_not_completed".to_owned(),
                message: format!(
                    "AWS AgentCore A2A task ended in non-completed state '{raw_state}'"
                ),
                retryable,
            });
            return;
        }
    }

    let usage = extract_usage_tuple(&parsed);
    let new_cursor = context_id
        .map(|ctx| format!("a2a:{ctx}"))
        .or_else(|| Some(format!("turn:{turn_id}")));
    if !text.is_empty() {
        let _ = tx.send(WorkerEvent::Delta {
            turn_id: turn_id.to_owned(),
            item_id: item_id.to_owned(),
            delta: text.clone(),
        });
    }
    let _ = tx.send(WorkerEvent::Completed {
        turn_id: turn_id.to_owned(),
        item_id: item_id.to_owned(),
        text,
        new_cursor,
        usage,
        interrupted: *cancel_rx.borrow(),
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;

    fn sample_config(protocol: &str) -> AwsAgentCoreRuntimeProviderConfig {
        AwsAgentCoreRuntimeProviderConfig {
            profile_id: "conn-1:arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/strands-1"
                .to_owned(),
            connection_id: "conn-1".to_owned(),
            region: "us-east-1".to_owned(),
            runtime_arn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/strands-1"
                .to_owned(),
            agent_name: "strands-1".to_owned(),
            qualifier: Some("DEFAULT".to_owned()),
            protocol: protocol.to_owned(),
            console_url: None,
            enable_paperclip_mcp: true,
            max_estimated_session_cost_usd: 10.0,
            company_context_instructions: "You work for Paperclip.".to_owned(),
            instructions: String::new(),
            runtime_context: None,
        }
    }

    #[test]
    fn validates_runtime_arn_and_region_matching() {
        assert!(is_valid_agentcore_runtime_arn_for_region(
            "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/my_agent-v2",
            "us-east-1"
        ));
        assert!(!is_valid_agentcore_runtime_arn_for_region(
            "arn:aws:bedrock-agentcore:us-west-2:123456789012:runtime/my_agent-v2",
            "us-east-1"
        ));
        assert!(!is_valid_agentcore_runtime_arn_for_region(
            "https://evil.example.com/runtimes/1",
            "us-east-1"
        ));
    }

    #[test]
    fn streams_sse_invocations_and_refreshes_expired_sts_credentials() {
        let agentcore_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let agentcore_addr = agentcore_listener.local_addr().unwrap();

        let refresh_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let refresh_addr = refresh_listener.local_addr().unwrap();

        let refresh_thread = thread::spawn(move || {
            let (mut stream, _) = refresh_listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut headers = Vec::new();
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line == "\r\n" || line.is_empty() {
                    break;
                }
                headers.push(line);
            }
            assert!(headers.iter().any(|h| h
                .to_ascii_lowercase()
                .contains("x-paperclip-agentcore-action: refresh_aws_credentials")));
            let body = r#"{"accessKeyId":"ASIAREFRESHEDKEY","secretAccessKey":"refreshed-secret","sessionToken":"refreshed-session-tok","expiresAtUnix":4102444800}"#;
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .unwrap();
        });

        let agentcore_thread = thread::spawn(move || {
            // First attempt returns 403 ExpiredTokenException
            {
                let (mut stream, _) = agentcore_listener.accept().unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut content_len = 0usize;
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if line == "\r\n" || line.is_empty() {
                        break;
                    }
                    if let Some(rest) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        content_len = rest.trim().parse().unwrap_or(0);
                    }
                }
                let mut discard = vec![0u8; content_len];
                reader.read_exact(&mut discard).unwrap();
                let err_body = r#"{"__type":"ExpiredTokenException","message":"The security token included in the request is expired"}"#;
                write!(
                    stream,
                    "HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    err_body.len(),
                    err_body
                )
                .unwrap();
            }

            // Second attempt receives refreshed SigV4 credentials and streams SSE
            let (mut stream, _) = agentcore_listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut request_line = String::new();
            reader.read_line(&mut request_line).unwrap();
            assert!(request_line.contains("/runtimes/arn%3Aaws%3Abedrock-agentcore%3Aus-east-1%3A123456789012%3Aruntime%2Fstrands-1/invocations?qualifier=DEFAULT"));

            let mut headers = Vec::new();
            let mut content_len = 0usize;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line == "\r\n" || line.is_empty() {
                    break;
                }
                if let Some(rest) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    content_len = rest.trim().parse().unwrap_or(0);
                }
                headers.push(line);
            }
            assert!(headers
                .iter()
                .any(|h| h.contains("Credential=ASIAREFRESHEDKEY/")));
            assert!(headers.iter().any(|h| h
                .to_ascii_lowercase()
                .starts_with("x-amzn-bedrock-agentcore-runtime-session-id: paperclip-ac-")));

            let mut req_body = vec![0u8; content_len];
            reader.read_exact(&mut req_body).unwrap();
            let parsed_req: Value = serde_json::from_slice(&req_body).unwrap();
            assert_eq!(parsed_req["prompt"], "Ship AWS AgentCore");
            assert_eq!(
                parsed_req["mcp"]["url"],
                "https://paperclip.example.com/api/mcp/foundry-runs/run-1"
            );

            let sse = concat!(
                "data: {\"event\":{\"contentBlockDelta\":{\"delta\":{\"text\":\"Hello \"}}}}\n\n",
                "data: {\"delta\":\"from Strands!\"}\n\n",
                "data: {\"usage\":{\"inputTokens\":120,\"outputTokens\":45}}\n\n",
                "data: [DONE]\n\n"
            );
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                sse.len(),
                sse
            )
            .unwrap();
        });

        let cfg = sample_config("invocations");
        let mut provider = AwsAgentCoreRuntimeProvider::start_with_options(
            &cfg,
            AwsAgentCoreRuntimeStartOptions {
                credentials: AwsSigV4Credentials {
                    access_key_id: "ASIAEXPIREDKEY".to_owned(),
                    secret_access_key: "expired-secret".to_owned(),
                    session_token: Some("expired-tok".to_owned()),
                },
                expires_at_unix: Some(4_000_000_000),
                refresh: Some(TransientRefreshBinding {
                    url: format!("http://{refresh_addr}/api/mcp/foundry-runs/run-1"),
                    bearer_token: "refresh-bearer-1".to_owned(),
                }),
                mcp: Some(TransientMcpBinding {
                    url: "https://paperclip.example.com/api/mcp/foundry-runs/run-1".to_owned(),
                    bearer_token: "mcp-bearer-1".to_owned(),
                }),
                endpoint_override: Some(format!("http://{agentcore_addr}")),
                resume_session_id: None,
                resume_event_cursor: None,
                resume_usage: None,
                allow_loopback: true,
                read_idle_timeout: Duration::from_secs(10),
            },
        )
        .unwrap();

        assert!(provider.session_identity().len() >= 33);
        let envelope = json!({
            "schema": "paperclip.native-model-envelope.v3",
            "foundryTurnInput": {
                "fresh": "Ship AWS AgentCore",
                "resumed": "Follow up"
            },
            "task": {
                "identifier": "PAP-1",
                "title": "Ship AWS AgentCore",
                "prompt": "raw wrapped markdown",
                "workMode": "standard"
            }
        });
        provider
            .start_turn(&envelope.to_string(), "/", "turn-1")
            .unwrap();

        let mut deltas = String::new();
        let mut completed_text = None;
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while std::time::Instant::now() < deadline {
            if let Some(ev) = provider.poll().unwrap() {
                if let ProviderEvent::Notification { method, params } = ev {
                    if method == "item/agentMessage/delta" {
                        deltas.push_str(params["delta"].as_str().unwrap_or(""));
                    } else if method == "item/completed" {
                        completed_text = params["item"]["text"].as_str().map(str::to_owned);
                    } else if method == "turn/completed" {
                        assert_eq!(params["turn"]["status"], "completed");
                        break;
                    }
                }
            } else {
                thread::sleep(Duration::from_millis(10));
            }
        }

        refresh_thread.join().unwrap();
        agentcore_thread.join().unwrap();

        assert_eq!(deltas, "Hello from Strands!");
        assert_eq!(completed_text.as_deref(), Some("Hello from Strands!"));
        let usage = provider.usage_snapshot().unwrap();
        assert_eq!(usage["inputTokens"], 120);
        assert_eq!(usage["outputTokens"], 45);
        assert_eq!(usage["requestCount"], 1);
    }

    #[test]
    fn build_a2a_request_body_uses_a2a_v1_contract() {
        let cfg = sample_config("a2a");
        let body = build_a2a_request_body(
            &cfg,
            Some("a2a:ctx-session-123"),
            false,
            "Run deployment check",
            "turn-a2a-1",
        );
        assert_eq!(body["jsonrpc"], "2.0");
        assert_eq!(body["id"], "turn-a2a-1");
        assert_eq!(body["method"], "SendMessage");
        assert_eq!(
            body["params"]["configuration"]["returnImmediately"],
            Value::Bool(false)
        );
        assert_eq!(body["params"]["message"]["role"], "ROLE_USER");
        assert_eq!(body["params"]["message"]["contextId"], "ctx-session-123");
        assert!(body["params"]["message"]["parts"][0].get("kind").is_none());
        assert!(body["params"]["message"]["parts"][0]["text"]
            .as_str()
            .unwrap_or("")
            .contains("Run deployment check"));
    }

    #[test]
    fn sse_stream_rejects_unbounded_unfinished_event_without_blank_separator() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let agentcore_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let agentcore_addr = agentcore_listener.local_addr().unwrap();
        let server_thread = thread::spawn(move || {
            let (mut stream, _) = agentcore_listener.accept().unwrap();
            let mut req_buf = [0u8; 4096];
            let _ = stream.read(&mut req_buf);
            let headers =
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n";
            if stream.write_all(headers.as_bytes()).is_err() {
                return;
            }
            let chunk_line = format!("data: {}\n", "x".repeat(65_536));
            // Stream >8 MiB of `data:` lines with NO blank separator (`\n\n`).
            for _ in 0..140 {
                if stream.write_all(chunk_line.as_bytes()).is_err() {
                    break;
                }
            }
        });

        let mut cfg = sample_config("invocations");
        cfg.enable_paperclip_mcp = false;
        let mut provider = AwsAgentCoreRuntimeProvider::start_with_options(
            &cfg,
            AwsAgentCoreRuntimeStartOptions {
                credentials: AwsSigV4Credentials {
                    access_key_id: "AKIAEXAMPLE123456789".to_owned(),
                    secret_access_key: "secret-example".to_owned(),
                    session_token: None,
                },
                expires_at_unix: None,
                refresh: None,
                mcp: None,
                endpoint_override: Some(format!("http://{agentcore_addr}")),
                resume_session_id: None,
                resume_event_cursor: None,
                resume_usage: None,
                allow_loopback: true,
                read_idle_timeout: Duration::from_secs(10),
            },
        )
        .unwrap();

        provider
            .start_turn("Trigger oversized unfinished SSE event", "/", "turn-oom-1")
            .unwrap();

        let mut failed_code = None;
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while std::time::Instant::now() < deadline {
            if let Some(ev) = provider.poll().unwrap() {
                if let ProviderEvent::Notification { method, params } = ev {
                    if method == "turn/completed" && params["turn"]["status"] == "failed" {
                        failed_code = params["error"]["code"].as_str().map(str::to_owned);
                        break;
                    }
                }
            } else {
                thread::sleep(Duration::from_millis(10));
            }
        }
        server_thread.join().unwrap();
        assert_eq!(
            failed_code.as_deref(),
            Some("aws_agentcore_response_too_large")
        );
    }
}
