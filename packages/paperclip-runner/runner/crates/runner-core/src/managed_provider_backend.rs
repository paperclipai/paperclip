use std::collections::{BTreeMap, HashSet, VecDeque};
use std::fs::{self, DirBuilder};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

#[cfg(unix)]
use std::fs::File;
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::aws_agentcore_provider::{
    AwsAgentCoreHarnessProvider, AGENTCORE_CONSERVATIVE_COST_FLOOR_FIELD,
    AGENTCORE_PENDING_CEILING_FIELD, AGENTCORE_PENDING_INVOCATION_FIELD,
    AGENTCORE_USAGE_RECONCILIATION_CONSERVATIVE, AGENTCORE_USAGE_RECONCILIATION_FIELD,
    AGENTCORE_USAGE_RECONCILIATION_OBSERVED, AGENTCORE_USAGE_RECONCILIATION_PENDING,
};
use crate::aws_agentcore_runtime_provider::{
    is_valid_agentcore_runtime_arn_for_region, AwsAgentCoreRuntimeProvider,
};
use crate::azure_foundry_provider::{
    is_valid_foundry_project_endpoint, loopback_foundry_endpoint_allowed, AzureFoundryProvider,
};
use crate::claude_managed_provider::ClaudeManagedProvider;
use crate::durable::{
    create_private_temporary_file, open_private_regular_file, sanitize_value,
    validate_semantic_tool_input, verify_private_directory, Command, CommandExecution,
    CommandExecutor, DurableRunnerConfig, DurableRunnerError, EventPriority, PolledEvent,
};
use crate::managed_provider::{
    AwsAgentCoreProviderConfig, AwsAgentCoreRuntimeProviderConfig, AzureFoundryProviderConfig,
    ClaudeManagedProviderConfig, ClaudeManagedSkillRef, Provider, ProviderEvent,
    ProviderRuntimeIdentity,
};
use crate::provider_bridge::{
    authorized_tool_catalog_digest, semantic_value_digest, AuthorizedTool, AuthorizedToolSet,
    PendingToolCall, ToolResult, MAX_PENDING_CALLS, TOOL_SET_SCHEMA,
};
use crate::provider_events::{
    normalize_codex_notification, with_terminal_outcome, NormalizedProviderEvent,
};

pub const MANAGED_PROVIDER_STATE_FILE: &str = "managed-provider-state.json";
const MANAGED_PROVIDER_STATE_SCHEMA: &str = "paperclip.runner.managed-provider-state.v1";
const MAX_PROVIDER_STATE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_PENDING_EVENTS: usize = 8_320;
const MAX_EVENTS_PER_POLL: usize = 128;
const MAX_INSTRUCTIONS_BYTES: usize = 1024 * 1024;
const MAX_REJECTED_TOOL_CALL_IDS: usize = 1_024;
const QUALIFIED_CLAUDE_MODEL: &str = "claude-sonnet-5";
const QUALIFIED_CLAUDE_BETA: &str = "managed-agents-2026-04-01";
const QUALIFIED_AGENTCORE_MODEL: &str = "global.anthropic.claude-sonnet-4-6";
const QUALIFIED_AGENTCORE_REVISION: &str = "aws-agentcore-harness-context-v2";

fn initial_event_sequence() -> u64 {
    1
}

fn event_id(sequence: u64) -> String {
    format!("managed_provider_{sequence:016}")
}

fn event_sequence(value: &str) -> Option<u64> {
    let sequence = value.strip_prefix("managed_provider_")?.parse().ok()?;
    (event_id(sequence) == value).then_some(sequence)
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CompletionContractBinding {
    revision: String,
    criterion_ids: Vec<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum ManagedProviderKind {
    ClaudeManaged,
    AwsAgentcore,
    AwsAgentcoreRuntime,
    AzureFoundry,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "kind", content = "config", rename_all = "snake_case")]
enum ManagedProviderDescriptor {
    ClaudeManaged(ClaudeManagedProviderConfig),
    AwsAgentcore(AwsAgentCoreProviderConfig),
    AwsAgentcoreRuntime(AwsAgentCoreRuntimeProviderConfig),
    AzureFoundry(AzureFoundryProviderConfig),
}

impl ManagedProviderDescriptor {
    fn parse(value: Value) -> Result<Self, DurableRunnerError> {
        let mut object = value.as_object().cloned().ok_or_else(|| {
            DurableRunnerError::invalid("managed run.prepare provider must be an object")
        })?;
        let kind = object
            .remove("kind")
            .and_then(|value| value.as_str().map(str::to_owned))
            .ok_or_else(|| DurableRunnerError::invalid("managed provider kind is required"))?;
        let is_agentcore_runtime = kind == "aws_agentcore" && object.contains_key("runtimeArn");
        let value = Value::Object(object);
        match kind.as_str() {
            "claude_managed" => serde_json::from_value(value)
                .map(Self::ClaudeManaged)
                .map_err(|error| {
                    DurableRunnerError::invalid(format!(
                        "Claude Managed provider descriptor is invalid: {error}"
                    ))
                }),
            "aws_agentcore" if is_agentcore_runtime => serde_json::from_value(value)
                .map(Self::AwsAgentcoreRuntime)
                .map_err(|error| {
                    DurableRunnerError::invalid(format!(
                        "AWS AgentCore Runtime provider descriptor is invalid: {error}"
                    ))
                }),
            "aws_agentcore" => serde_json::from_value(value)
                .map(Self::AwsAgentcore)
                .map_err(|error| {
                    DurableRunnerError::invalid(format!(
                        "AWS AgentCore provider descriptor is invalid: {error}"
                    ))
                }),
            "azure_foundry" => serde_json::from_value(value)
                .map(Self::AzureFoundry)
                .map_err(|error| {
                    DurableRunnerError::invalid(format!(
                        "Azure Foundry provider descriptor is invalid: {error}"
                    ))
                }),
            _ => Err(DurableRunnerError::invalid(
                "managed provider kind must be claude_managed, aws_agentcore, or azure_foundry",
            )),
        }
    }

    fn kind(&self) -> ManagedProviderKind {
        match self {
            Self::ClaudeManaged(_) => ManagedProviderKind::ClaudeManaged,
            Self::AwsAgentcore(_) => ManagedProviderKind::AwsAgentcore,
            Self::AwsAgentcoreRuntime(_) => ManagedProviderKind::AwsAgentcoreRuntime,
            Self::AzureFoundry(_) => ManagedProviderKind::AzureFoundry,
        }
    }

    fn provider_label(&self) -> &'static str {
        match self {
            Self::ClaudeManaged(_) => "claude_managed",
            Self::AwsAgentcore(_) | Self::AwsAgentcoreRuntime(_) => "aws_agentcore",
            Self::AzureFoundry(_) => "azure_foundry",
        }
    }

    fn display_name(&self) -> &'static str {
        match self {
            Self::ClaudeManaged(_) => "Claude Managed Agent",
            Self::AwsAgentcore(_) => "AWS AgentCore Harness",
            Self::AwsAgentcoreRuntime(_) => "AWS AgentCore Runtime",
            Self::AzureFoundry(_) => "Microsoft Foundry Agent",
        }
    }

    fn driver(&self) -> &'static str {
        match self {
            Self::ClaudeManaged(_) => "claude_managed_agents_api",
            Self::AwsAgentcore(_) => "aws_agentcore_harness_api",
            Self::AwsAgentcoreRuntime(_) => "aws_agentcore_runtime_api",
            Self::AzureFoundry(_) => "azure_foundry_agent_api",
        }
    }

    fn version(&self) -> &str {
        match self {
            Self::ClaudeManaged(config) => &config.agent_version,
            Self::AwsAgentcore(config) => &config.qualification_revision,
            Self::AwsAgentcoreRuntime(config) => config.qualifier.as_deref().unwrap_or("v1"),
            Self::AzureFoundry(config) => config.agent_version.as_deref().unwrap_or("v1"),
        }
    }

    fn model(&self) -> &str {
        match self {
            Self::ClaudeManaged(config) => &config.model,
            Self::AwsAgentcore(config) => &config.model,
            Self::AwsAgentcoreRuntime(config) => &config.agent_name,
            Self::AzureFoundry(config) => &config.agent_name,
        }
    }

    fn validate(&self) -> Result<(), DurableRunnerError> {
        let valid_text = |value: &str, limit: usize| {
            !value.trim().is_empty() && value.len() <= limit && !value.chars().any(char::is_control)
        };
        match self {
            Self::ClaudeManaged(config) => {
                if config.model != QUALIFIED_CLAUDE_MODEL
                    || config.beta_version != QUALIFIED_CLAUDE_BETA
                    || ![
                        config.profile_id.as_str(),
                        config.anthropic_agent_id.as_str(),
                        config.agent_version.as_str(),
                        config.environment_id.as_str(),
                    ]
                    .iter()
                    .all(|value| valid_text(value, 512))
                    || config.instructions.is_empty()
                    || config.instructions.len() > MAX_INSTRUCTIONS_BYTES
                    || config.instructions.contains('\0')
                    || !config.max_session_list_cost_usd.is_finite()
                    || config.max_session_list_cost_usd < 0.01
                    || ((config.max_session_list_cost_usd * 100.0).round()
                        - config.max_session_list_cost_usd * 100.0)
                        .abs()
                        > 0.000_001
                    || config
                        .runtime_context
                        .as_ref()
                        .is_some_and(|value| !value.is_object())
                {
                    return Err(DurableRunnerError::invalid(
                        "Claude Managed provider does not match the qualified immutable profile",
                    ));
                }
            }
            Self::AwsAgentcore(config) => {
                let arn_prefix = format!(
                    "arn:aws:bedrock-agentcore:{}:{}:",
                    config.region, config.account_id
                );
                let role_prefix = format!("arn:aws:iam::{}:role/", config.account_id);
                if config.model != QUALIFIED_AGENTCORE_MODEL
                    || config.qualification_revision != QUALIFIED_AGENTCORE_REVISION
                    || ![
                        config.profile_id.as_str(),
                        config.region.as_str(),
                        config.account_id.as_str(),
                        config.harness_version.as_str(),
                        config.endpoint_qualifier.as_str(),
                        config.memory_id.as_str(),
                        config.context_bucket.as_str(),
                    ]
                    .iter()
                    .all(|value| valid_text(value, 512))
                    || !config.harness_arn.starts_with(&arn_prefix)
                    || !config.endpoint_arn.starts_with(&arn_prefix)
                    || !config.agent_runtime_arn.starts_with(&arn_prefix)
                    || !config.memory_arn.starts_with(&arn_prefix)
                    || !config.invocation_role_arn.starts_with(&role_prefix)
                    || !config.context_kms_key_arn.starts_with(&format!(
                        "arn:aws:kms:{}:{}:key/",
                        config.region, config.account_id
                    ))
                    || config.context_prefix.starts_with('/')
                    || config
                        .context_prefix
                        .split('/')
                        .any(|part| part.is_empty() || part == "." || part == "..")
                    || config.event_expiry_days != 90
                    || config.max_iterations == 0
                    || config.max_iterations > 8
                    || config.max_output_tokens == 0
                    || config.max_output_tokens > 4096
                    || config.timeout_seconds == 0
                    || config.timeout_seconds > 300
                    || !config.max_estimated_session_cost_usd.is_finite()
                    || config.max_estimated_session_cost_usd <= 0.0
                    || config.instructions.is_empty()
                    || config.instructions.len() > MAX_INSTRUCTIONS_BYTES
                    || config.instructions.contains('\0')
                    || config
                        .runtime_context
                        .as_ref()
                        .is_some_and(|value| !value.is_object())
                {
                    return Err(DurableRunnerError::invalid(
                        "AWS AgentCore provider does not match the qualified immutable profile",
                    ));
                }
            }
            Self::AwsAgentcoreRuntime(config) => {
                if ![
                    config.profile_id.as_str(),
                    config.connection_id.as_str(),
                    config.region.as_str(),
                    config.agent_name.as_str(),
                ]
                .iter()
                .all(|value| valid_text(value, 512))
                    || !matches!(config.protocol.as_str(), "invocations" | "a2a")
                    || !is_valid_agentcore_runtime_arn_for_region(
                        &config.runtime_arn,
                        &config.region,
                    )
                    || config
                        .qualifier
                        .as_deref()
                        .is_some_and(|value| !valid_text(value, 128))
                    || config
                        .console_url
                        .as_deref()
                        .is_some_and(|value| !valid_text(value, 2048))
                    || !config.max_estimated_session_cost_usd.is_finite()
                    || config.max_estimated_session_cost_usd <= 0.0
                    || config.company_context_instructions.len() > MAX_INSTRUCTIONS_BYTES
                    || config.company_context_instructions.contains('\0')
                    || config.instructions.len() > MAX_INSTRUCTIONS_BYTES
                    || config.instructions.contains('\0')
                    || config
                        .runtime_context
                        .as_ref()
                        .is_some_and(|value| !value.is_object())
                {
                    return Err(DurableRunnerError::invalid(
                        "AWS AgentCore Runtime provider does not match the qualified immutable profile",
                    ));
                }
            }
            Self::AzureFoundry(config) => {
                if ![
                    config.profile_id.as_str(),
                    config.connection_id.as_str(),
                    config.agent_name.as_str(),
                ]
                .iter()
                .all(|value| valid_text(value, 512))
                    || !matches!(config.protocol.as_str(), "responses" | "a2a")
                    || !is_valid_foundry_project_endpoint(
                        &config.project_endpoint,
                        loopback_foundry_endpoint_allowed(),
                    )
                    || config
                        .agent_version
                        .as_deref()
                        .is_some_and(|value| !valid_text(value, 128))
                    || config
                        .foundry_portal_url
                        .as_deref()
                        .is_some_and(|value| !valid_text(value, 2048))
                    || !config.max_estimated_session_cost_usd.is_finite()
                    || config.max_estimated_session_cost_usd <= 0.0
                    || config.company_context_instructions.len() > MAX_INSTRUCTIONS_BYTES
                    || config.company_context_instructions.contains('\0')
                    || config.instructions.len() > MAX_INSTRUCTIONS_BYTES
                    || config.instructions.contains('\0')
                    || config
                        .runtime_context
                        .as_ref()
                        .is_some_and(|value| !value.is_object())
                {
                    return Err(DurableRunnerError::invalid(
                        "Azure Foundry provider does not match the qualified immutable profile",
                    ));
                }
            }
        }
        Ok(())
    }

    fn set_budget(&mut self, value: f64) {
        match self {
            Self::ClaudeManaged(config) => config.max_session_list_cost_usd = value,
            Self::AwsAgentcore(config) => config.max_estimated_session_cost_usd = value,
            Self::AwsAgentcoreRuntime(config) => config.max_estimated_session_cost_usd = value,
            Self::AzureFoundry(config) => config.max_estimated_session_cost_usd = value,
        }
    }

    fn budget(&self) -> f64 {
        match self {
            Self::ClaudeManaged(config) => config.max_session_list_cost_usd,
            Self::AwsAgentcore(config) => config.max_estimated_session_cost_usd,
            Self::AwsAgentcoreRuntime(config) => config.max_estimated_session_cost_usd,
            Self::AzureFoundry(config) => config.max_estimated_session_cost_usd,
        }
    }

    fn immutable_profile(&self) -> Value {
        let mut value = serde_json::to_value(self).expect("managed descriptor is serializable");
        if matches!(self, Self::AzureFoundry(_) | Self::AwsAgentcoreRuntime(_)) {
            if let Some(cfg) = value.get_mut("config").and_then(Value::as_object_mut) {
                cfg.remove("instructions");
                cfg.remove("runtimeContext");
                cfg.remove("enablePaperclipMcp");
                cfg.remove("companyContextInstructions");
                cfg.remove("foundryPortalUrl");
                cfg.remove("consoleUrl");
                cfg.remove("maxEstimatedSessionCostUsd");
            }
            return value;
        }
        if let Some(context) = value
            .pointer_mut("/config/runtimeContext")
            .and_then(Value::as_object_mut)
        {
            context.remove("mcp");
            context.remove("aggregateDigest");
        }
        value
    }
}

#[derive(Debug)]
struct ManagedProviderStartError {
    error: DurableRunnerError,
    claude_skill_cleanup: Option<Vec<ClaudeManagedSkillRef>>,
    claude_durable_skills: Option<Vec<ClaudeManagedSkillRef>>,
    recovery_session_id: Option<String>,
}

impl ManagedProviderStartError {
    fn plain(error: DurableRunnerError) -> Self {
        Self {
            error,
            claude_skill_cleanup: None,
            claude_durable_skills: None,
            recovery_session_id: None,
        }
    }
}

trait ManagedProviderFactory {
    fn start(
        &self,
        descriptor: &ManagedProviderDescriptor,
        tools: Vec<AuthorizedTool>,
        ownership_scope: &str,
        resume_session_id: Option<&str>,
        resume_event_cursor: Option<&str>,
        resume_model_request_count: u64,
        resume_usage: Option<&Value>,
        resume_claude_managed_skills: Option<&[ClaudeManagedSkillRef]>,
        pending_claude_skill_cleanup: Option<&[ClaudeManagedSkillRef]>,
    ) -> Result<Box<dyn Provider>, ManagedProviderStartError>;
}

struct DefaultManagedProviderFactory;

impl ManagedProviderFactory for DefaultManagedProviderFactory {
    fn start(
        &self,
        descriptor: &ManagedProviderDescriptor,
        tools: Vec<AuthorizedTool>,
        ownership_scope: &str,
        resume_session_id: Option<&str>,
        resume_event_cursor: Option<&str>,
        resume_model_request_count: u64,
        resume_usage: Option<&Value>,
        resume_claude_managed_skills: Option<&[ClaudeManagedSkillRef]>,
        pending_claude_skill_cleanup: Option<&[ClaudeManagedSkillRef]>,
    ) -> Result<Box<dyn Provider>, ManagedProviderStartError> {
        match descriptor {
            ManagedProviderDescriptor::ClaudeManaged(config) => ClaudeManagedProvider::start(
                config,
                tools,
                ownership_scope,
                resume_session_id,
                resume_event_cursor,
                resume_model_request_count,
                resume_claude_managed_skills,
                pending_claude_skill_cleanup,
            )
            .map(|provider| Box::new(provider) as Box<dyn Provider>)
            .map_err(|error| {
                let claude_skill_cleanup = error.cleanup_inventory().map(<[_]>::to_vec);
                let claude_durable_skills = error.durable_skills().map(<[_]>::to_vec);
                let recovery_session_id = error.recovery_session_id().map(str::to_owned);
                ManagedProviderStartError {
                    error: DurableRunnerError::invalid(format!(
                        "failed to start Claude Managed provider: {error}"
                    )),
                    claude_skill_cleanup,
                    claude_durable_skills,
                    recovery_session_id,
                }
            }),
            ManagedProviderDescriptor::AwsAgentcore(config) => AwsAgentCoreHarnessProvider::start(
                config,
                tools,
                resume_session_id,
                resume_event_cursor,
                resume_usage,
            )
            .map(|provider| Box::new(provider) as Box<dyn Provider>)
            .map_err(|error| {
                ManagedProviderStartError::plain(DurableRunnerError::invalid(format!(
                    "failed to start AWS AgentCore provider: {error}"
                )))
            }),
            ManagedProviderDescriptor::AwsAgentcoreRuntime(config) => {
                AwsAgentCoreRuntimeProvider::start_durable(
                    config,
                    resume_session_id,
                    resume_event_cursor,
                    resume_usage,
                )
                .map(|provider| Box::new(provider) as Box<dyn Provider>)
                .map_err(|error| {
                    ManagedProviderStartError::plain(DurableRunnerError::invalid(format!(
                        "failed to start AWS AgentCore Runtime provider: {error}"
                    )))
                })
            }
            ManagedProviderDescriptor::AzureFoundry(config) => AzureFoundryProvider::start_durable(
                config,
                resume_session_id,
                resume_event_cursor,
                resume_usage,
            )
            .map(|provider| Box::new(provider) as Box<dyn Provider>)
            .map_err(|error| {
                ManagedProviderStartError::plain(DurableRunnerError::invalid(format!(
                    "failed to start Azure Foundry provider: {error}"
                )))
            }),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ManagedDurableState {
    schema: String,
    run_id: String,
    normalized_session_id: String,
    lifecycle: String,
    descriptor: ManagedProviderDescriptor,
    tool_set: AuthorizedToolSet,
    #[serde(default)]
    completion_contract: Option<CompletionContractBinding>,
    #[serde(default)]
    provider_session_id: Option<String>,
    #[serde(default)]
    durable_event_cursor: Option<String>,
    #[serde(default)]
    model_request_count: u64,
    #[serde(default)]
    provider_usage: Option<Value>,
    // Persisted independently of turn/retry state so warm run attachment can
    // subtract prior runs without resetting this run during crash recovery.
    #[serde(default)]
    accounting_baseline: Option<Value>,
    #[serde(default)]
    accounting_latest: Option<Value>,
    #[serde(default)]
    accounting_latest_complete: bool,
    #[serde(default)]
    claude_managed_skills: Option<Vec<ClaudeManagedSkillRef>>,
    #[serde(default)]
    claude_managed_skill_cleanup: Option<Vec<ClaudeManagedSkillRef>>,
    #[serde(default)]
    active_turn_id: Option<String>,
    #[serde(default)]
    last_agent_message: Option<String>,
    #[serde(default)]
    pending_tool_calls: BTreeMap<String, PendingToolCall>,
    #[serde(default)]
    ambiguous_tool_deliveries: BTreeMap<String, ToolResult>,
    #[serde(default)]
    rejected_tool_call_ids: VecDeque<String>,
    #[serde(default)]
    pending_events: VecDeque<PolledEvent>,
    #[serde(default = "initial_event_sequence")]
    next_event_sequence: u64,
}

fn valid_agentcore_usage_snapshot(value: &Value) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    let pending_ceiling = match object.get(AGENTCORE_PENDING_CEILING_FIELD) {
        None => None,
        Some(value) => match value
            .as_f64()
            .filter(|value| value.is_finite() && *value > 0.0)
        {
            Some(value) => Some(value),
            None => return false,
        },
    };
    let conservative_floor = match object.get(AGENTCORE_CONSERVATIVE_COST_FLOOR_FIELD) {
        None => None,
        Some(value) => match value
            .as_f64()
            .filter(|value| value.is_finite() && *value > 0.0)
        {
            Some(value) => Some(value),
            None => return false,
        },
    };
    let reconciliation_valid = match (
        object.get(AGENTCORE_USAGE_RECONCILIATION_FIELD),
        object.get(AGENTCORE_PENDING_INVOCATION_FIELD),
        pending_ceiling,
    ) {
        (None, None, None) => conservative_floor.is_none(),
        (Some(reconciliation), None, None) => {
            reconciliation.as_str() == Some(AGENTCORE_USAGE_RECONCILIATION_OBSERVED)
                || (reconciliation.as_str() == Some(AGENTCORE_USAGE_RECONCILIATION_CONSERVATIVE)
                    && conservative_floor.is_some())
        }
        (Some(reconciliation), Some(invocation_id), _) => {
            reconciliation.as_str() == Some(AGENTCORE_USAGE_RECONCILIATION_PENDING)
                && invocation_id.as_str().is_some_and(|invocation_id| {
                    !invocation_id.is_empty()
                        && invocation_id.len() <= 512
                        && !invocation_id.chars().any(char::is_control)
                })
        }
        _ => false,
    };
    let estimated_cost = object
        .get("estimatedCostUsd")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value >= 0.0);
    reconciliation_valid
        && [
            "inputTokens",
            "outputTokens",
            "cacheReadInputTokens",
            "cacheWriteInputTokens",
            "requestCount",
        ]
        .iter()
        .all(|field| object.get(*field).and_then(Value::as_u64).is_some())
        && estimated_cost.is_some()
        && conservative_floor
            .zip(estimated_cost)
            .is_none_or(|(floor, estimated)| estimated >= floor)
        && object.get("costSource").and_then(Value::as_str) == Some("paperclip_estimate")
}

fn valid_azure_foundry_usage_snapshot(value: &Value) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    let Some(request_count) = object.get("requestCount").and_then(Value::as_u64) else {
        return false;
    };
    let counters_valid = [
        "inputTokens",
        "outputTokens",
        "cacheReadInputTokens",
        "cacheWriteInputTokens",
    ]
    .iter()
    .all(|field| object.get(*field).and_then(Value::as_u64).is_some());
    let estimated_cost_valid = match object.get("estimatedCostUsd") {
        Some(Value::Null) => true,
        Some(val) => val
            .as_f64()
            .is_some_and(|num| num.is_finite() && num >= 0.0),
        None => false,
    };
    let measured_cost_valid = object.get("measuredCostUsd").is_none_or(|val| {
        val.as_f64()
            .is_some_and(|num| num.is_finite() && num >= 0.0)
    });
    let measured_requests_valid = object
        .get("measuredRequestCount")
        .is_none_or(|val| val.as_u64().is_some_and(|count| count <= request_count));
    let bool_flags_valid = ["hasUnmeasuredTurns", "tokenCountsLowerBound"]
        .iter()
        .all(|field| object.get(*field).is_none_or(|val| val.is_boolean()));
    counters_valid
        && estimated_cost_valid
        && measured_cost_valid
        && measured_requests_valid
        && bool_flags_valid
        && object.get("costSource").and_then(Value::as_str) == Some("paperclip_estimate")
}

fn valid_claude_managed_skill_ref(value: &ClaudeManagedSkillRef) -> bool {
    let valid_id = |text: &str, limit: usize| {
        !text.is_empty()
            && text.len() <= limit
            && text
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    };
    valid_id(&value.skill_id, 512) && valid_id(&value.version, 512)
}

fn expected_claude_managed_skill_count(config: &ClaudeManagedProviderConfig) -> Option<usize> {
    match config.runtime_context.as_ref() {
        None => Some(0),
        Some(context) => context
            .get("skills")
            .and_then(Value::as_array)
            .and_then(|skills| skills.len().checked_add(1)),
    }
}

impl ManagedDurableState {
    fn new(
        run_id: String,
        normalized_session_id: String,
        descriptor: ManagedProviderDescriptor,
        tool_set: AuthorizedToolSet,
        completion_contract: Option<CompletionContractBinding>,
    ) -> Self {
        Self {
            schema: MANAGED_PROVIDER_STATE_SCHEMA.to_owned(),
            run_id,
            normalized_session_id,
            lifecycle: "prepared".to_owned(),
            descriptor,
            tool_set,
            completion_contract,
            provider_session_id: None,
            durable_event_cursor: None,
            model_request_count: 0,
            provider_usage: None,
            accounting_baseline: Some(zero_managed_usage()),
            accounting_latest: Some(zero_managed_usage()),
            accounting_latest_complete: true,
            claude_managed_skills: None,
            claude_managed_skill_cleanup: None,
            active_turn_id: None,
            last_agent_message: None,
            pending_tool_calls: BTreeMap::new(),
            ambiguous_tool_deliveries: BTreeMap::new(),
            rejected_tool_call_ids: VecDeque::new(),
            pending_events: VecDeque::new(),
            next_event_sequence: initial_event_sequence(),
        }
    }

    fn validate(&self, config: &DurableRunnerConfig) -> Result<(), DurableRunnerError> {
        self.descriptor.validate()?;
        let mut event_ids = HashSet::new();
        let valid_skill_inventory = |skills: &[ClaudeManagedSkillRef], maximum: usize| {
            let mut ids = HashSet::new();
            !skills.is_empty()
                && skills.len() <= maximum
                && skills.iter().all(|skill| {
                    valid_claude_managed_skill_ref(skill) && ids.insert(skill.skill_id.as_str())
                })
        };
        let valid_claude_managed_skills = match &self.descriptor {
            ManagedProviderDescriptor::AwsAgentcore(_)
            | ManagedProviderDescriptor::AwsAgentcoreRuntime(_)
            | ManagedProviderDescriptor::AzureFoundry(_) => {
                self.claude_managed_skills.is_none() && self.claude_managed_skill_cleanup.is_none()
            }
            ManagedProviderDescriptor::ClaudeManaged(descriptor) => {
                let persisted_resources_required = self.provider_session_id.is_some();
                let expected = expected_claude_managed_skill_count(descriptor);
                let owned_valid = match self.claude_managed_skills.as_ref() {
                    None => !persisted_resources_required,
                    Some(skills) => {
                        let mut ids = HashSet::new();
                        expected == Some(skills.len())
                            && skills.iter().all(|skill| {
                                valid_claude_managed_skill_ref(skill)
                                    && ids.insert(skill.skill_id.as_str())
                            })
                    }
                };
                let cleanup_valid = match self.claude_managed_skill_cleanup.as_ref() {
                    None => true,
                    Some(skills) => {
                        expected.is_some_and(|expected| valid_skill_inventory(skills, expected))
                    }
                };
                owned_valid
                    && cleanup_valid
                    && !(self.claude_managed_skills.is_some()
                        && self.claude_managed_skill_cleanup.is_some())
                    && !(self.provider_session_id.is_some()
                        && self.claude_managed_skill_cleanup.is_some())
            }
        };
        if self.schema != MANAGED_PROVIDER_STATE_SCHEMA
            || self.run_id != config.run_id
            || self.normalized_session_id != config.normalized_session_id
            || !matches!(
                self.lifecycle.as_str(),
                "prepared"
                    | "session_opening"
                    | "session_open"
                    | "turn_starting"
                    | "turn_active"
                    | "suspended"
                    | "failed"
                    | "closed"
            )
            || self.provider_session_id.as_ref().is_some_and(|value| {
                value.is_empty() || value.len() > 512 || value.chars().any(char::is_control)
            })
            || self.active_turn_id.as_ref().is_some_and(|value| {
                value.is_empty() || value.len() > 512 || value.chars().any(char::is_control)
            })
            || (matches!(self.lifecycle.as_str(), "turn_starting" | "turn_active")
                != self.active_turn_id.is_some())
            || (matches!(self.lifecycle.as_str(), "session_open" | "suspended")
                && self.provider_session_id.is_none())
            || !valid_claude_managed_skills
            || match self.descriptor.kind() {
                ManagedProviderKind::ClaudeManaged => self.provider_usage.is_some(),
                ManagedProviderKind::AzureFoundry | ManagedProviderKind::AwsAgentcoreRuntime => {
                    self.provider_usage
                        .as_ref()
                        .is_some_and(|value| !valid_azure_foundry_usage_snapshot(value))
                }
                ManagedProviderKind::AwsAgentcore => {
                    if matches!(self.lifecycle.as_str(), "prepared" | "session_opening") {
                        self.provider_usage
                            .as_ref()
                            .is_some_and(|value| !valid_agentcore_usage_snapshot(value))
                    } else {
                        self.provider_usage
                            .as_ref()
                            .is_none_or(|value| !valid_agentcore_usage_snapshot(value))
                    }
                }
            }
            || self
                .last_agent_message
                .as_ref()
                .is_some_and(|value| value.is_empty() || value.len() > 1_000_000)
            || self.pending_tool_calls.len() > MAX_PENDING_CALLS
            || self.ambiguous_tool_deliveries.len() > MAX_PENDING_CALLS
            || self.rejected_tool_call_ids.len() > MAX_REJECTED_TOOL_CALL_IDS
            || self.next_event_sequence == 0
            || self.pending_events.len() > MAX_PENDING_EVENTS
            || self.pending_events.iter().any(|event| {
                event_sequence(&event.executor_event_id)
                    .is_none_or(|sequence| sequence >= self.next_event_sequence)
                    || !event_ids.insert(event.executor_event_id.as_str())
                    || event.event_type.is_empty()
                    || event.event_type.len() > 160
                    || !event.payload.is_object()
            })
        {
            return Err(DurableRunnerError::invalid(
                "managed provider state is malformed or conflicts with runner identity",
            ));
        }
        if let Some(contract) = self.completion_contract.as_ref() {
            if contract.revision.is_empty()
                || contract.revision.len() > 120
                || contract.criterion_ids.is_empty()
                || contract.criterion_ids.len() > 256
                || contract.criterion_ids.iter().any(|criterion| {
                    criterion.is_empty()
                        || criterion.len() > 240
                        || criterion.chars().any(char::is_control)
                })
            {
                return Err(DurableRunnerError::invalid(
                    "managed completion contract is malformed",
                ));
            }
        }
        for (call_id, call) in &self.pending_tool_calls {
            if call_id != &call.call_id
                || call_id.is_empty()
                || call_id.len() > 512
                || call.operation_id.is_empty()
                || call.operation_id.len() > 512
                || !call.input.is_object()
            {
                return Err(DurableRunnerError::invalid(
                    "managed pending tool call is malformed",
                ));
            }
        }
        for (call_id, result) in &self.ambiguous_tool_deliveries {
            let is_rejected = self
                .rejected_tool_call_ids
                .iter()
                .any(|seen| seen == call_id);
            if call_id != &result.call_id
                || (!self.pending_tool_calls.contains_key(call_id)
                    && !(is_rejected && result.is_error))
            {
                return Err(DurableRunnerError::invalid(
                    "managed ambiguous tool delivery is inconsistent",
                ));
            }
        }
        Ok(())
    }

    fn push(&mut self, event: NormalizedProviderEvent) -> Result<(), DurableRunnerError> {
        if self.pending_events.len() >= MAX_PENDING_EVENTS {
            return Err(DurableRunnerError::invalid(
                "managed provider event backlog exceeds its durable limit",
            ));
        }
        let sequence = self.next_event_sequence;
        self.next_event_sequence = sequence.checked_add(1).ok_or_else(|| {
            DurableRunnerError::invalid("managed provider event sequence exhausted")
        })?;
        self.pending_events.push_back(PolledEvent {
            executor_event_id: event_id(sequence),
            event_type: event.event_type,
            priority: event.priority,
            payload: event.payload,
        });
        Ok(())
    }
}

pub struct ManagedProviderCommandExecutor {
    state_dir: PathBuf,
    config: DurableRunnerConfig,
    state: Option<ManagedDurableState>,
    provider: Option<Box<dyn Provider>>,
    restore_checked: bool,
    awaiting_new_run_attach: bool,
    factory: Box<dyn ManagedProviderFactory>,
}

impl ManagedProviderCommandExecutor {
    pub fn with_runner_config(state_dir: impl Into<PathBuf>, config: &DurableRunnerConfig) -> Self {
        Self {
            state_dir: state_dir.into(),
            config: config.clone(),
            state: None,
            provider: None,
            restore_checked: false,
            awaiting_new_run_attach: false,
            factory: Box::new(DefaultManagedProviderFactory),
        }
    }

    #[cfg(test)]
    fn with_factory(
        state_dir: impl Into<PathBuf>,
        config: &DurableRunnerConfig,
        factory: Box<dyn ManagedProviderFactory>,
    ) -> Self {
        Self {
            factory,
            ..Self::with_runner_config(state_dir, config)
        }
    }

    pub fn state_path(&self) -> PathBuf {
        self.state_dir.join(MANAGED_PROVIDER_STATE_FILE)
    }

    fn restore(&mut self) -> Result<(), DurableRunnerError> {
        if self.restore_checked {
            return Ok(());
        }
        self.restore_checked = true;
        let path = self.state_path();
        let mut file = match open_private_regular_file(&path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => {
                return Err(DurableRunnerError::invalid(format!(
                    "failed to open private managed provider state: {error}"
                )))
            }
        };
        let length = file
            .metadata()
            .map_err(|error| {
                DurableRunnerError::invalid(format!(
                    "failed to inspect managed provider state: {error}"
                ))
            })?
            .len();
        if length > MAX_PROVIDER_STATE_BYTES {
            return Err(DurableRunnerError::invalid(
                "managed provider state exceeds the 16 MiB limit",
            ));
        }
        let mut bytes = Vec::with_capacity(length as usize);
        file.read_to_end(&mut bytes).map_err(|error| {
            DurableRunnerError::invalid(format!("failed to read managed provider state: {error}"))
        })?;
        let state: ManagedDurableState = serde_json::from_slice(&bytes).map_err(|error| {
            DurableRunnerError::invalid(format!("managed provider state is malformed: {error}"))
        })?;
        if state.normalized_session_id == self.config.normalized_session_id
            && state.run_id != self.config.run_id
            && matches!(
                state.lifecycle.as_str(),
                "prepared" | "session_open" | "suspended"
            )
            && state.active_turn_id.is_none()
            && state.pending_tool_calls.is_empty()
            && state.ambiguous_tool_deliveries.is_empty()
            && matches!(
                state.descriptor.kind(),
                ManagedProviderKind::AzureFoundry | ManagedProviderKind::AwsAgentcoreRuntime
            )
        {
            let mut prior_config = self.config.clone();
            prior_config.run_id = state.run_id.clone();
            state.validate(&prior_config)?;
            self.awaiting_new_run_attach = true;
            self.state = Some(state);
            return Ok(());
        }
        state.validate(&self.config)?;
        self.state = Some(state);
        self.restore_provider_if_needed()
    }

    fn restore_provider_if_needed(&mut self) -> Result<(), DurableRunnerError> {
        if self.provider.is_some() {
            return Ok(());
        }
        let Some(state) = self.state.as_ref() else {
            return Ok(());
        };
        if !matches!(
            state.lifecycle.as_str(),
            "session_opening" | "session_open" | "turn_starting" | "turn_active" | "suspended"
        ) {
            return Ok(());
        }
        if !state.ambiguous_tool_deliveries.is_empty() {
            return Err(DurableRunnerError::invalid(
                "managed tool-result delivery is ambiguous; recovery refuses to redeliver it",
            ));
        }
        let active = state.active_turn_id.clone();
        if active.is_some()
            && matches!(
                state.descriptor.kind(),
                ManagedProviderKind::AwsAgentcore
                    | ManagedProviderKind::AwsAgentcoreRuntime
                    | ManagedProviderKind::AzureFoundry
            )
        {
            let state = self
                .state
                .as_mut()
                .expect("managed state remains present during recovery");
            let prior_turn = state.active_turn_id.take();
            let provider_label = state.descriptor.provider_label();
            let code = if state.descriptor.kind() == ManagedProviderKind::AzureFoundry {
                "azure_foundry_active_turn_recovery_requires_review"
            } else {
                "agentcore_active_turn_recovery_requires_review"
            };
            state.lifecycle = "failed".to_owned();
            let provider_terminal = NormalizedProviderEvent {
                event_type: "turn.failed".to_owned(),
                priority: EventPriority::P0,
                payload: json!({
                    "provider": provider_label,
                    "providerTurnId": prior_turn,
                    "status": "failed",
                    "providerTerminalObserved": false,
                    "code": code,
                }),
            };
            let terminal = terminal_events(state, "turn.failed");
            for event in with_terminal_outcome(vec![provider_terminal], terminal) {
                state.push(event)?;
            }
            self.save_state()?;
            return Ok(());
        }
        let recovering_remote = self
            .state
            .as_ref()
            .and_then(|state| state.provider_session_id.as_ref())
            .is_some();
        let mut provider = match self.start_provider(recovering_remote) {
            Ok(provider) => provider,
            Err(start_error) => {
                if let Some(skills) = start_error.claude_durable_skills {
                    let state = self
                        .state
                        .as_mut()
                        .expect("managed state remains present during recovery");
                    state.claude_managed_skills = Some(skills);
                    state.claude_managed_skill_cleanup = None;
                    state.provider_session_id = start_error.recovery_session_id;
                    self.save_state()?;
                } else if let Some(inventory) = start_error.claude_skill_cleanup {
                    let state = self
                        .state
                        .as_mut()
                        .expect("managed state remains present during recovery");
                    state.claude_managed_skills = None;
                    state.claude_managed_skill_cleanup =
                        (!inventory.is_empty()).then_some(inventory);
                    self.save_state()?;
                }
                return Err(start_error.error);
            }
        };
        if let Some(state) = self.state.as_mut() {
            state.claude_managed_skill_cleanup = None;
        }
        if let Some(turn_id) = active.as_deref() {
            provider.restore_active_turn(turn_id).map_err(|error| {
                DurableRunnerError::invalid(format!(
                    "failed to restore managed active turn: {error}"
                ))
            })?;
        }
        let session_id = provider.session_identity().to_owned();
        let runtime = provider.runtime_identity();
        let state = self
            .state
            .as_mut()
            .expect("managed state remains present during recovery");
        state.provider_session_id = Some(session_id);
        state.lifecycle = if active.is_some() {
            "turn_active".to_owned()
        } else {
            "session_open".to_owned()
        };
        state.push(NormalizedProviderEvent {
            event_type: "session.resumed".to_owned(),
            priority: EventPriority::P0,
            payload: session_event_payload(&state.descriptor, &runtime),
        })?;
        self.provider = Some(provider);
        self.refresh_provider_checkpoint();
        self.save_state()
    }

    fn start_provider(
        &self,
        recovering: bool,
    ) -> Result<Box<dyn Provider>, ManagedProviderStartError> {
        let state = self.state.as_ref().ok_or_else(|| {
            ManagedProviderStartError::plain(DurableRunnerError::invalid(
                "managed provider has not been prepared",
            ))
        })?;
        let ownership_scope = format!("{}:{}", state.run_id, state.normalized_session_id);
        let mut provider = self.factory.start(
            &state.descriptor,
            state.tool_set.operations.clone(),
            &ownership_scope,
            recovering
                .then(|| state.provider_session_id.as_deref())
                .flatten(),
            recovering
                .then(|| state.durable_event_cursor.as_deref())
                .flatten(),
            state.model_request_count,
            state.provider_usage.as_ref(),
            state.claude_managed_skills.as_deref(),
            state.claude_managed_skill_cleanup.as_deref(),
        )?;
        if recovering {
            if let Some(expected) = state.provider_session_id.as_deref() {
                if provider.session_identity() != expected {
                    let _ = provider.shutdown();
                    return Err(ManagedProviderStartError::plain(
                        DurableRunnerError::invalid(
                            "managed provider resumed a different remote session",
                        ),
                    ));
                }
            }
            for call in state.pending_tool_calls.values() {
                provider
                    .restore_pending_tool_call(&call.call_id, &call.operation_id, &call.input)
                    .map_err(|error| {
                        ManagedProviderStartError::plain(DurableRunnerError::invalid(format!(
                            "failed to restore managed tool call: {error}"
                        )))
                    })?;
            }
        }
        Ok(provider)
    }

    fn refresh_provider_checkpoint(&mut self) {
        let Some(provider) = self.provider.as_ref() else {
            return;
        };
        let Some(state) = self.state.as_mut() else {
            return;
        };
        state.provider_session_id = provider.provider_session_id().map(str::to_owned);
        state.durable_event_cursor = provider.durable_event_cursor().map(str::to_owned);
        if let Some(count) = provider.model_request_count() {
            state.model_request_count = count;
        }
        if let Some(usage) = provider.usage_snapshot() {
            state.provider_usage = Some(usage);
        }
        if let Some(skills) = provider.claude_managed_skills() {
            state.claude_managed_skills = Some(skills.to_vec());
        }
    }

    fn save_state(&self) -> Result<(), DurableRunnerError> {
        let state = self
            .state
            .as_ref()
            .ok_or_else(|| DurableRunnerError::invalid("managed provider state is unavailable"))?;
        state.validate(&self.config)?;
        secure_directory(&self.state_dir, "managed provider state")?;
        let path = self.state_path();
        let bytes = serde_json::to_vec_pretty(state).map_err(|error| {
            DurableRunnerError::invalid(format!(
                "failed to serialize managed provider state: {error}"
            ))
        })?;
        if bytes.len() as u64 > MAX_PROVIDER_STATE_BYTES {
            return Err(DurableRunnerError::invalid(
                "managed provider state exceeds the 16 MiB limit",
            ));
        }
        let (temporary, mut file) = create_private_temporary_file(&path)?;
        let result = (|| -> std::io::Result<()> {
            file.write_all(&bytes)?;
            file.sync_all()?;
            drop(file);
            fs::rename(&temporary, &path)?;
            #[cfg(unix)]
            File::open(&self.state_dir)?.sync_all()?;
            Ok(())
        })();
        if let Err(error) = result {
            let _ = fs::remove_file(&temporary);
            return Err(DurableRunnerError::invalid(format!(
                "failed to atomically replace managed provider state: {error}"
            )));
        }
        #[cfg(unix)]
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).map_err(|error| {
            DurableRunnerError::invalid(format!(
                "failed to protect managed provider state: {error}"
            ))
        })?;
        Ok(())
    }

    fn attach(&mut self, payload: &Value) -> Result<CommandExecution, DurableRunnerError> {
        if self.state.is_none() {
            self.prepare(payload)?;
        } else if payload.get("provider").is_some() {
            let mut descriptor = ManagedProviderDescriptor::parse(payload["provider"].clone())?;
            descriptor.validate()?;
            let tool_set = authorized_tool_set(payload)?;
            let contract = completion_contract(payload)?;
            let state = self.state.as_ref().expect("managed state exists");
            // Only provider.budget.raise changes the durable session ceiling.
            // Run attachment may carry the original configured value.
            descriptor.set_budget(state.descriptor.budget());
            if state.descriptor.immutable_profile() != descriptor.immutable_profile() {
                return Err(DurableRunnerError::invalid(
                    "managed provider immutable profile changed across run attachment",
                ));
            }
            if state.active_turn_id.is_some()
                || !state.pending_tool_calls.is_empty()
                || !state.ambiguous_tool_deliveries.is_empty()
                || state
                    .pending_events
                    .iter()
                    .any(|event| event.event_type != "session.resumed")
                || !matches!(
                    state.lifecycle.as_str(),
                    "prepared" | "session_open" | "suspended"
                )
            {
                return Err(DurableRunnerError::invalid(
                    "managed run.attach requires an idle session with no pending work",
                ));
            }
            let next_run_id =
                if let Some(identity) = payload.pointer("/paperclipNextAuthority/identity") {
                    if identity.get("normalizedSessionId").and_then(Value::as_str)
                        != Some(self.config.normalized_session_id.as_str())
                    {
                        return Err(DurableRunnerError::invalid(
                            "managed run.attach changed the session identity",
                        ));
                    }
                    Some(
                        identity
                            .get("runId")
                            .and_then(Value::as_str)
                            .filter(|value| !value.is_empty())
                            .ok_or_else(|| {
                                DurableRunnerError::invalid("managed run.attach requires runId")
                            })?
                            .to_owned(),
                    )
                } else {
                    None
                };
            if let Some(provider) = self.provider.as_mut() {
                provider
                    .configure_tools(tool_set.operations.clone())
                    .map_err(|error| {
                        DurableRunnerError::invalid(format!(
                            "managed run.attach could not refresh tools: {error}"
                        ))
                    })?;
            }
            let state = self.state.as_mut().expect("managed state exists");
            let target_run_id = next_run_id.unwrap_or_else(|| self.config.run_id.clone());
            // Checkpoint validation must use the attachment's run identity.
            // The durable runner separately activates the external authority
            // after this command succeeds, then rotates the full config.
            if state.run_id != target_run_id {
                state.accounting_baseline = if state.accounting_latest_complete {
                    state.accounting_latest.clone()
                } else {
                    None
                };
                state.run_id = target_run_id.clone();
                self.config.run_id = target_run_id;
            }
            state.descriptor = descriptor;
            state.tool_set = tool_set;
            state.completion_contract = contract;
            state.last_agent_message = None;
            state.pending_events.clear();
            self.awaiting_new_run_attach = false;
            self.save_state()?;
        }
        let mut execution = self.open_session()?;
        let provider = self
            .state
            .as_ref()
            .expect("managed state exists")
            .descriptor
            .provider_label();
        execution.events.push((
            "run.attached".to_owned(),
            EventPriority::P0,
            json!({"provider": provider}),
        ));
        Ok(execution)
    }

    fn prepare(&mut self, payload: &Value) -> Result<CommandExecution, DurableRunnerError> {
        let descriptor = ManagedProviderDescriptor::parse(
            payload
                .get("provider")
                .cloned()
                .ok_or_else(|| DurableRunnerError::invalid("run.prepare requires provider"))?,
        )?;
        descriptor.validate()?;
        let tool_set = authorized_tool_set(payload)?;
        let completion_contract = completion_contract(payload)?;
        if let Some(state) = self.state.as_ref() {
            if state.descriptor != descriptor
                || state.tool_set != tool_set
                || state.completion_contract != completion_contract
            {
                return Err(DurableRunnerError::invalid(
                    "managed provider profile, tools, or completion contract changed across the durable run",
                ));
            }
            if state.lifecycle == "closed" {
                return Err(DurableRunnerError::invalid(
                    "managed provider session is already closed",
                ));
            }
        } else {
            self.state = Some(ManagedDurableState::new(
                self.config.run_id.clone(),
                self.config.normalized_session_id.clone(),
                descriptor,
                tool_set,
                completion_contract,
            ));
            self.save_state()?;
        }
        let state = self
            .state
            .as_ref()
            .expect("managed state exists after prepare");
        Ok(CommandExecution::result(json!({
            "status": "prepared",
            "provider": state.descriptor.provider_label(),
            "driver": state.descriptor.driver(),
        })))
    }

    fn open_session(&mut self) -> Result<CommandExecution, DurableRunnerError> {
        if self.provider.is_none() {
            let kind = self
                .state
                .as_ref()
                .ok_or_else(|| {
                    DurableRunnerError::invalid("managed provider has not been prepared")
                })?
                .descriptor
                .kind();
            let lifecycle = self
                .state
                .as_ref()
                .expect("managed state exists")
                .lifecycle
                .clone();
            if lifecycle == "prepared" {
                let state = self.state.as_mut().expect("managed state exists");
                state.lifecycle = "session_opening".to_owned();
                if kind == ManagedProviderKind::AwsAgentcore {
                    state.provider_session_id =
                        Some(format!("paperclip-{}-{}", Uuid::new_v4(), Uuid::new_v4()));
                }
                self.save_state()?;
            } else if !matches!(
                lifecycle.as_str(),
                "session_opening" | "session_open" | "suspended"
            ) {
                return Err(DurableRunnerError::invalid(
                    "managed provider session cannot be opened from its current lifecycle",
                ));
            }
            let recovering = self
                .state
                .as_ref()
                .and_then(|state| state.provider_session_id.as_ref())
                .is_some();
            match self.start_provider(recovering) {
                Ok(provider) => {
                    if let Some(state) = self.state.as_mut() {
                        state.claude_managed_skill_cleanup = None;
                    }
                    self.provider = Some(provider);
                }
                Err(start_error) => {
                    if let Some(skills) = start_error.claude_durable_skills {
                        let state = self.state.as_mut().expect("managed state exists");
                        state.claude_managed_skills = Some(skills);
                        state.claude_managed_skill_cleanup = None;
                        state.provider_session_id = start_error.recovery_session_id;
                        self.save_state()?;
                    } else if let Some(inventory) = start_error.claude_skill_cleanup {
                        let state = self.state.as_mut().expect("managed state exists");
                        state.claude_managed_skills = None;
                        state.claude_managed_skill_cleanup =
                            (!inventory.is_empty()).then_some(inventory);
                        self.save_state()?;
                    }
                    return Err(start_error.error);
                }
            }
        }
        let provider = self
            .provider
            .as_ref()
            .expect("managed provider exists after open");
        let session_id = provider.session_identity().to_owned();
        let runtime = provider.runtime_identity();
        let resumed = self
            .state
            .as_ref()
            .and_then(|state| state.provider_session_id.as_deref())
            .is_some_and(|expected| expected == session_id);
        let state = self
            .state
            .as_mut()
            .expect("managed state exists after open");
        state.provider_session_id = Some(session_id.clone());
        state.active_turn_id = None;
        state.lifecycle = "session_open".to_owned();
        let payload = session_event_payload(&state.descriptor, &runtime);
        let provider_label = state.descriptor.provider_label();
        let driver = state.descriptor.driver();
        let version = state.descriptor.version().to_owned();
        self.refresh_provider_checkpoint();
        self.save_state()?;
        Ok(CommandExecution {
            result: json!({
                "status": if resumed { "resumed" } else { "started" },
                "provider": provider_label,
                "driver": driver,
                "providerVersion": version,
                "providerSessionId": session_id,
            }),
            events: vec![(
                if resumed {
                    "session.resumed"
                } else {
                    "session.started"
                }
                .to_owned(),
                EventPriority::P0,
                payload,
            )],
        })
    }

    fn start_turn(&mut self, payload: &Value) -> Result<CommandExecution, DurableRunnerError> {
        let text = payload
            .get("text")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty() && value.len() <= MAX_INSTRUCTIONS_BYTES)
            .ok_or_else(|| {
                DurableRunnerError::invalid("turn.start payload.text is required and bounded")
            })?;
        if self.provider.is_none() {
            self.open_session()?;
        }
        let state = self
            .state
            .as_ref()
            .ok_or_else(|| DurableRunnerError::invalid("managed provider is not prepared"))?;
        if state.lifecycle != "session_open"
            || !state.pending_tool_calls.is_empty()
            || !state.ambiguous_tool_deliveries.is_empty()
        {
            return Err(DurableRunnerError::invalid(
                "managed provider cannot start a turn while prior work is unsettled",
            ));
        }
        let preflight = self
            .provider
            .as_mut()
            .expect("managed provider exists before turn preflight")
            .preflight_turn();
        // A conservative AgentCore reconciliation must become durable even
        // when the resulting ceiling gate rejects this turn. It emits no
        // event after the prior terminal and is idempotent across restart.
        self.refresh_provider_checkpoint();
        self.save_state()?;
        preflight.map_err(|error| {
            DurableRunnerError::invalid(format!("managed turn preflight failed: {error}"))
        })?;
        let state = self
            .state
            .as_mut()
            .expect("managed state exists after turn preflight");
        let turn_id = self.config.turn_id.clone();
        state.lifecycle = "turn_starting".to_owned();
        state.active_turn_id = Some(turn_id.clone());
        state.last_agent_message = None;
        self.save_state()?;
        let response = self
            .provider
            .as_mut()
            .expect("managed provider exists before turn start")
            .start_turn(text, "", &turn_id)
            .map_err(|error| {
                DurableRunnerError::invalid(format!(
                    "managed turn start is ambiguous and recovery must reconcile it: {error}"
                ))
            })?;
        let state = self
            .state
            .as_mut()
            .expect("managed state exists after start");
        state.lifecycle = "turn_active".to_owned();
        self.refresh_provider_checkpoint();
        self.save_state()?;
        Ok(CommandExecution::result(json!({
            "status": "started",
            "providerTurnId": turn_id,
            "providerResponse": sanitize_value(&response),
        })))
    }

    fn interrupt_turn(&mut self, reason: &str) -> Result<CommandExecution, DurableRunnerError> {
        self.restore_provider_if_needed()?;
        let turn_id = self
            .state
            .as_ref()
            .and_then(|state| state.active_turn_id.clone());
        let Some(turn_id) = turn_id else {
            return Ok(CommandExecution::result(json!({
                "status": "already_settled",
                "reason": reason,
            })));
        };
        self.provider
            .as_mut()
            .ok_or_else(|| {
                DurableRunnerError::invalid(
                    "managed active turn has no recoverable provider connection",
                )
            })?
            .interrupt_turn(&turn_id)
            .map_err(|error| {
                DurableRunnerError::invalid(format!("managed turn interrupt is ambiguous: {error}"))
            })?;
        self.refresh_provider_checkpoint();
        self.save_state()?;
        Ok(CommandExecution::result(json!({
            "status": "interrupt_requested",
            "reason": reason,
            "providerTurnId": turn_id,
        })))
    }

    fn deliver_tool_result(
        &mut self,
        payload: &Value,
    ) -> Result<CommandExecution, DurableRunnerError> {
        let result: ToolResult = serde_json::from_value(payload.clone()).map_err(|error| {
            DurableRunnerError::invalid(format!("semantic tool result is invalid: {error}"))
        })?;
        let state = self
            .state
            .as_ref()
            .ok_or_else(|| DurableRunnerError::invalid("managed provider is not prepared"))?;
        let pending = state
            .pending_tool_calls
            .get(&result.call_id)
            .ok_or_else(|| {
                DurableRunnerError::invalid(
                    "managed tool result does not match a pending tool call",
                )
            })?;
        if pending.operation_id != result.operation_id {
            return Err(DurableRunnerError::invalid(
                "managed tool result operation conflicts with the pending tool call",
            ));
        }
        if state
            .ambiguous_tool_deliveries
            .contains_key(&result.call_id)
        {
            return Err(DurableRunnerError::invalid(
                "managed tool-result delivery is ambiguous; refusing duplicate delivery",
            ));
        }
        self.state
            .as_mut()
            .expect("managed state exists")
            .ambiguous_tool_deliveries
            .insert(result.call_id.clone(), result.clone());
        self.save_state()?;
        self.provider
            .as_mut()
            .ok_or_else(|| DurableRunnerError::invalid("managed provider is unavailable"))?
            .deliver_tool_result(&result)
            .map_err(|error| {
                DurableRunnerError::invalid(format!(
                    "managed tool-result delivery is ambiguous: {error}"
                ))
            })?;
        let state = self.state.as_mut().expect("managed state exists");
        state.pending_tool_calls.remove(&result.call_id);
        state.ambiguous_tool_deliveries.remove(&result.call_id);
        self.refresh_provider_checkpoint();
        self.save_state()?;
        Ok(CommandExecution::result(json!({
            "status": "delivered",
            "callId": result.call_id,
        })))
    }

    fn change_budget(&mut self, payload: &Value) -> Result<CommandExecution, DurableRunnerError> {
        let value = payload
            .get("maximumCostUsd")
            .or_else(|| payload.get("maxSessionListCostUsd"))
            .or_else(|| payload.get("maxEstimatedSessionCostUsd"))
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite() && *value > 0.0)
            .ok_or_else(|| {
                DurableRunnerError::invalid("managed budget raise requires maximumCostUsd")
            })?;
        self.restore_provider_if_needed()?;
        let response = self
            .provider
            .as_mut()
            .ok_or_else(|| DurableRunnerError::invalid("managed provider is unavailable"))?
            .increase_budget(value)
            .map_err(|error| {
                DurableRunnerError::invalid(format!("managed budget raise failed: {error}"))
            })?;
        self.state
            .as_mut()
            .expect("managed state exists")
            .descriptor
            .set_budget(value);
        self.save_state()?;
        Ok(CommandExecution::result(sanitize_value(&response)))
    }

    fn snapshot(&self) -> Result<CommandExecution, DurableRunnerError> {
        let state = self
            .state
            .as_ref()
            .ok_or_else(|| DurableRunnerError::invalid("managed provider is not prepared"))?;
        Ok(CommandExecution::result(json!({
            "status": state.lifecycle,
            "provider": state.descriptor.provider_label(),
            "driver": state.descriptor.driver(),
            "driverSessionId": state.provider_session_id,
            "providerSessionId": state.provider_session_id,
            "sessionId": state.provider_session_id,
            "providerAccountSessionId": state.provider_session_id,
            "activeProviderTurnId": state.active_turn_id,
            "durableEventCursor": state.durable_event_cursor,
        })))
    }

    fn suspend(&mut self) -> Result<CommandExecution, DurableRunnerError> {
        if let Some(provider) = self.provider.as_mut() {
            provider.shutdown().map_err(|error| {
                DurableRunnerError::invalid(format!(
                    "failed to suspend managed provider connection: {error}"
                ))
            })?;
        }
        self.refresh_provider_checkpoint();
        self.provider = None;
        if let Some(state) = self.state.as_mut() {
            if state.active_turn_id.is_none() {
                state.lifecycle = "suspended".to_owned();
            }
            self.save_state()?;
        }
        Ok(CommandExecution::result(json!({"status": "completed"})))
    }

    fn close_session(&mut self, destroy: bool) -> Result<CommandExecution, DurableRunnerError> {
        if destroy {
            self.restore_provider_if_needed()?;
            self.provider
                .as_mut()
                .ok_or_else(|| DurableRunnerError::invalid("managed provider is unavailable"))?
                .destroy_session()
                .map_err(|error| {
                    DurableRunnerError::invalid(format!(
                        "managed remote session deletion failed: {error}"
                    ))
                })?;
        } else if let Some(provider) = self.provider.as_mut() {
            provider.shutdown().map_err(|error| {
                DurableRunnerError::invalid(format!("managed session close failed: {error}"))
            })?;
        }
        self.provider = None;
        let state = self
            .state
            .as_mut()
            .ok_or_else(|| DurableRunnerError::invalid("managed provider is not prepared"))?;
        if self.awaiting_new_run_attach {
            state.run_id = self.config.run_id.clone();
            self.awaiting_new_run_attach = false;
        }
        state.lifecycle = "closed".to_owned();
        state.active_turn_id = None;
        let session_id = state.provider_session_id.clone();
        let provider_label = state.descriptor.provider_label();
        self.save_state()?;
        Ok(CommandExecution {
            result: json!({
                "status": "closed",
                "destroyed": destroy,
                "providerSessionId": session_id,
            }),
            events: vec![(
                "session.closed".to_owned(),
                EventPriority::P0,
                json!({
                    "provider": provider_label,
                    "providerSessionId": session_id,
                    "remoteStateDestroyed": destroy,
                }),
            )],
        })
    }

    fn poll_provider(&mut self) -> Result<(), DurableRunnerError> {
        self.restore()?;
        if self
            .state
            .as_ref()
            .is_some_and(|state| !state.pending_events.is_empty())
            || self.provider.is_none()
        {
            return Ok(());
        }
        for _ in 0..MAX_EVENTS_PER_POLL {
            let Some(provider) = self.provider.as_mut() else {
                break;
            };
            let event = match provider.poll() {
                Ok(event) => event,
                Err(error) => {
                    self.fail_provider(format!("managed provider failed: {error}"))?;
                    break;
                }
            };
            let Some(event) = event else {
                break;
            };
            self.project_event(event)?;
            self.refresh_provider_checkpoint();
            self.save_state()?;
        }
        Ok(())
    }

    fn project_event(&mut self, event: ProviderEvent) -> Result<(), DurableRunnerError> {
        let state = self
            .state
            .as_mut()
            .expect("managed state exists while projecting provider events");
        match event {
            ProviderEvent::ToolCall {
                call_id,
                operation_id,
                input,
            } => {
                if let Some(existing) = state.pending_tool_calls.get(&call_id) {
                    let pending = PendingToolCall {
                        call_id: call_id.clone(),
                        operation_id: operation_id.clone(),
                        input: input.clone(),
                    };
                    if existing != &pending {
                        return Err(DurableRunnerError::invalid(
                            "managed provider reused a tool-call ID with conflicting content",
                        ));
                    }
                    return Ok(());
                }
                if state.ambiguous_tool_deliveries.contains_key(&call_id)
                    || state
                        .rejected_tool_call_ids
                        .iter()
                        .any(|seen| seen == &call_id)
                {
                    return Ok(());
                }
                let safe_input = match validate_semantic_tool_input(&operation_id, &input) {
                    Ok(safe_input) => safe_input,
                    Err(error) => {
                        if state.ambiguous_tool_deliveries.len() >= MAX_PENDING_CALLS {
                            return Err(DurableRunnerError::invalid(
                                "managed provider pending tool-delivery limit reached",
                            ));
                        }
                        let reason = error.to_string();
                        let rejection = ToolResult {
                            call_id: call_id.clone(),
                            operation_id: operation_id.clone(),
                            result: json!({
                                "error": {
                                    "code": "invalid_tool_call",
                                    "message": reason,
                                    "retryable": false,
                                }
                            }),
                            is_error: true,
                        };
                        state.push(NormalizedProviderEvent {
                            event_type: "harness.diagnostic".to_owned(),
                            priority: EventPriority::P0,
                            payload: json!({
                                "provider": state.descriptor.provider_label(),
                                "code": "semantic_tool_denied",
                                "operationId": operation_id,
                                "callId": call_id,
                                "message": reason,
                                "paperclipExecuted": false,
                            }),
                        })?;
                        if state.rejected_tool_call_ids.len() >= MAX_REJECTED_TOOL_CALL_IDS {
                            state.rejected_tool_call_ids.pop_front();
                        }
                        state.rejected_tool_call_ids.push_back(call_id.clone());
                        state
                            .ambiguous_tool_deliveries
                            .insert(call_id.clone(), rejection.clone());
                        self.save_state()?;
                        match self
                            .provider
                            .as_mut()
                            .ok_or_else(|| {
                                DurableRunnerError::invalid("managed provider is unavailable")
                            })?
                            .deliver_tool_result(&rejection)
                        {
                            Ok(()) => {
                                let state = self
                                    .state
                                    .as_mut()
                                    .expect("managed state exists after delivering tool rejection");
                                state.ambiguous_tool_deliveries.remove(&call_id);
                                self.refresh_provider_checkpoint();
                                self.save_state()?;
                            }
                            Err(delivery_error) => {
                                // Persist ambiguous_tool_deliveries and fail closed instead of
                                // blindly retrying remote providers whose state may already hold it.
                                self.fail_provider(format!(
                                    "managed tool-rejection delivery is ambiguous: {delivery_error}"
                                ))?;
                            }
                        }
                        return Ok(());
                    }
                };
                if state.pending_tool_calls.len() >= MAX_PENDING_CALLS {
                    return Err(DurableRunnerError::invalid(
                        "managed provider pending tool-call limit reached",
                    ));
                }
                state.pending_tool_calls.insert(
                    call_id.clone(),
                    PendingToolCall {
                        call_id: call_id.clone(),
                        operation_id: operation_id.clone(),
                        input,
                    },
                );
                state.push(semantic_input_event(
                    &self.config,
                    &call_id,
                    &operation_id,
                    &safe_input,
                ))?;
            }
            ProviderEvent::Notification { method, params } => {
                if method == "item/completed" {
                    let item = params.get("item").unwrap_or(&params);
                    if item.get("type").and_then(Value::as_str) == Some("agentMessage") {
                        state.last_agent_message = item
                            .get("text")
                            .and_then(Value::as_str)
                            .filter(|value| !value.is_empty())
                            .map(|value| value.chars().take(1_000_000).collect());
                    }
                }
                if method == "thread/tokenUsage/updated" {
                    let current =
                        complete_managed_usage(&state.descriptor, &params).filter(|current| {
                            state.accounting_latest.as_ref().is_none_or(|previous| {
                                managed_usage_delta(previous, current).is_some()
                            })
                        });
                    let delta = current.as_ref().and_then(|current| {
                        state
                            .accounting_baseline
                            .as_ref()
                            .and_then(|baseline| managed_usage_delta(baseline, current))
                    });
                    let mut usage_event = managed_usage_event(&state.descriptor, &params);
                    usage_event.payload["runDeltaAvailable"] = json!(delta.is_some());
                    usage_event.payload["runDelta"] = delta.unwrap_or(Value::Null);
                    state.accounting_latest_complete = current.is_some();
                    if current.is_some() {
                        state.accounting_latest = current;
                    }
                    state.push(usage_event)?;
                    state.model_request_count =
                        usage_request_count(&params).unwrap_or(state.model_request_count);
                    return Ok(());
                }
                if method == "provider/budgetReached" {
                    state.push(NormalizedProviderEvent {
                        event_type: "provider.notice.recorded".to_owned(),
                        priority: EventPriority::P0,
                        payload: json!({
                            "schema": "paperclip.provider.notice.v1",
                            "noticeId": format!("{}-budget-limit", state.descriptor.provider_label()),
                            "severity": "error",
                            "category": "provider_limit",
                            "scope": "turn",
                            "recoverable": true,
                            "userActionable": true,
                            "summary": format!("{} reached its configured provider limit.", state.descriptor.display_name()),
                            "details": sanitize_value(&params),
                        }),
                    })?;
                    let prior_turn = state.active_turn_id.take();
                    state.lifecycle = "session_open".to_owned();
                    let provider_terminal = NormalizedProviderEvent {
                        event_type: "turn.failed".to_owned(),
                        priority: EventPriority::P0,
                        payload: json!({
                            "provider": state.descriptor.provider_label(),
                            "providerTurnId": prior_turn,
                            "status": "failed",
                            "stopReason": params.get("stopReason"),
                            "code": "provider_limit_reached",
                        }),
                    };
                    for event in with_terminal_outcome(
                        vec![provider_terminal],
                        terminal_events(state, "turn.failed"),
                    ) {
                        state.push(event)?;
                    }
                    return Ok(());
                }
                if method == "provider/reconnecting" {
                    state.push(NormalizedProviderEvent {
                        event_type: "provider.notice.recorded".to_owned(),
                        priority: EventPriority::P1,
                        payload: json!({
                            "schema": "paperclip.provider.notice.v1",
                            "noticeId": format!("{}-reconnecting", state.descriptor.provider_label()),
                            "severity": "warning",
                            "category": "reconnecting",
                            "scope": "session",
                            "recoverable": true,
                            "userActionable": false,
                            "summary": format!("{} is reconnecting.", state.descriptor.display_name()),
                        }),
                    })?;
                    return Ok(());
                }
                let mut normalized = normalize_codex_notification(&method, &params);
                let terminal = normalized.iter().find_map(|event| {
                    matches!(
                        event.event_type.as_str(),
                        "turn.completed" | "turn.failed" | "turn.cancelled" | "turn.interrupted"
                    )
                    .then(|| event.event_type.clone())
                });
                for event in &mut normalized {
                    if let Some(object) = event.payload.as_object_mut() {
                        object.insert(
                            "provider".to_owned(),
                            Value::String(state.descriptor.provider_label().to_owned()),
                        );
                    }
                }
                if let Some(event_type) = terminal {
                    state.active_turn_id = None;
                    state.lifecycle = "session_open".to_owned();
                    normalized =
                        with_terminal_outcome(normalized, terminal_events(state, &event_type));
                }
                for event in normalized {
                    state.push(event)?;
                }
            }
            ProviderEvent::SemanticResult { result, .. } => {
                state.push(NormalizedProviderEvent {
                    event_type: "run.result.proposed".to_owned(),
                    priority: EventPriority::P0,
                    payload: sanitize_value(&result),
                })?;
            }
            ProviderEvent::RuntimeRequest {
                request_id,
                request_kind,
                title,
                details,
            } => {
                state.push(NormalizedProviderEvent {
                    event_type: "runtime_request.created".to_owned(),
                    priority: EventPriority::P0,
                    payload: json!({
                        "request": {
                            "schema": "paperclip.runtime_request.v2",
                            "requestKind": request_kind,
                            "requestId": request_id,
                            "turnId": self.config.turn_id,
                            "itemId": self.config.item_id,
                            "type": "input",
                            "status": "pending",
                            "prompt": title,
                            "input": sanitize_value(&details),
                            "origin": {
                                "adapter": state.descriptor.driver(),
                                "provider": state.descriptor.provider_label(),
                                "method": "remote_runtime_request",
                            },
                        },
                    }),
                })?;
            }
            ProviderEvent::Exited => {
                self.fail_provider("managed provider exited unexpectedly".to_owned())?;
            }
        }
        Ok(())
    }

    fn fail_provider(&mut self, message: String) -> Result<(), DurableRunnerError> {
        self.provider = None;
        let state = self
            .state
            .as_mut()
            .expect("managed state exists while failing provider");
        let active = state.active_turn_id.take();
        state.lifecycle = "failed".to_owned();
        let mut failures = vec![NormalizedProviderEvent {
            event_type: "session.failed".to_owned(),
            priority: EventPriority::P0,
            payload: json!({
                "provider": state.descriptor.provider_label(),
                "code": "managed_provider_failed",
                "message": message,
            }),
        }];
        let mut outcome = Vec::new();
        if active.is_some() {
            failures.push(NormalizedProviderEvent {
                event_type: "turn.failed".to_owned(),
                priority: EventPriority::P0,
                payload: json!({
                    "provider": state.descriptor.provider_label(),
                    "providerTurnId": active,
                    "status": "failed",
                    "code": "managed_provider_failed",
                }),
            });
            outcome = terminal_events(state, "turn.failed");
        }
        for event in with_terminal_outcome(failures, outcome) {
            state.push(event)?;
        }
        self.save_state()
    }
}

impl CommandExecutor for ManagedProviderCommandExecutor {
    fn execute(&mut self, command: &Command) -> Result<CommandExecution, DurableRunnerError> {
        self.restore()?;
        if self.awaiting_new_run_attach
            && !matches!(
                command.command_type.as_str(),
                "run.attach" | "session.close" | "session.destroy"
            )
        {
            return Err(DurableRunnerError::invalid(
                "managed durable session requires run.attach before commands from a new run",
            ));
        }
        match command.command_type.as_str() {
            "run.prepare" => self.prepare(&command.payload),
            "run.attach" => self.attach(&command.payload),
            "session.open" => self.open_session(),
            "turn.start" => self.start_turn(&command.payload),
            "turn.steer" => Ok(CommandExecution::result(json!({
                "status": "rejected",
                "code": "provider_command_unavailable",
                "message": "managed providers do not support active-turn steering",
            }))),
            "turn.interrupt" | "turn.stop" | "run.cancel" => {
                self.interrupt_turn(&command.command_type)
            }
            "semantic_tool.result" => self.deliver_tool_result(&command.payload),
            "provider.budget.raise" => self.change_budget(&command.payload),
            "session.snapshot" => self.snapshot(),
            "session.close" => self.close_session(false),
            "session.destroy" => self.close_session(true),
            "runner.suspend" | "runner.shutdown" => self.suspend(),
            "runner.drain" => Ok(CommandExecution::result(json!({"status": "completed"}))),
            _ => Ok(CommandExecution::result(json!({
                "status": "rejected",
                "code": "provider_command_unavailable",
                "message": "the managed provider does not implement this command",
            }))),
        }
    }

    fn rotate_authority(&mut self, config: &DurableRunnerConfig) {
        self.config = config.clone();
    }

    fn poll_events(&mut self) -> Result<Vec<PolledEvent>, DurableRunnerError> {
        self.poll_provider()?;
        Ok(self
            .state
            .as_ref()
            .into_iter()
            .flat_map(|state| state.pending_events.iter().take(MAX_EVENTS_PER_POLL))
            .cloned()
            .collect())
    }

    fn acknowledge_events(&mut self, count: usize) -> Result<(), DurableRunnerError> {
        if count == 0 {
            return Ok(());
        }
        let state = self
            .state
            .as_mut()
            .ok_or_else(|| DurableRunnerError::invalid("managed provider state is unavailable"))?;
        if count > state.pending_events.len() {
            return Err(DurableRunnerError::invalid(
                "managed event acknowledgement exceeded the pending prefix",
            ));
        }
        state.pending_events.drain(..count);
        self.save_state()
    }

    fn shutdown(&mut self) -> Result<(), DurableRunnerError> {
        // A replacement runner has no live provider object until durable state
        // is restored. Require that restoration before accepting terminal
        // cleanup so a persisted remote session cannot be abandoned silently.
        self.restore()?;
        if let Some(provider) = self.provider.as_mut() {
            provider.shutdown().map_err(|error| {
                DurableRunnerError::invalid(format!(
                    "failed to stop managed provider connection: {error}"
                ))
            })?;
        }
        self.provider = None;
        Ok(())
    }
}

fn completion_contract(
    payload: &Value,
) -> Result<Option<CompletionContractBinding>, DurableRunnerError> {
    let Some(value) = payload.get("completionContract") else {
        return Ok(None);
    };
    let binding: CompletionContractBinding =
        serde_json::from_value(value.clone()).map_err(|error| {
            DurableRunnerError::invalid(format!(
                "run.prepare completionContract is invalid: {error}"
            ))
        })?;
    if binding.revision.is_empty()
        || binding.revision.len() > 120
        || binding.criterion_ids.is_empty()
        || binding.criterion_ids.len() > 256
        || binding.criterion_ids.iter().any(|criterion| {
            criterion.is_empty() || criterion.len() > 240 || criterion.chars().any(char::is_control)
        })
    {
        return Err(DurableRunnerError::invalid(
            "run.prepare completionContract is malformed or oversized",
        ));
    }
    Ok(Some(binding))
}

fn authorized_tool_set(payload: &Value) -> Result<AuthorizedToolSet, DurableRunnerError> {
    if let Some(value) = payload.get("authorizedTools") {
        let tool_set: AuthorizedToolSet =
            serde_json::from_value(value.clone()).map_err(|error| {
                DurableRunnerError::invalid(format!(
                    "run.prepare authorizedTools is invalid: {error}"
                ))
            })?;
        if tool_set.schema != TOOL_SET_SCHEMA
            || tool_set.schema_version != 1
            || tool_set.operations.len() > MAX_PENDING_CALLS
            || authorized_tool_catalog_digest(&tool_set.operations)
                .map_err(|error| DurableRunnerError::invalid(error.to_string()))?
                != tool_set.catalog_digest
        {
            return Err(DurableRunnerError::invalid(
                "run.prepare authorizedTools failed its closed catalog contract",
            ));
        }
        return Ok(tool_set);
    }
    let operations = Vec::new();
    let catalog_digest = authorized_tool_catalog_digest(&operations)
        .map_err(|error| DurableRunnerError::invalid(error.to_string()))?;
    Ok(AuthorizedToolSet {
        schema: TOOL_SET_SCHEMA.to_owned(),
        schema_version: 1,
        catalog_digest,
        operations,
    })
}

fn semantic_input_event(
    config: &DurableRunnerConfig,
    call_id: &str,
    operation_id: &str,
    safe_input: &Value,
) -> NormalizedProviderEvent {
    NormalizedProviderEvent {
        event_type: "semantic_tool.input".to_owned(),
        priority: EventPriority::P0,
        payload: json!({
            "semantic_tool": {
                "schema": "paperclip.prp.semantic_tool.v1",
                "schemaVersion": 1,
                "phase": "input",
                "operationId": operation_id,
                "callId": call_id,
                "correlation": {
                    "runId": config.run_id,
                    "normalizedSessionId": config.normalized_session_id,
                    "turnId": config.turn_id,
                    "itemId": config.item_id,
                },
                "idempotencyKey": Value::Null,
                "content": {
                    "digest": semantic_value_digest(safe_input),
                    "redactionDisposition": "digest_only",
                    "references": [],
                },
                "input": safe_input,
            },
        }),
    }
}

fn terminal_events(state: &ManagedDurableState, event_type: &str) -> Vec<NormalizedProviderEvent> {
    let Some(contract) = state.completion_contract.as_ref() else {
        return Vec::new();
    };
    let succeeded = event_type == "turn.completed";
    let cancelled = matches!(event_type, "turn.cancelled" | "turn.interrupted");
    let disposition = if succeeded { "done" } else { "needs_review" };
    let provider = state.descriptor.provider_label();
    let display_name = state.descriptor.display_name();
    let summary = state.last_agent_message.clone().unwrap_or_else(|| {
        if succeeded {
            format!("{display_name} completed the requested work.")
        } else if cancelled {
            format!("The {display_name} run stopped before it completed.")
        } else {
            format!("The {display_name} run failed before it completed.")
        }
    });
    let evidence_ref = format!("provider:{provider}:agent-message");
    let criteria = contract
        .criterion_ids
        .iter()
        .map(|criterion_id| {
            json!({
                "criterionId": criterion_id,
                "status": if succeeded { "satisfied" } else { "unknown" },
                "evidenceRefs": if succeeded { vec![evidence_ref.as_str()] } else { Vec::<&str>::new() },
            })
        })
        .collect::<Vec<_>>();
    let result = json!({
        "schema": "paperclip.run_result.v1",
        "reportedWorkDisposition": disposition,
        "summary": summary,
        "completionClaim": {
            "contractRevision": contract.revision,
            "objectiveSatisfied": succeeded,
            "criteria": criteria,
            "remainingWork": if succeeded { Vec::<Value>::new() } else { vec![json!({
                "description": format!("Review the stopped {display_name} run and continue the task."),
                "blocksCompletion": true,
            })] },
        },
        "evidence": if succeeded { vec![json!({ "ref": evidence_ref })] } else { Vec::<Value>::new() },
        "verification": [],
        "attentionRequests": if succeeded { Vec::<Value>::new() } else { vec![json!({
            "kind": "review",
            "summary": format!("Review the stopped {display_name} run before continuing."),
            "ownerClass": "human",
        })] },
        "artifacts": [],
        "runnerFallback": true,
    });
    let turn_terminal_state = if succeeded {
        "completed"
    } else if event_type == "turn.interrupted" {
        "interrupted"
    } else if cancelled {
        "cancelled"
    } else {
        "failed"
    };
    vec![
        NormalizedProviderEvent {
            event_type: "run.result.proposed".to_owned(),
            priority: EventPriority::P0,
            payload: result,
        },
        NormalizedProviderEvent {
            event_type: "run.terminal".to_owned(),
            priority: EventPriority::P0,
            payload: json!({
                "schema": "paperclip.prp.terminal.v1",
                "provider": provider,
                "turnTerminalState": turn_terminal_state,
                "runTerminalState": if succeeded { "succeeded" } else if cancelled { "cancelled" } else { "failed" },
                "reportedWorkDisposition": disposition,
            }),
        },
    ]
}

fn usage_request_count(params: &Value) -> Option<u64> {
    params
        .pointer("/usage/requestCount")
        .or_else(|| params.get("requestCount"))
        .and_then(Value::as_u64)
}

fn zero_managed_usage() -> Value {
    json!({"inputTokens": 0, "outputTokens": 0, "cacheReadTokens": 0,
        "cacheWriteTokens": 0, "activeSeconds": 0.0, "requests": 0, "providerCostUsd": 0.0})
}

fn complete_managed_usage(descriptor: &ManagedProviderDescriptor, params: &Value) -> Option<Value> {
    let usage = params.get("usage").unwrap_or(params);
    if matches!(
        descriptor.kind(),
        ManagedProviderKind::AzureFoundry | ManagedProviderKind::AwsAgentcoreRuntime
    ) {
        for report in [params, usage] {
            if report
                .get("tokenCountsLowerBound")
                .is_some_and(|value| value.as_bool() != Some(false))
            {
                return None;
            }
        }
    }
    if descriptor.kind() == ManagedProviderKind::AwsAgentcore {
        // An interrupted invocation may return old numeric totals while its
        // metadata is pending, or a ceiling estimate with lower-bound tokens.
        // Neither is a complete receipt, even when every counter is present.
        for report in [params, usage] {
            if report
                .get(AGENTCORE_USAGE_RECONCILIATION_FIELD)
                .is_some_and(|state| {
                    state.as_str() != Some(AGENTCORE_USAGE_RECONCILIATION_OBSERVED)
                })
                || report
                    .get("tokenCountsLowerBound")
                    .is_some_and(|value| value.as_bool() != Some(false))
                || report.get(AGENTCORE_PENDING_INVOCATION_FIELD).is_some()
                || report.get(AGENTCORE_PENDING_CEILING_FIELD).is_some()
            {
                return None;
            }
        }
    }
    let count = |camel: &str, snake: &str| usage.get(camel).or_else(|| usage.get(snake));
    for (camel, snake) in [
        ("inputTokens", "input_tokens"),
        ("outputTokens", "output_tokens"),
        ("cacheReadInputTokens", "cache_read_input_tokens"),
    ] {
        if count(camel, snake)?.as_u64()? > 9_007_199_254_740_991 {
            return None;
        }
    }
    if let Some(cache) = usage.get("cache_creation") {
        cache.as_object()?;
        for key in ["ephemeral_1h_input_tokens", "ephemeral_5m_input_tokens"] {
            if let Some(value) = cache.get(key) {
                if value.as_u64()? > 9_007_199_254_740_991 {
                    return None;
                }
            }
        }
    } else if let Some(value) = count("cacheWriteInputTokens", "cache_write_input_tokens") {
        if value.as_u64()? > 9_007_199_254_740_991 {
            return None;
        }
    } else if descriptor.kind() == ManagedProviderKind::AwsAgentcore {
        return None;
    }
    if let Some(value) = count("activeSeconds", "active_seconds") {
        let value = value.as_f64()?;
        if !value.is_finite() || value < 0.0 {
            return None;
        }
    }
    let price = if matches!(
        descriptor.kind(),
        ManagedProviderKind::AwsAgentcore
            | ManagedProviderKind::AwsAgentcoreRuntime
            | ManagedProviderKind::AzureFoundry
    ) {
        usage.get("estimatedCostUsd")?.as_f64()?
    } else {
        let cost = usage.get("list_cost").or_else(|| usage.get("listCost"))?;
        if cost.get("currency")?.as_str()? != "USD" {
            return None;
        }
        cost.get("amount")?.as_str()?.parse::<f64>().ok()? / 100.0
    };
    if !price.is_finite() || price < 0.0 {
        return None;
    }
    let mut measurement = managed_usage_event(descriptor, params).payload["cumulative"].clone();
    measurement["providerCostUsd"] = json!(price);
    // Also reject integer overflow or values that cannot survive JSON/JS intact.
    managed_usage_delta(&zero_managed_usage(), &measurement)?;
    Some(measurement)
}

fn managed_usage_delta(baseline: &Value, current: &Value) -> Option<Value> {
    let mut delta = serde_json::Map::new();
    for key in [
        "inputTokens",
        "outputTokens",
        "cacheReadTokens",
        "cacheWriteTokens",
        "requests",
    ] {
        let prior = baseline.get(key)?.as_u64()?;
        let next = current.get(key)?.as_u64()?;
        if next > 9_007_199_254_740_991 || prior > 9_007_199_254_740_991 {
            return None;
        }
        delta.insert(key.to_owned(), json!(next.checked_sub(prior)?));
    }
    for key in ["activeSeconds", "providerCostUsd"] {
        let prior = baseline.get(key)?.as_f64()?;
        let next = current.get(key)?.as_f64()?;
        if !prior.is_finite() || !next.is_finite() || prior < 0.0 || next < prior {
            return None;
        }
        delta.insert(key.to_owned(), json!(next - prior));
    }
    Some(Value::Object(delta))
}

fn managed_usage_event(
    descriptor: &ManagedProviderDescriptor,
    params: &Value,
) -> NormalizedProviderEvent {
    let usage = params.get("usage").unwrap_or(params);
    let nonnegative_integer =
        |value: Option<&Value>| value.and_then(Value::as_i64).unwrap_or(0).max(0);
    let integer = |camel: &str, snake: &str| {
        nonnegative_integer(usage.get(camel).or_else(|| usage.get(snake)))
    };
    let cache_write_tokens = usage
        .get("cache_creation")
        .and_then(Value::as_object)
        .map(|cache_creation| {
            nonnegative_integer(cache_creation.get("ephemeral_1h_input_tokens")).saturating_add(
                nonnegative_integer(cache_creation.get("ephemeral_5m_input_tokens")),
            )
        })
        .unwrap_or_else(|| integer("cacheWriteInputTokens", "cache_write_input_tokens"));
    let provider_cost_usd = usage
        .get("estimatedCostUsd")
        .and_then(Value::as_f64)
        .or_else(|| {
            usage
                .pointer("/list_cost/amount")
                .or_else(|| usage.pointer("/listCost/amount"))
                .and_then(|value| value.as_str().and_then(|value| value.parse::<f64>().ok()))
                .map(|cents| cents / 100.0)
        })
        .unwrap_or(0.0)
        .max(0.0);
    let measurement = json!({
        "inputTokens": integer("inputTokens", "input_tokens"),
        "outputTokens": integer("outputTokens", "output_tokens"),
        "cacheReadTokens": integer("cacheReadInputTokens", "cache_read_input_tokens"),
        "cacheWriteTokens": cache_write_tokens,
        "activeSeconds": usage.get("activeSeconds").or_else(|| usage.get("active_seconds")).and_then(Value::as_f64).unwrap_or(0.0).max(0.0),
        "requests": usage_request_count(params).unwrap_or(0),
        "providerCostUsd": provider_cost_usd,
    });
    NormalizedProviderEvent {
        event_type: "usage.reported".to_owned(),
        priority: EventPriority::P0,
        payload: json!({
            "provider": descriptor.provider_label(),
            "model": descriptor.model(),
            "providerSessionId": Value::Null,
            "providerRequestId": descriptor.kind().eq(&ManagedProviderKind::AwsAgentcore).then(|| params.get("invocationId")).flatten(),
            "cumulative": measurement,
            "runDeltaAvailable": false,
            "runDelta": Value::Null,
            "costSource": if matches!(descriptor.kind(), ManagedProviderKind::AwsAgentcore | ManagedProviderKind::AwsAgentcoreRuntime | ManagedProviderKind::AzureFoundry) { "paperclip_estimate" } else { "provider_reported" },
        }),
    }
}

fn session_event_payload(
    descriptor: &ManagedProviderDescriptor,
    runtime: &ProviderRuntimeIdentity,
) -> Value {
    let session_id = match runtime {
        ProviderRuntimeIdentity::RemoteService {
            provider_session_id,
            ..
        } => provider_session_id,
    };
    json!({
        "provider": descriptor.provider_label(),
        "driver": descriptor.driver(),
        "providerDescriptor": {
            "provider": descriptor.provider_label(),
            "driver": descriptor.driver(),
            "providerVersion": descriptor.version(),
            "model": descriptor.model(),
            "executionKind": "remote_service",
            "providerSessionId": session_id,
        },
        "runtimeIdentity": runtime,
        "threadId": session_id,
        "providerSessionId": session_id,
        "sessionId": session_id,
        "providerAccountSessionId": session_id,
        "processId": Value::Null,
    })
}

fn secure_directory(path: &Path, label: &str) -> Result<(), DurableRunnerError> {
    let mut builder = DirBuilder::new();
    #[cfg(unix)]
    builder.mode(0o700);
    match builder.create(path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => {
            return Err(DurableRunnerError::invalid(format!(
                "failed to create {label} directory: {error}"
            )))
        }
    }
    verify_private_directory(path).map_err(|error| {
        DurableRunnerError::invalid(format!("{label} directory is not private: {error}"))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    struct FakeProvider {
        session_id: String,
        usage: Value,
        max_estimated_cost_usd: f64,
    }

    impl Provider for FakeProvider {
        fn kind(&self) -> crate::managed_provider::ProviderKind {
            crate::managed_provider::ProviderKind::AwsAgentcore
        }

        fn runtime_identity(&self) -> ProviderRuntimeIdentity {
            ProviderRuntimeIdentity::RemoteService {
                service: "aws_bedrock_agentcore_harness".to_owned(),
                provider_session_id: self.session_id.clone(),
                process_id: None,
            }
        }

        fn session_identity(&self) -> &str {
            &self.session_id
        }

        fn provider_session_id(&self) -> Option<&str> {
            Some(&self.session_id)
        }

        fn model_request_count(&self) -> Option<u64> {
            self.usage.get("requestCount").and_then(Value::as_u64)
        }

        fn usage_snapshot(&self) -> Option<Value> {
            Some(self.usage.clone())
        }

        fn increase_budget(
            &mut self,
            maximum_cost_usd: f64,
        ) -> Result<Value, crate::local_runner::LocalRunnerError> {
            if maximum_cost_usd <= self.max_estimated_cost_usd {
                return Err(crate::local_runner::LocalRunnerError::invalid(
                    "fake AgentCore budget must increase",
                ));
            }
            self.max_estimated_cost_usd = maximum_cost_usd;
            Ok(json!({ "maxEstimatedSessionCostUsd": maximum_cost_usd }))
        }

        fn preflight_turn(&mut self) -> Result<(), crate::local_runner::LocalRunnerError> {
            if self
                .usage
                .get(AGENTCORE_USAGE_RECONCILIATION_FIELD)
                .and_then(Value::as_str)
                == Some(AGENTCORE_USAGE_RECONCILIATION_PENDING)
            {
                let floor = self
                    .usage
                    .get(AGENTCORE_PENDING_CEILING_FIELD)
                    .and_then(Value::as_f64)
                    .unwrap_or(self.max_estimated_cost_usd)
                    .max(
                        self.usage
                            .get("estimatedCostUsd")
                            .and_then(Value::as_f64)
                            .unwrap_or(0.0),
                    );
                let requests = self
                    .usage
                    .get("requestCount")
                    .and_then(Value::as_u64)
                    .unwrap_or(0)
                    .saturating_add(1);
                self.usage["requestCount"] = json!(requests);
                self.usage["estimatedCostUsd"] = json!(floor);
                self.usage[AGENTCORE_CONSERVATIVE_COST_FLOOR_FIELD] = json!(floor);
                self.usage[AGENTCORE_USAGE_RECONCILIATION_FIELD] =
                    json!(AGENTCORE_USAGE_RECONCILIATION_CONSERVATIVE);
                if let Some(usage) = self.usage.as_object_mut() {
                    usage.remove(AGENTCORE_PENDING_INVOCATION_FIELD);
                    usage.remove(AGENTCORE_PENDING_CEILING_FIELD);
                }
            }
            if self
                .usage
                .get("estimatedCostUsd")
                .and_then(Value::as_f64)
                .unwrap_or(0.0)
                >= self.max_estimated_cost_usd
            {
                return Err(crate::local_runner::LocalRunnerError::invalid(
                    "AgentCore estimated session spend ceiling reached; raise it explicitly before continuing",
                ));
            }
            Ok(())
        }

        fn start_turn(
            &mut self,
            _message: &str,
            _cwd: &str,
            _turn_id: &str,
        ) -> Result<Value, crate::local_runner::LocalRunnerError> {
            Ok(json!({"started": true}))
        }

        fn interrupt_turn(
            &mut self,
            _turn_id: &str,
        ) -> Result<Value, crate::local_runner::LocalRunnerError> {
            Ok(json!({"interrupted": true}))
        }

        fn read(&mut self) -> Result<Value, crate::local_runner::LocalRunnerError> {
            Ok(json!({}))
        }

        fn poll(&mut self) -> Result<Option<ProviderEvent>, crate::local_runner::LocalRunnerError> {
            Ok(None)
        }

        fn deliver_tool_result(
            &mut self,
            _result: &ToolResult,
        ) -> Result<(), crate::local_runner::LocalRunnerError> {
            Ok(())
        }

        fn shutdown(&mut self) -> Result<(), crate::local_runner::LocalRunnerError> {
            Ok(())
        }
    }

    struct FakeFactory {
        observed_resume_usage: Arc<Mutex<Vec<Option<Value>>>>,
        usage: Value,
    }

    impl ManagedProviderFactory for FakeFactory {
        fn start(
            &self,
            descriptor: &ManagedProviderDescriptor,
            _tools: Vec<AuthorizedTool>,
            _ownership_scope: &str,
            resume_session_id: Option<&str>,
            _resume_event_cursor: Option<&str>,
            _resume_model_request_count: u64,
            resume_usage: Option<&Value>,
            _resume_claude_managed_skills: Option<&[ClaudeManagedSkillRef]>,
            _pending_claude_skill_cleanup: Option<&[ClaudeManagedSkillRef]>,
        ) -> Result<Box<dyn Provider>, ManagedProviderStartError> {
            self.observed_resume_usage
                .lock()
                .unwrap()
                .push(resume_usage.cloned());
            Ok(Box::new(FakeProvider {
                session_id: resume_session_id
                    .unwrap_or("managed-test-session")
                    .to_owned(),
                usage: resume_usage.cloned().unwrap_or_else(|| self.usage.clone()),
                max_estimated_cost_usd: match descriptor {
                    ManagedProviderDescriptor::AwsAgentcore(config) => {
                        config.max_estimated_session_cost_usd
                    }
                    ManagedProviderDescriptor::AwsAgentcoreRuntime(config) => {
                        config.max_estimated_session_cost_usd
                    }
                    ManagedProviderDescriptor::AzureFoundry(config) => {
                        config.max_estimated_session_cost_usd
                    }
                    ManagedProviderDescriptor::ClaudeManaged(_) => 1.0,
                },
            }))
        }
    }

    struct FakeClaudeProvider {
        session_id: String,
        tools: Vec<AuthorizedTool>,
        skills: Vec<ClaudeManagedSkillRef>,
        destroy_failures: Arc<AtomicUsize>,
    }

    impl Provider for FakeClaudeProvider {
        fn kind(&self) -> crate::managed_provider::ProviderKind {
            crate::managed_provider::ProviderKind::ClaudeManaged
        }

        fn runtime_identity(&self) -> ProviderRuntimeIdentity {
            ProviderRuntimeIdentity::RemoteService {
                service: "anthropic_managed_agents".to_owned(),
                provider_session_id: self.session_id.clone(),
                process_id: None,
            }
        }

        fn session_identity(&self) -> &str {
            &self.session_id
        }

        fn provider_session_id(&self) -> Option<&str> {
            Some(&self.session_id)
        }

        fn claude_managed_skills(&self) -> Option<&[ClaudeManagedSkillRef]> {
            Some(&self.skills)
        }

        fn destroy_session(&mut self) -> Result<(), crate::local_runner::LocalRunnerError> {
            if self
                .destroy_failures
                .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |remaining| {
                    remaining.checked_sub(1)
                })
                .is_ok()
            {
                return Err(crate::local_runner::LocalRunnerError::invalid(
                    "injected owned-resource deletion failure",
                ));
            }
            Ok(())
        }

        fn start_turn(
            &mut self,
            _message: &str,
            _cwd: &str,
            _turn_id: &str,
        ) -> Result<Value, crate::local_runner::LocalRunnerError> {
            Ok(json!({"started": true}))
        }

        fn interrupt_turn(
            &mut self,
            _turn_id: &str,
        ) -> Result<Value, crate::local_runner::LocalRunnerError> {
            Ok(json!({"interrupted": true}))
        }

        fn read(&mut self) -> Result<Value, crate::local_runner::LocalRunnerError> {
            Ok(json!({"tools": self.tools}))
        }

        fn configure_tools(
            &mut self,
            tools: Vec<AuthorizedTool>,
        ) -> Result<(), crate::local_runner::LocalRunnerError> {
            self.tools = tools;
            Ok(())
        }

        fn poll(&mut self) -> Result<Option<ProviderEvent>, crate::local_runner::LocalRunnerError> {
            Ok(None)
        }

        fn deliver_tool_result(
            &mut self,
            _result: &ToolResult,
        ) -> Result<(), crate::local_runner::LocalRunnerError> {
            Ok(())
        }

        fn shutdown(&mut self) -> Result<(), crate::local_runner::LocalRunnerError> {
            Ok(())
        }
    }

    struct FakeClaudeFactory {
        observed_resume_skills: Arc<Mutex<Vec<Option<Vec<ClaudeManagedSkillRef>>>>>,
        created_skills: Vec<ClaudeManagedSkillRef>,
        destroy_failures: Arc<AtomicUsize>,
    }

    impl ManagedProviderFactory for FakeClaudeFactory {
        fn start(
            &self,
            _descriptor: &ManagedProviderDescriptor,
            _tools: Vec<AuthorizedTool>,
            _ownership_scope: &str,
            resume_session_id: Option<&str>,
            _resume_event_cursor: Option<&str>,
            _resume_model_request_count: u64,
            _resume_usage: Option<&Value>,
            resume_claude_managed_skills: Option<&[ClaudeManagedSkillRef]>,
            _pending_claude_skill_cleanup: Option<&[ClaudeManagedSkillRef]>,
        ) -> Result<Box<dyn Provider>, ManagedProviderStartError> {
            self.observed_resume_skills
                .lock()
                .unwrap()
                .push(resume_claude_managed_skills.map(<[_]>::to_vec));
            Ok(Box::new(FakeClaudeProvider {
                session_id: resume_session_id.unwrap_or("claude-session-1").to_owned(),
                tools: _tools,
                skills: resume_claude_managed_skills
                    .map(<[_]>::to_vec)
                    .unwrap_or_else(|| self.created_skills.clone()),
                destroy_failures: Arc::clone(&self.destroy_failures),
            }))
        }
    }

    struct FailThenRecoverClaudeFactory {
        calls: AtomicUsize,
        skills: Vec<ClaudeManagedSkillRef>,
        recovery_session_id: Option<String>,
        observed_resume: Arc<Mutex<Vec<(Option<String>, Option<Vec<ClaudeManagedSkillRef>>)>>>,
    }

    impl ManagedProviderFactory for FailThenRecoverClaudeFactory {
        fn start(
            &self,
            _descriptor: &ManagedProviderDescriptor,
            _tools: Vec<AuthorizedTool>,
            _ownership_scope: &str,
            resume_session_id: Option<&str>,
            _resume_event_cursor: Option<&str>,
            _resume_model_request_count: u64,
            _resume_usage: Option<&Value>,
            resume_claude_managed_skills: Option<&[ClaudeManagedSkillRef]>,
            _pending_claude_skill_cleanup: Option<&[ClaudeManagedSkillRef]>,
        ) -> Result<Box<dyn Provider>, ManagedProviderStartError> {
            self.observed_resume.lock().unwrap().push((
                resume_session_id.map(str::to_owned),
                resume_claude_managed_skills.map(<[_]>::to_vec),
            ));
            if self.calls.fetch_add(1, Ordering::SeqCst) == 0 {
                return Err(ManagedProviderStartError {
                    error: DurableRunnerError::invalid("injected stream bootstrap failure"),
                    claude_skill_cleanup: None,
                    claude_durable_skills: Some(self.skills.clone()),
                    recovery_session_id: self.recovery_session_id.clone(),
                });
            }
            Ok(Box::new(FakeClaudeProvider {
                session_id: resume_session_id
                    .unwrap_or("claude-checkpointed-session")
                    .to_owned(),
                tools: _tools,
                skills: resume_claude_managed_skills
                    .map(<[_]>::to_vec)
                    .unwrap_or_else(|| self.skills.clone()),
                destroy_failures: Arc::new(AtomicUsize::new(0)),
            }))
        }
    }

    fn test_config(state_dir: &Path) -> DurableRunnerConfig {
        DurableRunnerConfig {
            connect_url: "ws://127.0.0.1/runner".to_owned(),
            ca_bundle_path: None,
            state_dir: state_dir.to_owned(),
            runner_instance_id: "runner-1".to_owned(),
            environment_lease_id: "lease-1".to_owned(),
            run_id: "run-1".to_owned(),
            normalized_session_id: "session-1".to_owned(),
            turn_id: "turn-1".to_owned(),
            item_id: "item-1".to_owned(),
            runner_version: "0.0.0".to_owned(),
            runner_digest: "sha256:test".to_owned(),
            acpx_launch_profile: None,
            opencode_launch_profile: None,
            cursor_cloud_launch_profile: None,
            max_outbox_bytes: 1024 * 1024,
            p0_reserve_bytes: 64 * 1024,
            max_frame_bytes: 1024 * 1024,
            reconnect_delay: Duration::from_millis(1),
            reconnect_grace: None,
            max_runtime: Duration::from_secs(60),
            turn_scoped: false,
            controller_silence: crate::durable::DEFAULT_CONTROLLER_SILENCE,
        }
    }

    fn test_command(sequence: u64, command_type: &str, payload: Value) -> Command {
        Command {
            schema: "paperclip.prp.command.v1".to_owned(),
            command_id: format!("command-{sequence}"),
            controller_seq: sequence,
            command_type: command_type.to_owned(),
            issued_at: "2026-09-01T00:00:00.000Z".to_owned(),
            deadline_at: None,
            precondition: None,
            payload,
        }
    }

    fn agentcore_prepare_payload() -> Value {
        let operations = Vec::new();
        json!({
            "authorizedTools": {
                "schema": TOOL_SET_SCHEMA,
                "schemaVersion": 1,
                "catalogDigest": authorized_tool_catalog_digest(&operations).unwrap(),
                "operations": operations,
            },
            "provider": {
                "kind": "aws_agentcore",
                "model": QUALIFIED_AGENTCORE_MODEL,
                "profileId": "profile-1",
                "region": "us-east-1",
                "accountId": "123456789012",
                "harnessArn": "arn:aws:bedrock-agentcore:us-east-1:123456789012:harness/test",
                "harnessVersion": "1",
                "endpointArn": "arn:aws:bedrock-agentcore:us-east-1:123456789012:endpoint/test",
                "endpointQualifier": "1",
                "agentRuntimeArn": "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/test",
                "memoryArn": "arn:aws:bedrock-agentcore:us-east-1:123456789012:memory/test",
                "memoryId": "memory-1",
                "invocationRoleArn": "arn:aws:iam::123456789012:role/runner",
                "contextBucket": "context-bucket",
                "contextPrefix": "companies/company/profiles/profile",
                "contextKmsKeyArn": "arn:aws:kms:us-east-1:123456789012:key/test",
                "qualificationRevision": QUALIFIED_AGENTCORE_REVISION,
                "eventExpiryDays": 90,
                "maxEstimatedSessionCostUsd": 1.0,
                "maxIterations": 8,
                "maxOutputTokens": 4096,
                "timeoutSeconds": 300,
                "instructions": "Complete the supplied task.",
                "runtimeContext": null,
            },
        })
    }

    fn claude_prepare_payload() -> Value {
        let operations = Vec::new();
        json!({
            "authorizedTools": {
                "schema": TOOL_SET_SCHEMA,
                "schemaVersion": 1,
                "catalogDigest": authorized_tool_catalog_digest(&operations).unwrap(),
                "operations": operations,
            },
            "provider": {
                "kind": "claude_managed",
                "model": QUALIFIED_CLAUDE_MODEL,
                "profileId": "profile-1",
                "anthropicAgentId": "agent-1",
                "agentVersion": "1",
                "environmentId": "environment-1",
                "betaVersion": QUALIFIED_CLAUDE_BETA,
                "maxSessionListCostUsd": 1.0,
                "instructions": "Complete the supplied task.",
                "runtimeContext": {
                    "instructions": {},
                    "skills": [{}]
                },
            },
        })
    }

    #[test]
    fn disconnected_managed_executor_does_not_restore_or_reconcile_remote_streams() {
        let directory =
            std::env::temp_dir().join(format!("paperclip-managed-disconnected-{}", Uuid::new_v4()));
        let config = test_config(&directory);
        let mut executor = ManagedProviderCommandExecutor::with_runner_config(&directory, &config);
        let mut payload = claude_prepare_payload();
        payload["provider"]["runtimeContext"] = Value::Null;
        executor
            .execute(&test_command(1, "run.prepare", payload))
            .unwrap();
        let ManagedProviderDescriptor::ClaudeManaged(descriptor) =
            executor.state.as_ref().unwrap().descriptor.clone()
        else {
            panic!("expected Claude managed descriptor");
        };
        let (provider, requests) =
            crate::claude_managed_provider::tests::disconnected_executor_fixture(descriptor);
        executor.provider = Some(provider);
        executor.state.as_mut().unwrap().lifecycle = "session_open".to_owned();
        executor.refresh_provider_checkpoint();
        executor.save_state().unwrap();
        let retained = fs::read(executor.state_path()).unwrap();
        let before = requests();
        assert_eq!(
            before
                .iter()
                .filter(|path| path.contains("/events/stream"))
                .count(),
            1
        );

        for _ in 0..64 {
            assert!(executor.poll_disconnected_events().unwrap().is_empty());
        }
        assert_eq!(requests(), before);
        assert_eq!(fs::read(executor.state_path()).unwrap(), retained);

        let mut replacement =
            ManagedProviderCommandExecutor::with_runner_config(&directory, &config);
        assert!(replacement.poll_disconnected_events().unwrap().is_empty());
        assert!(!replacement.restore_checked);
        assert_eq!(requests(), before);

        // The real worker's closed stream needs history and a reopen on ordinary
        // polling. This control proves disconnected polling left it untouched.
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while requests().len() == before.len() && std::time::Instant::now() < deadline {
            let _ = executor.poll_events();
            std::thread::sleep(Duration::from_millis(1));
        }
        let after = requests();
        assert!(after.iter().any(|path| path.contains("/events?")));
        assert_eq!(
            after
                .iter()
                .filter(|path| path.contains("/events/stream"))
                .count(),
            2
        );
        executor.shutdown().unwrap();
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn attach_refreshes_tools_in_the_same_session_and_preserves_profile_fences() {
        let directory =
            std::env::temp_dir().join(format!("paperclip-managed-refresh-{}", Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        #[cfg(unix)]
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o700)).unwrap();
        let config = test_config(&directory);
        let mut executor = ManagedProviderCommandExecutor::with_factory(
            &directory,
            &config,
            Box::new(FakeClaudeFactory {
                observed_resume_skills: Arc::new(Mutex::new(Vec::new())),
                created_skills: vec![
                    ClaudeManagedSkillRef {
                        skill_id: "skill_instructions".to_owned(),
                        version: "v1".to_owned(),
                    },
                    ClaudeManagedSkillRef {
                        skill_id: "skill_custom".to_owned(),
                        version: "v1".to_owned(),
                    },
                ],
                destroy_failures: Arc::new(AtomicUsize::new(0)),
            }),
        );
        let mut payload = claude_prepare_payload();
        payload["provider"]["runtimeContext"]["mcp"] = json!({"digest": "before"});
        payload["provider"]["runtimeContext"]["aggregateDigest"] = json!("before");
        executor.prepare(&payload).unwrap();
        executor.open_session().unwrap();
        let session_id = executor.state.as_ref().unwrap().provider_session_id.clone();
        let operations = vec![AuthorizedTool {
            operation_id: "github.search".to_owned(),
            version: 1,
            description: "Search repositories".to_owned(),
            input_schema: json!({"type": "object"}),
            response_schema: json!({"type": "object"}),
        }];
        payload["authorizedTools"] = json!({"schema": TOOL_SET_SCHEMA, "schemaVersion": 1,
            "catalogDigest": authorized_tool_catalog_digest(&operations).unwrap(), "operations": operations});
        payload["provider"]["runtimeContext"]["mcp"] = json!({"digest": "after"});
        payload["provider"]["runtimeContext"]["aggregateDigest"] = json!("after");
        let mut invalid = payload.clone();
        invalid["provider"]["instructions"] = json!("different instructions");
        assert!(executor.attach(&invalid).is_err());
        let mut invalid_identity = payload.clone();
        invalid_identity["paperclipNextAuthority"] = json!({"identity": {
            "normalizedSessionId": "another-session", "runId": "next-run"
        }});
        assert!(executor.attach(&invalid_identity).is_err());
        assert_eq!(
            executor.provider.as_mut().unwrap().read().unwrap()["tools"],
            json!([])
        );
        executor.state.as_mut().unwrap().active_turn_id = Some("active".to_owned());
        assert!(executor.attach(&payload).is_err());
        executor.state.as_mut().unwrap().active_turn_id = None;
        let usage = |input, cents| ProviderEvent::Notification {
            method: "thread/tokenUsage/updated".to_owned(),
            params: json!({"usage": {"input_tokens": input, "output_tokens": 8,
                "cache_read_input_tokens": 13, "list_cost": {"currency": "USD", "amount": cents}}}),
        };
        executor.project_event(usage(21, "25")).unwrap();
        executor.state.as_mut().unwrap().pending_events.clear();
        payload["paperclipNextAuthority"] = json!({"identity": {
            "normalizedSessionId": config.normalized_session_id, "runId": "next-run"
        }});
        executor.attach(&payload).unwrap();
        let mut next_config = config.clone();
        next_config.run_id = "next-run".to_owned();
        executor.rotate_authority(&next_config);
        executor.project_event(usage(40, "50")).unwrap();
        let state = executor.state.as_mut().unwrap();
        let receipt = &state.pending_events.back().unwrap().payload["runDelta"];
        assert_eq!(receipt["inputTokens"], json!(19));
        assert_eq!(receipt["providerCostUsd"], json!(0.25));
        state.pending_events.clear();
        executor.save_state().unwrap();
        assert_eq!(
            executor.state.as_ref().unwrap().provider_session_id,
            session_id
        );
        assert_eq!(
            executor.provider.as_mut().unwrap().read().unwrap()["tools"][0]["operationId"],
            "github.search"
        );
        executor
            .state
            .as_ref()
            .unwrap()
            .validate(&next_config)
            .unwrap();
        // Reopening the durable checkpoint keeps both the conversation and the
        // refreshed catalog. Removing tools is a replacement, not a merge.
        executor.suspend().unwrap();
        executor.restore_provider_if_needed().unwrap();
        assert_eq!(
            executor.state.as_ref().unwrap().provider_session_id,
            session_id
        );
        assert_eq!(
            executor.provider.as_mut().unwrap().read().unwrap()["tools"][0]["operationId"],
            "github.search"
        );
        payload["authorizedTools"] = claude_prepare_payload()["authorizedTools"].clone();
        executor.attach(&payload).unwrap();
        // Same-run reconnect is not a new billing baseline, even after recovery.
        executor.project_event(usage(50, "75")).unwrap();
        executor.project_event(usage(50, "75")).unwrap();
        let state = executor.state.as_mut().unwrap();
        let receipt = &state.pending_events.back().unwrap().payload["runDelta"];
        assert_eq!(receipt["inputTokens"], json!(29));
        assert_eq!(receipt["providerCostUsd"], json!(0.5));
        state.pending_events.clear();
        assert_eq!(
            executor.provider.as_mut().unwrap().read().unwrap()["tools"],
            json!([])
        );
        executor
            .state
            .as_ref()
            .unwrap()
            .validate(&next_config)
            .unwrap();
        // An incomplete last report cannot become the next run's baseline.
        executor
            .project_event(ProviderEvent::Notification {
                method: "thread/tokenUsage/updated".to_owned(),
                params: json!({"usage": {"input_tokens": 60}}),
            })
            .unwrap();
        executor.state.as_mut().unwrap().pending_events.clear();
        payload["paperclipNextAuthority"]["identity"]["runId"] = json!("third-run");
        executor.attach(&payload).unwrap();
        assert!(executor
            .state
            .as_ref()
            .unwrap()
            .accounting_baseline
            .is_none());
        executor.project_event(usage(70, "100")).unwrap();
        assert_eq!(
            executor
                .state
                .as_ref()
                .unwrap()
                .pending_events
                .back()
                .unwrap()
                .payload["runDelta"],
            Value::Null
        );
        fs::remove_dir_all(directory).unwrap();
    }

    fn managed_failure_event_types(recovery: bool) -> Vec<String> {
        let directory = std::env::temp_dir().join(format!(
            "paperclip-managed-terminal-test-{}",
            Uuid::new_v4()
        ));
        fs::create_dir_all(&directory).unwrap();
        #[cfg(unix)]
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o700)).unwrap();
        let config = test_config(&directory);
        let mut executor = ManagedProviderCommandExecutor::with_runner_config(&directory, &config);
        let mut payload = agentcore_prepare_payload();
        payload["completionContract"] = json!({
            "revision": "contract-1",
            "criterionIds": ["requested-work"],
        });
        executor.prepare(&payload).unwrap();
        let state = executor.state.as_mut().unwrap();
        state.lifecycle = "turn_active".to_owned();
        state.active_turn_id = Some("provider-turn-1".to_owned());
        state.provider_session_id = Some("provider-session-1".to_owned());
        state.provider_usage = Some(json!({
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadInputTokens": 0,
            "cacheWriteInputTokens": 0,
            "requestCount": 1,
            "estimatedCostUsd": 0.0,
            "costSource": "paperclip_estimate",
        }));
        state.pending_events.clear();
        if recovery {
            executor.restore_provider_if_needed().unwrap();
        } else {
            executor
                .fail_provider("synthetic provider crash".to_owned())
                .unwrap();
        }
        let events = executor
            .state
            .as_ref()
            .unwrap()
            .pending_events
            .iter()
            .map(|event| event.event_type.clone())
            .collect();
        fs::remove_dir_all(directory).unwrap();
        events
    }

    #[test]
    fn managed_crash_preserves_result_before_failure_closes_authority() {
        assert_eq!(
            managed_failure_event_types(false),
            vec![
                "run.result.proposed",
                "session.failed",
                "turn.failed",
                "run.terminal",
            ]
        );
    }

    #[test]
    fn managed_active_turn_recovery_preserves_result_before_failure() {
        assert_eq!(
            managed_failure_event_types(true),
            vec!["run.result.proposed", "turn.failed", "run.terminal",]
        );
    }

    #[test]
    fn managed_usage_publishes_a_fresh_run_receipt_for_each_provider() {
        for payload in [claude_prepare_payload(), agentcore_prepare_payload()] {
            let directory =
                std::env::temp_dir().join(format!("managed-receipt-{}", Uuid::new_v4()));
            let config = test_config(&directory);
            let mut executor =
                ManagedProviderCommandExecutor::with_runner_config(&directory, &config);
            executor.prepare(&payload).unwrap();
            executor
                .project_event(ProviderEvent::Notification {
                    method: "thread/tokenUsage/updated".to_owned(),
                    params: json!({"usage": {
                        "inputTokens": 21, "outputTokens": 8, "cacheReadInputTokens": 13,
                        "cacheWriteInputTokens": 5, "estimatedCostUsd": 0.25,
                        "list_cost": {"currency": "USD", "amount": "25"}
                    }}),
                })
                .unwrap();
            let event = executor
                .state
                .as_ref()
                .unwrap()
                .pending_events
                .back()
                .unwrap();
            assert_eq!(event.payload["runDeltaAvailable"], json!(true));
            assert_eq!(event.payload["runDelta"]["inputTokens"], json!(21));
            assert_eq!(event.payload["runDelta"]["providerCostUsd"], json!(0.25));
            fs::remove_dir_all(directory).unwrap();
        }
    }

    #[test]
    fn agentcore_pending_or_lower_bound_usage_never_certifies_a_run() {
        for wrapped in [false, true] {
            for price in [0.0, 0.25] {
                for marker in [
                    json!({"usageReconciliation": AGENTCORE_USAGE_RECONCILIATION_PENDING}),
                    json!({"usageReconciliation": AGENTCORE_USAGE_RECONCILIATION_CONSERVATIVE}),
                    json!({"usageReconciliation": "unknown"}),
                    json!({"usageReconciliation": null}),
                    json!({"tokenCountsLowerBound": true}),
                    json!({"tokenCountsLowerBound": "false"}),
                    json!({"pendingInvocationId": "unresolved-invocation"}),
                    json!({"pendingEstimatedCeilingUsd": 1.0}),
                ] {
                    let directory =
                        std::env::temp_dir().join(format!("managed-pending-{}", Uuid::new_v4()));
                    let config = test_config(&directory);
                    let mut executor =
                        ManagedProviderCommandExecutor::with_runner_config(&directory, &config);
                    executor.prepare(&agentcore_prepare_payload()).unwrap();
                    let usage = json!({"inputTokens": 10, "outputTokens": 2,
                        "cacheReadInputTokens": 0, "cacheWriteInputTokens": 0,
                        "estimatedCostUsd": price});
                    let mut params = if wrapped {
                        json!({"usage": usage})
                    } else {
                        usage.clone()
                    };
                    params
                        .as_object_mut()
                        .unwrap()
                        .extend(marker.as_object().unwrap().clone());
                    executor
                        .project_event(ProviderEvent::Notification {
                            method: "thread/tokenUsage/updated".to_owned(),
                            params,
                        })
                        .unwrap();
                    let state = executor.state.as_ref().unwrap();
                    let receipt = &state.pending_events.back().unwrap().payload;
                    assert_eq!(receipt["runDeltaAvailable"], json!(false), "{marker}");
                    assert_eq!(receipt["runDelta"], Value::Null, "{marker}");
                    assert!(!state.accounting_latest_complete);
                    executor.save_state().unwrap();
                    executor =
                        ManagedProviderCommandExecutor::with_runner_config(&directory, &config);
                    executor.restore().unwrap();
                    executor
                        .project_event(ProviderEvent::Notification {
                            method: "turn/completed".to_owned(),
                            params: json!({"turn": {"id": "interrupted", "status": "interrupted"}}),
                        })
                        .unwrap();
                    assert!(!executor.state.as_ref().unwrap().accounting_latest_complete);
                    let mut observed = usage;
                    observed["usageReconciliation"] =
                        json!(AGENTCORE_USAGE_RECONCILIATION_OBSERVED);
                    observed["tokenCountsLowerBound"] = json!(false);
                    executor
                        .project_event(ProviderEvent::Notification {
                            method: "thread/tokenUsage/updated".to_owned(),
                            params: observed,
                        })
                        .unwrap();
                    assert_eq!(
                        executor
                            .state
                            .as_ref()
                            .unwrap()
                            .pending_events
                            .back()
                            .unwrap()
                            .payload["runDeltaAvailable"],
                        json!(true)
                    );
                    fs::remove_dir_all(directory).unwrap();
                }
            }
        }
    }

    #[test]
    fn managed_accounting_rejects_partial_invalid_or_regressing_totals() {
        let descriptor =
            ManagedProviderDescriptor::parse(claude_prepare_payload()["provider"].clone()).unwrap();
        let good = json!({"usage": {"input_tokens": 21, "output_tokens": 8,
            "cache_read_input_tokens": 13, "list_cost": {"currency": "USD", "amount": "25"}}});
        for (field, value) in [
            ("input_tokens", Value::Null),
            ("output_tokens", json!(-1)),
            ("cache_read_input_tokens", json!(9007199254740992_u64)),
            ("cache_creation", json!({"ephemeral_1h_input_tokens": -1})),
            ("list_cost", json!({"currency": "EUR", "amount": "25"})),
            ("list_cost", json!({"currency": "USD", "amount": "NaN"})),
            ("list_cost", Value::Null),
        ] {
            let mut bad = good.clone();
            bad["usage"][field] = value;
            assert!(
                complete_managed_usage(&descriptor, &bad).is_none(),
                "{field}"
            );
        }
        let current = complete_managed_usage(&descriptor, &good).unwrap();
        for field in [
            "inputTokens",
            "outputTokens",
            "cacheReadTokens",
            "cacheWriteTokens",
            "requests",
            "activeSeconds",
            "providerCostUsd",
        ] {
            let mut baseline = current.clone();
            baseline[field] = current[field]
                .as_u64()
                .map(|value| json!(value + 1))
                .unwrap_or_else(|| json!(current[field].as_f64().unwrap() + 1.0));
            assert!(
                managed_usage_delta(&baseline, &current).is_none(),
                "{field}"
            );
        }
    }

    #[test]
    fn managed_usage_keeps_high_water_across_partial_reports_and_recovery() {
        let directory = std::env::temp_dir().join(format!("managed-high-water-{}", Uuid::new_v4()));
        let config = test_config(&directory);
        let mut executor = ManagedProviderCommandExecutor::with_runner_config(&directory, &config);
        executor.prepare(&claude_prepare_payload()).unwrap();
        for (input, output, price, complete) in [
            (100, Some(8), "100", true),
            (50, Some(8), "50", false),
            (150, None, "150", false),
            (75, Some(8), "75", false),
            (200, Some(8), "200", true),
        ] {
            executor.project_event(ProviderEvent::Notification {
                method: "thread/tokenUsage/updated".to_owned(),
                params: json!({"usage": {"input_tokens": input, "output_tokens": output,
                    "cache_read_input_tokens": 0, "list_cost": {"currency": "USD", "amount": price}}}),
            }).unwrap();
            let state = executor.state.as_mut().unwrap();
            assert_eq!(
                state.pending_events.back().unwrap().payload["runDeltaAvailable"],
                json!(complete)
            );
            assert_eq!(state.accounting_latest_complete, complete);
            assert_eq!(
                state.accounting_latest.as_ref().unwrap()["inputTokens"],
                json!(if input == 200 { 200 } else { 100 })
            );
            state.pending_events.clear();
            executor.save_state().unwrap();
            executor = ManagedProviderCommandExecutor::with_runner_config(&directory, &config);
            executor.restore().unwrap();
        }
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn restored_legacy_managed_state_never_certifies_a_session_total_as_this_run() {
        let directory =
            std::env::temp_dir().join(format!("managed-legacy-receipt-{}", Uuid::new_v4()));
        let config = test_config(&directory);
        let mut executor = ManagedProviderCommandExecutor::with_runner_config(&directory, &config);
        executor.prepare(&claude_prepare_payload()).unwrap();
        let mut old = serde_json::to_value(executor.state.as_ref().unwrap()).unwrap();
        old.as_object_mut().unwrap().remove("accountingBaseline");
        old.as_object_mut().unwrap().remove("accountingLatest");
        executor.state = Some(serde_json::from_value(old).unwrap());
        executor
            .project_event(ProviderEvent::Notification {
                method: "thread/tokenUsage/updated".to_owned(),
                params: json!({"usage": {"input_tokens": 21, "output_tokens": 8,
                "cache_read_input_tokens": 13, "list_cost": {"currency": "USD", "amount": "25"}}}),
            })
            .unwrap();
        let event = executor
            .state
            .as_ref()
            .unwrap()
            .pending_events
            .back()
            .unwrap();
        assert_eq!(event.payload["runDeltaAvailable"], json!(false));
        assert_eq!(event.payload["runDelta"], Value::Null);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn claude_usage_maps_nested_cache_creation_token_buckets() {
        let descriptor = ManagedProviderDescriptor::ClaudeManaged(ClaudeManagedProviderConfig {
            model: QUALIFIED_CLAUDE_MODEL.to_owned(),
            profile_id: "profile-1".to_owned(),
            anthropic_agent_id: "agent-1".to_owned(),
            agent_version: "version-1".to_owned(),
            environment_id: "environment-1".to_owned(),
            beta_version: QUALIFIED_CLAUDE_BETA.to_owned(),
            max_session_list_cost_usd: 1.0,
            instructions: "Complete the supplied task.".to_owned(),
            runtime_context: None,
        });
        let event = managed_usage_event(
            &descriptor,
            &json!({
                "usage": {
                    "input_tokens": 21,
                    "output_tokens": 8,
                    "cache_read_input_tokens": 13,
                    "cache_creation": {
                        "ephemeral_1h_input_tokens": 34,
                        "ephemeral_5m_input_tokens": 55
                    }
                },
                "requestCount": 2
            }),
        );

        assert_eq!(
            event.payload.pointer("/cumulative/cacheWriteTokens"),
            Some(&json!(89))
        );
    }

    #[test]
    fn claude_runtime_identity_uses_the_pinned_agent_version() {
        let descriptor = ManagedProviderDescriptor::ClaudeManaged(ClaudeManagedProviderConfig {
            model: QUALIFIED_CLAUDE_MODEL.to_owned(),
            profile_id: "profile-1".to_owned(),
            anthropic_agent_id: "agent-1".to_owned(),
            agent_version: "17".to_owned(),
            environment_id: "environment-1".to_owned(),
            beta_version: QUALIFIED_CLAUDE_BETA.to_owned(),
            max_session_list_cost_usd: 1.0,
            instructions: "Complete the supplied task.".to_owned(),
            runtime_context: None,
        });

        assert_eq!(descriptor.version(), "17");
        assert_eq!(
            session_event_payload(
                &descriptor,
                &ProviderRuntimeIdentity::RemoteService {
                    service: "anthropic_managed_agents".to_owned(),
                    provider_session_id: "session-17".to_owned(),
                    process_id: None,
                },
            )
            .pointer("/providerDescriptor/providerVersion"),
            Some(&json!("17"))
        );
    }

    #[test]
    fn agentcore_usage_snapshot_accepts_only_bounded_reconciliation_states() {
        let usage = json!({
            "inputTokens": 12,
            "outputTokens": 3,
            "cacheReadInputTokens": 4,
            "cacheWriteInputTokens": 5,
            "requestCount": 2,
            "estimatedCostUsd": 0.75,
            "costSource": "paperclip_estimate"
        });
        assert!(valid_agentcore_usage_snapshot(&usage));

        let mut observed = usage.clone();
        observed[AGENTCORE_USAGE_RECONCILIATION_FIELD] =
            json!(AGENTCORE_USAGE_RECONCILIATION_OBSERVED);
        assert!(valid_agentcore_usage_snapshot(&observed));

        let mut pending = usage.clone();
        pending[AGENTCORE_USAGE_RECONCILIATION_FIELD] =
            json!(AGENTCORE_USAGE_RECONCILIATION_PENDING);
        pending[AGENTCORE_PENDING_INVOCATION_FIELD] = json!("invocation-1");
        pending[AGENTCORE_PENDING_CEILING_FIELD] = json!(1.0);
        assert!(valid_agentcore_usage_snapshot(&pending));

        let mut conservative = usage.clone();
        conservative[AGENTCORE_USAGE_RECONCILIATION_FIELD] =
            json!(AGENTCORE_USAGE_RECONCILIATION_CONSERVATIVE);
        conservative[AGENTCORE_CONSERVATIVE_COST_FLOOR_FIELD] = json!(0.75);
        assert!(valid_agentcore_usage_snapshot(&conservative));

        let mut orphan_pending_ceiling = usage.clone();
        orphan_pending_ceiling[AGENTCORE_PENDING_CEILING_FIELD] = json!(1.0);
        assert!(!valid_agentcore_usage_snapshot(&orphan_pending_ceiling));

        let mut orphan_floor = usage.clone();
        orphan_floor[AGENTCORE_CONSERVATIVE_COST_FLOOR_FIELD] = json!(0.75);
        assert!(!valid_agentcore_usage_snapshot(&orphan_floor));

        conservative["estimatedCostUsd"] = json!(0.74);
        assert!(!valid_agentcore_usage_snapshot(&conservative));
        conservative["estimatedCostUsd"] = json!(0.75);
        conservative
            .as_object_mut()
            .unwrap()
            .remove(AGENTCORE_CONSERVATIVE_COST_FLOOR_FIELD);
        assert!(!valid_agentcore_usage_snapshot(&conservative));

        pending[AGENTCORE_USAGE_RECONCILIATION_FIELD] = json!("unknown");
        assert!(!valid_agentcore_usage_snapshot(&pending));
        pending[AGENTCORE_USAGE_RECONCILIATION_FIELD] =
            json!(AGENTCORE_USAGE_RECONCILIATION_PENDING);
        pending
            .as_object_mut()
            .unwrap()
            .remove(AGENTCORE_PENDING_INVOCATION_FIELD);
        assert!(!valid_agentcore_usage_snapshot(&pending));
    }

    #[test]
    fn durable_pending_agentcore_usage_is_charged_once_before_turn_admission() {
        let directory = std::env::temp_dir().join(format!(
            "paperclip-managed-provider-test-{}",
            Uuid::new_v4()
        ));
        fs::create_dir_all(&directory).unwrap();
        #[cfg(unix)]
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o700)).unwrap();
        let config = test_config(&directory);
        let usage = json!({
            "inputTokens": 12,
            "outputTokens": 3,
            "cacheReadInputTokens": 4,
            "cacheWriteInputTokens": 5,
            "requestCount": 2,
            "estimatedCostUsd": 0.75,
            "costSource": "paperclip_estimate",
            "usageReconciliation": AGENTCORE_USAGE_RECONCILIATION_PENDING,
            "pendingInvocationId": "invocation-before-restart",
            "pendingEstimatedCeilingUsd": 1.0
        });
        let first_observed = Arc::new(Mutex::new(Vec::new()));
        let mut first = ManagedProviderCommandExecutor::with_factory(
            &directory,
            &config,
            Box::new(FakeFactory {
                observed_resume_usage: Arc::clone(&first_observed),
                usage: usage.clone(),
            }),
        );
        first
            .execute(&test_command(1, "run.prepare", agentcore_prepare_payload()))
            .unwrap();
        first
            .execute(&test_command(2, "session.open", json!({})))
            .unwrap();
        first
            .execute(&test_command(3, "runner.suspend", json!({})))
            .unwrap();
        drop(first);

        let recovered_observed = Arc::new(Mutex::new(Vec::new()));
        let mut recovered = ManagedProviderCommandExecutor::with_factory(
            &directory,
            &config,
            Box::new(FakeFactory {
                observed_resume_usage: Arc::clone(&recovered_observed),
                usage: json!({}),
            }),
        );
        recovered
            .execute(&test_command(4, "session.open", json!({})))
            .unwrap();
        assert_eq!(
            recovered_observed.lock().unwrap().as_slice(),
            &[Some(usage)]
        );
        let before_preflight: Value =
            serde_json::from_slice(&fs::read(recovered.state_path()).unwrap()).unwrap();
        let error = recovered
            .execute(&test_command(
                5,
                "turn.start",
                json!({ "text": "blocked until an explicit budget raise" }),
            ))
            .unwrap_err();
        assert!(error
            .to_string()
            .contains("estimated session spend ceiling reached"));
        let persisted: Value =
            serde_json::from_slice(&fs::read(recovered.state_path()).unwrap()).unwrap();
        assert_eq!(persisted["lifecycle"], "session_open");
        assert_eq!(persisted["activeTurnId"], Value::Null);
        assert_eq!(
            persisted["nextEventSequence"],
            before_preflight["nextEventSequence"]
        );
        assert_eq!(
            persisted["pendingEvents"],
            before_preflight["pendingEvents"]
        );
        assert_eq!(persisted["modelRequestCount"], 3);
        assert_eq!(persisted["providerUsage"]["requestCount"], 3);
        assert_eq!(persisted["providerUsage"]["estimatedCostUsd"], 1.0);
        assert_eq!(
            persisted["providerUsage"][AGENTCORE_USAGE_RECONCILIATION_FIELD],
            AGENTCORE_USAGE_RECONCILIATION_CONSERVATIVE
        );
        assert_eq!(
            persisted["providerUsage"][AGENTCORE_CONSERVATIVE_COST_FLOOR_FIELD],
            1.0
        );
        assert_eq!(
            persisted["providerUsage"][AGENTCORE_PENDING_INVOCATION_FIELD],
            Value::Null
        );

        recovered
            .execute(&test_command(
                6,
                "turn.start",
                json!({ "text": "the same old cap still blocks" }),
            ))
            .unwrap_err();
        let persisted_again: Value =
            serde_json::from_slice(&fs::read(recovered.state_path()).unwrap()).unwrap();
        assert_eq!(persisted_again["providerUsage"]["requestCount"], 3);
        assert_eq!(persisted_again["modelRequestCount"], 3);
        assert_eq!(persisted_again["providerUsage"], persisted["providerUsage"]);
        drop(recovered);

        let raised_observed = Arc::new(Mutex::new(Vec::new()));
        let mut raised = ManagedProviderCommandExecutor::with_factory(
            &directory,
            &config,
            Box::new(FakeFactory {
                observed_resume_usage: Arc::clone(&raised_observed),
                usage: json!({}),
            }),
        );
        raised
            .execute(&test_command(
                7,
                "provider.budget.raise",
                json!({ "maximumCostUsd": 2.0 }),
            ))
            .unwrap();
        assert_eq!(
            raised_observed.lock().unwrap().as_slice(),
            &[Some(persisted["providerUsage"].clone())]
        );
        let session_id = raised.state.as_ref().unwrap().provider_session_id.clone();
        raised.attach(&agentcore_prepare_payload()).unwrap();
        assert_eq!(raised.state.as_ref().unwrap().descriptor.budget(), 2.0);
        assert_eq!(
            raised.state.as_ref().unwrap().provider_session_id,
            session_id
        );
        raised
            .execute(&test_command(
                8,
                "turn.start",
                json!({ "text": "explicitly raised budget permits this turn" }),
            ))
            .unwrap();
        let admitted: Value =
            serde_json::from_slice(&fs::read(raised.state_path()).unwrap()).unwrap();
        assert_eq!(admitted["lifecycle"], "turn_active");
        assert_eq!(admitted["activeTurnId"], "turn-1");
        assert_eq!(admitted["modelRequestCount"], 3);
        assert_eq!(admitted["providerUsage"]["requestCount"], 3);
        assert_eq!(admitted["providerUsage"]["estimatedCostUsd"], 1.0);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn durable_claude_skill_ownership_is_reused_on_cold_recovery() {
        let directory = std::env::temp_dir().join(format!(
            "paperclip-managed-provider-test-{}",
            Uuid::new_v4()
        ));
        fs::create_dir_all(&directory).unwrap();
        #[cfg(unix)]
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o700)).unwrap();
        let config = test_config(&directory);
        let skills = vec![
            ClaudeManagedSkillRef {
                skill_id: "skill_instructions".to_owned(),
                version: "skver_instructions".to_owned(),
            },
            ClaudeManagedSkillRef {
                skill_id: "skill_reviewer".to_owned(),
                version: "skver_reviewer".to_owned(),
            },
        ];
        let first_observed = Arc::new(Mutex::new(Vec::new()));
        let mut first = ManagedProviderCommandExecutor::with_factory(
            &directory,
            &config,
            Box::new(FakeClaudeFactory {
                observed_resume_skills: Arc::clone(&first_observed),
                created_skills: skills.clone(),
                destroy_failures: Arc::new(AtomicUsize::new(0)),
            }),
        );
        first
            .execute(&test_command(1, "run.prepare", claude_prepare_payload()))
            .unwrap();
        first
            .execute(&test_command(2, "session.open", json!({})))
            .unwrap();
        first
            .execute(&test_command(3, "runner.suspend", json!({})))
            .unwrap();
        assert_eq!(first_observed.lock().unwrap().as_slice(), &[None]);
        let persisted: Value =
            serde_json::from_slice(&fs::read(first.state_path()).unwrap()).unwrap();
        assert_eq!(
            persisted.get("claudeManagedSkills"),
            Some(&serde_json::to_value(&skills).unwrap())
        );
        drop(first);

        let recovered_observed = Arc::new(Mutex::new(Vec::new()));
        let mut recovered = ManagedProviderCommandExecutor::with_factory(
            &directory,
            &config,
            Box::new(FakeClaudeFactory {
                observed_resume_skills: Arc::clone(&recovered_observed),
                created_skills: Vec::new(),
                destroy_failures: Arc::new(AtomicUsize::new(0)),
            }),
        );
        recovered
            .execute(&test_command(4, "session.destroy", json!({})))
            .unwrap();
        assert_eq!(
            recovered_observed.lock().unwrap().as_slice(),
            &[Some(skills)]
        );
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn failed_fresh_bootstrap_checkpoints_session_and_skills_before_recovery() {
        let directory = std::env::temp_dir().join(format!(
            "paperclip-managed-provider-test-{}",
            Uuid::new_v4()
        ));
        fs::create_dir_all(&directory).unwrap();
        #[cfg(unix)]
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o700)).unwrap();
        let config = test_config(&directory);
        let skills = vec![
            ClaudeManagedSkillRef {
                skill_id: "skill_instructions".to_owned(),
                version: "skver_instructions".to_owned(),
            },
            ClaudeManagedSkillRef {
                skill_id: "skill_reviewer".to_owned(),
                version: "skver_reviewer".to_owned(),
            },
        ];
        let observed = Arc::new(Mutex::new(Vec::new()));
        let mut executor = ManagedProviderCommandExecutor::with_factory(
            &directory,
            &config,
            Box::new(FailThenRecoverClaudeFactory {
                calls: AtomicUsize::new(0),
                skills: skills.clone(),
                recovery_session_id: Some("claude-checkpointed-session".to_owned()),
                observed_resume: Arc::clone(&observed),
            }),
        );
        executor
            .execute(&test_command(1, "run.prepare", claude_prepare_payload()))
            .unwrap();

        let error = executor
            .execute(&test_command(2, "session.open", json!({})))
            .unwrap_err();
        assert!(error
            .to_string()
            .contains("injected stream bootstrap failure"));
        let checkpoint: Value =
            serde_json::from_slice(&fs::read(executor.state_path()).unwrap()).unwrap();
        assert_eq!(
            checkpoint.get("providerSessionId"),
            Some(&json!("claude-checkpointed-session"))
        );
        assert_eq!(
            checkpoint.get("claudeManagedSkills"),
            Some(&serde_json::to_value(&skills).unwrap())
        );

        executor
            .execute(&test_command(3, "session.open", json!({})))
            .unwrap();
        assert_eq!(
            observed.lock().unwrap().as_slice(),
            &[
                (None, None),
                (Some("claude-checkpointed-session".to_owned()), Some(skills))
            ]
        );
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn ambiguous_fresh_create_checkpoints_skills_before_metadata_reconciliation() {
        let directory = std::env::temp_dir().join(format!(
            "paperclip-managed-provider-test-{}",
            Uuid::new_v4()
        ));
        fs::create_dir_all(&directory).unwrap();
        #[cfg(unix)]
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o700)).unwrap();
        let config = test_config(&directory);
        let skills = vec![
            ClaudeManagedSkillRef {
                skill_id: "skill_instructions".to_owned(),
                version: "skver_instructions".to_owned(),
            },
            ClaudeManagedSkillRef {
                skill_id: "skill_reviewer".to_owned(),
                version: "skver_reviewer".to_owned(),
            },
        ];
        let observed = Arc::new(Mutex::new(Vec::new()));
        let mut executor = ManagedProviderCommandExecutor::with_factory(
            &directory,
            &config,
            Box::new(FailThenRecoverClaudeFactory {
                calls: AtomicUsize::new(0),
                skills: skills.clone(),
                recovery_session_id: None,
                observed_resume: Arc::clone(&observed),
            }),
        );
        executor
            .execute(&test_command(1, "run.prepare", claude_prepare_payload()))
            .unwrap();
        executor
            .execute(&test_command(2, "session.open", json!({})))
            .unwrap_err();

        let checkpoint: Value =
            serde_json::from_slice(&fs::read(executor.state_path()).unwrap()).unwrap();
        assert_eq!(checkpoint.get("providerSessionId"), Some(&Value::Null));
        assert_eq!(
            checkpoint.get("claudeManagedSkills"),
            Some(&serde_json::to_value(&skills).unwrap())
        );
        executor
            .execute(&test_command(3, "session.open", json!({})))
            .unwrap();
        assert_eq!(
            observed.lock().unwrap().as_slice(),
            &[(None, None), (None, Some(skills))]
        );
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn claude_skill_ids_cannot_be_supplied_by_the_prepare_caller() {
        let directory = std::env::temp_dir().join(format!(
            "paperclip-managed-provider-test-{}",
            Uuid::new_v4()
        ));
        fs::create_dir_all(&directory).unwrap();
        #[cfg(unix)]
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o700)).unwrap();
        let config = test_config(&directory);
        let observed = Arc::new(Mutex::new(Vec::new()));
        let mut executor = ManagedProviderCommandExecutor::with_factory(
            &directory,
            &config,
            Box::new(FakeClaudeFactory {
                observed_resume_skills: observed,
                created_skills: Vec::new(),
                destroy_failures: Arc::new(AtomicUsize::new(0)),
            }),
        );
        let mut payload = claude_prepare_payload();
        payload["provider"]["claudeManagedSkills"] = json!([{
            "skillId": "skill_not_owned_by_paperclip",
            "version": "skver_not_owned_by_paperclip"
        }]);
        let error = executor
            .execute(&test_command(1, "run.prepare", payload))
            .unwrap_err();
        assert!(error
            .to_string()
            .contains("Claude Managed provider descriptor is invalid"));
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn claude_destroy_reports_closed_only_after_all_owned_resources_are_deleted() {
        let directory = std::env::temp_dir().join(format!(
            "paperclip-managed-provider-test-{}",
            Uuid::new_v4()
        ));
        fs::create_dir_all(&directory).unwrap();
        #[cfg(unix)]
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o700)).unwrap();
        let config = test_config(&directory);
        let failures = Arc::new(AtomicUsize::new(1));
        let mut executor = ManagedProviderCommandExecutor::with_factory(
            &directory,
            &config,
            Box::new(FakeClaudeFactory {
                observed_resume_skills: Arc::new(Mutex::new(Vec::new())),
                created_skills: vec![
                    ClaudeManagedSkillRef {
                        skill_id: "skill_instructions".to_owned(),
                        version: "skver_instructions".to_owned(),
                    },
                    ClaudeManagedSkillRef {
                        skill_id: "skill_reviewer".to_owned(),
                        version: "skver_reviewer".to_owned(),
                    },
                ],
                destroy_failures: Arc::clone(&failures),
            }),
        );
        executor
            .execute(&test_command(1, "run.prepare", claude_prepare_payload()))
            .unwrap();
        executor
            .execute(&test_command(2, "session.open", json!({})))
            .unwrap();

        let error = executor
            .execute(&test_command(3, "session.destroy", json!({})))
            .unwrap_err();
        assert!(error
            .to_string()
            .contains("managed remote session deletion failed"));
        let persisted_after_failure: Value =
            serde_json::from_slice(&fs::read(executor.state_path()).unwrap()).unwrap();
        assert_eq!(
            persisted_after_failure.get("lifecycle"),
            Some(&json!("session_open"))
        );

        let closed = executor
            .execute(&test_command(4, "session.destroy", json!({})))
            .unwrap();
        assert_eq!(closed.events.len(), 1);
        assert_eq!(
            closed.events[0].2.get("remoteStateDestroyed"),
            Some(&json!(true))
        );
        let persisted_after_success: Value =
            serde_json::from_slice(&fs::read(executor.state_path()).unwrap()).unwrap();
        assert_eq!(
            persisted_after_success.get("lifecycle"),
            Some(&json!("closed"))
        );
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn managed_tool_call_over_canonical_bounds_returns_tool_error_without_crashing() {
        struct ToolBoundaryProvider {
            session_id: String,
            skills: Vec<ClaudeManagedSkillRef>,
            events: Arc<Mutex<VecDeque<ProviderEvent>>>,
            delivered: Arc<Mutex<Vec<ToolResult>>>,
        }

        impl Provider for ToolBoundaryProvider {
            fn kind(&self) -> crate::managed_provider::ProviderKind {
                crate::managed_provider::ProviderKind::ClaudeManaged
            }

            fn runtime_identity(&self) -> ProviderRuntimeIdentity {
                ProviderRuntimeIdentity::RemoteService {
                    service: "anthropic_managed_agents".to_owned(),
                    provider_session_id: self.session_id.clone(),
                    process_id: None,
                }
            }

            fn session_identity(&self) -> &str {
                &self.session_id
            }

            fn provider_session_id(&self) -> Option<&str> {
                Some(&self.session_id)
            }

            fn claude_managed_skills(&self) -> Option<&[ClaudeManagedSkillRef]> {
                Some(&self.skills)
            }

            fn start_turn(
                &mut self,
                _message: &str,
                _cwd: &str,
                _turn_id: &str,
            ) -> Result<Value, crate::local_runner::LocalRunnerError> {
                Ok(json!({"started": true}))
            }

            fn interrupt_turn(
                &mut self,
                _turn_id: &str,
            ) -> Result<Value, crate::local_runner::LocalRunnerError> {
                Ok(json!({"interrupted": true}))
            }

            fn read(&mut self) -> Result<Value, crate::local_runner::LocalRunnerError> {
                Ok(json!({}))
            }

            fn poll(
                &mut self,
            ) -> Result<Option<ProviderEvent>, crate::local_runner::LocalRunnerError> {
                Ok(self.events.lock().unwrap().pop_front())
            }

            fn deliver_tool_result(
                &mut self,
                result: &ToolResult,
            ) -> Result<(), crate::local_runner::LocalRunnerError> {
                self.delivered.lock().unwrap().push(result.clone());
                Ok(())
            }

            fn shutdown(&mut self) -> Result<(), crate::local_runner::LocalRunnerError> {
                Ok(())
            }
        }

        struct ToolBoundaryFactory {
            events: Arc<Mutex<VecDeque<ProviderEvent>>>,
            delivered: Arc<Mutex<Vec<ToolResult>>>,
        }

        impl ManagedProviderFactory for ToolBoundaryFactory {
            fn start(
                &self,
                _descriptor: &ManagedProviderDescriptor,
                _tools: Vec<AuthorizedTool>,
                _ownership_scope: &str,
                resume_session_id: Option<&str>,
                _resume_event_cursor: Option<&str>,
                _resume_model_request_count: u64,
                _resume_usage: Option<&Value>,
                _resume_claude_managed_skills: Option<&[ClaudeManagedSkillRef]>,
                _pending_claude_skill_cleanup: Option<&[ClaudeManagedSkillRef]>,
            ) -> Result<Box<dyn Provider>, ManagedProviderStartError> {
                Ok(Box::new(ToolBoundaryProvider {
                    session_id: resume_session_id
                        .unwrap_or("managed-tool-session")
                        .to_owned(),
                    skills: vec![
                        ClaudeManagedSkillRef {
                            skill_id: "skill_instructions".to_owned(),
                            version: "skver_instructions".to_owned(),
                        },
                        ClaudeManagedSkillRef {
                            skill_id: "skill_reviewer".to_owned(),
                            version: "skver_reviewer".to_owned(),
                        },
                    ],
                    events: Arc::clone(&self.events),
                    delivered: Arc::clone(&self.delivered),
                }))
            }
        }

        let directory =
            std::env::temp_dir().join(format!("paperclip-managed-tool-bounds-{}", Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        #[cfg(unix)]
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o700)).unwrap();
        let config = test_config(&directory);
        let mut depth_65 = json!({ "leaf": 1 });
        for _ in 0..64 {
            depth_65 = json!({ "nested": depth_65 });
        }
        let events = Arc::new(Mutex::new(VecDeque::from([
            ProviderEvent::ToolCall {
                call_id: "call-deep".to_owned(),
                operation_id: "run_paperclip_script".to_owned(),
                input: depth_65,
            },
            ProviderEvent::ToolCall {
                call_id: "call-ok".to_owned(),
                operation_id: "run_paperclip_script".to_owned(),
                input: json!({ "code": "return 1;" }),
            },
        ])));
        let delivered = Arc::new(Mutex::new(Vec::new()));
        let mut executor = ManagedProviderCommandExecutor::with_factory(
            &directory,
            &config,
            Box::new(ToolBoundaryFactory {
                events,
                delivered: Arc::clone(&delivered),
            }),
        );
        executor
            .execute(&test_command(1, "run.prepare", claude_prepare_payload()))
            .unwrap();
        executor
            .execute(&test_command(2, "session.open", json!({})))
            .unwrap();

        let polled = executor.poll_events().unwrap();
        assert!(polled.iter().any(|event| {
            event.event_type == "harness.diagnostic"
                && event.payload["code"] == "semantic_tool_denied"
                && event.payload["callId"] == "call-deep"
        }));
        assert!(!polled.iter().any(|event| {
            event.event_type == "semantic_tool.input"
                && event.payload["semantic_tool"]["callId"] == "call-deep"
        }));
        assert!(polled.iter().any(|event| {
            event.event_type == "semantic_tool.input"
                && event.payload["semantic_tool"]["callId"] == "call-ok"
        }));

        let delivered = delivered.lock().unwrap();
        assert_eq!(delivered.len(), 1);
        assert_eq!(delivered[0].call_id, "call-deep");
        assert!(delivered[0].is_error);
        assert_eq!(delivered[0].result["error"]["code"], "invalid_tool_call");
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn managed_tool_rejection_fails_closed_on_ambiguous_delivery_and_dedupes_across_restarts() {
        struct RejectionRestartProvider {
            session_id: String,
            skills: Vec<ClaudeManagedSkillRef>,
            events: Arc<Mutex<VecDeque<ProviderEvent>>>,
            delivered: Arc<Mutex<Vec<ToolResult>>>,
            fail_delivery: Arc<AtomicUsize>,
        }

        impl Provider for RejectionRestartProvider {
            fn kind(&self) -> crate::managed_provider::ProviderKind {
                crate::managed_provider::ProviderKind::ClaudeManaged
            }

            fn runtime_identity(&self) -> ProviderRuntimeIdentity {
                ProviderRuntimeIdentity::RemoteService {
                    service: "anthropic_managed_agents".to_owned(),
                    provider_session_id: self.session_id.clone(),
                    process_id: None,
                }
            }

            fn session_identity(&self) -> &str {
                &self.session_id
            }

            fn provider_session_id(&self) -> Option<&str> {
                Some(&self.session_id)
            }

            fn claude_managed_skills(&self) -> Option<&[ClaudeManagedSkillRef]> {
                Some(&self.skills)
            }

            fn start_turn(
                &mut self,
                _message: &str,
                _cwd: &str,
                _turn_id: &str,
            ) -> Result<Value, crate::local_runner::LocalRunnerError> {
                Ok(json!({"started": true}))
            }

            fn interrupt_turn(
                &mut self,
                _turn_id: &str,
            ) -> Result<Value, crate::local_runner::LocalRunnerError> {
                Ok(json!({"interrupted": true}))
            }

            fn read(&mut self) -> Result<Value, crate::local_runner::LocalRunnerError> {
                Ok(json!({}))
            }

            fn poll(
                &mut self,
            ) -> Result<Option<ProviderEvent>, crate::local_runner::LocalRunnerError> {
                Ok(self.events.lock().unwrap().pop_front())
            }

            fn deliver_tool_result(
                &mut self,
                result: &ToolResult,
            ) -> Result<(), crate::local_runner::LocalRunnerError> {
                if self.fail_delivery.load(Ordering::SeqCst) > 0 {
                    return Err(crate::local_runner::LocalRunnerError::invalid(
                        "Anthropic custom tool result delivery remains ambiguous",
                    ));
                }
                self.delivered.lock().unwrap().push(result.clone());
                Ok(())
            }

            fn shutdown(&mut self) -> Result<(), crate::local_runner::LocalRunnerError> {
                Ok(())
            }
        }

        struct RejectionRestartFactory {
            events: Arc<Mutex<VecDeque<ProviderEvent>>>,
            delivered: Arc<Mutex<Vec<ToolResult>>>,
            fail_delivery: Arc<AtomicUsize>,
        }

        impl ManagedProviderFactory for RejectionRestartFactory {
            fn start(
                &self,
                _descriptor: &ManagedProviderDescriptor,
                _tools: Vec<AuthorizedTool>,
                _ownership_scope: &str,
                resume_session_id: Option<&str>,
                _resume_event_cursor: Option<&str>,
                _resume_model_request_count: u64,
                _resume_usage: Option<&Value>,
                _resume_claude_managed_skills: Option<&[ClaudeManagedSkillRef]>,
                _pending_claude_skill_cleanup: Option<&[ClaudeManagedSkillRef]>,
            ) -> Result<Box<dyn Provider>, ManagedProviderStartError> {
                Ok(Box::new(RejectionRestartProvider {
                    session_id: resume_session_id
                        .unwrap_or("managed-restart-session")
                        .to_owned(),
                    skills: vec![
                        ClaudeManagedSkillRef {
                            skill_id: "skill_instructions".to_owned(),
                            version: "skver_instructions".to_owned(),
                        },
                        ClaudeManagedSkillRef {
                            skill_id: "skill_reviewer".to_owned(),
                            version: "skver_reviewer".to_owned(),
                        },
                    ],
                    events: Arc::clone(&self.events),
                    delivered: Arc::clone(&self.delivered),
                    fail_delivery: Arc::clone(&self.fail_delivery),
                }))
            }
        }

        let mut depth_65 = json!({ "leaf": 1 });
        for _ in 0..64 {
            depth_65 = json!({ "nested": depth_65 });
        }

        // 1. Ambiguous rejection delivery fails closed while preserving ambiguous_tool_deliveries
        //    and emits harness.diagnostic + session.failed without blind retries.
        let ambiguous_dir =
            std::env::temp_dir().join(format!("paperclip-managed-ambiguous-{}", Uuid::new_v4()));
        fs::create_dir_all(&ambiguous_dir).unwrap();
        #[cfg(unix)]
        fs::set_permissions(&ambiguous_dir, fs::Permissions::from_mode(0o700)).unwrap();
        let ambiguous_config = test_config(&ambiguous_dir);
        let ambiguous_events = Arc::new(Mutex::new(VecDeque::from([ProviderEvent::ToolCall {
            call_id: "call-deep".to_owned(),
            operation_id: "run_paperclip_script".to_owned(),
            input: depth_65.clone(),
        }])));
        let ambiguous_delivered = Arc::new(Mutex::new(Vec::new()));
        let mut ambiguous_executor = ManagedProviderCommandExecutor::with_factory(
            &ambiguous_dir,
            &ambiguous_config,
            Box::new(RejectionRestartFactory {
                events: Arc::clone(&ambiguous_events),
                delivered: Arc::clone(&ambiguous_delivered),
                fail_delivery: Arc::new(AtomicUsize::new(1)),
            }),
        );
        ambiguous_executor
            .execute(&test_command(1, "run.prepare", claude_prepare_payload()))
            .unwrap();
        ambiguous_executor
            .execute(&test_command(2, "session.open", json!({})))
            .unwrap();

        let failed_poll = ambiguous_executor.poll_events().unwrap();
        assert_eq!(
            failed_poll
                .iter()
                .filter(|event| event.event_type == "harness.diagnostic")
                .count(),
            1
        );
        assert!(failed_poll
            .iter()
            .any(|event| event.event_type == "session.failed"));
        assert!(ambiguous_delivered.lock().unwrap().is_empty());
        drop(ambiguous_executor);

        let persisted: Value = serde_json::from_slice(
            &fs::read(ambiguous_dir.join(MANAGED_PROVIDER_STATE_FILE)).unwrap(),
        )
        .unwrap();
        assert!(persisted["ambiguousToolDeliveries"]["call-deep"].is_object());

        let mut reopened_failed = ManagedProviderCommandExecutor::with_factory(
            &ambiguous_dir,
            &ambiguous_config,
            Box::new(RejectionRestartFactory {
                events: Arc::clone(&ambiguous_events),
                delivered: Arc::clone(&ambiguous_delivered),
                fail_delivery: Arc::new(AtomicUsize::new(0)),
            }),
        );
        assert_eq!(
            reopened_failed
                .poll_events()
                .unwrap()
                .iter()
                .filter(|event| event.event_type == "harness.diagnostic")
                .count(),
            1
        );
        assert!(ambiguous_delivered.lock().unwrap().is_empty());
        fs::remove_dir_all(ambiguous_dir).unwrap();

        // 2. Previous-release saved state (without rejectedToolCallIds) resumes cleanly,
        //    and rejection deduplication survives a mid-run restart.
        let resume_dir =
            std::env::temp_dir().join(format!("paperclip-managed-resume-{}", Uuid::new_v4()));
        fs::create_dir_all(&resume_dir).unwrap();
        #[cfg(unix)]
        fs::set_permissions(&resume_dir, fs::Permissions::from_mode(0o700)).unwrap();
        let resume_config = test_config(&resume_dir);
        let resume_events = Arc::new(Mutex::new(VecDeque::new()));
        let resume_delivered = Arc::new(Mutex::new(Vec::new()));
        let mut initial_executor = ManagedProviderCommandExecutor::with_factory(
            &resume_dir,
            &resume_config,
            Box::new(RejectionRestartFactory {
                events: Arc::clone(&resume_events),
                delivered: Arc::clone(&resume_delivered),
                fail_delivery: Arc::new(AtomicUsize::new(0)),
            }),
        );
        initial_executor
            .execute(&test_command(1, "run.prepare", claude_prepare_payload()))
            .unwrap();
        initial_executor
            .execute(&test_command(2, "session.open", json!({})))
            .unwrap();
        drop(initial_executor);

        let state_path = resume_dir.join(MANAGED_PROVIDER_STATE_FILE);
        let mut legacy_state: Value =
            serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
        legacy_state
            .as_object_mut()
            .unwrap()
            .remove("rejectedToolCallIds");
        legacy_state
            .as_object_mut()
            .unwrap()
            .remove("rejected_tool_call_ids");
        fs::write(&state_path, serde_json::to_vec(&legacy_state).unwrap()).unwrap();

        let mut upgraded_executor = ManagedProviderCommandExecutor::with_factory(
            &resume_dir,
            &resume_config,
            Box::new(RejectionRestartFactory {
                events: Arc::clone(&resume_events),
                delivered: Arc::clone(&resume_delivered),
                fail_delivery: Arc::new(AtomicUsize::new(0)),
            }),
        );
        let initial_events = upgraded_executor.poll_events().unwrap();
        upgraded_executor
            .acknowledge_events(initial_events.len())
            .unwrap();

        resume_events
            .lock()
            .unwrap()
            .push_back(ProviderEvent::ToolCall {
                call_id: "call-deep".to_owned(),
                operation_id: "run_paperclip_script".to_owned(),
                input: depth_65.clone(),
            });
        let first_poll = upgraded_executor.poll_events().unwrap();
        assert_eq!(
            first_poll
                .iter()
                .filter(|event| event.event_type == "harness.diagnostic")
                .count(),
            1
        );
        assert_eq!(resume_delivered.lock().unwrap().len(), 1);
        drop(upgraded_executor);

        // Mid-run restart before ack preserves diagnostic and deduplicates replayed call-deep.
        let mut restarted_executor = ManagedProviderCommandExecutor::with_factory(
            &resume_dir,
            &resume_config,
            Box::new(RejectionRestartFactory {
                events: Arc::clone(&resume_events),
                delivered: Arc::clone(&resume_delivered),
                fail_delivery: Arc::new(AtomicUsize::new(0)),
            }),
        );
        let before_ack = restarted_executor.poll_events().unwrap();
        assert_eq!(
            before_ack
                .iter()
                .filter(|event| event.event_type == "harness.diagnostic")
                .count(),
            1
        );
        restarted_executor
            .acknowledge_events(before_ack.len())
            .unwrap();

        resume_events
            .lock()
            .unwrap()
            .push_back(ProviderEvent::ToolCall {
                call_id: "call-deep".to_owned(),
                operation_id: "run_paperclip_script".to_owned(),
                input: depth_65,
            });
        resume_events
            .lock()
            .unwrap()
            .push_back(ProviderEvent::ToolCall {
                call_id: "call-ok".to_owned(),
                operation_id: "run_paperclip_script".to_owned(),
                input: json!({ "code": "return 1;" }),
            });
        let after_restart = restarted_executor.poll_events().unwrap();
        assert_eq!(after_restart.len(), 1);
        assert_eq!(after_restart[0].event_type, "semantic_tool.input");
        assert_eq!(
            after_restart[0].payload["semantic_tool"]["callId"],
            "call-ok"
        );
        assert_eq!(resume_delivered.lock().unwrap().len(), 1);
        fs::remove_dir_all(resume_dir).unwrap();
    }
}
