//! The Rust port of the sanitizer in `server/src/redaction.ts`.
//!
//! JS semantics notes:
//! - Strings are indexed in UTF-16 code units. Every matcher here only inspects ASCII
//!   characters, so byte offsets on a Rust `str` line up with the code-unit offsets the
//!   source uses (an astral character is one step here, two half-steps there; no decision
//!   in the algorithm depends on that count).
//! - JS `\s` is an exact character set that differs from Rust's `\s`; it is spelled out
//!   as the `JS_S` class below everywhere a source regex used `\s`.
//! - JS `\b`/`\B` use the ASCII word set `[A-Za-z0-9_]`; the fixed-width lookbehinds of the
//!   source are spelled out for `fancy-regex`.
//! - The JWT token regex's variable-width lookbehind `(?<![A-Za-z0-9_]-*)` is not
//!   expressible with `fancy-regex`, so that matcher is hand-written (`find_jwt_matches`)
//!   with the boundary assertions checked explicitly.
//! - `Object.entries` order (integer-like keys ascending first, then insertion order) is
//!   reproduced by `js_entries`.

#![forbid(unsafe_code)]

use fancy_regex::Regex;
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::sync::OnceLock;

const REDACTED: &str = "***REDACTED***";

// ---- shared regex fragments -----------------------------------------------------------------

/// `SECRET_FIELD_NAME_PATTERN` of the sanitizer.
const FIELD: &str = concat!(
    "[A-Za-z0-9_-]*(?:api[-_]?key|access[-_]?token|auth(?:_?token)?|token|authorization(?:[-_]?code)?|",
    "bearer|secrets?|passwd|passwords?|credentials?|jwt|private[-_]?key|cookie|connectionstring|",
    "browser[-_]?code|login[-_]?url)(?:[-_]?(?:value|header|prod(?:uction)?|dev(?:elopment)?|test|staging|primary|secondary))*"
);
/// `SECRET_FIELD_NAME_START`: not preceded by a field-name character.
const START: &str = "(?<![A-Za-z0-9_-])";

/// JS `\s`, exactly (class contents without the brackets).
const JS_S_INNER: &str = "\\t\\n\\x{b}\\f\\r \\x{a0}\\x{1680}\\x{2000}-\\x{200a}\\x{2028}\\x{2029}\\x{202f}\\x{205f}\\x{3000}\\x{feff}";
/// JS `\S` (class contents without the brackets, to be used behind a `[^`).
const JS_NS_INNER: &str = "\\t\\n\\x{b}\\f\\r \\x{a0}\\x{1680}\\x{2000}-\\x{200a}\\x{2028}\\x{2029}\\x{202f}\\x{205f}\\x{3000}\\x{feff}";
/// Characters that may carry a quoted value: `[^\s"'` `` ` `` `]+` with JS `\s`.
const VALUE_RUN: &str = "[^\\t\\n\\x{b}\\f\\r \\x{a0}\\x{1680}\\x{2000}-\\x{200a}\\x{2028}\\x{2029}\\x{202f}\\x{205f}\\x{3000}\\x{feff}\"'\\x60]";

/// `SECRET_NAME_PATTERN` of the command redactor.
const C_NAME: &str = "[A-Za-z0-9_-]*(?:api[-_]?key|(?:access[-_]?|auth[-_]?)?token|token|authorization(?:[-_]?code)?|bearer|secrets?|passwd|passwords?|credentials?|jwt|private[-_]?key|cookie|connectionstring)(?:[-_]?(?:value|header|prod(?:uction)?|dev(?:elopment)?|test|staging|primary|secondary))*";
/// That module's `SECRET_OPTION_NAME_PATTERN`.
const C_OPT_NAME: &str = "(?:[A-Za-z0-9_]|-(?!-))*";

fn js_s() -> &'static str {
    static S: OnceLock<String> = OnceLock::new();
    S.get_or_init(|| format!("[{JS_S_INNER}]"))
}

fn re(pat: &str) -> Regex {
    Regex::new(pat).expect("static regex")
}

fn json_field_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        // `JSON_SECRET_FIELD_TEXT_RE`, case-insensitive.
        re(&format!(
            "(?i)((?:\"|')?{START}{FIELD}(?:\"|')?{S}:{S}(?:\"|'))[^\"'\\x60\\r\\n]+((?:\"|'))",
            S = js_s()
        ))
    })
}

fn escaped_json_field_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        // `ESCAPED_JSON_SECRET_FIELD_TEXT_RE`, case-insensitive.
        re(&format!(
            "(?i)((?:\\\\\")?{START}{FIELD}(?:\\\\\")?{S}:{S}(?:\\\\\"))[^\\\\\r\n]+((?:\\\\\"))",
            S = js_s()
        ))
    })
}

fn secret_payload_key_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(&format!("(?i)^(?:{FIELD})(?:_plain|_ref)?$")))
}

fn command_payload_key_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        // The final alternative keeps the pre-rename wire identifier spelled as the recorded
        // data carries it; the replay rename map (ADR-031) covers the product rename.
        re("(?i)(^command$|^cmd$|command[-_]?line|resolved[-_]?command|CLIPPY_RESOLVED_COMMAND|PAPERCLIP_RESOLVED_COMMAND)")
    })
}

fn command_args_key_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re("(?i)^(commandArgs|command_?args|argv)$"))
}

fn cli_secret_flag_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(&format!("(?i)^-{{1,2}}{FIELD}$")))
}

fn projection_allowlist_key_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re("^[A-Za-z0-9_-]{1,80}\\.[A-Za-z0-9_-]{1,80}$"))
}

fn credential_token_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        // `looksLikeCredentialToken`'s pattern list as one alternation.
        re(&("(?:^gh[pousr]_[A-Za-z0-9_]{16,}$\
             |^github_pat_[A-Za-z0-9_]{16,}$\
             |^sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{12,}$\
             |^(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}$\
             |^xox[baprs]-[A-Za-z0-9-]{10,}$\
             |^(?i:AKIA|ASIA)[0-9A-Z]{16}$\
             |^(?i:AIza)[0-9A-Za-z\\-_]{20,}$\
             |^glpat-[A-Za-z0-9_-]{16,}$\
             |^npm_[A-Za-z0-9]{20,}$\
             |^hf_[A-Za-z0-9]{20,}$\
             |^lin_api_[A-Za-z0-9]{20,}$\
             |^sbp_[A-Za-z0-9]{20,}$\
             |^SG\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{16,}$\
             |^eyJ[A-Za-z0-9-_]{8,}\\.[A-Za-z0-9-_]{8,}\\.[A-Za-z0-9-_]{8,}$\
             |-----BEGIN (?i:[A-Z ]+ )?PRIVATE KEY-----\
             |^(?i:Bearer)[^"
            .to_owned()
            + JS_NS_INNER
            + "]+)$"))
    })
}

fn secret_reference_id_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"))
}

fn user_secret_key_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re("^[A-Za-z0-9_.-]{1,120}$"))
}

fn auth_bearer_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        // `COMMAND_AUTHORIZATION_BEARER_RE`; the leading `\b` spelled out.
        re(
            &("(?i)((?<![A-Za-z0-9_])Authorization".to_owned()
                + js_s()
                + "*:"
                + js_s()
                + "*Bearer"
                + js_s()
                + "+)"
                + VALUE_RUN),
        )
    })
}

fn cli_secret_option_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        // `COMMAND_CLI_SECRET_OPTION_RE`; `\B` before the dashes means the previous character is
        // not a word character (the next one, `-`, never is).
        re(
            &("(?i)((?<![A-Za-z0-9_])-{1,2}".to_owned()
                + C_OPT_NAME
                + C_NAME
                + "(?:"
                + js_s()
                + "+|=)([\"']?))"
                + VALUE_RUN
                + "(\\2)"),
        )
    })
}

fn env_assignment_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        // `COMMAND_ENV_SECRET_ASSIGNMENT_RE`.
        re(
            &("(?i)(".to_owned()
                + START
                + C_NAME
                + js_s()
                + "*="
                + js_s()
                + "*)(?:(\\\\[\"'])([\\s\\S]*?)\\2|([\"'])([^\"'\\x60\\r\\n]*)\\4|("
                + VALUE_RUN
                + "))"),
        )
    })
}

/// Each known token matcher: (pattern without its trailing `\b`, minimum match length). The
/// trailing `\b` is applied by `fix_token_end`, which reproduces the backtracking that shrinks
/// a greedy run whose last characters are not word characters. Order matters: the source
/// replaces these in this sequence.
const TOKEN_MATCHERS: [(&str, usize); 7] = [
    ("sk-[A-Za-z0-9_-]{12,}", 12),
    ("(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}", 16),
    ("(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{16,}", 16),
    ("xox[baprs]-[A-Za-z0-9-]{10,}", 10),
    ("(?:AKIA|ASIA)[0-9A-Z]{16}", 16),
    ("AIza[0-9A-Za-z\\-_]{20,}", 20),
    ("glpat-[A-Za-z0-9_-]{16,}", 16),
];

fn token_re(i: usize) -> &'static Regex {
    static RE: OnceLock<Vec<Regex>> = OnceLock::new();
    let all: &Vec<Regex> = RE.get_or_init(|| {
        TOKEN_MATCHERS
            .iter()
            .map(|(src, _)| re(&format!("(?i)(?<![A-Za-z0-9_]){src}")))
            .collect()
    });
    &all[i]
}

// ---- closed catalogs ------------------------------------------------------------------------

const AUDIT_REASON_KEY: &str = "authorizationReason";
const AUDIT_COUNT_KEYS: [&str; 12] = [
    "secretsRevoked",
    "secretsRetainedShared",
    "credentialRefsCleared",
    "secretBindingsRemoved",
    "tokenIssuanceHashesCleared",
    "gatewayTokensRevoked",
    "inputTokens",
    "outputTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
    "preTokens",
    "postTokens",
];

/// Public schema discriminators, spelled exactly as the recorded data contract carries them
/// (the replay rename map of ADR-031 covers these values).
const PUBLIC_SCHEMA_IDS: [&str; 148] = [
    "paperclip.artifact.generated.v1",
    "paperclip.artifact.viewed.v1",
    "paperclip.auth.credentials.updated.v1",
    "paperclip.capability-discovery.v1",
    "paperclip.capability.authorization-record.v1",
    "paperclip.capability.control-plane.v1",
    "paperclip.capability.devtools.v1",
    "paperclip.capability.eval-parity-report.v1",
    "paperclip.capability.exposure.v1",
    "paperclip.capability.issue-thread-view.v1",
    "paperclip.capability.live-session-checkpoint.v1",
    "paperclip.capability.live-session.v1",
    "paperclip.capability.live-smoke.v1",
    "paperclip.capability.mock-export.v1",
    "paperclip.capability.mock-state.v1",
    "paperclip.capability.model-tool-result.v1",
    "paperclip.capability.run-artifact.v1",
    "paperclip.capability.run-context.v1",
    "paperclip.capability.scenario-index.v1",
    "paperclip.capability.scenario-parity.v1",
    "paperclip.capability.semantic-tool-runtime.v1",
    "paperclip.capability.state-diff.v1",
    "paperclip.capability.tool-result.v1",
    "paperclip.capability.turn-stream.v1",
    "paperclip.capability.visible-tools.v1",
    "paperclip.completion-contract.v1",
    "paperclip.context.compacted.v1",
    "paperclip.delegation.v1",
    "paperclip.fake_harness.script.v1",
    "paperclip.hook.v1",
    "paperclip.interaction_request.v1",
    "paperclip.local-provider-boundary-golden.v1",
    "paperclip.memory.citation.v1",
    "paperclip.model.provider_message.v1",
    "paperclip.model.route_changed.v1",
    "paperclip.model.verification.v1",
    "paperclip.native-cancellation.v1",
    "paperclip.native-execution-input.v1",
    "paperclip.native-execution-input.v2",
    "paperclip.native-execution-input.v3",
    "paperclip.native-execution-input.v4",
    "paperclip.native-execution-input.v5",
    "paperclip.native-execution-input.v7",
    "paperclip.native-execution-input.v8",
    "paperclip.native-execution-input.v9",
    "paperclip.native-execution-input.v10",
    "paperclip.native-finalization.v1",
    "paperclip.native-finalization.v2",
    "paperclip.native-harness-backup-stamp.v1",
    "paperclip.native-harness-backup-stamp.v2",
    "paperclip.native-harness-backup.v1",
    "paperclip.native-model-envelope.v1",
    "paperclip.native-model-envelope.v2",
    "paperclip.native-model-envelope.v3",
    "paperclip.native-session-scope.v2",
    "paperclip.native-session-supervisor.v1",
    "paperclip.plan.updated.v1",
    "paperclip.provider.native.v1",
    "paperclip.provider.notice.v1",
    "paperclip.provider_trace_frame.v1",
    "paperclip.provider_trace_interpretation.v1",
    "paperclip.provider_trace_metadata.v1",
    "paperclip.prp.capabilities.v1",
    "paperclip.prp.command.v1",
    "paperclip.prp.contract_manifest.v1",
    "paperclip.prp.event.v1",
    "paperclip.prp.event.v2",
    "paperclip.prp.fixture.v1",
    "paperclip.prp.identity.v1",
    "paperclip.prp.semantic_tool.v1",
    "paperclip.prp.semantic_tool.v2",
    "paperclip.prp.semantic_tools.v1",
    "paperclip.prp.session-snapshot.v1",
    "paperclip.prp.stop_reason.v1",
    "paperclip.prp.terminal.v1",
    "paperclip.question_adapter_fixture.v1",
    "paperclip.question_response.v1",
    "paperclip.question_response_delivery.v1",
    "paperclip.question_set.v1",
    "paperclip.research.v1",
    "paperclip.review.mode_changed.v1",
    "paperclip.run-performance-span.v1",
    "paperclip.run-result.v1",
    "paperclip.run_presentation_decision.v1",
    "paperclip.run_result.v1",
    "paperclip.runner.acpx-identity.v1",
    "paperclip.runner.acpx-identity.v2",
    "paperclip.runner.authorized-tools.v1",
    "paperclip.runner.codex.metadata.v1",
    "paperclip.runner.codex.trace.v1",
    "paperclip.runner.compatibility.v1",
    "paperclip.runner.conformance.fixture.v1",
    "paperclip.runner.conformance.output.v1",
    "paperclip.runner.durable.control-plane-state.v1",
    "paperclip.runner.durable.control-plane-state.v2",
    "paperclip.runner.durable.diagnostics.v1",
    "paperclip.runner.durable.state.v1",
    "paperclip.runner.durable.trace.v1",
    "paperclip.runner.eval-bundle-evidence.v1",
    "paperclip.runner.eval-bundle.v1",
    "paperclip.runner.eval-scorecard.v1",
    "paperclip.runner.eval-scorecard.v2",
    "paperclip.runner.eval-slice-report.v1",
    "paperclip.runner.live-console.conformance.v1",
    "paperclip.runner.live-eval-candidate.v1",
    "paperclip.runner.live-eval-schedule.v1",
    "paperclip.runner.local-acpx-authority.v1",
    "paperclip.runner.local-runner.metadata.v1",
    "paperclip.runner.local-runner.summary.v1",
    "paperclip.runner.local-runner.trace.v1",
    "paperclip.runner.profile.v1",
    "paperclip.runner.retained_cleanup_failure.v1",
    "paperclip.runner.sanitized-provider-fixture.v1",
    "paperclip.runner.secure-frame.v1",
    "paperclip.runner.standalone.standalone-demo.v1",
    "paperclip.runner.stream.v1",
    "paperclip.runner.stress-eval-traceability.v1",
    "paperclip.runner.workflow-eval-case.v1",
    "paperclip.runner.workflow-eval-report.v1",
    "paperclip.runner.workflow-observation.v1",
    "paperclip.runtime-asset-manifest.v1",
    "paperclip.runtime-asset.v1",
    "paperclip.runtime_request.v1",
    "paperclip.runtime_request.v2",
    "paperclip.safety.review.v1",
    "paperclip.semantic-action.v1",
    "paperclip.semantic-authorization-record.v1",
    "paperclip.semantic-binding.v1",
    "paperclip.semantic-conformance-report.v1",
    "paperclip.semantic-denial.v1",
    "paperclip.semantic-discovery.v1",
    "paperclip.semantic-interaction-result.v1",
    "paperclip.semantic-tool.v1",
    "paperclip.semantic_tool_result.v1",
    "paperclip.semantic_tool_result_chunks.v1",
    "paperclip.skillless_task.v1",
    "paperclip.status-authority-conformance.v1",
    "paperclip.stop_reason.v1",
    "paperclip.tagged_graph.v1",
    "paperclip.task_envelope.v1",
    "paperclip.terminal.input_sent.v1",
    "paperclip.tool.execution.v1",
    "paperclip.wait.v1",
    "paperclip.workspace.diff.v1",
    "paperclip.workspace.file_reference.v1",
    "paperclip.workspace_create_target.v1",
    "paperclip.workspace_entry.v1",
    "paperclip.workspace_relative_display.v2",
];

const PRP_V1_EVENT_TYPES: [&str; 108] = [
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
];

const PRP_V2_EVENT_TYPES: [&str; 4] = [
    "session.capabilities.updated",
    "session.goal.snapshot",
    "session.goal.updated",
    "session.goal.cleared",
];

const NATIVE_RUN_SPAN_SCHEMA: &str = "paperclip.run-performance-span.v1";
const NATIVE_RUN_SPAN_FIELDS: [&str; 2] = ["span", "parentSpan"];
const NATIVE_RUN_SPAN_NAMES: [&str; 42] = [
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
];

const SECRET_TEXT_HINTS: [&str; 32] = [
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
    "xoxr-",
    "xoxs-",
    "akia",
    "asia",
    "aiza",
    "glpat-",
];

const PUBLIC_EXECUTOR_TOOL_SELECTORS: [&str; 3] = [
    "executor.coreTools.integrations.list",
    "executor.coreTools.connections.list",
    "executor.coreTools.policies.list",
];

// ---- small string helpers -------------------------------------------------------------------

fn char_at(s: &str, i: usize) -> Option<char> {
    s.get(i..).and_then(|rest| rest.chars().next())
}

fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n'
            | '\u{b}'
            | '\u{c}'
            | '\r'
            | ' '
            | '\u{a0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
    )
}

fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

fn is_field_char(c: char) -> bool {
    is_word(c) || c == '-'
}

fn inline_ws_end(s: &str, mut i: usize) -> usize {
    while let Some(c) = char_at(s, i) {
        if c == ' ' || c == '\t' {
            i += c.len_utf8();
        } else {
            break;
        }
    }
    i
}

fn prev_char(s: &str, i: usize) -> Option<char> {
    s[..i].chars().next_back()
}

fn step(s: &str, i: usize) -> usize {
    i + char_at(s, i).map_or(1, char::len_utf8)
}

/// Case-insensitive ASCII search for `needle` in `s` from byte offset `from`.
fn find_ci(s: &str, needle: &str, from: usize) -> Option<usize> {
    let bytes = s.as_bytes();
    let n = needle.len();
    let mut i = from;
    while i + n <= bytes.len() {
        if bytes[i..i + n]
            .iter()
            .zip(needle.bytes())
            .all(|(a, b)| a.eq_ignore_ascii_case(&b))
        {
            return Some(i);
        }
        i += 1;
    }
    None
}

/// JS `\b` at byte offset `i` (ASCII word characters only).
fn word_boundary(s: &str, i: usize) -> bool {
    let prev = i > 0 && prev_char(s, i).is_some_and(is_word);
    let next = char_at(s, i).is_some_and(is_word);
    prev != next
}

/// The source JWT regex's variable lookbehind `(?<![A-Za-z0-9_]-*)`: true when the position is
/// usable as a match start, i.e. the characters before it are not a word character followed by
/// (possibly zero) dashes.
fn jwt_start_allowed(s: &str, i: usize) -> bool {
    let mut j = i;
    while j > 0 && prev_char(s, j) == Some('-') {
        j -= 1;
    }
    if j == 0 {
        return true;
    }
    !prev_char(s, j).is_some_and(is_word)
}

fn trim_start(s: &str) -> &str {
    s.trim_start_matches(is_js_space)
}

#[derive(Clone, Copy, PartialEq)]
enum Boundary {
    Hard,
    Line,
    Provisional,
    Unsafe,
}

fn quoted_value_boundary(s: &str, i: usize) -> Boundary {
    match char_at(s, i) {
        None => Boundary::Hard,
        Some(c) if ",;&)}]".contains(c) => Boundary::Hard,
        Some('\r' | '\n') => Boundary::Line,
        Some(c) if is_js_space(c) => Boundary::Provisional,
        Some(_) => Boundary::Unsafe,
    }
}

fn is_trusted_boundary(s: &str, i: usize) -> bool {
    matches!(
        quoted_value_boundary(s, i),
        Boundary::Hard | Boundary::Provisional
    )
}

fn starts_independent_credential_line(s: &str, i: usize) -> bool {
    if !matches!(char_at(s, i), Some('\r' | '\n')) {
        return false;
    }
    let mut line_start = i + 1;
    if char_at(s, i) == Some('\r') && char_at(s, line_start) == Some('\n') {
        line_start += 1;
    }
    let rel_cr = s[line_start.min(s.len())..].find('\r');
    let rel_lf = s[line_start.min(s.len())..].find('\n');
    let line_end = match (rel_cr, rel_lf) {
        (Some(a), Some(b)) => line_start + a.min(b),
        (Some(a), None) => line_start + a,
        (None, Some(b)) => line_start + b,
        (None, None) => s.len(),
    };
    let lowered = trim_start(&s[line_start..line_end]).to_lowercase();
    let words: Vec<&str> = lowered.split(|c: char| c == ' ' || c == '\t').collect();
    (words.first() == Some(&"bearer") && words.len() >= 2)
        || (words.first() == Some(&"request")
            && words.get(1) == Some(&"failed")
            && words.get(2) == Some(&"with")
            && words.get(3) == Some(&"bearer")
            && words.len() >= 5)
}

fn raw_quoted_value_end(s: &str, start: usize, quote: char) -> usize {
    let end = s.len();
    let mut provisional_end: Option<usize> = None;
    let mut unsafe_after_provisional = false;
    let mut index = start + 1;
    while index < end {
        match char_at(s, index) {
            Some('\\') => {
                index += 2;
                continue;
            }
            Some(c) if c == quote => {
                let candidate_end = index + 1;
                match quoted_value_boundary(s, candidate_end) {
                    Boundary::Hard => return candidate_end,
                    Boundary::Provisional => {
                        provisional_end = Some(candidate_end);
                        unsafe_after_provisional = false;
                    }
                    Boundary::Line if starts_independent_credential_line(s, candidate_end) => {
                        return candidate_end;
                    }
                    Boundary::Line => {
                        provisional_end = None;
                        unsafe_after_provisional = true;
                    }
                    Boundary::Unsafe => unsafe_after_provisional = true,
                }
            }
            _ => {}
        }
        index = step(s, index);
    }
    match provisional_end {
        Some(e) if !unsafe_after_provisional => e,
        _ => end,
    }
}

fn escaped_quoted_value_end(s: &str, start: usize, quote: char) -> usize {
    let end = s.len();
    let bytes = s.as_bytes();
    let mut provisional_end: Option<usize> = None;
    let mut unsafe_after_provisional = false;
    let mut index = start + 2;
    while index < end {
        if bytes[index] != b'\\' {
            index += 1;
            continue;
        }
        let mut after_slashes = index + 1;
        while after_slashes < end && bytes[after_slashes] == b'\\' {
            after_slashes += 1;
        }
        if char_at(s, after_slashes) != Some(quote) {
            index = after_slashes;
            continue;
        }
        if after_slashes - index == 1 {
            let candidate_end = after_slashes + 1;
            match quoted_value_boundary(s, candidate_end) {
                Boundary::Hard => return candidate_end,
                Boundary::Provisional => {
                    provisional_end = Some(candidate_end);
                    unsafe_after_provisional = false;
                }
                Boundary::Line if starts_independent_credential_line(s, candidate_end) => {
                    return candidate_end;
                }
                Boundary::Line => {
                    provisional_end = None;
                    unsafe_after_provisional = true;
                }
                Boundary::Unsafe => unsafe_after_provisional = true,
            }
        }
        index = after_slashes;
    }
    match provisional_end {
        Some(e) if !unsafe_after_provisional => e,
        _ => end,
    }
}

fn escaped_quote_at(s: &str, i: usize) -> Option<char> {
    if char_at(s, i) != Some('\\') {
        return None;
    }
    match char_at(s, i + 1) {
        Some(c @ ('"' | '\'')) => Some(c),
        _ => None,
    }
}

fn credential_end_after_quoted_delimiter(s: &str, quoted_end: usize) -> usize {
    if is_trusted_boundary(s, quoted_end) {
        return quoted_end;
    }
    if starts_independent_credential_line(s, quoted_end) {
        return quoted_end;
    }
    s.len()
}

/// `^(?:Bearer|Basic)\b` case-insensitive at `i`; returns the offset after the scheme.
fn bearer_basic_prefix_end(s: &str, i: usize) -> Option<usize> {
    let rest = s.get(i..)?;
    let mut scheme_len = 0usize;
    for word in ["bearer", "basic"] {
        if rest.len() >= word.len() && rest[..word.len()].eq_ignore_ascii_case(word) {
            scheme_len = word.len();
            break;
        }
    }
    if scheme_len == 0 {
        return None;
    }
    let after = i + scheme_len;
    if word_boundary(s, after) {
        Some(after)
    } else {
        None
    }
}

struct CredentialRange {
    start: usize,
    end: usize,
    replacement: String,
}

fn authorization_credential_range(s: &str, word_end: usize) -> Option<CredentialRange> {
    let mut value_start = word_end;

    let key_quote_width = match char_at(s, value_start) {
        Some('"' | '\'') => 1,
        _ if escaped_quote_at(s, value_start).is_some() => 2,
        _ => 0,
    };
    if key_quote_width > 0 {
        let possible_colon = inline_ws_end(s, value_start + key_quote_width);
        if char_at(s, possible_colon) == Some(':') {
            value_start = possible_colon;
        }
    }

    value_start = inline_ws_end(s, value_start);
    if matches!(char_at(s, value_start), Some(':' | '=')) {
        value_start = inline_ws_end(s, value_start + 1);
    }

    if let Some(q @ ('"' | '\'')) = char_at(s, value_start) {
        let quoted_end = raw_quoted_value_end(s, value_start, q);
        let content = trim_start(
            s.get(value_start + 1..quoted_end.saturating_sub(1))
                .unwrap_or(""),
        );
        if bearer_basic_prefix_end(content, 0).is_none() {
            return None;
        }
        return Some(CredentialRange {
            start: value_start,
            end: credential_end_after_quoted_delimiter(s, quoted_end),
            replacement: format!("{q}{REDACTED}{q}"),
        });
    }

    if let Some(q) = escaped_quote_at(s, value_start) {
        let quoted_end = escaped_quoted_value_end(s, value_start, q);
        let content = trim_start(
            s.get(value_start + 2..quoted_end.saturating_sub(2))
                .unwrap_or(""),
        );
        if bearer_basic_prefix_end(content, 0).is_none() {
            return None;
        }
        let delimiter = format!("\\{q}");
        return Some(CredentialRange {
            start: value_start,
            end: credential_end_after_quoted_delimiter(s, quoted_end),
            replacement: format!("{delimiter}{REDACTED}{delimiter}"),
        });
    }

    let scheme_end = bearer_basic_prefix_end(s, value_start)?;
    let credential_start = inline_ws_end(s, scheme_end);
    if credential_start == scheme_end {
        return None;
    }
    if credential_start >= s.len() || matches!(char_at(s, credential_start), Some('\r' | '\n')) {
        return None;
    }

    let end;
    match char_at(s, credential_start) {
        Some(q @ ('"' | '\'')) => {
            end = credential_end_after_quoted_delimiter(
                s,
                raw_quoted_value_end(s, credential_start, q),
            );
        }
        _ => match escaped_quote_at(s, credential_start) {
            Some(q) => {
                end = credential_end_after_quoted_delimiter(
                    s,
                    escaped_quoted_value_end(s, credential_start, q),
                );
            }
            None => {
                let mut e = credential_start;
                while e < s.len() && !char_at(s, e).is_some_and(stops_unquoted_credential) {
                    e = step(s, e);
                }
                end = e;
            }
        },
    }
    Some(CredentialRange {
        start: value_start,
        end,
        replacement: REDACTED.to_string(),
    })
}

/// The unquoted-credential stop set: JS `/[\s,;}\]]/` with JS `\s`.
fn stops_unquoted_credential(c: char) -> bool {
    is_js_space(c) || ",;}]".contains(c)
}

fn redact_authorization_credentials(input: &str) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut copied_through = 0usize;
    let mut scan = 0usize;

    while let Some(at) = find_ci(input, "Authorization", scan) {
        // Extend left over field-name characters to the run start (the lookbehind position).
        let mut run_start = at;
        while let Some(c) = prev_char(input, run_start) {
            if is_field_char(c) {
                run_start -= c.len_utf8();
            } else {
                break;
            }
        }
        // `\b` at the start: the first character of the run must be a word character (the one
        // before it never is). No start further inside the run can match, because each inner
        // position fails the lookbehind.
        let first_is_word = char_at(input, run_start).is_some_and(is_word);
        let mut run_end = at + "Authorization".len();
        while let Some(c) = char_at(input, run_end) {
            if is_field_char(c) {
                run_end += c.len_utf8();
            } else {
                break;
            }
        }
        // `\b` at the end: trim trailing dashes until the last character is a word character.
        while run_end > at + "Authorization".len()
            && prev_char(input, run_end) == Some('-')
        {
            run_end -= 1;
        }
        if !first_is_word {
            scan = run_end;
            continue;
        }

        match authorization_credential_range(input, run_end) {
            Some(range) if range.start >= copied_through => {
                parts.push(input[copied_through..range.start].to_string());
                parts.push(range.replacement);
                copied_through = range.end;
                scan = range.end;
            }
            _ => {
                scan = run_end;
            }
        }
    }

    if copied_through == 0 {
        return input.to_string();
    }
    parts.push(input[copied_through..].to_string());
    parts.concat()
}

fn matches_auth_term(candidate: &str) -> bool {
    // `/^(?:tokens?|authentication|authorization|credentials?|schemes?|flows?)[.,;:!?]?$/i`
    let stripped = candidate
        .strip_suffix(['.', ',', ';', ':', '!', '?'])
        .unwrap_or(candidate);
    matches!(
        stripped.to_ascii_lowercase().as_str(),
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
    )
}

fn redact_standalone_bearer_credentials(input: &str) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut copied_through = 0usize;
    let mut scan = 0usize;

    while let Some(at) = find_ci(input, "Bearer", scan) {
        if !word_boundary(input, at) {
            scan = at + "Bearer".len();
            continue;
        }
        let word_end = at + "Bearer".len();
        if !word_boundary(input, word_end) {
            scan = word_end;
            continue;
        }
        let credential_start = inline_ws_end(input, word_end);
        if credential_start == word_end
            || credential_start >= input.len()
            || matches!(char_at(input, credential_start), Some('\r' | '\n'))
        {
            scan = word_end;
            continue;
        }

        let end;
        let replacement;
        match char_at(input, credential_start) {
            Some(q @ ('"' | '\'')) => {
                end = credential_end_after_quoted_delimiter(
                    input,
                    raw_quoted_value_end(input, credential_start, q),
                );
                replacement = format!("{q}{REDACTED}{q}");
            }
            _ => match escaped_quote_at(input, credential_start) {
                Some(q) => {
                    end = credential_end_after_quoted_delimiter(
                        input,
                        escaped_quoted_value_end(input, credential_start, q),
                    );
                    let delimiter = format!("\\{q}");
                    replacement = format!("{delimiter}{REDACTED}{delimiter}");
                }
                None => {
                    let mut e = credential_start;
                    while e < input.len() && !char_at(input, e).is_some_and(stops_unquoted_credential) {
                        e = step(input, e);
                    }
                    end = e;
                    replacement = REDACTED.to_string();
                }
            },
        }

        let candidate = &input[credential_start..end];
        if matches_auth_term(candidate) {
            scan = word_end;
            continue;
        }
        if credential_start < copied_through {
            scan = word_end;
            continue;
        }
        parts.push(input[copied_through..credential_start].to_string());
        parts.push(replacement);
        copied_through = end;
        scan = end;
    }

    if copied_through == 0 {
        return input.to_string();
    }
    parts.push(input[copied_through..].to_string());
    parts.concat()
}

// ---- the SigV4 presigned-URL set-aside ------------------------------------------------------

const KEPT_START: char = '\u{e000}';
const KEPT_END: char = '\u{e001}';

fn presigned_url_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        // `PRESIGNED_URL_RE`: a URL whose body is non-space characters or `\u0026` escapes.
        re(
            &("(?i)https://(?:(?:".to_owned()
                + "[^"
                + JS_S_INNER
                + "\"'`<>\\\\]"
                + "|\\\\{1,2}u0026)+)"),
        )
    })
}

fn query_separator_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re("(?i)(&|\\\\{1,2}u0026)"))
}

/// `decodeURIComponent`, strictly (a malformed escape or non-UTF-8 result is an error).
fn decode_uri_component(s: &str) -> Result<String, ()> {
    let mut out: Vec<u8> = Vec::with_capacity(s.len());
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        if c != '%' {
            let mut buf = [0u8; 4];
            out.extend_from_slice(c.encode_utf8(&mut buf).as_bytes());
            continue;
        }
        let h1 = chars.next().and_then(|c| c.to_digit(16));
        let h2 = chars.next().and_then(|c| c.to_digit(16));
        match (h1, h2) {
            (Some(a), Some(b)) => out.push(((a << 4) | b) as u8),
            _ => return Err(()),
        }
    }
    String::from_utf8(out).map_err(|_| ())
}

fn is_lower_hex64(v: &str) -> bool {
    v.len() == 64 && v.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// `SIGV4_CREDENTIAL_RAW_RE` by hand: allowed characters and percent-escapes other than `%2F`.
fn is_sigv4_credential_raw(part: &str) -> bool {
    let Some(value) = strip_ci_prefix(part, "X-Amz-Credential=") else {
        return false;
    };
    let bytes = value.as_bytes();
    let mut i = 0usize;
    let mut chunk_len = 0usize;
    loop {
        if i >= bytes.len() {
            break;
        }
        if bytes[i] == b'%' {
            // `%hh` with two hex digits, but never `%2F`/`%2f` (that is a separator).
            if i + 2 >= bytes.len()
                || !bytes[i + 1].is_ascii_hexdigit()
                || !bytes[i + 2].is_ascii_hexdigit()
                || (bytes[i + 1] == b'2' && bytes[i + 2].to_ascii_lowercase() == b'f')
            {
                break;
            }
            i += 3;
            chunk_len += 1;
        } else if bytes[i].is_ascii_alphanumeric() || b"._~+-".contains(&bytes[i]) {
            i += 1;
            chunk_len += 1;
        } else {
            break;
        }
    }
    if chunk_len == 0 {
        return false;
    }
    let mut rest = &value[i..];
    // Four separators between credential scope, date, region, service and "aws4_request".
    let mut segments: Vec<&str> = Vec::new();
    for _ in 0..4 {
        let sep_len = if rest.starts_with("%2F") || rest.starts_with("%2f") {
            3
        } else if rest.starts_with('/') {
            1
        } else {
            return false;
        };
        rest = &rest[sep_len..];
        let end = rest
            .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-'))
            .unwrap_or(rest.len());
        segments.push(&rest[..end]);
        rest = &rest[end..];
    }
    // segments: [scope date, region, service, "aws4_request"], nothing left over.
    rest.is_empty()
        && segments[0].len() == 8
        && segments[0].bytes().all(|b| b.is_ascii_digit())
        && segments[1..3].iter().all(|s| !s.is_empty())
        && segments[3].eq_ignore_ascii_case("aws4_request")
}

fn strip_ci_prefix<'a>(part: &'a str, prefix: &str) -> Option<&'a str> {
    if part.len() >= prefix.len() && part[..prefix.len()].eq_ignore_ascii_case(prefix) {
        Some(&part[prefix.len()..])
    } else {
        None
    }
}

/// `SIGV4_SECURITY_TOKEN_RAW_RE` by hand.
fn is_sigv4_security_token_raw(part: &str) -> bool {
    let Some(value) = strip_ci_prefix(part, "X-Amz-Security-Token=") else {
        return false;
    };
    if value.is_empty() {
        return false;
    }
    let bytes = value.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len()
                || !bytes[i + 1].is_ascii_hexdigit()
                || !bytes[i + 2].is_ascii_hexdigit()
            {
                return false;
            }
            i += 3;
        } else if bytes[i].is_ascii_alphanumeric() || b"+/._~-".contains(&bytes[i]) {
            i += 1;
        } else {
            break;
        }
    }
    bytes[i..].iter().all(|b| *b == b'=')
}

/// `isSigV4PresignedQuery` over the even-indexed (parameter) parts.
fn is_sigv4_presigned_query(parts: &[&str]) -> bool {
    parts.iter().any(|p| p.eq_ignore_ascii_case("X-Amz-Algorithm=AWS4-HMAC-SHA256"))
        && parts.iter().any(|p| is_sigv4_credential_raw(p))
        && parts.iter().any(|p| {
            p.strip_prefix("X-Amz-Date=").is_some_and(|v| {
                let b = v.as_bytes();
                b.len() == 16
                    && b[..8].iter().all(|b| b.is_ascii_digit())
                    && (b[8] == b'T' || b[8] == b't')
                    && b[9..15].iter().all(|b| b.is_ascii_digit())
                    && (b[15] == b'Z' || b[15] == b'z')
            })
        })
        && parts.iter().any(|p| {
            p.strip_prefix("X-Amz-Expires=").is_some_and(|v| {
                !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit())
            })
        })
        && parts.iter().any(|p| {
            p.strip_prefix("X-Amz-SignedHeaders=").is_some_and(|v| {
                !v.is_empty()
                    && !v.contains(['=', '&'])
                    && !v.chars().any(is_js_space)
            })
        })
        && parts.iter().any(|p| {
            p.strip_prefix("X-Amz-Signature=")
                .is_some_and(is_lower_hex64)
        })
}

fn decode_query_value_variants(raw_value: &str) -> Option<Vec<String>> {
    let mut variants = vec![raw_value.to_string()];
    let mut current = raw_value.to_string();
    for _ in 0..4 {
        if !current.contains('%') {
            return Some(variants);
        }
        let decoded = decode_uri_component(&current).ok()?;
        if decoded == current {
            return Some(variants);
        }
        variants.push(decoded.clone());
        current = decoded;
    }
    if current.contains('%') {
        None
    } else {
        Some(variants)
    }
}

/// `SIGV4_CREDENTIAL_DECODED_VALUE_RE`: `id/8digits/region/service/aws4_request`.
fn is_sigv4_credential_decoded(v: &str) -> bool {
    let segs: Vec<&str> = v.split('/').collect();
    segs.len() == 5
        && !segs[0].is_empty()
        && segs[0]
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._~+-".contains(c))
        && segs[1].len() == 8
        && segs[1].bytes().all(|b| b.is_ascii_digit())
        && segs[2..4].iter().all(|s| !s.is_empty() && s.chars().all(is_field_char))
        && segs[4].eq_ignore_ascii_case("aws4_request")
}

/// `SIGV4_SECURITY_TOKEN_DECODED_VALUE_RE`: `^[A-Za-z0-9+/._~-]+=*$`.
fn is_sigv4_security_token_decoded(v: &str) -> bool {
    match v.find('=') {
        None => !v.is_empty() && v.chars().all(|c| c.is_ascii_alphanumeric() || "+/._~-".contains(c)),
        Some(at) => {
            at > 0
                && v[..at].chars().all(|c| c.is_ascii_alphanumeric() || "+/._~-".contains(c))
                && v[at..].bytes().all(|b| b == b'=')
        }
    }
}

fn is_kept_sigv4_parameter(part: &str, contains_secret_token: &dyn Fn(&str) -> bool) -> bool {
    let is_credential = is_sigv4_credential_raw(part);
    let is_security_token = !is_credential && is_sigv4_security_token_raw(part);
    if !is_credential && !is_security_token {
        return false;
    }
    let Some(eq) = part.find('=') else {
        return false;
    };
    let raw_value = &part[eq + 1..];
    let Some(variants) = decode_query_value_variants(raw_value) else {
        return false;
    };
    let final_decoded = &variants[variants.len() - 1];
    let decoded_shape_ok = if is_credential {
        is_sigv4_credential_decoded(final_decoded)
    } else {
        is_sigv4_security_token_decoded(final_decoded)
    };
    if !decoded_shape_ok {
        return false;
    }
    !variants.iter().any(|v| contains_secret_token(v))
}

fn split_presigned_url_candidate(m: &str) -> Option<(usize, Vec<String>, String)> {
    let trailing: String = match trailing_delimiters_re().find(m) {
        Ok(Some(t)) => t.as_str().to_string(),
        _ => String::new(),
    };
    let url_len = m.len() - trailing.len();
    let url = &m[..url_len];
    let query_start = url.find('?')?;
    let query = &url[query_start + 1..];
    let sep = query_separator_re();
    // Split keeping each separator as its own odd-indexed part.
    let mut parts: Vec<String> = Vec::new();
    let mut rest = query;
    let mut param = String::new();
    while !rest.is_empty() {
        match sep.find(rest) {
            Ok(Some(hit)) => {
                param.push_str(&rest[..hit.start()]);
                parts.push(std::mem::take(&mut param));
                parts.push(hit.as_str().to_string());
                rest = &rest[hit.end()..];
            }
            _ => {
                param.push_str(rest);
                rest = "";
            }
        }
    }
    parts.push(param);
    let even: Vec<&str> = parts
        .iter()
        .enumerate()
        .filter(|(i, _)| i % 2 == 0)
        .map(|(_, p)| p.as_str())
        .collect();
    if !is_sigv4_presigned_query(&even) {
        return None;
    }
    // `query_start + 1`: the length of the URL part through the `?`.
    Some((query_start + 1, parts, trailing))
}

fn trailing_delimiters_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re("[)\\]}.,;]+$"))
}

struct Protected {
    text: String,
    kept: Vec<String>,
}

fn protect_sigv4_presigned_url_parameters(
    text: &str,
    contains_secret_token: &dyn Fn(&str) -> bool,
) -> Protected {
    if find_ci(text, "X-Amz-Signature=", 0).is_none()
        || text.contains(KEPT_START)
        || text.contains(KEPT_END)
    {
        return Protected {
            text: text.to_string(),
            kept: Vec::new(),
        };
    }
    let re_url = presigned_url_re();
    let mut kept: Vec<String> = Vec::new();
    let mut out = String::new();
    let mut copied = 0usize;
    let mut pos = 0usize;
    while pos <= text.len() {
        let hit = match re_url.find_from_pos(text, pos) {
            Ok(Some(h)) => h,
            _ => break,
        };
        out.push_str(&text[copied..hit.start()]);
        let m = hit.as_str();
        match split_presigned_url_candidate(m) {
            Some((query_start, parts, trailing)) => {
                let mut rebuilt = String::new();
                rebuilt.push_str(&m[..query_start]);
                for (i, part) in parts.iter().enumerate() {
                    if i % 2 == 0 && is_kept_sigv4_parameter(part, contains_secret_token) {
                        kept.push(part.clone());
                        rebuilt.push_str(&format!("{}{}{}", KEPT_START, kept.len() - 1, KEPT_END));
                    } else {
                        rebuilt.push_str(part);
                    }
                }
                rebuilt.push_str(&trailing);
                out.push_str(&rebuilt);
            }
            None => out.push_str(m),
        }
        copied = hit.end();
        pos = hit.end();
    }
    out.push_str(&text[copied..]);
    Protected { text: out, kept }
}

fn restore_kept(redacted: &str, kept: &[String]) -> String {
    if kept.is_empty() {
        return redacted.to_string();
    }
    let mut out = String::with_capacity(redacted.len());
    let mut rest = redacted;
    while let Some(start) = rest.find(KEPT_START) {
        let after = &rest[start + KEPT_START.len_utf8()..];
        if let Some(end) = after.find(KEPT_END) {
            if let Ok(idx) = after[..end].parse::<usize>() {
                out.push_str(&rest[..start]);
                match kept.get(idx) {
                    Some(original) => out.push_str(original),
                    None => out.push_str(&rest[start..start + KEPT_START.len_utf8() + end + 1]),
                }
                rest = &after[end + KEPT_END.len_utf8()..];
                continue;
            }
        }
        out.push_str(&rest[..start + KEPT_START.len_utf8()]);
        rest = &rest[start + KEPT_START.len_utf8()..];
    }
    out.push_str(rest);
    out
}

// ---- the JWT matcher and known token shapes -------------------------------------------------

/// `looksLikeCredentialJwt` from the command redactor.
pub fn looks_like_credential_jwt(value: &str) -> bool {
    let segments: Vec<&str> = value.split('.').collect();
    if !matches!(segments.len(), 3 | 5) {
        return false;
    }
    for (index, part) in segments.iter().enumerate() {
        // A compact JWE direct encryption has no encrypted-key segment.
        if segments.len() == 5 && index == 1 && part.is_empty() {
            continue;
        }
        if part.is_empty() || !part.chars().all(is_field_char) {
            return false;
        }
    }
    if segments[0].starts_with("eyJ") {
        return true;
    }
    match atob(segments[0]) {
        Some(bytes) => match serde_json::from_slice::<Value>(&bytes) {
            Ok(Value::Object(o)) => o.get("alg").is_some_and(Value::is_string),
            _ => false,
        },
        None => false,
    }
}

/// Node's `atob` on a base64url segment.
fn atob(segment: &str) -> Option<Vec<u8>> {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut table = [255u8; 256];
    for (i, c) in TABLE.iter().enumerate() {
        table[*c as usize] = i as u8;
    }
    let chars: Vec<u8> = segment
        .bytes()
        .map(|b| match b {
            b'-' => b'+',
            b'_' => b'/',
            other => other,
        })
        .collect();
    if chars.len() % 4 == 1 {
        return None;
    }
    let mut out = Vec::with_capacity(chars.len() * 3 / 4);
    let mut acc: u32 = 0;
    let mut n = 0;
    for b in chars {
        let v = table[b as usize];
        if v == 255 {
            return None;
        }
        acc = (acc << 6) | u32::from(v);
        n += 1;
        if n == 4 {
            out.push((acc >> 16) as u8);
            out.push((acc >> 8) as u8);
            out.push(acc as u8);
            acc = 0;
            n = 0;
        }
    }
    match n {
        0 => {}
        2 => out.push((acc >> 4) as u8),
        3 => {
            out.push((acc >> 10) as u8);
            out.push((acc >> 2) as u8);
        }
        _ => return None,
    }
    Some(out)
}

pub fn is_public_executor_tool_selector(value: &str) -> bool {
    PUBLIC_EXECUTOR_TOOL_SELECTORS.contains(&value)
}

/// A hand-written matcher for `COMMAND_JWT_RE`
/// (`\b(?<![A-Za-z0-9_]-*)[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{8,}){2}(?:\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})?\b`),
/// whose variable-width lookbehind `fancy-regex` cannot express. Returns byte (start, end) spans
/// found left to right, non-overlapping, as `exec` with `/g` yields them.
fn find_jwt_matches(input: &str) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    while pos < input.len() {
        match jwt_match_from(input, pos) {
            Some((start, end)) => {
                out.push((start, end));
                pos = end;
            }
            None => pos = step(input, pos),
        }
    }
    out
}

/// Three (or greedily five) segments of at least 8 field characters separated by dots.
fn jwt_match_from(input: &str, from: usize) -> Option<(usize, usize)> {
    let mut start = from;
    while start < input.len() {
        if char_at(input, start).is_some_and(is_field_char) {
            let mut end = start;
            let mut segs: Vec<usize> = Vec::new();
            let mut complete = false;
            for k in 0..5 {
                let seg_start = end;
                while char_at(input, end).is_some_and(is_field_char) {
                    end = step(input, end);
                }
                if end - seg_start < 8 {
                    if k >= 3 {
                        complete = true;
                    }
                    break;
                }
                segs.push(end);
                if k == 4 {
                    complete = true;
                    break;
                }
                if char_at(input, end) != Some('.') {
                    if k >= 3 {
                        complete = true;
                    }
                    break;
                }
                end = step(input, end);
            }
            if complete && segs.len() >= 3 {
                let end5 = end;
                let end3 = segs[2];
                // Greedy first: the five-segment form, then the three-segment backtrack.
                for candidate in [end5, end3] {
                    if word_boundary(input, start)
                        && word_boundary(input, candidate)
                        && jwt_start_allowed(input, start)
                    {
                        return Some((start, candidate));
                    }
                }
            }
            start = step(input, start);
            continue;
        }
        start = step(input, start);
    }
    None
}

fn contains_standalone_secret_token(value: &str) -> bool {
    for i in [0usize, 2, 1] {
        if token_matches(value, i) {
            return true;
        }
    }
    find_jwt_matches(value)
        .iter()
        .any(|(s, e)| looks_like_credential_jwt(&value[*s..*e]))
}

/// One token matcher without its trailing `\b`; the `\b` is applied by `fix_token_end`.
fn token_matches(text: &str, i: usize) -> bool {
    let re = token_re(i);
    let mut pos = 0usize;
    while pos <= text.len() {
        let hit = match re.find_from_pos(text, pos) {
            Ok(Some(h)) => h,
            _ => return false,
        };
        if fix_token_end(text, hit.start(), hit.end(), TOKEN_MATCHERS[i].1).is_some() {
            return true;
        }
        pos = hit.start() + 1;
    }
    false
}

/// Reproduce `\b` at the end of a greedy run: choose the longest prefix (at least `min_len`
/// characters) whose last character sits on a word boundary.
fn fix_token_end(text: &str, start: usize, run_end: usize, min_len: usize) -> Option<usize> {
    let mut cand = run_end;
    while cand > start {
        let last_word = prev_char(text, cand).is_some_and(is_word);
        let next_word = char_at(text, cand).is_some_and(is_word);
        if last_word != next_word && cand >= start + min_len {
            return Some(cand);
        }
        cand -= 1;
    }
    None
}

/// Replace every match of token matcher `i`, honouring the trailing `\b` and the fact that the
/// source regex restarts its search at the end of the adjusted match.
fn replace_token_matches(text: &str, i: usize, redacted: &str) -> String {
    let re = token_re(i);
    let mut out = String::with_capacity(text.len());
    let mut copied = 0usize;
    let mut pos = 0usize;
    while pos <= text.len() {
        let hit = match re.find_from_pos(text, pos) {
            Ok(Some(h)) => h,
            _ => break,
        };
        match fix_token_end(text, hit.start(), hit.end(), TOKEN_MATCHERS[i].1) {
            Some(end) => {
                out.push_str(&text[copied..hit.start()]);
                out.push_str(redacted);
                copied = end;
                pos = end;
            }
            None => {
                pos = hit.start() + 1;
            }
        }
    }
    out.push_str(&text[copied..]);
    out
}

fn redact_set_aside_command_text(command: &str, redacted: &str) -> String {
    // 1. `Authorization: Bearer <token>`.
    let command = replace_group1(command, auth_bearer_re(), redacted);
    // 2. CLI secret options.
    let command = replace_prefix_and_suffix(&command, cli_secret_option_re(), redacted);
    // 3. `KEY=value` environment assignments.
    let command = replace_env_assignments(&command, env_assignment_re(), redacted);
    // 4-10. Known token shapes.
    let mut command = command;
    for i in 0..TOKEN_MATCHERS.len() {
        command = replace_token_matches(&command, i, redacted);
    }
    // 11. JWT-shaped tokens, kept unless they decode as credentials.
    let matches = find_jwt_matches(&command);
    if matches.is_empty() {
        return command;
    }
    let mut text = String::with_capacity(command.len());
    let mut copied = 0usize;
    for (start, end) in matches {
        let m = &command[start..end];
        let replacement = if looks_like_credential_jwt(m) {
            redacted.to_string()
        } else {
            m.to_string()
        };
        text.push_str(&command[copied..start]);
        text.push_str(&replacement);
        copied = end;
    }
    text.push_str(&command[copied..]);
    text
}

/// `.replace(re, "$1<redacted>")`.
fn replace_group1(text: &str, re: &Regex, redacted: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut copied = 0usize;
    let mut pos = 0usize;
    while pos <= text.len() {
        let caps = match re.captures_from_pos(text, pos) {
            Ok(Some(c)) => c,
            _ => break,
        };
        let full = caps.get(0).unwrap();
        let g1 = caps.get(1).unwrap();
        out.push_str(&text[copied..g1.end()]);
        out.push_str(redacted);
        copied = full.end();
        pos = full.end();
    }
    out.push_str(&text[copied..]);
    out
}

/// `.replace(re, "$1<redacted>$3")` for the CLI-option regex.
fn replace_prefix_and_suffix(text: &str, re: &Regex, redacted: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut copied = 0usize;
    let mut pos = 0usize;
    while pos <= text.len() {
        let caps = match re.captures_from_pos(text, pos) {
            Ok(Some(c)) => c,
            _ => break,
        };
        let full = caps.get(0).unwrap();
        let g1 = caps.get(1).unwrap();
        let g3 = caps.get(3).unwrap();
        out.push_str(&text[copied..g1.end()]);
        out.push_str(redacted);
        out.push_str(g3.as_str());
        copied = full.end();
        pos = full.end();
    }
    out.push_str(&text[copied..]);
    out
}

/// `.replace(re, callback)` for the environment-assignment regex: the assignment keeps its
/// opening quote (groups 2/4) around the redacted value; an unquoted value is dropped.
fn replace_env_assignments(text: &str, re: &Regex, redacted: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut copied = 0usize;
    let mut pos = 0usize;
    while pos <= text.len() {
        let caps = match re.captures_from_pos(text, pos) {
            Ok(Some(c)) => c,
            _ => break,
        };
        let full = caps.get(0).unwrap();
        let prefix = caps.get(1).unwrap();
        let escaped_quote = caps.get(2).map(|g| g.as_str());
        let raw_quote = caps.get(4).map(|g| g.as_str());
        let quote = escaped_quote.or(raw_quote);
        out.push_str(&text[copied..prefix.end()]);
        match quote {
            Some(q) => {
                out.push_str(q);
                out.push_str(redacted);
                out.push_str(q);
            }
            None => out.push_str(redacted),
        }
        copied = full.end();
        pos = full.end();
    }
    out.push_str(&text[copied..]);
    out
}

fn maybe_contains_secret_text(input: &str) -> bool {
    let lower = input.to_lowercase();
    SECRET_TEXT_HINTS.iter().any(|h| lower.contains(h)) || input.contains('.')
}

/// `redactCommandText` from the command redactor.
pub fn redact_command_text(command: &str, redacted_value: &str) -> String {
    if !maybe_contains_secret_text(command) {
        return command.to_string();
    }
    let protected = protect_sigv4_presigned_url_parameters(command, &contains_standalone_secret_token);
    let redacted = redact_set_aside_command_text(&protected.text, redacted_value);
    restore_kept(&redacted, &protected.kept)
}

// ---- JSON / record sanitizing ---------------------------------------------------------------

fn is_undefined(v: &Value) -> bool {
    v.as_object()
        .is_some_and(|o| o.len() == 1 && o.get("$undefined") == Some(&Value::Bool(true)))
}

fn is_plain_object(v: &Value) -> bool {
    v.is_object()
}

/// `Object.entries`: integer-like keys in ascending numeric order first, then the rest in
/// insertion order. Arrays contribute their index entries.
fn js_entries(v: &Value) -> Vec<(String, Value)> {
    match v {
        Value::Array(items) => items
            .iter()
            .enumerate()
            .map(|(i, x)| (i.to_string(), x.clone()))
            .collect(),
        Value::Object(o) => {
            let mut ints: Vec<(u64, (String, Value))> = Vec::new();
            let mut rest: Vec<(String, Value)> = Vec::new();
            for (k, x) in o {
                if is_array_index(k) {
                    ints.push((k.parse::<u64>().unwrap_or(0), (k.clone(), x.clone())));
                } else {
                    rest.push((k.clone(), x.clone()));
                }
            }
            ints.sort_by_key(|(n, _)| *n);
            let mut out: Vec<(String, Value)> = ints.into_iter().map(|(_, e)| e).collect();
            out.extend(rest);
            out
        }
        Value::String(s) => s
            .encode_utf16()
            .enumerate()
            .map(|(i, u)| {
                let ch = char::from_u32(u32::from(u)).unwrap_or('\u{fffd}');
                (i.to_string(), Value::String(ch.to_string()))
            })
            .collect(),
        _ => Vec::new(),
    }
}

fn is_array_index(k: &str) -> bool {
    if k.is_empty() || k.len() > 10 || !k.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    if k.len() > 1 && k.starts_with('0') {
        return false;
    }
    k.parse::<u64>().is_ok_and(|n| n < 4_294_967_295)
}

fn obj(pairs: Vec<(&str, Value)>) -> Value {
    let mut map = Map::new();
    for (k, v) in pairs {
        map.insert(k.to_string(), v);
    }
    Value::Object(map)
}

fn plain_redacted() -> Value {
    obj(vec![
        ("type", Value::String("plain".into())),
        ("value", Value::String(REDACTED.to_string())),
    ])
}

fn safe_secret_version(value: &Value) -> Option<Value> {
    if let Some(s) = value.as_str() {
        return (s == "latest").then(|| value.clone());
    }
    match js_number_f64(value) {
        Some(n) if n.fract() == 0.0 && n > 0.0 => Some(value.clone()),
        _ => None,
    }
}

fn is_secret_ref_binding(value: &Value) -> bool {
    let Some(o) = value.as_object() else {
        return false;
    };
    o.get("type").and_then(Value::as_str) == Some("secret_ref")
        && o.get("secretId")
            .and_then(Value::as_str)
            .is_some_and(|id| secret_reference_id_re().is_match(id).unwrap_or(false))
}

fn is_user_secret_ref_binding(value: &Value) -> bool {
    let Some(o) = value.as_object() else {
        return false;
    };
    o.get("type").and_then(Value::as_str) == Some("user_secret_ref")
        && o.get("key")
            .and_then(Value::as_str)
            .is_some_and(|key| {
                user_secret_key_re().is_match(key).unwrap_or(false)
                    && redact_sensitive_text_str(key) == key
            })
}

fn is_plain_binding(value: &Value) -> bool {
    let Some(o) = value.as_object() else {
        return false;
    };
    o.get("type").and_then(Value::as_str) == Some("plain") && o.contains_key("value")
}

fn looks_like_credential_string(s: &str) -> bool {
    looks_like_credential_jwt(s) && !is_public_executor_tool_selector(s)
}

/// Port of `looksLikeCredentialToken` (`packages/shared/src/validators/secret.ts`).
pub fn looks_like_credential_token(value: &str) -> bool {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return false;
    }
    credential_token_re().is_match(trimmed).unwrap_or(false)
}

fn is_audit_count_field(key: &str, value: &Value) -> bool {
    AUDIT_COUNT_KEYS.contains(&key)
        && js_number_f64(value).is_some_and(|n| n.is_finite())
}

/// A JS number received in a structured value, `{"$num": ...}` markers included.
fn js_number_f64(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::Object(o) if o.len() == 1 => match o.get("$num")?.as_str()? {
            "NaN" => Some(f64::NAN),
            "Infinity" => Some(f64::INFINITY),
            "-Infinity" => Some(f64::NEG_INFINITY),
            "-0" => Some(-0.0),
            _ => None,
        },
        _ => None,
    }
}

fn is_known_prp_event_discriminator(
    container: &Map<String, Value>,
    key: &str,
    value: &Value,
) -> bool {
    if key != "eventType" {
        return false;
    }
    let Some(event_type) = value.as_str() else {
        return false;
    };
    let schema = container.get("schema").and_then(Value::as_str);
    let schema_version = container.get("schemaVersion").and_then(js_number_f64);
    match (schema, schema_version) {
        (Some("paperclip.prp.event.v1"), Some(1.0)) => PRP_V1_EVENT_TYPES.contains(&event_type),
        (Some("paperclip.prp.event.v2"), Some(2.0)) => {
            PRP_V1_EVENT_TYPES.contains(&event_type) || PRP_V2_EVENT_TYPES.contains(&event_type)
        }
        _ => false,
    }
}

fn is_schema_discriminator(key: &str, value: &Value) -> bool {
    (key == "schema" || key == "runtimeSchema")
        && value
            .as_str()
            .is_some_and(|v| PUBLIC_SCHEMA_IDS.contains(&v))
}

fn sanitize_command_args(args: &[Value]) -> Value {
    let mut redact_next = false;
    let mut out = Vec::with_capacity(args.len());
    for arg in args {
        if redact_next {
            redact_next = false;
            out.push(Value::String(REDACTED.to_string()));
            continue;
        }
        if let Some(s) = arg.as_str() {
            if cli_secret_flag_re().is_match(s.trim()).unwrap_or(false) {
                redact_next = true;
                out.push(arg.clone());
                continue;
            }
            out.push(Value::String(redact_sensitive_text_str(s)));
            continue;
        }
        out.push(sanitize_value(arg));
    }
    Value::Array(out)
}

fn sanitize_value(value: &Value) -> Value {
    if value.is_null() || is_undefined(value) {
        return value.clone();
    }
    if let Some(s) = value.as_str() {
        return if looks_like_credential_string(s) {
            Value::String(REDACTED.to_string())
        } else {
            Value::String(redact_sensitive_text_str(s))
        };
    }
    if let Value::Array(items) = value {
        return Value::Array(items.iter().map(sanitize_value).collect());
    }
    if is_secret_ref_binding(value) {
        let o = value.as_object().unwrap();
        let mut pairs: Vec<(&str, Value)> = vec![
            ("type", Value::String("secret_ref".into())),
            ("secretId", o.get("secretId").cloned().unwrap_or(Value::Null)),
        ];
        if let Some(v) = safe_secret_version(o.get("version").unwrap_or(&Value::Null)) {
            pairs.push(("version", v));
        }
        if let Some(pc) = o.get("projectionClass").and_then(Value::as_str) {
            if pc == "unclassified" || pc == "class_3_static_lease" {
                pairs.push(("projectionClass", Value::String(pc.to_string())));
            }
        }
        match o.get("projectionAllowlistKey") {
            Some(Value::Null) => pairs.push(("projectionAllowlistKey", Value::Null)),
            Some(Value::String(key))
                if projection_allowlist_key_re().is_match(key).unwrap_or(false)
                    && redact_sensitive_text_str(key) == *key =>
            {
                pairs.push(("projectionAllowlistKey", Value::String(key.clone())));
            }
            _ => {}
        }
        return obj(pairs);
    }
    if is_user_secret_ref_binding(value) {
        let o = value.as_object().unwrap();
        let mut pairs: Vec<(&str, Value)> = vec![
            ("type", Value::String("user_secret_ref".into())),
            ("key", o.get("key").cloned().unwrap_or(Value::Null)),
        ];
        if let Some(v) = safe_secret_version(o.get("version").unwrap_or(&Value::Null)) {
            pairs.push(("version", v));
        }
        if let Some(Value::Bool(b)) = o.get("required") {
            pairs.push(("required", Value::Bool(*b)));
        }
        if let Some(Value::Bool(b)) = o.get("allowMissingOverride") {
            pairs.push(("allowMissingOverride", Value::Bool(*b)));
        }
        return obj(pairs);
    }
    if is_plain_binding(value) {
        let inner = value
            .as_object()
            .and_then(|o| o.get("value"))
            .cloned()
            .unwrap_or(Value::Null);
        return obj(vec![
            ("type", Value::String("plain".into())),
            ("value", sanitize_value(&inner)),
        ]);
    }
    if !is_plain_object(value) {
        return value.clone();
    }
    sanitize_entries(js_entries(value))
}

struct RedactedKeyAllocator {
    used_base: bool,
    next_suffix: usize,
    existing: HashSet<String>,
}

impl RedactedKeyAllocator {
    fn allocate(&mut self, base: &str) -> String {
        if !self.used_base {
            self.used_base = true;
            if !self.existing.contains(base) {
                return base.to_string();
            }
        }
        loop {
            let candidate = format!("{}_{}", base, self.next_suffix);
            self.next_suffix += 1;
            if !self.existing.contains(&candidate) {
                return candidate;
            }
        }
    }
}

fn is_credential_shaped_object_key(key: &str) -> bool {
    if looks_like_credential_token(key) {
        return true;
    }
    key.strip_prefix("access.")
        .is_some_and(looks_like_credential_token)
}

/// The record walker shared by `sanitizeRecord` and plain-object leaves of `sanitizeValue`.
/// `container` is the record the PRP discriminator check consults.
fn sanitize_entries_with(entries: Vec<(String, Value)>, container: &Map<String, Value>) -> Value {
    let existing: HashSet<String> = entries.iter().map(|(k, _)| k.clone()).collect();
    let mut allocator: Option<RedactedKeyAllocator> = None;
    let mut redacted = Map::new();
    for (key, value) in &entries {
        if is_credential_shaped_object_key(key) {
            let alloc = allocator.get_or_insert_with(|| RedactedKeyAllocator {
                used_base: false,
                next_suffix: 2,
                existing: existing.clone(),
            });
            let safe_key = alloc.allocate(REDACTED);
            let sanitized = if is_secret_ref_binding(value) || is_user_secret_ref_binding(value) {
                sanitize_value(value)
            } else if is_plain_binding(value) {
                plain_redacted()
            } else {
                Value::String(REDACTED.to_string())
            };
            redacted.insert(safe_key, sanitized);
            continue;
        }
        if command_args_key_re().is_match(key).unwrap_or(false) && value.is_array() {
            redacted.insert(
                key.clone(),
                sanitize_command_args(value.as_array().unwrap()),
            );
            continue;
        }
        if command_payload_key_re().is_match(key).unwrap_or(false) && value.is_string() {
            redacted.insert(
                key.clone(),
                Value::String(redact_sensitive_text_str(value.as_str().unwrap())),
            );
            continue;
        }
        if (secret_payload_key_re().is_match(key).unwrap_or(false)
            || AUDIT_COUNT_KEYS.contains(&key.as_str()))
            && key != AUDIT_REASON_KEY
            && !is_audit_count_field(key, value)
        {
            if is_secret_ref_binding(value) || is_user_secret_ref_binding(value) {
                redacted.insert(key.clone(), sanitize_value(value));
                continue;
            }
            if is_plain_binding(value) {
                redacted.insert(key.clone(), plain_redacted());
                continue;
            }
            redacted.insert(key.clone(), Value::String(REDACTED.to_string()));
            continue;
        }
        if value.is_string() && is_known_prp_event_discriminator(container, key, value) {
            redacted.insert(key.clone(), value.clone());
            continue;
        }
        if is_schema_discriminator(key, value) {
            redacted.insert(key.clone(), value.clone());
            continue;
        }
        if key == "surface" && value.is_string() {
            redacted.insert(
                key.clone(),
                Value::String(redact_sensitive_text_str(value.as_str().unwrap())),
            );
            continue;
        }
        if let Some(s) = value.as_str() {
            if looks_like_credential_jwt(s)
                && !is_public_executor_tool_selector(s)
                && !is_schema_discriminator(key, value)
            {
                redacted.insert(key.clone(), Value::String(REDACTED.to_string()));
                continue;
            }
        }
        redacted.insert(key.clone(), sanitize_value(value));
    }
    Value::Object(redacted)
}

fn sanitize_entries(entries: Vec<(String, Value)>) -> Value {
    let lookup: Map<String, Value> = entries.iter().cloned().collect();
    sanitize_entries_with(entries, &lookup)
}

/// Port of `sanitizeRecord` (`server/src/redaction.ts:947`).
pub fn sanitize_record(record: Value) -> Result<Value, String> {
    if record.is_null() || is_undefined(&record) {
        return Err("Cannot convert undefined or null to object".to_string());
    }
    Ok(sanitize_entries(js_entries(&record)))
}

/// Port of `redactEventPayload` (`server/src/redaction.ts:1026`).
pub fn redact_event_payload(payload: Option<Value>) -> Result<Option<Value>, String> {
    let Some(payload) = payload else {
        return Ok(None);
    };
    if !is_plain_object(&payload) {
        return Ok(Some(payload));
    }
    let sanitized = sanitize_entries(js_entries(&payload));
    if payload.get("schema").and_then(Value::as_str) != Some(NATIVE_RUN_SPAN_SCHEMA) {
        return Ok(Some(sanitized));
    }
    // Native run span identities are controlled diagnostics; restore the two known fields.
    let mut sanitized = sanitized;
    if let Value::Object(map) = &mut sanitized {
        for field in NATIVE_RUN_SPAN_FIELDS {
            if let Some(Value::String(s)) = payload.get(field) {
                if NATIVE_RUN_SPAN_NAMES.contains(&s.as_str()) {
                    map.insert(field.to_string(), Value::String(s.clone()));
                }
            }
        }
    }
    Ok(Some(sanitized))
}

fn redact_agent_env_binding(value: &Value) -> Value {
    if is_secret_ref_binding(value) || is_user_secret_ref_binding(value) {
        return sanitize_value(value);
    }
    if value.is_string() || is_plain_binding(value) {
        return plain_redacted();
    }
    if value.is_null() || is_undefined(value) {
        return value.clone();
    }
    Value::String(REDACTED.to_string())
}

/// Port of `redactAgentAdapterConfig` (`server/src/redaction.ts:1059`).
pub fn redact_agent_adapter_config(adapter_config: Value) -> Result<Value, String> {
    if !is_plain_object(&adapter_config) {
        return Ok(adapter_config);
    }
    let map = adapter_config.as_object().unwrap();
    let env = map.get("env").cloned();
    if !env.as_ref().is_some_and(is_plain_object) {
        return Ok(redact_event_payload(Some(adapter_config))?.unwrap_or_else(|| Value::Object(Map::new())));
    }
    let env = env.unwrap();
    // Redact `env` here and sanitize the remaining keys separately, so bindings are never
    // processed twice.
    let rest: Map<String, Value> = map
        .iter()
        .filter(|(k, _)| k.as_str() != "env")
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    let sanitized_rest =
        redact_event_payload(Some(Value::Object(rest)))?.unwrap_or_else(|| Value::Object(Map::new()));

    let env_entries = js_entries(&env);
    let existing: HashSet<String> = env_entries.iter().map(|(k, _)| k.clone()).collect();
    let mut allocator: Option<RedactedKeyAllocator> = None;
    let mut redacted_env = Map::new();
    for (key, value) in &env_entries {
        let mut safe_key = key.clone();
        if is_credential_shaped_object_key(key) {
            let alloc = allocator.get_or_insert_with(|| RedactedKeyAllocator {
                used_base: false,
                next_suffix: 2,
                existing: existing.clone(),
            });
            safe_key = alloc.allocate(REDACTED);
        }
        redacted_env.insert(safe_key, redact_agent_env_binding(value));
    }

    let mut out = match sanitized_rest {
        Value::Object(o) => o,
        _ => Map::new(),
    };
    out.insert("env".to_string(), Value::Object(redacted_env));
    Ok(Value::Object(out))
}

/// Port of `redactSensitiveText` (`server/src/redaction.ts:1090`).
pub fn redact_sensitive_text(input: String) -> Result<String, String> {
    Ok(redact_sensitive_text_str(&input))
}

fn redact_sensitive_text_str(input: &str) -> String {
    if !maybe_contains_secret_text(input) {
        return input.to_string();
    }
    let step1 = redact_standalone_bearer_credentials(&redact_authorization_credentials(input));
    let step2 = replace_with_groups(json_field_re(), &step1, REDACTED);
    let step3 = replace_with_groups(escaped_json_field_re(), &step2, REDACTED);
    redact_command_text(&step3, REDACTED)
}

/// `.replace(re, "$1<redacted>$2")` for the two JSON-field regexes.
fn replace_with_groups(re: &Regex, text: &str, redacted: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut copied = 0usize;
    let mut pos = 0usize;
    while pos <= text.len() {
        let caps = match re.captures_from_pos(text, pos) {
            Ok(Some(c)) => c,
            _ => break,
        };
        let full = caps.get(0).unwrap();
        let g1 = caps.get(1).map(|g| g.as_str()).unwrap_or("");
        let g2 = caps.get(2).map(|g| g.as_str()).unwrap_or("");
        out.push_str(&text[copied..full.start()]);
        out.push_str(g1);
        out.push_str(redacted);
        out.push_str(g2);
        copied = full.end();
        pos = full.end();
    }
    out.push_str(&text[copied..]);
    out
}
