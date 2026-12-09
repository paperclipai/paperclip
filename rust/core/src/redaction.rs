//! Event payload redaction: every provider-controlled value that reaches a board read passes
//! through here, so keys named like credentials, credential-shaped tokens and bearer text come
//! out as `***REDACTED***` while public protocol identifiers stay. Mirrored from the server's
//! redaction service (`redactEventPayload` and the text scanners it builds on) and from the
//! shared command-text redactor in the adapter utilities.
//!
//! Known fidelity notes: strings are scanned as Unicode scalar values (the source language
//! counts surrogate pairs as two units, which only shifts indices around astral characters),
//! and `JSON.parse(atob(...))` in the JWT shape check decodes as UTF-8 rather than Latin-1.

use fancy_regex::Regex as FancyRegex;
use regex::Regex;
use serde_json::{Map, Value};
use std::sync::OnceLock;

pub const REDACTED_EVENT_VALUE: &str = "***REDACTED***";

// JS `\s` also matches a zero-width no-break space, which Unicode whitespace does not.
const JS_SPACE: &str = "\t\n\u{b}\u{c}\r \u{a0}\u{1680}\u{2000}\u{2001}\u{2002}\u{2003}\u{2004}\u{2005}\u{2006}\u{2007}\u{2008}\u{2009}\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";

fn is_js_space(c: char) -> bool {
    JS_SPACE.contains(c)
}

fn fancy(source: &str) -> FancyRegex {
    match FancyRegex::new(source) {
        Ok(re) => re,
        Err(e) => panic!("bad redaction pattern ({e}): {source}"),
    }
}

fn plain(source: &str) -> Regex {
    Regex::new(source).expect("a valid redaction pattern")
}

// ---------------------------------------------------------------------------
// Shared token shapes (from `@shared` validators and the command-redaction module).
// ---------------------------------------------------------------------------

const CREDENTIAL_TOKEN_PATTERNS: [&str; 16] = [
    r"^gh[pousr]_[A-Za-z0-9_]{16,}$",
    r"^github_pat_[A-Za-z0-9_]{16,}$",
    r"^sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{12,}$",
    r"^(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}$",
    r"^xox[baprs]-[A-Za-z0-9-]{10,}$",
    r"^(?:AKIA|ASIA)[0-9A-Z]{16}$",
    r"^AIza[0-9A-Za-z\-_]{20,}$",
    r"^glpat-[A-Za-z0-9_-]{16,}$",
    r"^npm_[A-Za-z0-9]{20,}$",
    r"^hf_[A-Za-z0-9]{20,}$",
    r"^lin_api_[A-Za-z0-9]{20,}$",
    r"^sbp_[A-Za-z0-9]{20,}$",
    r"^SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}$",
    r"^eyJ[A-Za-z0-9-_]{8,}\.[A-Za-z0-9-_]{8,}\.[A-Za-z0-9-_]{8,}$",
    r"-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----",
    r"^Bearer\s+\S+",
];

/// A value whose whole shape is a known credential token format.
pub fn looks_like_credential_token(value: &str) -> bool {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return false;
    }
    CREDENTIAL_TOKEN_PATTERNS
        .iter()
        .any(|pattern| plain(&format!("(?i){pattern}")).is_match(trimmed))
}

const SECRET_FIELD_NAME_PATTERN: &str = "[A-Za-z0-9_-]*(?:api[-_]?key|access[-_]?token|auth(?:_?token)?|token|authorization(?:[-_]?code)?|bearer|secrets?|passwd|passwords?|credentials?|jwt|private[-_]?key|cookie|connectionstring|browser[-_]?code|login[-_]?url)(?:[-_]?(?:value|header|prod(?:uction)?|dev(?:elopment)?|test|staging|primary|secondary))*";
const SECRET_FIELD_NAME_START: &str = "(?<![A-Za-z0-9_-])";

const SECRET_NAME_PATTERN_SRC: &str = "[A-Za-z0-9_-]*(?:api[-_]?key|(?:access[-_]?|auth[-_]?)?token|token|authorization(?:[-_]?code)?|bearer|secrets?|passwd|passwords?|credentials?|jwt|private[-_]?key|cookie|connectionstring)(?:[-_]?(?:value|header|prod(?:uction)?|dev(?:elopment)?|test|staging|primary|secondary))*";
const SECRET_OPTION_NAME_PATTERN_SRC: &str = "(?:[A-Za-z0-9_]|-(?!-))*(?:api[-_]?key|(?:access[-_]?|auth[-_]?)?token|token|authorization(?:[-_]?code)?|bearer|secrets?|passwd|passwords?|credentials?|jwt|private[-_]?key|cookie|connectionstring)(?:[-_]?(?:value|header|prod(?:uction)?|dev(?:elopment)?|test|staging|primary|secondary))*";

// Public Executor helper addresses retained on purpose: dotted addresses alone do not meet the
// JWT credential heuristic.
const PUBLIC_EXECUTOR_TOOL_SELECTORS: [&str; 3] = [
    "executor.coreTools.integrations.list",
    "executor.coreTools.connections.list",
    "executor.coreTools.policies.list",
];

pub fn is_public_executor_tool_selector(value: &str) -> bool {
    PUBLIC_EXECUTOR_TOOL_SELECTORS.contains(&value)
}

// Public protocol discriminators are retained verbatim; dotted identifiers alone are not
// credentials (JWT detection needs an encoded JSON header).
const SCHEMA_FIELDS: [&str; 2] = ["schema", "runtimeSchema"];

fn public_schema_ids() -> &'static std::collections::HashSet<&'static str> {
    static IDS: OnceLock<std::collections::HashSet<&'static str>> = OnceLock::new();
    IDS.get_or_init(|| {
        [
            "clippy.artifact.generated.v1",
            "clippy.artifact.viewed.v1",
            "clippy.auth.credentials.updated.v1",
            "clippy.capability-discovery.v1",
            "clippy.capability.authorization-record.v1",
            "clippy.capability.control-plane.v1",
            "clippy.capability.devtools.v1",
            "clippy.capability.eval-parity-report.v1",
            "clippy.capability.exposure.v1",
            "clippy.capability.issue-thread-view.v1",
            "clippy.capability.live-session-checkpoint.v1",
            "clippy.capability.live-session.v1",
            "clippy.capability.live-smoke.v1",
            "clippy.capability.mock-export.v1",
            "clippy.capability.mock-state.v1",
            "clippy.capability.model-tool-result.v1",
            "clippy.capability.run-artifact.v1",
            "clippy.capability.run-context.v1",
            "clippy.capability.scenario-index.v1",
            "clippy.capability.scenario-parity.v1",
            "clippy.capability.semantic-tool-runtime.v1",
            "clippy.capability.state-diff.v1",
            "clippy.capability.tool-result.v1",
            "clippy.capability.turn-stream.v1",
            "clippy.capability.visible-tools.v1",
            "clippy.completion-contract.v1",
            "clippy.context.compacted.v1",
            "clippy.delegation.v1",
            "clippy.fake_harness.script.v1",
            "clippy.hook.v1",
            "clippy.interaction_request.v1",
            "clippy.local-provider-boundary-golden.v1",
            "clippy.memory.citation.v1",
            "clippy.model.provider_message.v1",
            "clippy.model.route_changed.v1",
            "clippy.model.verification.v1",
            "clippy.native-cancellation.v1",
            "clippy.native-execution-input.v1",
            "clippy.native-execution-input.v2",
            "clippy.native-execution-input.v3",
            "clippy.native-execution-input.v4",
            "clippy.native-execution-input.v5",
            "clippy.native-execution-input.v7",
            "clippy.native-execution-input.v8",
            "clippy.native-execution-input.v9",
            "clippy.native-execution-input.v10",
            "clippy.native-finalization.v1",
            "clippy.native-finalization.v2",
            "clippy.native-harness-backup-stamp.v1",
            "clippy.native-harness-backup-stamp.v2",
            "clippy.native-harness-backup.v1",
            "clippy.native-model-envelope.v1",
            "clippy.native-model-envelope.v2",
            "clippy.native-model-envelope.v3",
            "clippy.native-session-scope.v2",
            "clippy.native-session-supervisor.v1",
            "clippy.plan.updated.v1",
            "clippy.provider.native.v1",
            "clippy.provider.notice.v1",
            "clippy.provider_trace_frame.v1",
            "clippy.provider_trace_interpretation.v1",
            "clippy.provider_trace_metadata.v1",
            "clippy.prp.capabilities.v1",
            "clippy.prp.command.v1",
            "clippy.prp.contract_manifest.v1",
            "clippy.prp.event.v1",
            "clippy.prp.event.v2",
            "clippy.prp.fixture.v1",
            "clippy.prp.identity.v1",
            "clippy.prp.semantic_tool.v1",
            "clippy.prp.semantic_tool.v2",
            "clippy.prp.semantic_tools.v1",
            "clippy.prp.session-snapshot.v1",
            "clippy.prp.stop_reason.v1",
            "clippy.prp.terminal.v1",
            "clippy.question_adapter_fixture.v1",
            "clippy.question_response.v1",
            "clippy.question_response_delivery.v1",
            "clippy.question_set.v1",
            "clippy.research.v1",
            "clippy.review.mode_changed.v1",
            "clippy.run-performance-span.v1",
            "clippy.run-result.v1",
            "clippy.run_presentation_decision.v1",
            "clippy.run_result.v1",
            "clippy.runner.acpx-identity.v1",
            "clippy.runner.acpx-identity.v2",
            "clippy.runner.authorized-tools.v1",
            "clippy.runner.codex.metadata.v1",
            "clippy.runner.codex.trace.v1",
            "clippy.runner.compatibility.v1",
            "clippy.runner.conformance.fixture.v1",
            "clippy.runner.conformance.output.v1",
            "clippy.runner.durable.control-plane-state.v1",
            "clippy.runner.durable.control-plane-state.v2",
            "clippy.runner.durable.diagnostics.v1",
            "clippy.runner.durable.state.v1",
            "clippy.runner.durable.trace.v1",
            "clippy.runner.eval-bundle-evidence.v1",
            "clippy.runner.eval-bundle.v1",
            "clippy.runner.eval-scorecard.v1",
            "clippy.runner.eval-scorecard.v2",
            "clippy.runner.eval-slice-report.v1",
            "clippy.runner.live-console.conformance.v1",
            "clippy.runner.live-eval-candidate.v1",
            "clippy.runner.live-eval-schedule.v1",
            "clippy.runner.local-acpx-authority.v1",
            "clippy.runner.local-runner.metadata.v1",
            "clippy.runner.local-runner.summary.v1",
            "clippy.runner.local-runner.trace.v1",
            "clippy.runner.profile.v1",
            "clippy.runner.retained_cleanup_failure.v1",
            "clippy.runner.sanitized-provider-fixture.v1",
            "clippy.runner.secure-frame.v1",
            "clippy.runner.standalone.standalone-demo.v1",
            "clippy.runner.stream.v1",
            "clippy.runner.stress-eval-traceability.v1",
            "clippy.runner.workflow-eval-case.v1",
            "clippy.runner.workflow-eval-report.v1",
            "clippy.runner.workflow-observation.v1",
            "clippy.runtime-asset-manifest.v1",
            "clippy.runtime-asset.v1",
            "clippy.runtime_request.v1",
            "clippy.runtime_request.v2",
            "clippy.safety.review.v1",
            "clippy.semantic-action.v1",
            "clippy.semantic-authorization-record.v1",
            "clippy.semantic-binding.v1",
            "clippy.semantic-conformance-report.v1",
            "clippy.semantic-denial.v1",
            "clippy.semantic-discovery.v1",
            "clippy.semantic-interaction-result.v1",
            "clippy.semantic-tool.v1",
            "clippy.semantic_tool_result.v1",
            "clippy.semantic_tool_result_chunks.v1",
            "clippy.skillless_task.v1",
            "clippy.status-authority-conformance.v1",
            "clippy.stop_reason.v1",
            "clippy.tagged_graph.v1",
            "clippy.task_envelope.v1",
            "clippy.terminal.input_sent.v1",
            "clippy.tool.execution.v1",
            "clippy.wait.v1",
            "clippy.workspace.diff.v1",
            "clippy.workspace.file_reference.v1",
            "clippy.workspace_create_target.v1",
            "clippy.workspace_entry.v1",
            "clippy.workspace_relative_display.v2",
        ]
        .into_iter()
        .collect()
    })
}

fn prp_v1_event_types() -> &'static std::collections::HashSet<&'static str> {
    static TYPES: OnceLock<std::collections::HashSet<&'static str>> = OnceLock::new();
    TYPES.get_or_init(|| {
        [
            "runner.connected",
            "runner.reconnected",
            "runner.reconciled",
            "runner.disconnected",
            "runner.draining",
            "runner.backpressure",
            "runner.suspending",
            "runner.suspended",
            "runner.stopped",
            "runner.diagnostic",
            "runtime.phase.changed",
            "sandbox.metric",
            "workspace.ready",
            "workspace.change.updated",
            "workspace.diff.recorded",
            "workspace.file.referenced",
            "auth.credentials.updated",
            "runtime.activity.recorded",
            "harness.starting",
            "harness.ready",
            "harness.exited",
            "harness.diagnostic",
            "plan.updated",
            "plan.proposed",
            "tool.execution.started",
            "tool.execution.progressed",
            "tool.execution.completed",
            "research.started",
            "research.progressed",
            "research.completed",
            "delegation.started",
            "delegation.updated",
            "delegation.completed",
            "model.route.changed",
            "model.verification.updated",
            "context.compacted",
            "artifact.viewed",
            "artifact.generated",
            "review.mode.changed",
            "hook.started",
            "hook.completed",
            "memory.citation.referenced",
            "safety.review.started",
            "safety.review.completed",
            "terminal.input.sent",
            "wait.started",
            "wait.completed",
            "provider.notice.recorded",
            "session.starting",
            "session.started",
            "session.resuming",
            "session.resumed",
            "session.reconciled",
            "session.updated",
            "session.closed",
            "session.failed",
            "turn.submitted",
            "turn.accepted",
            "turn.started",
            "turn.completed",
            "turn.failed",
            "turn.interrupted",
            "turn.cancelled",
            "item.started",
            "item.delta",
            "item.completed",
            "item.failed",
            "usage.reported",
            "semantic_tool.input",
            "semantic_tool.result",
            "semantic_tool.reconciled",
            "mcp_app.discovered",
            "mcp_app.resource.resolved",
            "mcp_app.initializing",
            "mcp_app.ready",
            "mcp_app.tool_input",
            "mcp_app.tool_result",
            "mcp_app.action.requested",
            "mcp_app.action.resolved",
            "mcp_app.host_context.changed",
            "mcp_app.failed",
            "mcp_app.teardown",
            "runtime_request.created",
            "runtime_request.resolved",
            "runtime_request.expired",
            "runtime_request.cancelled",
            "interaction.request.proposed",
            "interaction.request.materialized",
            "interaction.request.rejected",
            "interaction.response.progressed",
            "interaction.response.resolved",
            "interaction.response.delivered",
            "run.attached",
            "run.detached",
            "run.result.proposed",
            "run.result.accepted",
            "run.result.rejected",
            "attention.request.proposed",
            "attention.request.routed",
            "attention.request.resolved",
            "attention.request.expired",
            "attention.request.superseded",
            "work.assessment.recorded",
            "issue.status.decision.recorded",
            "issue.status.decision.applied",
            "issue.status.decision.rejected",
            "issue.status.decision.superseded",
            "run.terminal",
        ]
        .into_iter()
        .collect()
    })
}

fn prp_v2_event_types() -> &'static std::collections::HashSet<&'static str> {
    static TYPES: OnceLock<std::collections::HashSet<&'static str>> = OnceLock::new();
    TYPES.get_or_init(|| {
        [
            "session.capabilities.updated",
            "session.goal.snapshot",
            "session.goal.updated",
            "session.goal.cleared",
        ]
        .into_iter()
        .collect()
    })
}

const NATIVE_RUN_SPAN_SCHEMA: &str = "clippy.run-performance-span.v1";
const NATIVE_RUN_SPAN_FIELDS: [&str; 2] = ["span", "parentSpan"];

fn native_run_span_names() -> &'static std::collections::HashSet<&'static str> {
    static NAMES: OnceLock<std::collections::HashSet<&'static str>> = OnceLock::new();
    NAMES.get_or_init(|| {
        [
            "agent.turn",
            "environment.acquire",
            "environment.startup",
            "environment.workspace.realize",
            "native.coordinator.claim",
            "native.result.finalize",
            "native.session.execute",
            "provider.session.continuity_break",
            "provider.session.load",
            "provider.session.resume",
            "provider.time_to_first_agent_event",
            "provider.turn.queue",
            "question_response.to_run_created",
            "harness_state.inspect",
            "harness_state.path_check",
            "harness_state.launch_material",
            "provider_pack.select",
            "provider_pack.discover",
            "provider_pack.verify",
            "provider_pack.verify_preinstalled",
            "provider_pack.verify_uploaded",
            "provider_pack.link_preinstalled",
            "provider_pack.clear_stale",
            "provider_pack.upload",
            "runner.artifact.discover",
            "runner.artifact.prepare",
            "runner.prp.authenticate",
            "runner.process.launch",
            "runner.prp.route.register",
            "runner.runtime.stage",
            "runner.session.bootstrap",
            "runner.session.resume",
            "runner.session.startup",
            "runner.transport.connect",
            "runner.transport.selected",
            "runner.turn.submit",
            "task.prepare",
            "task.run",
            "task.provider_session",
            "task.run.measured",
            "task.provider_session.measured",
            "task.settle",
        ]
        .into_iter()
        .collect()
    })
}

const AUDIT_COUNT_PAYLOAD_KEYS: [&str; 12] = [
    "secretsRevoked",
    "secretsRetainedShared",
    "credentialRefsCleared",
    "secretBindingsRemoved",
    "tokenIssuanceHashesCleared",
    "gatewayTokensRevoked",
    // PRP usage.reported metrics count model tokens; they never carry token credential
    // material, so the exemption stays closed to finite numbers.
    "inputTokens",
    "outputTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
    "preTokens",
    "postTokens",
];

fn is_audit_count_field(key: &str, value: &Value) -> bool {
    AUDIT_COUNT_PAYLOAD_KEYS.contains(&key) && value.as_f64().is_some_and(|n| n.is_finite())
}

fn audit_reason_payload_key_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| plain("^authorizationReason$"))
}

fn audit_surface_payload_key_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| plain("^surface$"))
}

fn secret_payload_key_re() -> &'static FancyRegex {
    static RE: OnceLock<FancyRegex> = OnceLock::new();
    RE.get_or_init(|| {
        fancy(&format!(
            "(?i)^(?:{SECRET_FIELD_NAME_PATTERN})(?:_plain|_ref)?$"
        ))
    })
}

fn command_payload_key_re() -> &'static FancyRegex {
    // (^command$|^cmd$|command[-_]?line|resolved[-_]?command|CLIPPY_RESOLVED_COMMAND)
    static RE: OnceLock<FancyRegex> = OnceLock::new();
    RE.get_or_init(|| {
        fancy("(^command$|^cmd$|command[-_]?line|resolved[-_]?command|CLIPPY_RESOLVED_COMMAND)")
    })
}

fn command_args_payload_key_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| plain("^(commandArgs|command_?args|argv)$"))
}

fn cli_secret_flag_re() -> &'static FancyRegex {
    static RE: OnceLock<FancyRegex> = OnceLock::new();
    RE.get_or_init(|| fancy(&format!("^(?i)-{{1,2}}{SECRET_FIELD_NAME_PATTERN}$")))
}

fn json_secret_field_text_re() -> &'static FancyRegex {
    // ((?:"|')?START PATTERN (?:"|')?\s*:\s*(?:"|'))[^"'\`\r\n]+((?:"|'))
    static RE: OnceLock<FancyRegex> = OnceLock::new();
    RE.get_or_init(|| {
        fancy(&format!(
            "(?i)((?:\"|')?{SECRET_FIELD_NAME_START}{SECRET_FIELD_NAME_PATTERN}(?:\"|')?{J_S}:{J_S}(?:\"|'))[^\"'`\r\n]+((?:\"|'))",
            J_S = r"[\t\n\u{b}\u{c}\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]*"
        ))
    })
}

fn escaped_json_secret_field_text_re() -> &'static FancyRegex {
    // ((?:\\")?START PATTERN (?:\\")?\s*:\s*(?:\\"))[^\\\r\n]+((?:\\"))
    static RE: OnceLock<FancyRegex> = OnceLock::new();
    RE.get_or_init(|| {
        fancy(&format!(
            "(?i)((?:\\\\\")?{SECRET_FIELD_NAME_START}{SECRET_FIELD_NAME_PATTERN}(?:\\\\\")?{J_S}:{J_S}(?:\\\\\"))[^\\\\\r\n]+((?:\\\\\"))",
            J_S = r"[\t\n\u{b}\u{c}\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]*"
        ))
    })
}

const SECRET_TEXT_HINTS: [&str; 27] = [
    "api",
    "key",
    "token",
    "auth",
    "bearer",
    "secret",
    "pass",
    "credential",
    "jwt",
    "private",
    "cookie",
    "connectionstring",
    "sk-",
    "sk_live_",
    "sk_test_",
    "rk_live_",
    "rk_test_",
    "ghp_",
    "gho_",
    "ghu_",
    "ghs_",
    "ghr_",
    "github_pat_",
    "xoxb-",
    "xoxp-",
    "xoxa-",
    "glpat-",
];

fn maybe_contains_secret_text(input: &str) -> bool {
    let lower = input.to_lowercase();
    SECRET_TEXT_HINTS.iter().any(|hint| lower.contains(hint)) || input.contains('.')
}

// ---------------------------------------------------------------------------
// The command-text redactor (adapter utilities), including the AWS SigV4
// presigned-url set-aside.
// ---------------------------------------------------------------------------

fn command_cli_secret_option_re() -> &'static FancyRegex {
    // (\B-{1,2}OPTION(?:\s+|=)(["']?))[^\s"'`]+(\2)
    static RE: OnceLock<FancyRegex> = OnceLock::new();
    RE.get_or_init(|| {
        fancy(&format!(
            "(?i)(\\B-{{1,2}}{SECRET_OPTION_NAME_PATTERN_SRC}(?:[\t\n\u{b}\u{c}\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]+|=)([\"']?))[^\\s\"'`]+(\\2)",
        ))
    })
}

fn command_env_secret_assignment_re() -> &'static FancyRegex {
    // (START PATTERN \s*=\s*)(?:(\\["'])([\s\S]*?)\2|(["'])([^"'\`\r\n]*)\4|([^\s"'`]+))
    static RE: OnceLock<FancyRegex> = OnceLock::new();
    RE.get_or_init(|| {
        fancy(&format!(
            "(?i)({SECRET_FIELD_NAME_START}{SECRET_NAME_PATTERN_SRC}[\t\n\u{b}\u{c}\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]*=[\t\n\u{b}\u{c}\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]*)(?:(\\\\[\"'])([\\s\\S]*?)\\2|([\"'])([^\"'`\r\n]*)\\4|([^\\s\"'`]+))"
        ))
    })
}

fn command_authorization_bearer_re() -> &'static FancyRegex {
    static RE: OnceLock<FancyRegex> = OnceLock::new();
    RE.get_or_init(|| fancy(r#"(?i)(\bAuthorization[\t\n\u{b}\u{c}\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]*:[\t\n\u{b}\u{c}\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]*Bearer[\t\n\u{b}\u{c}\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]+)[^\s"'`]+"#))
}

fn command_openai_key_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| plain(r"\bsk-[A-Za-z0-9_-]{12,}\b"))
}

fn command_underscore_secret_key_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| plain(r"\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b"))
}

fn command_github_token_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| plain(r"\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{16,}\b"))
}

fn command_slack_token_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| plain(r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b"))
}

fn command_aws_key_id_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| plain(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b"))
}

fn command_google_api_key_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| plain(r"\bAIza[0-9A-Za-z\-_]{20,}\b"))
}

fn command_gitlab_pat_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| plain(r"\bglpat-[A-Za-z0-9_-]{16,}\b"))
}

fn command_jwt_re() -> &'static FancyRegex {
    static RE: OnceLock<FancyRegex> = OnceLock::new();
    RE.get_or_init(|| {
        fancy(r"\b(?<![A-Za-z0-9_]-*)[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{8,}){2}(?:\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})?\b")
    })
}

fn standalone_secret_token_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        plain(r"\bsk-[A-Za-z0-9_-]{12,}\b|\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{16,}\b|\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b")
    })
}

/// Recognize encoded JSON headers, without treating dotted identifiers as tokens.
pub fn looks_like_credential_jwt(value: &str) -> bool {
    let segments: Vec<&str> = value.split('.').collect();
    if !matches!(segments.len(), 3 | 5) {
        return false;
    }
    for (index, part) in segments.iter().enumerate() {
        // Compact JWE direct encryption has no encrypted-key value.
        if segments.len() == 5 && index == 1 && part.is_empty() {
            continue;
        }
        let shaped = !part.is_empty()
            && part
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
        if !shaped {
            return false;
        }
    }
    if segments[0].starts_with("eyJ") {
        return true;
    }
    decode_atob_base64url(segments[0])
        .and_then(|bytes| parse_json_header(&bytes))
        .unwrap_or_default()
}

/// `atob`: base64 (with the URL-safe letters mapped over) that throws on an impossible
/// length or a stray character, and tolerates missing padding.
fn decode_atob_base64url(text: &str) -> Option<Vec<u8>> {
    let mapped: Vec<u8> = text
        .bytes()
        .map(|b| match b {
            b'-' => Some(b'+'),
            b'_' => Some(b'/'),
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'+' | b'/' => Some(b),
            _ => None,
        })
        .collect::<Option<_>>()?;
    if mapped.len() % 4 == 1 {
        return None;
    }
    let mut out = Vec::with_capacity(mapped.len() / 4 * 3 + 3);
    let value = |b: u8| -> Option<u32> {
        match b {
            b'A'..=b'Z' => Some(u32::from(b - b'A')),
            b'a'..=b'z' => Some(u32::from(b - b'a') + 26),
            b'0'..=b'9' => Some(u32::from(b - b'0') + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    };
    let mut chunk = [0u8; 4];
    let mut filled = 0usize;
    for byte in mapped {
        chunk[filled] = byte;
        filled += 1;
        if filled == 4 {
            let n = (value(chunk[0])? << 18)
                | (value(chunk[1])? << 12)
                | (value(chunk[2])? << 6)
                | value(chunk[3])?;
            out.push((n >> 16) as u8);
            out.push((n >> 8) as u8);
            out.push(n as u8);
            filled = 0;
        }
    }
    match filled {
        0 => {}
        2 => {
            let n = (value(chunk[0])? << 18) | (value(chunk[1])? << 12);
            out.push((n >> 16) as u8);
        }
        3 => {
            let n = (value(chunk[0])? << 18) | (value(chunk[1])? << 12) | (value(chunk[2])? << 6);
            out.push((n >> 16) as u8);
            out.push((n >> 8) as u8);
        }
        _ => return None,
    }
    Some(out)
}

/// `JSON.parse(header)` succeeds and the header is an object with a string `alg`.
fn parse_json_header(bytes: &[u8]) -> Option<bool> {
    // The source decodes to a Latin-1 binary string; JSON.parse then reads it as UTF-16.
    let text: String = bytes.iter().map(|&b| b as char).collect();
    let value: Value = serde_json::from_str(&text).ok()?;
    Some(
        value
            .as_object()
            .is_some_and(|header| header.get("alg").is_some_and(|alg| alg.is_string())),
    )
}

fn contains_standalone_secret_token(value: &str) -> bool {
    if standalone_secret_token_re().is_match(value) {
        return true;
    }
    // A JWT match still has to look like an encoded JSON header to count.
    command_jwt_re()
        .find_iter(value)
        .filter_map(Result::ok)
        .any(|m| looks_like_credential_jwt(m.as_str()))
}

const KEPT_START: char = '\u{e000}';
const KEPT_END: char = '\u{e001}';

fn presigned_url_re() -> &'static FancyRegex {
    static RE: OnceLock<FancyRegex> = OnceLock::new();
    RE.get_or_init(|| fancy(r#"(?i)https://(?:[^\s"'`<>\\]|\\{1,2}u0026)+"#))
}

fn presigned_url_trailing_delimiters_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| plain(r"[)\]}.,;]+$"))
}

fn presigned_query_separator_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| plain(r"(?i)(&|\\{1,2}u0026)"))
}

fn sigv4_credential_raw_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| plain(r"(?i)^X-Amz-Credential=(?:[A-Za-z0-9._~+-]|%(?!2[Ff])[0-9A-Fa-f]{2})+(?:%2F|/)\d{8}(?:%2F|/)[A-Za-z0-9_-]+(?:%2F|/)[A-Za-z0-9_-]+(?:%2F|/)aws4_request$"))
}

fn sigv4_credential_decoded_value_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        plain(r"^[A-Za-z0-9._~+-]+/\d{8}/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+/aws4_request$")
    })
}

fn sigv4_security_token_raw_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| plain(r"(?i)^X-Amz-Security-Token=(?:[A-Za-z0-9+/._~-]|%[0-9A-Fa-f]{2})+=*$"))
}

fn sigv4_security_token_decoded_value_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| plain(r"^[A-Za-z0-9+/._~-]+=*$"))
}

const MAX_PERCENT_DECODE_PASSES: usize = 4;

/// `decodeURIComponent`, which throws on a stray `%` and on malformed UTF-8.
fn decode_uri_component(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut index = 0usize;
    while index < bytes.len() {
        if bytes[index] != b'%' {
            out.push(bytes[index]);
            index += 1;
            continue;
        }
        let hex = |offset: usize| -> Option<u8> {
            let b = *bytes.get(offset)?;
            match b {
                b'0'..=b'9' => Some(b - b'0'),
                b'a'..=b'f' => Some(b - b'a' + 10),
                b'A'..=b'F' => Some(b - b'A' + 10),
                _ => None,
            }
        };
        let high = hex(index + 1)?;
        let low = hex(index + 2)?;
        out.push(high * 16 + low);
        index += 3;
    }
    String::from_utf8(out).ok()
}

fn decode_query_value_variants(raw_value: &str) -> Option<Vec<String>> {
    let mut variants = vec![raw_value.to_owned()];
    let mut current = raw_value.to_owned();
    for _ in 0..MAX_PERCENT_DECODE_PASSES {
        if !current.contains('%') {
            return Some(variants);
        }
        let decoded = decode_uri_component(&current)?;
        if decoded == current {
            return Some(variants);
        }
        variants.push(decoded.clone());
        current = decoded;
    }
    // Deeply nested percent-encoding is obfuscation: fail closed.
    if current.contains('%') {
        None
    } else {
        Some(variants)
    }
}

fn is_sigv4_presigned_query(parameters: &[&str]) -> bool {
    let has = |predicate: &dyn Fn(&&str) -> bool| parameters.iter().any(predicate);
    has(&|p: &&str| plain(r"(?i)^X-Amz-Algorithm=AWS4-HMAC-SHA256$").is_match(p))
        && has(&|p: &&str| sigv4_credential_raw_re().is_match(p))
        && has(&|p: &&str| plain(r"(?i)^X-Amz-Date=\d{8}T\d{6}Z$").is_match(p))
        && has(&|p: &&str| plain(r"(?i)^X-Amz-Expires=\d+$").is_match(p))
        && has(&|p: &&str| plain(r"(?i)^X-Amz-SignedHeaders=[^=&\s]+$").is_match(p))
        && has(&|p: &&str| plain(r"(?i)^X-Amz-Signature=[0-9a-f]{64}$").is_match(p))
}

fn is_kept_sigv4_parameter(part: &str, contains_secret_token: &dyn Fn(&str) -> bool) -> bool {
    let is_credential = sigv4_credential_raw_re().is_match(part);
    let is_security_token = !is_credential && sigv4_security_token_raw_re().is_match(part);
    if !is_credential && !is_security_token {
        return false;
    }
    let Some(equals) = part.find('=') else {
        return false;
    };
    let raw_value = &part[equals + 1..];
    let Some(variants) = decode_query_value_variants(raw_value) else {
        return false;
    };
    let final_decoded = variants.last().map(String::as_str).unwrap_or(raw_value);
    let decoded_shape_ok = if is_credential {
        sigv4_credential_decoded_value_re().is_match(final_decoded)
    } else {
        sigv4_security_token_decoded_value_re().is_match(final_decoded)
    };
    if !decoded_shape_ok {
        return false;
    }
    !variants
        .iter()
        .any(|variant| contains_secret_token(variant))
}

/// Split a query string on `&` or an escaped `\u0026`, keeping each separator (they land at
/// odd indices, like a capture-group `String.split`).
fn split_query_keeping_separators(query: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut copied_through = 0usize;
    let re = presigned_query_separator_re();
    for m in re.find_iter(query) {
        if m.end() == m.start() {
            continue;
        }
        parts.push(query[copied_through..m.start()].to_owned());
        parts.push(query[m.start()..m.end()].to_owned());
        copied_through = m.end();
    }
    parts.push(query[copied_through..].to_owned());
    parts
}

struct PresignedUrlParts {
    url: String,
    query_start: usize,
    parts: Vec<String>,
    trailing: String,
}

fn split_presigned_url_candidate(matched: &str) -> Option<PresignedUrlParts> {
    let trailing = presigned_url_trailing_delimiters_re()
        .find(matched)
        .map(|m| m.as_str().to_owned())
        .unwrap_or_default();
    let url = if trailing.is_empty() {
        matched.to_owned()
    } else {
        matched[..matched.len() - trailing.len()].to_owned()
    };
    let query_start = url.find('?')?;
    let parts = split_query_keeping_separators(&url[query_start + 1..]);
    let even: Vec<&str> = parts
        .iter()
        .enumerate()
        .filter(|(i, _)| i % 2 == 0)
        .map(|(_, p)| p.as_str())
        .collect();
    if !is_sigv4_presigned_query(&even) {
        return None;
    }
    Some(PresignedUrlParts {
        url,
        query_start,
        parts,
        trailing,
    })
}

fn contains_sigv4_signature(text: &str) -> bool {
    text.to_lowercase().contains("x-amz-signature=")
}

/// Inside a complete SigV4 query, the `X-Amz-Credential` and `X-Amz-Security-Token` values a
/// tool returns on purpose are set aside behind private-use placeholders; everything else is
/// redacted as before. The returned closure puts the set-aside values back.
/// What the SigV4 guard hands back: the marked-up text and the closure that restores the
/// set-aside values.
type SigV4Protect = (String, Box<dyn Fn(&str) -> String>);

fn protect_sigv4_presigned_url_parameters(
    text: &str,
    contains_secret_token: &dyn Fn(&str) -> bool,
) -> SigV4Protect {
    if !contains_sigv4_signature(text) || text.contains(KEPT_START) || text.contains(KEPT_END) {
        return (text.to_owned(), Box::new(|redacted| redacted.to_owned()));
    }
    let mut kept: Vec<String> = Vec::new();
    let re = presigned_url_re();
    let mut out = String::with_capacity(text.len());
    let mut copied_through = 0usize;
    let mut search_from = 0usize;
    while let Ok(Some(m)) = re.find_from_pos(text, search_from) {
        if m.end() == m.start() {
            search_from += 1;
            continue;
        }
        let matched = m.as_str();
        let Some(parsed) = split_presigned_url_candidate(matched) else {
            search_from = m.end();
            continue;
        };
        out.push_str(&text[copied_through..m.start()]);
        out.push_str(&parsed.url[..parsed.query_start + 1]);
        for (index, part) in parsed.parts.iter().enumerate() {
            if index % 2 == 0 && is_kept_sigv4_parameter(part, contains_secret_token) {
                out.push(KEPT_START);
                out.push_str(&(kept.len()).to_string());
                out.push(KEPT_END);
                kept.push(part.clone());
            } else {
                out.push_str(part);
            }
        }
        out.push_str(&parsed.trailing);
        copied_through = m.end();
        search_from = m.end();
    }
    out.push_str(&text[copied_through..]);
    (
        out,
        Box::new(move |redacted: &str| {
            if kept.is_empty() {
                return redacted.to_owned();
            }
            let mut out = String::with_capacity(redacted.len());
            let mut chars = redacted.char_indices().peekable();
            while let Some((_, c)) = chars.next() {
                if c == KEPT_START {
                    let mut digits = String::new();
                    let mut end_reached = false;
                    for (_, d) in chars.by_ref() {
                        if d == KEPT_END {
                            end_reached = true;
                            break;
                        }
                        digits.push(d);
                    }
                    if !end_reached {
                        continue;
                    }
                    match digits.parse::<usize>() {
                        Ok(index) if index < kept.len() => out.push_str(&kept[index]),
                        _ => {
                            out.push(KEPT_START);
                            out.push_str(&digits);
                            out.push(KEPT_END);
                        }
                    }
                } else {
                    out.push(c);
                }
            }
            out
        }),
    )
}

fn redact_set_aside_command_text(command: &str, redacted_value: &str) -> String {
    let step = replace_with_captures(command_authorization_bearer_re(), command, |caps| {
        format!("{}{}", caps.group(1), redacted_value)
    });
    let step = replace_with_captures(command_cli_secret_option_re(), &step, |caps| {
        format!("{}{}{}", caps.group(1), redacted_value, caps.group(3))
    });
    let step = replace_with_captures(command_env_secret_assignment_re(), &step, |caps| {
        let prefix = caps.group(1);
        let quote = if caps.raw_group(2).is_some() {
            Some(caps.group(2))
        } else if caps.raw_group(4).is_some() {
            Some(caps.group(4))
        } else {
            None
        };
        match quote {
            Some(quote) => format!("{prefix}{quote}{redacted_value}{quote}"),
            None => format!("{prefix}{redacted_value}"),
        }
    });
    let step = command_openai_key_re()
        .replace_all(&step, redacted_value)
        .into_owned();
    let step = command_underscore_secret_key_re()
        .replace_all(&step, redacted_value)
        .into_owned();
    let step = command_github_token_re()
        .replace_all(&step, redacted_value)
        .into_owned();
    let step = command_slack_token_re()
        .replace_all(&step, redacted_value)
        .into_owned();
    let step = command_aws_key_id_re()
        .replace_all(&step, redacted_value)
        .into_owned();
    let step = command_google_api_key_re()
        .replace_all(&step, redacted_value)
        .into_owned();
    let step = command_gitlab_pat_re()
        .replace_all(&step, redacted_value)
        .into_owned();
    replace_with_captures(command_jwt_re(), &step, |caps| {
        if looks_like_credential_jwt(caps.group(0)) {
            redacted_value.to_owned()
        } else {
            caps.group(0).to_owned()
        }
    })
}

/// Redact secrets from an untrusted command string: shell assignments, CLI secret options,
/// bearer headers, common token shapes.
pub fn redact_command_text(command: &str) -> String {
    redact_command_text_with(command, REDACTED_EVENT_VALUE)
}

fn redact_command_text_with(command: &str, redacted_value: &str) -> String {
    if !maybe_contains_secret_text(command) {
        return command.to_owned();
    }
    let (text, restore) =
        protect_sigv4_presigned_url_parameters(command, &contains_standalone_secret_token);
    restore(&redact_set_aside_command_text(&text, redacted_value))
}

// ---------------------------------------------------------------------------
// Credential text inside diagnostic strings (the server-side text scanner).
// ---------------------------------------------------------------------------

fn inline_whitespace_end(chars: &[char], start: usize) -> usize {
    let mut index = start;
    while index < chars.len() && (chars[index] == ' ' || chars[index] == '\t') {
        index += 1;
    }
    index
}

#[derive(Clone, Copy, PartialEq)]
enum Boundary {
    Hard,
    Line,
    Provisional,
    Unsafe,
}

fn quoted_value_boundary(chars: &[char], index: usize) -> Boundary {
    let boundary = match chars.get(index) {
        Some(&c) => c,
        None => return Boundary::Hard,
    };
    if matches!(boundary, ',' | ';' | '&' | ')' | '}' | ']') {
        return Boundary::Hard;
    }
    if boundary == '\r' || boundary == '\n' {
        return Boundary::Line;
    }
    if is_js_space(boundary) {
        return Boundary::Provisional;
    }
    Boundary::Unsafe
}

fn is_trusted_quoted_value_boundary(chars: &[char], index: usize) -> bool {
    matches!(
        quoted_value_boundary(chars, index),
        Boundary::Hard | Boundary::Provisional
    )
}

fn starts_independent_credential_line(chars: &[char], index: usize) -> bool {
    if chars.get(index) != Some(&'\r') && chars.get(index) != Some(&'\n') {
        return false;
    }
    let mut line_start = index + 1;
    if chars.get(index) == Some(&'\r') && chars.get(line_start) == Some(&'\n') {
        line_start += 1;
    }
    let mut line_end = chars.len();
    if let Some(candidate) = chars[line_start..]
        .iter()
        .position(|c| *c == '\r' || *c == '\n')
    {
        line_end = line_start + candidate;
    }
    let line: String = chars[line_start..line_end]
        .iter()
        .collect::<String>()
        .trim_start()
        .to_lowercase();
    let words: Vec<&str> = line.split([' ', '\t']).filter(|w| !w.is_empty()).collect();
    (words.first() == Some(&"bearer") && words.len() >= 2)
        || (words.first() == Some(&"request")
            && words.get(1) == Some(&"failed")
            && words.get(2) == Some(&"with")
            && words.get(3) == Some(&"bearer")
            && words.len() >= 5)
}

fn raw_quoted_value_end(chars: &[char], start: usize, quote: char) -> usize {
    let end = chars.len();
    let mut provisional_end: Option<usize> = None;
    let mut unsafe_after_provisional = false;
    let mut index = start + 1;
    while index < end {
        if chars[index] == '\\' {
            index += 2;
            continue;
        }
        if chars[index] == quote {
            let candidate_end = index + 1;
            match quoted_value_boundary(chars, candidate_end) {
                Boundary::Hard => return candidate_end,
                Boundary::Provisional => {
                    provisional_end = Some(candidate_end);
                    unsafe_after_provisional = false;
                }
                Boundary::Line if starts_independent_credential_line(chars, candidate_end) => {
                    return candidate_end;
                }
                Boundary::Line => {
                    provisional_end = None;
                    unsafe_after_provisional = true;
                }
                Boundary::Unsafe => unsafe_after_provisional = true,
            }
        }
        index += 1;
    }
    // Whitespace normally separates safe trailing context, so retain a final provisional
    // delimiter when no later quote contradicts it. Literal newlines can occur inside
    // provider-controlled credentials, so an unterminated malformed value fails closed
    // through the complete bounded diagnostic.
    match provisional_end {
        Some(candidate) if !unsafe_after_provisional => candidate,
        _ => end,
    }
}

fn escaped_quoted_value_end(chars: &[char], start: usize, quote: char) -> usize {
    let end = chars.len();
    let mut provisional_end: Option<usize> = None;
    let mut unsafe_after_provisional = false;
    let mut index = start + 2;
    while index < end {
        if chars[index] != '\\' {
            index += 1;
            continue;
        }
        let mut after_slashes = index + 1;
        while after_slashes < end && chars[after_slashes] == '\\' {
            after_slashes += 1;
        }
        if chars.get(after_slashes) != Some(&quote) {
            index = after_slashes;
            continue;
        }
        // A serialized outer quote has one slash. Three or more slashes encode a quote nested
        // inside that value, so keep scanning for the outer delimiter.
        if after_slashes - index == 1 {
            let candidate_end = after_slashes + 1;
            match quoted_value_boundary(chars, candidate_end) {
                Boundary::Hard => return candidate_end,
                Boundary::Provisional => {
                    provisional_end = Some(candidate_end);
                    unsafe_after_provisional = false;
                }
                Boundary::Line if starts_independent_credential_line(chars, candidate_end) => {
                    return candidate_end;
                }
                Boundary::Line => {
                    provisional_end = None;
                    unsafe_after_provisional = true;
                }
                Boundary::Unsafe => unsafe_after_provisional = true,
            }
        }
        index = after_slashes + 1;
    }
    match provisional_end {
        Some(candidate) if !unsafe_after_provisional => candidate,
        _ => end,
    }
}

fn escaped_quote_at(chars: &[char], index: usize) -> Option<char> {
    if chars.get(index) != Some(&'\\') {
        return None;
    }
    match chars.get(index + 1) {
        Some('"') => Some('"'),
        Some('\'') => Some('\''),
        _ => None,
    }
}

fn credential_end_after_quoted_delimiter(chars: &[char], quoted_end: usize) -> usize {
    if is_trusted_quoted_value_boundary(chars, quoted_end) {
        return quoted_end;
    }
    if starts_independent_credential_line(chars, quoted_end) {
        return quoted_end;
    }
    // A closing delimiter followed immediately by more token bytes is not a trustworthy
    // credential boundary (`"abc"defg`). Once a diagnostic is malformed this way, whitespace
    // is not a safe boundary either, so fail closed through the rest of it.
    chars.len()
}

struct CredentialRange {
    start: usize,
    end: usize,
    replacement: String,
}

fn chars_to_string(chars: &[char]) -> String {
    chars.iter().collect()
}

fn starts_scheme_word(chars: &[char]) -> bool {
    // /^(?:Bearer|Basic)\b/i
    let lower: Vec<char> = chars
        .iter()
        .take(6)
        .map(|c| c.to_ascii_lowercase())
        .collect();
    let scheme_len = if lower.starts_with(&['b', 'e', 'a', 'r', 'e', 'r']) {
        6
    } else if lower.starts_with(&['b', 'a', 's', 'i', 'c']) {
        5
    } else {
        return false;
    };
    match chars.get(scheme_len) {
        None => true,
        Some(&c) => !(c.is_alphanumeric() || c == '_'),
    }
}

fn authorization_credential_range(chars: &[char], word_end: usize) -> Option<CredentialRange> {
    let mut value_start = word_end;

    // JSON and serialized JSON close the quoted key before the colon. Treat a quote as part
    // of the key only when a colon follows it; otherwise it opens a header value such as
    // `Authorization "Bearer ..."`.
    let key_quote_width = match chars.get(value_start) {
        Some('"') | Some('\'') => 1,
        _ if escaped_quote_at(chars, value_start).is_some() => 2,
        _ => 0,
    };
    if key_quote_width > 0 {
        let possible_colon = inline_whitespace_end(chars, value_start + key_quote_width);
        if chars.get(possible_colon) == Some(&':') {
            value_start = possible_colon;
        }
    }

    value_start = inline_whitespace_end(chars, value_start);
    if matches!(chars.get(value_start), Some(':') | Some('=')) {
        value_start = inline_whitespace_end(chars, value_start + 1);
    }

    if let Some(&raw_value_quote) = chars.get(value_start)
        && (raw_value_quote == '"' || raw_value_quote == '\'')
    {
        let quoted_end = raw_quoted_value_end(chars, value_start, raw_value_quote);
        let content = chars[value_start + 1..quoted_end.saturating_sub(1).max(value_start + 1)]
            .iter()
            .collect::<String>()
            .trim_start()
            .to_lowercase();
        if !(content.starts_with("bearer") || content.starts_with("basic")) {
            return None;
        }
        // The \b in the scheme check still applies after the trimmed prefix.
        let after_scheme = content[if content.starts_with("bearer") { 6 } else { 5 }..]
            .chars()
            .next();
        let word_boundary = match after_scheme {
            None => true,
            Some(c) => !(c.is_alphanumeric() || c == '_'),
        };
        if !word_boundary {
            return None;
        }
        return Some(CredentialRange {
            start: value_start,
            end: credential_end_after_quoted_delimiter(chars, quoted_end),
            replacement: format!("{raw_value_quote}{REDACTED_EVENT_VALUE}{raw_value_quote}"),
        });
    }

    if let Some(escaped_value_quote) = escaped_quote_at(chars, value_start) {
        let quoted_end = escaped_quoted_value_end(chars, value_start, escaped_value_quote);
        let content = chars[value_start + 2..quoted_end.saturating_sub(2).max(value_start + 2)]
            .iter()
            .collect::<String>()
            .trim_start()
            .to_lowercase();
        if !(content.starts_with("bearer") || content.starts_with("basic")) {
            return None;
        }
        let after_scheme = content[if content.starts_with("bearer") { 6 } else { 5 }..]
            .chars()
            .next();
        let word_boundary = match after_scheme {
            None => true,
            Some(c) => !(c.is_alphanumeric() || c == '_'),
        };
        if !word_boundary {
            return None;
        }
        let delimiter = format!("\\{escaped_value_quote}");
        return Some(CredentialRange {
            start: value_start,
            end: credential_end_after_quoted_delimiter(chars, quoted_end),
            replacement: format!("{delimiter}{REDACTED_EVENT_VALUE}{delimiter}"),
        });
    }

    let rest: Vec<char> = chars[value_start.min(chars.len())..].to_vec();
    if !starts_scheme_word(&rest) {
        return None;
    }
    let lower_prefix: String = rest.iter().take(6).collect::<String>().to_lowercase();
    let scheme_len = if lower_prefix.starts_with("bearer") {
        6
    } else {
        5
    };
    let credential_start = inline_whitespace_end(chars, value_start + scheme_len);
    if credential_start == value_start + scheme_len {
        return None;
    }
    if credential_start >= chars.len() || matches!(chars[credential_start], '\r' | '\n') {
        return None;
    }

    let end = match chars.get(credential_start) {
        Some(&q) if q == '"' || q == '\'' => credential_end_after_quoted_delimiter(
            chars,
            raw_quoted_value_end(chars, credential_start, q),
        ),
        _ if escaped_quote_at(chars, credential_start).is_some() => {
            let quote = escaped_quote_at(chars, credential_start).unwrap_or('"');
            credential_end_after_quoted_delimiter(
                chars,
                escaped_quoted_value_end(chars, credential_start, quote),
            )
        }
        _ => {
            // Embedded quote/backtick bytes do not make an unquoted credential safe; consume
            // them through the next structural or whitespace boundary.
            let mut end = credential_start;
            while end < chars.len()
                && !(is_js_space(chars[end]) || matches!(chars[end], ',' | ';' | '}' | ']'))
            {
                end += 1;
            }
            end
        }
    };
    Some(CredentialRange {
        start: value_start,
        end,
        replacement: REDACTED_EVENT_VALUE.to_owned(),
    })
}

fn authorization_word_re() -> &'static FancyRegex {
    static RE: OnceLock<FancyRegex> = OnceLock::new();
    RE.get_or_init(|| {
        // Compound diagnostic labels such as proxyAuthorization count while the value parser
        // still requires a Basic/Bearer scheme before redacting.
        fancy(r"(?i)(?<![A-Za-z0-9_-])[A-Za-z0-9_-]*Authorization[A-Za-z0-9_-]*\b")
    })
}

fn redact_authorization_credentials(input: &str) -> String {
    let chars: Vec<char> = input.chars().collect();
    let re = authorization_word_re();
    let mut parts: Vec<String> = Vec::new();
    let mut copied_through = 0usize;
    let mut search_from = 0usize;
    while let Ok(Some(matched)) = re.find_from_pos(input, search_from) {
        let end = matched.end();
        let range = authorization_credential_range(&chars, end);
        match range {
            Some(range) if range.start >= copied_through => {
                parts.push(chars_to_string(&chars[copied_through..range.start]));
                parts.push(range.replacement);
                copied_through = range.end;
                search_from = range.end;
            }
            _ => {
                search_from = end;
            }
        }
        if search_from >= input.len() {
            break;
        }
    }
    if copied_through == 0 {
        return input.to_owned();
    }
    parts.push(chars_to_string(&chars[copied_through..]));
    parts.concat()
}

fn standalone_bearer_re() -> &'static FancyRegex {
    static RE: OnceLock<FancyRegex> = OnceLock::new();
    RE.get_or_init(|| fancy(r"(?i)\bBearer\b"))
}

fn trailing_punctuation_word_re() -> &'static Regex {
    // Known authentication terms after bearer stay, unless explicitly quoted.
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        plain(
            r"(?i)^(?:tokens?|authentication|authorization|credentials?|schemes?|flows?)[.,;:!?]?$",
        )
    })
}

fn redact_standalone_bearer_credentials(input: &str) -> String {
    let chars: Vec<char> = input.chars().collect();
    let re = standalone_bearer_re();
    let mut parts: Vec<String> = Vec::new();
    let mut copied_through = 0usize;
    let mut search_from = 0usize;
    while let Ok(Some(matched)) = re.find_from_pos(input, search_from) {
        let word_end = matched.end();
        let credential_start = inline_whitespace_end(&chars, word_end);
        if credential_start == word_end
            || credential_start >= chars.len()
            || matches!(chars[credential_start], '\r' | '\n')
        {
            search_from = word_end;
            if search_from >= input.len() {
                break;
            }
            continue;
        }

        let (end, replacement) = match chars.get(credential_start) {
            Some(&raw_quote) if raw_quote == '"' || raw_quote == '\'' => (
                credential_end_after_quoted_delimiter(
                    &chars,
                    raw_quoted_value_end(&chars, credential_start, raw_quote),
                ),
                format!("{raw_quote}{REDACTED_EVENT_VALUE}{raw_quote}"),
            ),
            _ if escaped_quote_at(&chars, credential_start).is_some() => {
                let quote = escaped_quote_at(&chars, credential_start).unwrap_or('"');
                (
                    credential_end_after_quoted_delimiter(
                        &chars,
                        escaped_quoted_value_end(&chars, credential_start, quote),
                    ),
                    format!("\\{quote}{REDACTED_EVENT_VALUE}\\{quote}"),
                )
            }
            _ => {
                let mut end = credential_start;
                while end < chars.len()
                    && !(is_js_space(chars[end]) || matches!(chars[end], ',' | ';' | '}' | ']'))
                {
                    end += 1;
                }
                (end, REDACTED_EVENT_VALUE.to_owned())
            }
        };

        let candidate: String = chars[credential_start..end].iter().collect();
        // Preserve known authentication terms after bearer, unless explicitly quoted. Named
        // Authorization fields are already handled independently above.
        if trailing_punctuation_word_re().is_match(&candidate) {
            search_from = word_end;
            if search_from >= input.len() {
                break;
            }
            continue;
        }
        if credential_start < copied_through {
            search_from = word_end;
            if search_from >= input.len() {
                break;
            }
            continue;
        }
        parts.push(chars_to_string(&chars[copied_through..credential_start]));
        parts.push(replacement);
        copied_through = end;
        search_from = end;
        if search_from >= input.len() {
            break;
        }
    }
    if copied_through == 0 {
        return input.to_owned();
    }
    parts.push(chars_to_string(&chars[copied_through..]));
    parts.concat()
}

struct Captured<'a> {
    groups: Vec<Option<&'a str>>,
}

impl Captured<'_> {
    fn group(&self, index: usize) -> &str {
        self.raw_group(index).unwrap_or("")
    }

    fn raw_group(&self, index: usize) -> Option<&str> {
        self.groups.get(index).copied().flatten()
    }
}

/// `String.replace(re, fn)` for a global regex: each match's replacement, gaps copied.
fn replace_with_captures(
    re: &FancyRegex,
    text: &str,
    replacement: impl Fn(&Captured<'_>) -> String,
) -> String {
    let mut out = String::with_capacity(text.len());
    let mut copied_through = 0usize;
    let mut search_from = 0usize;
    while let Ok(Some(captures)) = re.captures_from_pos(text, search_from) {
        let matched = captures.get(0);
        let Some(m) = matched else { break };
        let (start, end) = (m.start(), m.end());
        if end == start {
            // Zero-length match: copy the char and advance, like lastIndex += 1.
            if let Some(c) = text[start..].chars().next() {
                let next = start + c.len_utf8();
                out.push_str(&text[copied_through..next]);
                copied_through = next;
                search_from = next;
                continue;
            }
            break;
        }
        let groups = (0..captures.len())
            .map(|index| captures.get(index).map(|g| g.as_str()))
            .collect::<Vec<Option<&str>>>();
        let captured = Captured { groups };
        out.push_str(&text[copied_through..start]);
        out.push_str(&replacement(&captured));
        copied_through = end;
        search_from = end;
        if search_from >= text.len() {
            break;
        }
    }
    out.push_str(&text[copied_through..]);
    out
}

/// Redact secrets from an untrusted diagnostic string: the command redaction handles shell
/// assignments, CLI secret options, bearer headers and common token shapes; the JSON and
/// escaped-JSON secret fields then cover serialized errors such as `{"token":"opaque-value"}`.
pub fn redact_sensitive_text(input: &str) -> String {
    if !maybe_contains_secret_text(input) {
        return input.to_owned();
    }
    let scanned = redact_standalone_bearer_credentials(&redact_authorization_credentials(input));
    let scanned = replace_with_captures(json_secret_field_text_re(), &scanned, |caps| {
        format!("{}{REDACTED_EVENT_VALUE}{}", caps.group(1), caps.group(2))
    });
    let scanned = replace_with_captures(escaped_json_secret_field_text_re(), &scanned, |caps| {
        format!("{}{REDACTED_EVENT_VALUE}{}", caps.group(1), caps.group(2))
    });
    redact_command_text_with(&scanned, REDACTED_EVENT_VALUE)
}

// ---------------------------------------------------------------------------
// The payload sanitizer.
// ---------------------------------------------------------------------------

fn is_plain_object(value: &Value) -> bool {
    value.is_object()
}

const SECRET_REFERENCE_ID_RE_SRC: &str =
    "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
const USER_SECRET_KEY_RE_SRC: &str = "^[A-Za-z0-9_.-]{1,120}$";
const PROJECTION_ALLOWLIST_KEY_RE_SRC: &str = "^[A-Za-z0-9_-]{1,80}\\.[A-Za-z0-9_-]{1,80}$";

fn safe_secret_version(value: &Value) -> Option<Value> {
    if value == "latest" {
        return Some(value.clone());
    }
    match value.as_i64() {
        // `Number.isInteger(value) && value > 0`
        Some(n) if n > 0 => Some(value.clone()),
        Some(_) => None,
        None => value
            .as_f64()
            .filter(|f| f.is_finite() && f.fract() == 0.0 && *f > 0.0)
            .map(|_| value.clone()),
    }
}

fn is_secret_ref_binding(value: &Value) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    object.get("type").and_then(Value::as_str) == Some("secret_ref")
        && object
            .get("secretId")
            .and_then(Value::as_str)
            .is_some_and(|id| plain(SECRET_REFERENCE_ID_RE_SRC).is_match(id))
}

fn is_user_secret_ref_binding(value: &Value) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    object.get("type").and_then(Value::as_str) == Some("user_secret_ref")
        && object
            .get("key")
            .and_then(Value::as_str)
            .is_some_and(|key| {
                plain(USER_SECRET_KEY_RE_SRC).is_match(key) && redact_sensitive_text(key) == key
            })
}

fn is_plain_binding(value: &Value) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    object.get("type").and_then(Value::as_str) == Some("plain") && object.contains_key("value")
}

fn sanitize_command_args(args: &[Value]) -> Vec<Value> {
    let mut redact_next = false;
    args.iter()
        .map(|arg| {
            if redact_next {
                redact_next = false;
                return Value::String(REDACTED_EVENT_VALUE.to_owned());
            }
            let Some(text) = arg.as_str() else {
                return sanitize_value(arg);
            };
            let trimmed = text.trim();
            if cli_secret_flag_re().is_match(trimmed).unwrap_or(false) {
                redact_next = true;
                return arg.clone();
            }
            Value::String(redact_sensitive_text(text))
        })
        .collect()
}

fn is_known_prp_event_discriminator(container: &Map<String, Value>, value: &Value) -> bool {
    let Some(event_type) = value.as_str() else {
        return false;
    };
    let schema_version = container.get("schemaVersion").and_then(|v| match v {
        Value::Number(n) => n.as_f64(),
        _ => None,
    });
    let schema = container.get("schema").and_then(Value::as_str);
    let v1 = schema == Some("clippy.prp.event.v1")
        && schema_version == Some(1.0)
        && prp_v1_event_types().contains(event_type);
    let v2 = schema == Some("clippy.prp.event.v2")
        && schema_version == Some(2.0)
        && (prp_v1_event_types().contains(event_type) || prp_v2_event_types().contains(event_type));
    v1 || v2
}

fn is_schema_discriminator(key: &str, value: &Value) -> bool {
    SCHEMA_FIELDS.contains(&key)
        && value
            .as_str()
            .is_some_and(|id| public_schema_ids().contains(id))
}

fn is_credential_shaped_object_key(key: &str) -> bool {
    if looks_like_credential_token(key) {
        return true;
    }
    if let Some(rest) = key.strip_prefix("access.") {
        return looks_like_credential_token(rest);
    }
    false
}

fn allocate_redacted_key(
    allocator: &mut Option<(bool, u32)>,
    existing_keys: &Map<String, Value>,
) -> String {
    let base = REDACTED_EVENT_VALUE.to_owned();
    let Some((used_base, next_suffix)) = allocator.as_mut() else {
        *allocator = Some((false, 2));
        let Some((used_base, next_suffix)) = allocator.as_mut() else {
            unreachable!("just inserted");
        };
        return allocate_step(used_base, next_suffix, existing_keys, &base);
    };
    allocate_step(used_base, next_suffix, existing_keys, &base)
}

fn allocate_step(
    used_base: &mut bool,
    next_suffix: &mut u32,
    existing_keys: &Map<String, Value>,
    base: &str,
) -> String {
    if !*used_base {
        *used_base = true;
        if !existing_keys.contains_key(base) {
            return base.to_owned();
        }
    }
    loop {
        let candidate = format!("{base}_{next_suffix}");
        *next_suffix += 1;
        if !existing_keys.contains_key(&candidate) {
            return candidate;
        }
    }
}

/// `Object.entries(record)` coerces non-objects first: arrays become index-keyed objects,
/// strings become per-code-unit-keyed objects, other primitives become `{}`.
pub fn sanitize_record(record: &Value) -> Value {
    let coerced = match record {
        Value::Null => return record.clone(),
        Value::Array(items) => {
            let mut coerced = Map::new();
            for (index, item) in items.iter().enumerate() {
                coerced.insert(index.to_string(), item.clone());
            }
            Value::Object(coerced)
        }
        Value::String(text) => {
            let mut coerced = Map::new();
            let mut unit = 0usize;
            for c in text.chars() {
                coerced.insert(unit.to_string(), Value::String(c.to_string()));
                unit += c.len_utf16();
            }
            Value::Object(coerced)
        }
        other if !other.is_object() => Value::Object(Map::new()),
        other => other.clone(),
    };
    let Some(entries) = coerced.as_object() else {
        return coerced;
    };
    let mut allocator: Option<(bool, u32)> = None;
    let mut redacted = Map::new();
    for (key, value) in entries {
        if is_credential_shaped_object_key(key) {
            let safe_key = allocate_redacted_key(&mut allocator, entries);
            if is_secret_ref_binding(value) || is_user_secret_ref_binding(value) {
                redacted.insert(safe_key, sanitize_value(value));
            } else if is_plain_binding(value) {
                redacted.insert(
                    safe_key,
                    serde_json::json!({ "type": "plain", "value": REDACTED_EVENT_VALUE }),
                );
            } else {
                redacted.insert(safe_key, Value::String(REDACTED_EVENT_VALUE.to_owned()));
            }
            continue;
        }
        if command_args_payload_key_re().is_match(key) && value.is_array() {
            let Some(items) = value.as_array() else {
                unreachable!("checked is_array above");
            };
            redacted.insert(key.to_owned(), Value::Array(sanitize_command_args(items)));
            continue;
        }
        if command_payload_key_re().is_match(key).unwrap_or(false) && value.is_string() {
            redacted.insert(
                key.to_owned(),
                Value::String(redact_sensitive_text(value.as_str().unwrap_or_default())),
            );
            continue;
        }
        let secret_named = secret_payload_key_re().is_match(key).unwrap_or(false)
            || AUDIT_COUNT_PAYLOAD_KEYS.contains(&key.as_str());
        if secret_named
            && !audit_reason_payload_key_re().is_match(key)
            && !is_audit_count_field(key, value)
        {
            if is_secret_ref_binding(value) {
                redacted.insert(key.to_owned(), sanitize_value(value));
                continue;
            }
            if is_user_secret_ref_binding(value) {
                redacted.insert(key.to_owned(), sanitize_value(value));
                continue;
            }
            if is_plain_binding(value) {
                redacted.insert(
                    key.to_owned(),
                    serde_json::json!({ "type": "plain", "value": REDACTED_EVENT_VALUE }),
                );
                continue;
            }
            redacted.insert(
                key.to_owned(),
                Value::String(REDACTED_EVENT_VALUE.to_owned()),
            );
            continue;
        }
        // Preserve public protocol identities before scanning diagnostic values.
        if is_known_prp_event_discriminator(entries, value) {
            redacted.insert(key.to_owned(), value.clone());
            continue;
        }
        if is_schema_discriminator(key, value) {
            redacted.insert(key.to_owned(), value.clone());
            continue;
        }
        if audit_surface_payload_key_re().is_match(key) && value.is_string() {
            redacted.insert(
                key.to_owned(),
                Value::String(redact_sensitive_text(value.as_str().unwrap_or_default())),
            );
            continue;
        }
        if let Some(text) = value.as_str()
            && looks_like_credential_jwt(text)
            && !is_public_executor_tool_selector(text)
            && !is_schema_discriminator(key, value)
        {
            redacted.insert(
                key.to_owned(),
                Value::String(REDACTED_EVENT_VALUE.to_owned()),
            );
            continue;
        }
        redacted.insert(key.to_owned(), sanitize_value(value));
    }
    Value::Object(redacted)
}

fn sanitize_value(value: &Value) -> Value {
    match value {
        Value::Null => Value::Null,
        // Adapter diagnostics are provider-controlled text: secret-bearing header or command
        // fragments can appear under otherwise innocuous keys, so the text scanner runs at
        // every string leaf after validated protocol discriminators have opted in above.
        Value::String(text) => {
            if looks_like_credential_jwt(text) && !is_public_executor_tool_selector(text) {
                Value::String(REDACTED_EVENT_VALUE.to_owned())
            } else {
                Value::String(redact_sensitive_text(text))
            }
        }
        Value::Array(items) => Value::Array(items.iter().map(sanitize_value).collect()),
        _ if is_secret_ref_binding(value) => {
            let object = value
                .as_object()
                .unwrap_or_else(|| unreachable!("checked above"));
            let mut shaped = Map::new();
            shaped.insert("type".into(), Value::String("secret_ref".into()));
            shaped.insert(
                "secretId".into(),
                object.get("secretId").cloned().unwrap_or(Value::Null),
            );
            if let Some(version) = object.get("version").and_then(safe_secret_version) {
                shaped.insert("version".into(), version);
            }
            if let Some(projection_class) = object.get("projectionClass").and_then(Value::as_str)
                && (projection_class == "unclassified"
                    || projection_class == "class_3_static_lease")
            {
                shaped.insert(
                    "projectionClass".into(),
                    Value::String(projection_class.to_owned()),
                );
            }
            match object.get("projectionAllowlistKey") {
                Some(Value::Null) => {
                    shaped.insert("projectionAllowlistKey".into(), Value::Null);
                }
                Some(Value::String(allowlist)) => {
                    let shaped_ok = plain(PROJECTION_ALLOWLIST_KEY_RE_SRC).is_match(allowlist)
                        && redact_sensitive_text(allowlist) == *allowlist;
                    if shaped_ok {
                        shaped.insert(
                            "projectionAllowlistKey".into(),
                            Value::String(allowlist.clone()),
                        );
                    }
                }
                _ => {}
            }
            Value::Object(shaped)
        }
        _ if is_user_secret_ref_binding(value) => {
            let object = value
                .as_object()
                .unwrap_or_else(|| unreachable!("checked above"));
            let mut shaped = Map::new();
            shaped.insert("type".into(), Value::String("user_secret_ref".into()));
            shaped.insert(
                "key".into(),
                object.get("key").cloned().unwrap_or(Value::Null),
            );
            if let Some(version) = object.get("version").and_then(safe_secret_version) {
                shaped.insert("version".into(), version);
            }
            if let Some(required @ Value::Bool(_)) = object.get("required") {
                shaped.insert("required".into(), required.clone());
            }
            if let Some(allow @ Value::Bool(_)) = object.get("allowMissingOverride") {
                shaped.insert("allowMissingOverride".into(), allow.clone());
            }
            Value::Object(shaped)
        }
        _ if is_plain_binding(value) => {
            let inner = value
                .as_object()
                .and_then(|object| object.get("value"))
                .cloned()
                .unwrap_or(Value::Null);
            serde_json::json!({ "type": "plain", "value": sanitize_value(&inner) })
        }
        Value::Object(_) => sanitize_record(value),
        other => other.clone(),
    }
}

/// `redactEventPayload`: sanitize a run-event payload, then restore the two controlled
/// run-performance span names on the exact run-performance schema (their dotted shape
/// overlaps the broad JWT-value heuristic; every other field and schema still fails closed).
pub fn redact_event_payload(payload: Option<&Value>) -> Option<Value> {
    let payload = payload?;
    // Falsy payloads (`null`, `0`, `""`, `false`) answer `null` before the shape check.
    if matches!(payload, Value::Null | Value::Bool(false))
        || payload.as_i64() == Some(0)
        || payload.as_str().is_some_and(str::is_empty)
        || payload.as_f64().is_some_and(|n| n == 0.0 && !n.is_nan())
    {
        return Some(Value::Null);
    }
    if !is_plain_object(payload) {
        return Some(payload.clone());
    }
    let sanitized = sanitize_record(payload);
    let schema_matches = payload
        .as_object()
        .and_then(|object| object.get("schema"))
        .and_then(Value::as_str)
        == Some(NATIVE_RUN_SPAN_SCHEMA);
    if !schema_matches {
        return Some(sanitized);
    }
    if let Some(sanitized_object) = sanitized.as_object() {
        let mut sanitized = sanitized_object.clone();
        for field in NATIVE_RUN_SPAN_FIELDS {
            let value = payload
                .as_object()
                .and_then(|object| object.get(field))
                .cloned();
            if let Some(Value::String(name)) = value
                && native_run_span_names().contains(name.as_str())
            {
                sanitized.insert(field.to_owned(), Value::String(name));
            }
        }
        return Some(Value::Object(sanitized));
    }
    Some(sanitized)
}

fn redact_agent_env_binding(value: &Value) -> Value {
    if is_secret_ref_binding(value) || is_user_secret_ref_binding(value) {
        return sanitize_value(value);
    }
    if value.is_string() || is_plain_binding(value) {
        return serde_json::json!({ "type": "plain", "value": REDACTED_EVENT_VALUE });
    }
    if value.is_null() {
        return value.clone();
    }
    Value::String(REDACTED_EVENT_VALUE.to_owned())
}

/// `redactAgentAdapterConfig`: `env` bindings are redacted by their own authority so they are
/// never processed twice; the remaining keys go through the payload sanitizer.
pub fn redact_agent_adapter_config(adapter_config: &Value) -> Value {
    if !is_plain_object(adapter_config) {
        return adapter_config.clone();
    }
    let object = adapter_config
        .as_object()
        .unwrap_or_else(|| unreachable!("checked is_plain_object above"));
    if !object.get("env").is_some_and(is_plain_object) {
        return redact_event_payload(Some(adapter_config)).unwrap_or(Value::Object(Map::new()));
    }
    let env = object
        .get("env")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_else(|| unreachable!("checked above"));
    let mut rest = object.clone();
    rest.remove("env");
    let mut allocator: Option<(bool, u32)> = None;
    let mut redacted_env = Map::new();
    for (key, value) in &env {
        let safe_key = if is_credential_shaped_object_key(key) {
            allocate_redacted_key(&mut allocator, &env)
        } else {
            key.clone()
        };
        redacted_env.insert(safe_key, redact_agent_env_binding(value));
    }
    let mut redacted = redact_event_payload(Some(&Value::Object(rest)))
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default();
    redacted.insert("env".into(), Value::Object(redacted_env));
    Value::Object(redacted)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn plain_payloads_pass_through_unchanged() {
        let payload = json!({"title": "run finished", "count": 3, "nested": {"ok": true}});
        let redacted = redact_event_payload(Some(&payload)).expect("a payload");
        assert_eq!(redacted, payload);
    }

    #[test]
    fn missing_and_non_object_payloads_pass_through() {
        assert_eq!(redact_event_payload(None), None);
        assert_eq!(redact_event_payload(Some(&Value::Null)), Some(Value::Null));
        let array = json!([1, 2, 3]);
        assert_eq!(redact_event_payload(Some(&array)), Some(array));
        let text = Value::String("api_key=abc".into());
        assert_eq!(redact_event_payload(Some(&text)), Some(text));
    }

    #[test]
    fn secret_named_keys_are_redacted_whole() {
        let payload =
            json!({"apiKey": "sk-1234567890abcdef", "api_key_plain": "x", "token_ref": "y"});
        let redacted = redact_event_payload(Some(&payload)).expect("a payload");
        assert_eq!(redacted["apiKey"], json!(REDACTED_EVENT_VALUE));
        assert_eq!(redacted["api_key_plain"], json!(REDACTED_EVENT_VALUE));
        assert_eq!(redacted["token_ref"], json!(REDACTED_EVENT_VALUE));
    }

    #[test]
    fn authorization_reason_keys_stay_visible_but_jwt_values_do_not() {
        let payload = json!({"authorizationReason": "deny_missing_grant"});
        let redacted = redact_event_payload(Some(&payload)).expect("a payload");
        assert_eq!(redacted["authorizationReason"], "deny_missing_grant");

        let payload = json!({"note": "eyJhbGciOiJIUzI1NiJ9.abcdefghij.klmnopqrst"});
        let redacted = redact_event_payload(Some(&payload)).expect("a payload");
        assert_eq!(redacted["note"], json!(REDACTED_EVENT_VALUE));
    }

    #[test]
    fn audit_counts_survive_only_as_finite_numbers() {
        let payload =
            json!({"secretsRevoked": 4, "inputTokens": 100, "secretsRevokedText": "keep?"});
        let redacted = redact_event_payload(Some(&payload)).expect("a payload");
        assert_eq!(redacted["secretsRevoked"], json!(4));
        assert_eq!(redacted["inputTokens"], json!(100));

        let payload = json!({"secretsRevoked": "opaque-value"});
        let redacted = redact_event_payload(Some(&payload)).expect("a payload");
        assert_eq!(redacted["secretsRevoked"], json!(REDACTED_EVENT_VALUE));
    }

    #[test]
    fn nested_payloads_and_arrays_are_scanned() {
        let payload = json!({"outer": {"apiKey": "opaque"}, "list": [{"authToken": "opaque"}, "Bearer secret-value"]});
        let redacted = redact_event_payload(Some(&payload)).expect("a payload");
        assert_eq!(redacted["outer"]["apiKey"], json!(REDACTED_EVENT_VALUE));
        assert_eq!(
            redacted["list"][0]["authToken"],
            json!(REDACTED_EVENT_VALUE)
        );
        assert_eq!(redacted["list"][1], json!("Bearer ***REDACTED***"));
    }

    #[test]
    fn command_args_redact_the_value_after_a_secret_flag() {
        let payload = json!({"commandArgs": ["--api-key", "sk-abcdefghijklmnop", "--verbose"]});
        let redacted = redact_event_payload(Some(&payload)).expect("a payload");
        assert_eq!(
            redacted["commandArgs"],
            json!(["--api-key", "***REDACTED***", "--verbose"])
        );
        // A non-string entry is sanitized, not treated as a flag value.
        let payload = json!({"argv": [{"apiKey": "opaque"}]});
        let redacted = redact_event_payload(Some(&payload)).expect("a payload");
        assert_eq!(redacted["argv"][0]["apiKey"], json!(REDACTED_EVENT_VALUE));
    }

    #[test]
    fn command_line_strings_get_text_redaction() {
        let payload = json!({"command": "claude --api-key sk-abcdefghijklmnop --run"});
        let redacted = redact_event_payload(Some(&payload)).expect("a payload");
        assert_eq!(
            redacted["command"],
            json!("claude --api-key ***REDACTED*** --run")
        );
    }

    #[test]
    fn secret_ref_bindings_keep_their_reference_shape() {
        let payload = json!({
            "binding": {
                "type": "secret_ref",
                "secretId": "0123abcd-0000-1111-2222-333344445555",
                "version": 2,
                "projectionClass": "unclassified",
                "projectionAllowlistKey": "adapter.model",
            }
        });
        let redacted = redact_event_payload(Some(&payload)).expect("a payload");
        assert_eq!(
            redacted["binding"],
            json!({
                "type": "secret_ref",
                "secretId": "0123abcd-0000-1111-2222-333344445555",
                "version": 2,
                "projectionClass": "unclassified",
                "projectionAllowlistKey": "adapter.model",
            })
        );

        // A secret-named key holding a binding keeps the reference but drops nothing else.
        let payload = json!({"apiKey": {"type": "secret_ref", "secretId": "0123abcd-0000-1111-2222-333344445555"}});
        let redacted = redact_event_payload(Some(&payload)).expect("a payload");
        assert_eq!(
            redacted["apiKey"],
            json!({"type": "secret_ref", "secretId": "0123abcd-0000-1111-2222-333344445555"})
        );
    }

    #[test]
    fn user_secret_ref_and_plain_bindings_redact_to_their_shapes() {
        let payload = json!({
            "binding": {"type": "user_secret_ref", "key": "GITHUB_TOKEN", "required": true},
            "plain": {"type": "plain", "value": "opaque"},
            "plainSecret": {"type": "plain", "value": "Bearer canary-token"},
        });
        let redacted = redact_event_payload(Some(&payload)).expect("a payload");
        assert_eq!(
            redacted["binding"],
            json!({"type": "user_secret_ref", "key": "GITHUB_TOKEN", "required": true})
        );
        // A plain binding under an innocuous key keeps its value unless the value itself
        // looks like a credential.
        assert_eq!(
            redacted["plain"],
            json!({"type": "plain", "value": "opaque"})
        );
        assert_eq!(
            redacted["plainSecret"],
            json!({"type": "plain", "value": "***REDACTED***"})
        );
    }

    #[test]
    fn credential_shaped_object_keys_are_renamed_with_the_redacted_value() {
        let payload =
            json!({"ghp_abcdefghijklmnopqrst": {"type": "plain", "value": "opaque"}, "kept": 1});
        let redacted = redact_event_payload(Some(&payload)).expect("a payload");
        assert_eq!(
            redacted["***REDACTED***"],
            json!({"type": "plain", "value": "***REDACTED***"})
        );
        assert_eq!(redacted["kept"], json!(1));
        assert!(redacted.get("ghp_abcdefghijklmnopqrst").is_none());
    }

    #[test]
    fn public_protocol_discriminators_survive() {
        let payload = json!({
            "schema": "clippy.prp.event.v1",
            "schemaVersion": 1,
            "eventType": "session.started",
        });
        let redacted = redact_event_payload(Some(&payload)).expect("a payload");
        assert_eq!(redacted["eventType"], "session.started");
        assert_eq!(redacted["schema"], "clippy.prp.event.v1");

        // The same dotted string outside the discriminator slot is still redacted.
        // The same dotted string outside the discriminator slot still has to meet the JWT
        // shape to be redacted; dotted words that do not decode to a JSON header survive the
        // text scanner.
        let payload = json!({"note": "session.started-turn.jwt.header.payload.signature"});
        let redacted = redact_event_payload(Some(&payload)).expect("a payload");
        assert_eq!(
            redacted["note"],
            json!("session.started-turn.jwt.header.payload.signature")
        );
    }

    #[test]
    fn native_run_span_names_are_restored_on_their_schema_only() {
        let payload = json!({
            "schema": "clippy.run-performance-span.v1",
            "span": "agent.turn",
            "parentSpan": "task.run",
            "note": "other",
        });
        let redacted = redact_event_payload(Some(&payload)).expect("a payload");
        assert_eq!(redacted["span"], "agent.turn");
        assert_eq!(redacted["parentSpan"], "task.run");

        let payload = json!({"span": "agent.turn"});
        let redacted = redact_event_payload(Some(&payload)).expect("a payload");
        // The dotted span name alone does not meet the JWT heuristic without the schema, but
        // the value guard never fired here, so it passes through the text scanner untouched.
        assert_eq!(redacted["span"], "agent.turn");
    }

    #[test]
    fn surface_fields_get_text_redaction() {
        let payload = json!({"surface": "Bearer canary-token"});
        let redacted = redact_event_payload(Some(&payload)).expect("a payload");
        assert_eq!(redacted["surface"], json!("Bearer ***REDACTED***"));
    }

    #[test]
    fn adapter_configs_redact_env_bindings_and_the_rest() {
        let config = json!({
            "env": {"HOME": "/home/board", "API_KEY": "opaque", "TOKEN": {"type": "plain", "value": "opaque"}},
            "apiKey": "opaque",
        });
        let redacted = redact_agent_adapter_config(&config);
        // Every undeclared env string fails closed as a plain binding (the source keeps no
        // public allowlist on this path).
        assert_eq!(
            redacted["env"]["HOME"],
            json!({"type": "plain", "value": "***REDACTED***"})
        );
        assert_eq!(
            redacted["env"]["API_KEY"],
            json!({"type": "plain", "value": "***REDACTED***"})
        );
        assert_eq!(
            redacted["env"]["TOKEN"],
            json!({"type": "plain", "value": "***REDACTED***"})
        );
        assert_eq!(redacted["apiKey"], json!(REDACTED_EVENT_VALUE));
    }

    #[test]
    fn bearer_and_authorization_text_redacts_like_the_recording() {
        assert_eq!(
            redact_sensitive_text("provider said Bearer abcdefghijkl"),
            "provider said Bearer ***REDACTED***"
        );
        assert_eq!(
            redact_sensitive_text("Authorization: Bearer canary-token"),
            "Authorization: ***REDACTED***"
        );
        assert_eq!(
            redact_sensitive_text("request failed with Authorization: Basic dXNlcjpwYXNz"),
            "request failed with Authorization: ***REDACTED***"
        );
        assert_eq!(
            redact_sensitive_text("proxyAuthorization Basic nested-proxy-secret"),
            "proxyAuthorization ***REDACTED***"
        );
        assert_eq!(redact_sensitive_text("hello world"), "hello world");
        assert_eq!(
            redact_sensitive_text("{\"token\":\"opaque-value\"}"),
            "{\"token\":\"***REDACTED***\"}"
        );
    }

    #[test]
    fn key_order_of_the_redacted_payload_follows_the_input() {
        let input = r#"{"zeta":1,"apiKey":"opaque","alpha":{"token":"opaque"}}"#;
        let payload: Value = serde_json::from_str(input).expect("valid JSON");
        let redacted = redact_event_payload(Some(&payload)).expect("a payload");
        assert_eq!(
            clippy_core_strings(&redacted),
            r#"{"zeta":1,"apiKey":"***REDACTED***","alpha":{"token":"***REDACTED***"}}"#
        );
    }

    fn clippy_core_strings(value: &Value) -> String {
        crate::js_json::stringify(value)
    }
}
