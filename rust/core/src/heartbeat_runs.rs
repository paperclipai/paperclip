//! The company heartbeat-run list behind `GET /api/companies/:companyId/heartbeat-runs`:
//! `heartbeat.listRuns`, the per-row read decisions, and the list-row redaction over the
//! registered secret values, shaped and ordered exactly as the source serializes them.

use crate::auth::actor::Actor;
use crate::auth::authz::{self, RequestCtx};
use crate::js_json::{date_or_null, number};
use crate::local_secrets;
use chrono::{DateTime, Utc};
use serde_json::{json, Map, Value};
use sqlx::{PgPool, Row};

pub const HEARTBEAT_RUN_LIST_DEFAULT_LIMIT: i64 = 200;
pub const HEARTBEAT_RUN_LIST_MAX_LIMIT: i64 = 1000;
pub const HEARTBEAT_RUN_RESULT_SUMMARY_MAX_CHARS: i32 = 500;

const STORAGE_UNAVAILABLE_CODE: &str = "storage_unavailable";
const STORAGE_UNAVAILABLE_MESSAGE: &str = "File storage was unavailable, so this attempt stopped before it could save its work. Clippy will retry automatically when storage is back.";
const STORAGE_CREDENTIALS_REJECTED_MESSAGE: &str = "File storage rejected Clippy's storage credentials (they may have expired or been rotated), so this attempt stopped before it could save its work. Clippy will retry automatically when valid credentials are available.";
const STORAGE_UNAVAILABLE_HELD_MESSAGE: &str = "File storage was unavailable, so this attempt stopped before it could save its work. Clippy is not retrying it automatically. Retry or send a message to continue.";
const STORAGE_CREDENTIALS_REJECTED_HELD_MESSAGE: &str = "File storage rejected Clippy's storage credentials (they may have expired or been rotated), so this attempt stopped before it could save its work. Clippy is not retrying it automatically. Retry or send a message to continue.";

fn read_non_empty_string(value: Option<&str>) -> Option<&str> {
    value.filter(|v| !v.trim().is_empty())
}

/// `presentStorageFailureMessage`: rows held during a storage outage read with the held text.
pub fn present_storage_failure_message(error: Option<&str>, error_code: Option<&str>) -> Option<String> {
    if error_code == Some(STORAGE_UNAVAILABLE_CODE) {
        return error.map(str::to_owned);
    }
    if error == Some(STORAGE_UNAVAILABLE_MESSAGE) {
        return Some(STORAGE_UNAVAILABLE_HELD_MESSAGE.to_owned());
    }
    if error == Some(STORAGE_CREDENTIALS_REJECTED_MESSAGE) {
        return Some(STORAGE_CREDENTIALS_REJECTED_HELD_MESSAGE.to_owned());
    }
    error.map(str::to_owned)
}

const RUN_FAILURE_CAUSE_PATTERN: &str = "^[A-Za-z0-9_.:-]{1,80}$";

/// `normalizeRunFailureCause`: the stored cause when it has the closed shape, else `None`.
pub fn normalize_run_failure_cause(value: Option<&str>) -> Option<String> {
    let pattern = regex::Regex::new(RUN_FAILURE_CAUSE_PATTERN).ok()?;
    value
        .filter(|v| pattern.is_match(v))
        .map(str::to_owned)
}

/// `readRunFailureCause`: `resultJson.failureCause`, validated.
pub fn read_run_failure_cause(result_json: Option<&Value>) -> Option<String> {
    normalize_run_failure_cause(
        result_json
            .and_then(|r| r.as_object())
            .and_then(|r| r.get("failureCause"))
            .and_then(Value::as_str),
    )
}

/// `withoutSqlStatementText`: a Drizzle `Failed query:` statement (or a bare SQL statement
/// after a `$n` placeholder) becomes `Database query failed (<cause>)`; the caller's own
/// wrapper before it is kept.
pub fn without_sql_statement_text(message: &str, cause: Option<&str>) -> String {
    let failed_query = regex::Regex::new(r"(?i)\bFailed query:").ok();
    let sql_placeholder = regex::Regex::new(r"\$\d+\b").ok();
    let sql_statement = regex::Regex::new(
        r"(?i)\b(?:select\b[\s\S]*?\bfrom\b|insert\s+into\b|update\b[\s\S]*?\bset\b|delete\s+from\b|with\b[\s\S]*?\bas\s*\()",
    )
    .ok();
    let mut start = failed_query
        .as_ref()
        .and_then(|re| re.find(message))
        .map(|m| m.start());
    if start.is_none() {
        start = sql_placeholder
            .as_ref()
            .filter(|re| re.is_match(message))
            .and_then(|_| sql_statement.as_ref().and_then(|re| re.find(message)))
            .map(|m| m.start());
    }
    let Some(start) = start else {
        return message.to_owned();
    };
    let prefix = message[..start]
        .trim_end_matches(|c: char| c.is_whitespace() || matches!(c, ':' | ';' | ',' | '-'))
        .trim();
    let safe_cause = normalize_run_failure_cause(cause);
    let replacement = match safe_cause {
        Some(cause) => format!("Database query failed ({cause})"),
        None => "Database query failed".to_owned(),
    };
    if prefix.is_empty() {
        replacement
    } else {
        format!("{prefix}: {replacement}")
    }
}

/// `withoutSqlRunError`: a run row's `error` without SQL statement text.
pub fn without_sql_run_error(value: &Value) -> Value {
    let Some(record) = value.as_object() else {
        return value.clone();
    };
    let Some(error) = record.get("error").and_then(Value::as_str) else {
        return value.clone();
    };
    let cleaned = without_sql_statement_text(
        error,
        read_run_failure_cause(record.get("resultJson")).as_deref(),
    );
    if cleaned == error {
        return value.clone();
    }
    let mut out = record.clone();
    out.insert("error".into(), Value::String(cleaned));
    Value::Object(out)
}

/// `summarizeHeartbeatRunContextSnapshot`: only the non-empty allowed keys, `null` when none.
pub fn summarize_context_snapshot(snapshot: Option<&Value>) -> Value {
    let mut summary = Map::new();
    for key in [
        "issueId",
        "taskId",
        "taskKey",
        "commentId",
        "wakeCommentId",
        "wakeReason",
        "wakeSource",
        "wakeTriggerDetail",
    ] {
        if let Some(value) = snapshot
            .and_then(|s| s.as_object())
            .and_then(|s| s.get(key))
            .and_then(Value::as_str)
            .and_then(|v| read_non_empty_string(Some(v)))
        {
            summary.insert(key.to_owned(), Value::String(value.to_owned()));
        }
    }
    if summary.is_empty() {
        Value::Null
    } else {
        Value::Object(summary)
    }
}

/// `summarizeHeartbeatRunListResultJson`: bounded text fields, and the cost aliases parsed to
/// numbers; `null` when nothing survives.
pub fn summarize_result_json(
    summary: Option<&str>,
    result: Option<&str>,
    message: Option<&str>,
    error: Option<&str>,
    total_cost_usd: Option<&str>,
    cost_usd: Option<&str>,
    cost_usd_camel: Option<&str>,
) -> Value {
    let mut out = Map::new();
    for (key, value) in [
        ("summary", summary),
        ("result", result),
        ("message", message),
        ("error", error),
    ] {
        if let Some(normalized) = read_non_empty_string(value) {
            out.insert(key.to_owned(), Value::String(normalized.to_owned()));
        }
    }
    for (key, value) in [
        ("total_cost_usd", total_cost_usd),
        ("cost_usd", cost_usd),
        ("costUsd", cost_usd_camel),
    ] {
        let Some(normalized) = read_non_empty_string(value) else {
            continue;
        };
        if let Ok(parsed) = normalized.parse::<f64>() {
            if parsed.is_finite() {
                out.insert(key.to_owned(), number(parsed));
            }
        }
    }
    if out.is_empty() {
        Value::Null
    } else {
        Value::Object(out)
    }
}

fn finite_number(value: Option<&Value>) -> Option<f64> {
    match value? {
        Value::Number(n) => n.as_f64().filter(|f| f.is_finite()),
        Value::String(s) if !s.trim().is_empty() => s.trim().parse::<f64>().ok().filter(|f| f.is_finite()),
        _ => None,
    }
}

fn first_finite(values: &[Option<&Value>]) -> Option<f64> {
    values.iter().find_map(|value| finite_number(*value))
}

fn pick_token_usage(usage: Option<&Value>) -> Option<Value> {
    let record = usage?.as_object()?;
    let picked = json!({
        "inputTokens": first_finite(&[record.get("inputTokens"), record.get("input_tokens")]),
        "cachedInputTokens": first_finite(&[record.get("cachedInputTokens"), record.get("cached_input_tokens")]),
        "outputTokens": first_finite(&[record.get("outputTokens"), record.get("output_tokens")]),
        "totalTokens": first_finite(&[record.get("totalTokens"), record.get("total_tokens")]),
    });
    let picked = picked.as_object()?; // always an object
    if picked.values().all(|v| v.is_null()) {
        None
    } else {
        Some(Value::Object(picked.clone()))
    }
}

/// `runDurationMs`: finished minus started, clamped at zero; "now" while still running.
fn run_duration_ms(started_at: Option<DateTime<Utc>>, finished_at: Option<DateTime<Utc>>, now: DateTime<Utc>) -> Option<f64> {
    let started = started_at?;
    let end = finished_at.unwrap_or(now);
    Some((end - started).num_milliseconds().max(0) as f64)
}

/// `redactHeartbeatRunListRow`: the locked disclosure an unreadable issue-bound run keeps —
/// identity, timing, status and budget-oversight fields only. `agentName` and `adapterType`
/// are absent from list rows, so the JSON omits those keys (`JSON.stringify` drops undefined).
pub fn redact_heartbeat_run_list_row(row: &Value, now: DateTime<Utc>) -> Value {
    let record = row.as_object();
    let get = |key: &str| record.and_then(|r| r.get(key));
    let usage = get("usageJson").filter(|v| !v.is_null());
    let result = get("resultJson").filter(|v| !v.is_null());
    let cost_usd = first_finite(&[
        get("costUsd"),
        result.and_then(|r| r.get("costUsd")),
        result.and_then(|r| r.get("cost_usd")),
        result.and_then(|r| r.get("total_cost_usd")),
        usage.and_then(|u| u.get("costUsd")),
        usage.and_then(|u| u.get("cost_usd")),
        usage.and_then(|u| u.get("total_cost_usd")),
    ]);
    let usage_source: Option<Value> = usage.cloned().or_else(|| {
        let has_tokens = ["inputTokens", "cachedInputTokens", "outputTokens", "totalTokens"]
            .iter()
            .any(|key| get(key).is_some_and(|v| !v.is_null()));
        has_tokens.then(|| {
            json!({
                "inputTokens": get("inputTokens").cloned().unwrap_or(Value::Null),
                "cachedInputTokens": get("cachedInputTokens").cloned().unwrap_or(Value::Null),
                "outputTokens": get("outputTokens").cloned().unwrap_or(Value::Null),
                "totalTokens": get("totalTokens").cloned().unwrap_or(Value::Null),
            })
        })
    });
    let text = |key: &str| -> Value {
        match get(key) {
            Some(Value::String(s)) => Value::String(s.clone()),
            Some(Value::Null) | None => Value::Null,
            Some(other) => other.clone(),
        }
    };
    // `agentName` and `adapterType` are `undefined` on list rows; `JSON.stringify` drops
    // those keys, so the disclosure carries them only when the row actually had them.
    let optional = |key: &str| get(key).cloned();
    let started_at = get("startedAt").filter(|v| !v.is_null()).cloned().unwrap_or(Value::Null);
    let finished_at = get("finishedAt").filter(|v| !v.is_null()).cloned().unwrap_or(Value::Null);
    let duration_ms = run_duration_ms(
        timestamp_of(get("startedAt")),
        timestamp_of(get("finishedAt")),
        now,
    );
    let mut out = Map::new();
    out.insert("id".into(), text("id"));
    out.insert("companyId".into(), text("companyId"));
    out.insert("agentId".into(), text("agentId"));
    if let Some(agent_name) = optional("agentName") {
        out.insert("agentName".into(), agent_name);
    }
    if let Some(adapter_type) = optional("adapterType") {
        out.insert("adapterType".into(), adapter_type);
    }
    out.insert("invocationSource".into(), text("invocationSource"));
    out.insert("status".into(), text("status"));
    out.insert("startedAt".into(), started_at);
    out.insert("finishedAt".into(), finished_at);
    out.insert("createdAt".into(), text("createdAt"));
    out.insert("updatedAt".into(), text("updatedAt"));
    out.insert("durationMs".into(), duration_ms.map_or(Value::Null, number));
    out.insert("costUsd".into(), cost_usd.map_or(Value::Null, number));
    out.insert(
        "usageJson".into(),
        pick_token_usage(usage_source.as_ref()).unwrap_or(Value::Null),
    );
    out.insert("redacted".into(), Value::Bool(true));
    Value::Object(out)
}

fn timestamp_of(value: Option<&Value>) -> Option<DateTime<Utc>> {
    value?.as_str().and_then(|s| DateTime::parse_from_rfc3339(s).ok().map(|d| d.with_timezone(&Utc)))
}

/// `latestFailedRunsByAgent`: the latest run per agent, kept only when it failed or timed out.
pub fn latest_failed_runs_by_agent(runs: &[Value]) -> Vec<Value> {
    let mut sorted: Vec<&Value> = runs.iter().collect();
    // Stable sort by createdAt descending; ties keep their input order, like the source.
    sorted.sort_by_key(|run| -timestamp_of(run.get("createdAt")).map(|t| t.timestamp_millis()).unwrap_or(i64::MIN));
    let mut order: Vec<String> = Vec::new();
    let mut latest: std::collections::HashMap<String, Value> = std::collections::HashMap::new();
    for run in sorted {
        let agent_id = run.get("agentId").and_then(Value::as_str).unwrap_or_default().to_owned();
        if !latest.contains_key(&agent_id) {
            order.push(agent_id.clone());
            latest.insert(agent_id.clone(), run.clone());
        }
    }
    order
        .into_iter()
        .filter_map(|agent_id| latest.remove(&agent_id))
        .filter(|run| matches!(run.get("status").and_then(Value::as_str), Some("failed") | Some("timed_out")))
        .collect()
}

/// `parseInt(text, 10)`: an optional sign, then leading digits only.
fn js_parse_int(text: &str) -> Option<i64> {
    let trimmed = text.trim_start();
    let mut end = 0usize;
    let bytes = trimmed.as_bytes();
    if matches!(bytes.first(), Some(b'+') | Some(b'-')) {
        end = 1;
    }
    while end < bytes.len() && bytes[end].is_ascii_digit() {
        end += 1;
    }
    if end == 0 || (end == 1 && !bytes[0].is_ascii_digit()) {
        return None;
    }
    trimmed[..end].parse::<i64>().ok()
}

/// The exact limit the route computes from the raw `limit` query text: `parseInt || default`,
/// then clamped, then clamped again inside the service. A parsed `0` is falsy and takes the
/// default, which the source applies before the clamp.
pub fn parse_limit(limit_param: Option<&str>) -> i64 {
    match limit_param {
        Some(text) => {
            let parsed = js_parse_int(text).filter(|n| *n != 0).unwrap_or(HEARTBEAT_RUN_LIST_DEFAULT_LIMIT);
            parsed.clamp(1, HEARTBEAT_RUN_LIST_MAX_LIMIT)
        }
        None => HEARTBEAT_RUN_LIST_DEFAULT_LIMIT,
    }
}

/// Whether the server encoding forces the conservative (legacy) result projection.
async fn has_unsafe_text_projection_database(db: &PgPool) -> Result<bool, sqlx::Error> {
    let row = sqlx::query("select current_setting('server_encoding') as server_encoding")
        .fetch_optional(db)
        .await?;
    let encoding = row
        .and_then(|row| row.try_get::<Option<String>, _>(0).ok())
        .flatten();
    Ok(encoding.is_some_and(|e| e.to_uppercase() == "SQL_ASCII"))
}

/// One shaped list row as the source maps it, with typed column values. The `variant` marks
/// which select column set the row came from.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum ListVariant {
    Full,
    Summary,
    Legacy,
}

/// The shaped row exactly as `listRuns` maps it. Typed fields rather than a row so the shape
/// is testable without a database.
#[allow(clippy::too_many_arguments)]
fn list_row_json(
    variant: ListVariant,
    id: &str,
    responsible_user_id: Option<&str>,
    company_id: &str,
    agent_id: &str,
    scope_kind: Option<&str>,
    issue_id: Option<&str>,
    invocation_source: &str,
    trigger_detail: Option<&str>,
    status: &str,
    input_tokens: Option<&str>,
    cached_input_tokens: Option<&str>,
    output_tokens: Option<&str>,
    total_tokens: Option<&str>,
    cost_usd: Option<&str>,
    started_at: Option<DateTime<Utc>>,
    finished_at: Option<DateTime<Utc>>,
    error: Option<&str>,
    error_code: Option<&str>,
    wakeup_request_id: Option<&str>,
    exit_code: Option<i32>,
    signal: Option<&str>,
    usage_json: Option<&Value>,
    session_id_before: Option<&str>,
    session_id_after: Option<&str>,
    log_store: Option<&str>,
    log_ref: Option<&str>,
    log_bytes: Option<i64>,
    log_sha256: Option<&str>,
    log_compressed: bool,
    external_run_id: Option<&str>,
    process_pid: Option<i32>,
    process_group_id: Option<i32>,
    process_started_at: Option<DateTime<Utc>>,
    last_output_at: Option<DateTime<Utc>>,
    last_output_seq: i32,
    last_output_stream: Option<&str>,
    last_output_bytes: Option<i64>,
    retry_of_run_id: Option<&str>,
    process_loss_retry_count: i32,
    scheduled_retry_at: Option<DateTime<Utc>>,
    scheduled_retry_attempt: i32,
    scheduled_retry_reason: Option<&str>,
    liveness_state: Option<&str>,
    liveness_reason: Option<&str>,
    continuation_attempt: i32,
    last_useful_action_at: Option<DateTime<Utc>>,
    next_action: Option<&str>,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
    context_issue_id: Option<&str>,
    context_task_id: Option<&str>,
    context_task_key: Option<&str>,
    context_comment_id: Option<&str>,
    context_wake_comment_id: Option<&str>,
    context_wake_reason: Option<&str>,
    context_wake_source: Option<&str>,
    context_wake_trigger_detail: Option<&str>,
    result_summary: Option<&str>,
    result_result: Option<&str>,
    result_message: Option<&str>,
    result_error: Option<&str>,
    result_total_cost_usd: Option<&str>,
    result_cost_usd: Option<&str>,
    result_cost_usd_camel: Option<&str>,
) -> Value {
    let mut r = Map::new();
    let text = |value: Option<&str>| value.map_or(Value::Null, |s| Value::String(s.to_owned()));
    let date = |at: Option<DateTime<Utc>>| date_or_null(at);
    let int = |n: Option<i32>| n.map_or(Value::Null, |n| Value::Number(n.into()));
    let long = |n: Option<i64>| n.map_or(Value::Null, |n| serde_json::Number::from_f64(n as f64).map_or(Value::Null, Value::Number));
    let numeric = |s: Option<&str>| text(s);
    r.insert("id".into(), Value::String(id.to_owned()));
    r.insert("responsibleUserId".into(), text(responsible_user_id));
    r.insert("companyId".into(), Value::String(company_id.to_owned()));
    r.insert("agentId".into(), Value::String(agent_id.to_owned()));
    r.insert("scopeKind".into(), text(scope_kind));
    r.insert("issueId".into(), text(issue_id));
    r.insert("invocationSource".into(), Value::String(invocation_source.to_owned()));
    r.insert("triggerDetail".into(), text(trigger_detail));
    r.insert("status".into(), Value::String(status.to_owned()));
    r.insert("inputTokens".into(), numeric(input_tokens));
    r.insert("cachedInputTokens".into(), numeric(cached_input_tokens));
    r.insert("outputTokens".into(), numeric(output_tokens));
    r.insert("totalTokens".into(), numeric(total_tokens));
    r.insert("costUsd".into(), numeric(cost_usd));
    r.insert("startedAt".into(), date(started_at));
    r.insert("finishedAt".into(), date(finished_at));
    r.insert(
        "error".into(),
        // The spread overwrite keeps `error` where the column first put it, but with the
        // presentable message.
        present_storage_failure_message(
            if variant == ListVariant::Legacy { None } else { error },
            error_code,
        )
        .map_or(Value::Null, Value::String),
    );
    r.insert("wakeupRequestId".into(), text(wakeup_request_id));
    r.insert("exitCode".into(), int(exit_code));
    r.insert("signal".into(), text(signal));
    r.insert(
        "usageJson".into(),
        if variant == ListVariant::Summary { Value::Null } else { usage_json.cloned().unwrap_or(Value::Null) },
    );
    r.insert("sessionIdBefore".into(), if variant == ListVariant::Summary { Value::Null } else { text(session_id_before) });
    r.insert("sessionIdAfter".into(), if variant == ListVariant::Summary { Value::Null } else { text(session_id_after) });
    r.insert("logStore".into(), if variant == ListVariant::Summary { Value::Null } else { text(log_store) });
    r.insert("logRef".into(), if variant == ListVariant::Summary { Value::Null } else { text(log_ref) });
    r.insert("logBytes".into(), if variant == ListVariant::Summary { Value::Null } else { long(log_bytes) });
    r.insert("logSha256".into(), if variant == ListVariant::Summary { Value::Null } else { text(log_sha256) });
    r.insert("logCompressed".into(), Value::Bool(log_compressed));
    r.insert("stdoutExcerpt".into(), Value::Null);
    r.insert("stderrExcerpt".into(), Value::Null);
    r.insert("errorCode".into(), text(error_code));
    r.insert("externalRunId".into(), if variant == ListVariant::Summary { Value::Null } else { text(external_run_id) });
    r.insert("processPid".into(), if variant == ListVariant::Summary { Value::Null } else { int(process_pid) });
    r.insert("processGroupId".into(), if variant == ListVariant::Summary { Value::Null } else { int(process_group_id) });
    r.insert("processStartedAt".into(), date(process_started_at));
    r.insert("lastOutputAt".into(), date(last_output_at));
    r.insert("lastOutputSeq".into(), Value::Number(last_output_seq.into()));
    r.insert("lastOutputStream".into(), text(last_output_stream));
    r.insert("lastOutputBytes".into(), long(last_output_bytes));
    r.insert("retryOfRunId".into(), text(retry_of_run_id));
    r.insert("processLossRetryCount".into(), Value::Number(process_loss_retry_count.into()));
    r.insert("scheduledRetryAt".into(), date(scheduled_retry_at));
    r.insert("scheduledRetryAttempt".into(), Value::Number(scheduled_retry_attempt.into()));
    r.insert("scheduledRetryReason".into(), text(scheduled_retry_reason));
    r.insert("livenessState".into(), text(liveness_state));
    r.insert("livenessReason".into(), text(liveness_reason));
    r.insert("continuationAttempt".into(), Value::Number(continuation_attempt.into()));
    r.insert("lastUsefulActionAt".into(), date(last_useful_action_at));
    r.insert("nextAction".into(), text(next_action));
    r.insert("createdAt".into(), date(Some(created_at)));
    r.insert("updatedAt".into(), date(Some(updated_at)));
    r.insert(
        "contextSnapshot".into(),
        summarize_context_snapshot(Some(&json!({
            "issueId": context_issue_id,
            "taskId": context_task_id,
            "taskKey": context_task_key,
            "commentId": context_comment_id,
            "wakeCommentId": context_wake_comment_id,
            "wakeReason": context_wake_reason,
            "wakeSource": context_wake_source,
            "wakeTriggerDetail": context_wake_trigger_detail,
        }))),
    );
    r.insert(
        "resultJson".into(),
        if variant == ListVariant::Full {
            summarize_result_json(result_summary, result_result, result_message, result_error, result_total_cost_usd, result_cost_usd, result_cost_usd_camel)
        } else {
            Value::Null
        },
    );
    Value::Object(r)
}

/// The per-row read decision: company-scope runs are readable; issue-bound runs need the
/// issue to exist in the company and an `issue:read` allow. Agent actors are a documented
/// stub (unreachable behind the local-board envelope): they answer unreadable.
async fn can_actor_read_heartbeat_run(
    db: &PgPool,
    ctx: &RequestCtx<'_>,
    company_id: &str,
    scope_kind: Option<&str>,
    issue_id: Option<&str>,
) -> Result<bool, sqlx::Error> {
    if scope_kind == Some("company") {
        return Ok(true);
    }
    let Some(issue_id) = issue_id else {
        return Ok(false);
    };
    if matches!(ctx.actor, Actor::Agent(_)) {
        // Unreachable behind the local-board envelope: agent keys answer unreadable.
        return Ok(false);
    }
    let issue_exists = sqlx::query(
        "select 1 as one from issues where id = $1::uuid and company_id = $2::uuid limit 1",
    )
    .bind(issue_id)
    .bind(company_id)
    .fetch_optional(db)
    .await?
    .is_some();
    if !issue_exists {
        return Ok(false);
    }
    Ok(authz::decide_base_board(db, ctx, company_id, authz::BoardAction::IssueRead)
        .await?
        .allowed)
}

/// `getHeartbeatRunReadDecisions`: one decision per run, in input order, memoized per
/// (companyId, issueId) so repeated runs of the same issue read once.
pub async fn heartbeat_run_read_decisions(
    db: &PgPool,
    ctx: &RequestCtx<'_>,
    runs: &[Value],
) -> Result<Vec<bool>, sqlx::Error> {
    let mut memo: std::collections::HashMap<(String, String), bool> = std::collections::HashMap::new();
    let mut decisions = Vec::with_capacity(runs.len());
    for run in runs {
        let company_id = run.get("companyId").and_then(Value::as_str).unwrap_or_default().to_owned();
        let scope_kind = run.get("scopeKind").and_then(Value::as_str);
        let issue_id = run.get("issueId").and_then(Value::as_str);
        if scope_kind == Some("company") {
            decisions.push(true);
            continue;
        }
        let key = (
            company_id.clone(),
            issue_id.unwrap_or_default().to_owned(),
        );
        let decision = match memo.get(&key) {
            Some(decision) => *decision,
            None => {
                let decision = can_actor_read_heartbeat_run(db, ctx, &company_id, scope_kind, issue_id).await?;
                memo.insert(key, decision);
                decision
            }
        };
        decisions.push(decision);
    }
    Ok(decisions)
}

/// `redactForRuns`: fetch each run's registered secret registry (and the viewer-visible
/// credential connection name), resolve every encrypted value once, and apply the text
/// redaction to every run with its own registry.
pub async fn redact_for_runs(
    db: &PgPool,
    company_id: &str,
    runs: Vec<Value>,
    viewer_user_id: Option<&str>,
) -> Result<Vec<Value>, sqlx::Error> {
    if runs.is_empty() {
        return Ok(Vec::new());
    }
    let ids: Vec<String> = runs
        .iter()
        .map(|run| run.get("id").and_then(Value::as_str).unwrap_or_default().to_owned())
        .collect();
    let rows = sqlx::query(
        "select r.id::text as id, \
                jsonb_build_object('clippySecretRedactions', r.context_snapshot -> 'clippySecretRedactions') as context_snapshot, \
                case when jsonb_typeof(r.result_json #> '{configurationIncomplete,credentialAccess,connectionName}') = 'string' \
                  and $2::text is not null \
                  and (r.responsible_user_id = $2 \
                    or exists ( \
                      select 1 from connection_grants cg \
                      where cg.company_id = r.company_id \
                        and cg.id::text = r.result_json #>> '{configurationIncomplete,credentialAccess,grantId}' \
                        and ((cg.kind = 'user' and cg.subject_user_id = $2) \
                          or (cg.kind = 'organization' and ( \
                            not exists (select 1 from connection_grant_members cgm \
                              where cgm.company_id = cg.company_id and cgm.grant_id = cg.id) \
                            or exists (select 1 from connection_grant_members cgm \
                              where cgm.company_id = cg.company_id and cgm.grant_id = cg.id \
                                and cgm.subject_type = 'user' and cgm.subject_id = $2) \
                          ))) \
                    )) \
                then left(r.result_json #>> '{configurationIncomplete,credentialAccess,connectionName}', 240) end \
           as credential_connection_name \
         from heartbeat_runs r \
         where r.company_id = $1::uuid and r.id::text = any($3)",
    )
    .bind(company_id)
    .bind(viewer_user_id)
    .bind(&ids)
    .fetch_all(db)
    .await?;

    let mut master_key: Option<[u8; 32]> = None;
    let mut resolved: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    let mut resolve = |fingerprint: &str, material: &Value| -> Result<String, sqlx::Error> {
        if let Some(value) = resolved.get(fingerprint) {
            return Ok(value.clone());
        }
        let key = match master_key {
            Some(key) => key,
            None => {
                let key = local_secrets::load_master_key().map_err(|e| {
                    sqlx::Error::Configuration(Box::new(std::io::Error::other(e)))
                })?;
                master_key = Some(key);
                key
            }
        };
        let value = local_secrets::decrypt_local_encrypted(&key, material).map_err(|e| {
            sqlx::Error::Configuration(Box::new(std::io::Error::other(e)))
        })?;
        resolved.insert(fingerprint.to_owned(), value.clone());
        Ok(value)
    };
    let mut disclosure: std::collections::HashMap<String, (Vec<String>, Option<String>)> =
        std::collections::HashMap::new();
    for row in &rows {
        let id: String = row.try_get("id")?;
        let snapshot: Value = row.try_get::<Option<Value>, _>("context_snapshot")?.unwrap_or(Value::Null);
        let connection_name: Option<String> = row.try_get("credential_connection_name")?;
        let mut values = Vec::new();
        for entry in local_secrets::registry_entries(&snapshot, local_secrets::REGISTRY_KEY) {
            values.push(resolve(&entry.fingerprint_sha256, &entry.material)?);
        }
        // Longest first, so a longer value that contains a shorter one redacts whole.
        values.sort_by(|a, b| b.len().cmp(&a.len()));
        disclosure.insert(id, (values, connection_name));
    }
    runs.into_iter()
        .map(|run| {
            let id = run.get("id").and_then(Value::as_str).unwrap_or_default().to_owned();
            let cleaned = disclosure.get(&id);
            let (values, connection_name) = cleaned
                .map(|(values, name)| (values.clone(), name.clone()))
                .unwrap_or_else(|| (Vec::new(), None));
            Ok(local_secrets::redact_registered_secret_values(
                &without_sql_run_error(&run),
                &values,
                connection_name.as_deref(),
            ))
        })
        .collect()
}

/// The whole route read: shaped list rows, the read decisions, redact-not-drop for unreadable
/// rows, and the registered-secret redaction over all of them. The JSON array is the exact
/// response body.
pub async fn company_heartbeat_runs(
    db: &PgPool,
    ctx: &RequestCtx<'_>,
    company_id: &str,
    agent_id: Option<&str>,
    limit_text: Option<&str>,
    summary: bool,
    latest_failures_only: bool,
    viewer_user_id: Option<&str>,
) -> Result<Value, sqlx::Error> {
    let safe_for_legacy_encoding = has_unsafe_text_projection_database(db).await?;
    let variant = if summary {
        ListVariant::Summary
    } else if safe_for_legacy_encoding {
        ListVariant::Legacy
    } else {
        ListVariant::Full
    };
    let bounded_limit = parse_limit(limit_text);
    let result_columns_sql = if variant == ListVariant::Full {
        ", left(r.result_json ->> 'summary', 500) as result_summary, \
                left(r.result_json ->> 'result', 500) as result_result, \
                left(r.result_json ->> 'message', 500) as result_message, \
                left(r.result_json ->> 'error', 500) as result_error, \
                r.result_json ->> 'total_cost_usd' as result_total_cost_usd, \
                r.result_json ->> 'cost_usd' as result_cost_usd, \
                r.result_json ->> 'costUsd' as result_cost_usd_camel"
    } else {
        ""
    };
    let error_sql = if variant == ListVariant::Legacy {
        "NULL::text".to_owned()
    } else {
        "r.error".to_owned()
    };
    let sql_text = format!(
        "select r.id::text, r.responsible_user_id, r.company_id::text, r.agent_id::text, \
                r.scope_kind, r.issue_id::text, r.invocation_source, r.trigger_detail, r.status, \
                (r.usage_json ->> 'inputTokens')::numeric as input_tokens, \
                (r.usage_json ->> 'cachedInputTokens')::numeric as cached_input_tokens, \
                (r.usage_json ->> 'outputTokens')::numeric as output_tokens, \
                (r.usage_json ->> 'totalTokens')::numeric as total_tokens, \
                coalesce( \
                  (r.result_json ->> 'costUsd')::numeric, \
                  (r.result_json ->> 'cost_usd')::numeric, \
                  (r.result_json ->> 'total_cost_usd')::numeric \
                ) as cost_usd, \
                r.started_at, r.finished_at, {error_sql} as error, r.wakeup_request_id::text, \
                r.exit_code, r.signal, r.usage_json, r.session_id_before, r.session_id_after, \
                r.log_store, r.log_ref, r.log_bytes, r.log_sha256, r.log_compressed, \
                NULL::text as stdout_excerpt, NULL::text as stderr_excerpt, r.error_code, \
                r.external_run_id, r.process_pid, r.process_group_id, r.process_started_at, \
                r.last_output_at, r.last_output_seq, r.last_output_stream, r.last_output_bytes, \
                r.retry_of_run_id::text, r.process_loss_retry_count, r.scheduled_retry_at, \
                r.scheduled_retry_attempt, r.scheduled_retry_reason, r.liveness_state, \
                r.liveness_reason, r.continuation_attempt, r.last_useful_action_at, r.next_action, \
                r.created_at, r.updated_at, \
                run_context.\"taskId\" as context_task_id, \
                run_context.\"taskKey\" as context_task_key, \
                run_context.\"commentId\" as context_comment_id, \
                run_context.\"wakeCommentId\" as context_wake_comment_id, \
                run_context.\"wakeReason\" as context_wake_reason, \
                run_context.\"wakeSource\" as context_wake_source, \
                run_context.\"wakeTriggerDetail\" as context_wake_trigger_detail, \
                coalesce(r.issue_id::text, run_context.\"issueId\") as context_issue_id{result_columns_sql} \
         from heartbeat_runs r \
         left join lateral jsonb_to_record( \
           case when jsonb_typeof(r.context_snapshot) = 'object' \
             then r.context_snapshot else '{{}}'::jsonb end \
         ) as run_context(\"issueId\" text, \"taskId\" text, \"taskKey\" text, \
           \"commentId\" text, \"wakeCommentId\" text, \"wakeReason\" text, \
           \"wakeSource\" text, \"wakeTriggerDetail\" text) on true \
         where r.company_id = $1::uuid{} \
         order by r.created_at desc \
         limit {}",
        match agent_id {
            Some(_) => " and r.agent_id = $2::uuid",
            None => "",
        },
        bounded_limit,
    );
    let query = sqlx::query(&sql_text).bind(company_id);
    let rows = match agent_id {
        Some(agent_id) => query.bind(agent_id).fetch_all(db).await?,
        None => query.fetch_all(db).await?,
    };

    let mut runs = Vec::with_capacity(rows.len());
    for row in &rows {
        let opt_text = |name: &str| -> Result<Option<String>, sqlx::Error> { row.try_get::<Option<String>, _>(name) };
        let opt_json = |name: &str| -> Result<Option<Value>, sqlx::Error> { row.try_get::<Option<Value>, _>(name) };
        let opt_date = |name: &str| -> Result<Option<DateTime<Utc>>, sqlx::Error> {
            row.try_get::<Option<DateTime<Utc>>, _>(name)
        };
        let full = |name: &str| -> Result<Option<String>, sqlx::Error> {
            if variant == ListVariant::Full {
                opt_text(name)
            } else {
                Ok(None)
            }
        };
        runs.push(list_row_json(
            variant,
            &row.try_get::<String, _>(0)?,
            opt_text("responsible_user_id")?.as_deref(),
            &row.try_get::<String, _>("company_id")?,
            &row.try_get::<String, _>("agent_id")?,
            opt_text("scope_kind")?.as_deref(),
            opt_text("issue_id")?.as_deref(),
            &row.try_get::<String, _>("invocation_source")?,
            opt_text("trigger_detail")?.as_deref(),
            &row.try_get::<String, _>("status")?,
            opt_text("input_tokens")?.as_deref(),
            opt_text("cached_input_tokens")?.as_deref(),
            opt_text("output_tokens")?.as_deref(),
            opt_text("total_tokens")?.as_deref(),
            opt_text("cost_usd")?.as_deref(),
            opt_date("started_at")?,
            opt_date("finished_at")?,
            opt_text("error")?.as_deref(),
            opt_text("error_code")?.as_deref(),
            opt_text("wakeup_request_id")?.as_deref(),
            row.try_get::<Option<i32>, _>("exit_code")?,
            opt_text("signal")?.as_deref(),
            opt_json("usage_json")?.as_ref(),
            opt_text("session_id_before")?.as_deref(),
            opt_text("session_id_after")?.as_deref(),
            opt_text("log_store")?.as_deref(),
            opt_text("log_ref")?.as_deref(),
            row.try_get::<Option<i64>, _>("log_bytes")?,
            opt_text("log_sha256")?.as_deref(),
            row.try_get::<bool, _>("log_compressed")?,
            opt_text("external_run_id")?.as_deref(),
            row.try_get::<Option<i32>, _>("process_pid")?,
            row.try_get::<Option<i32>, _>("process_group_id")?,
            opt_date("process_started_at")?,
            opt_date("last_output_at")?,
            row.try_get::<i32, _>("last_output_seq")?,
            opt_text("last_output_stream")?.as_deref(),
            row.try_get::<Option<i64>, _>("last_output_bytes")?,
            opt_text("retry_of_run_id")?.as_deref(),
            row.try_get::<i32, _>("process_loss_retry_count")?,
            opt_date("scheduled_retry_at")?,
            row.try_get::<i32, _>("scheduled_retry_attempt")?,
            opt_text("scheduled_retry_reason")?.as_deref(),
            opt_text("liveness_state")?.as_deref(),
            opt_text("liveness_reason")?.as_deref(),
            row.try_get::<i32, _>("continuation_attempt")?,
            opt_date("last_useful_action_at")?,
            opt_text("next_action")?.as_deref(),
            row.try_get::<DateTime<Utc>, _>("created_at")?,
            row.try_get::<DateTime<Utc>, _>("updated_at")?,
            opt_text("context_issue_id")?.as_deref(),
            opt_text("context_task_id")?.as_deref(),
            opt_text("context_task_key")?.as_deref(),
            opt_text("context_comment_id")?.as_deref(),
            opt_text("context_wake_comment_id")?.as_deref(),
            opt_text("context_wake_reason")?.as_deref(),
            opt_text("context_wake_source")?.as_deref(),
            opt_text("context_wake_trigger_detail")?.as_deref(),
            full("result_summary")?.as_deref(),
            full("result_result")?.as_deref(),
            full("result_message")?.as_deref(),
            full("result_error")?.as_deref(),
            full("result_total_cost_usd")?.as_deref(),
            full("result_cost_usd")?.as_deref(),
            full("result_cost_usd_camel")?.as_deref(),
        ));
    }
    let runs = if latest_failures_only {
        latest_failed_runs_by_agent(&runs)
    } else {
        runs
    };
    let decisions = heartbeat_run_read_decisions(db, ctx, &runs).await?;
    let gated: Vec<Value> = runs
        .into_iter()
        .enumerate()
        .map(|(index, run)| {
            if decisions.get(index).copied().unwrap_or(false) {
                run
            } else {
                redact_heartbeat_run_list_row(&run, Utc::now())
            }
        })
        .collect();
    Ok(Value::Array(
        redact_for_runs(db, company_id, gated, viewer_user_id).await?,
    ))
}


/// `readLiveRunsQueryInt`: `Number(value)`, non-finite or `<= 0` takes the fallback, else
/// `min(max, trunc)`.
pub fn read_live_runs_query_int(value: Option<&str>, max: f64, fallback: f64) -> f64 {
    let parsed = value.and_then(|v| v.trim().parse::<f64>().ok());
    match parsed {
        Some(n) if n.is_finite() && n > 0.0 => n.min(max).trunc(),
        _ => fallback,
    }
}

/// The live-runs route envelope: `Ok(Some(true))` means the exact `[]` answer (no queued or
/// running run exists and no padding or dashboard selection could add rows); `Ok(Some(false))`
/// would mean live runs exist, and `Err`-free `Ok(None)` never happens — the caller proxies
/// whenever the envelope does not apply. The enrichment of non-empty lists reads the run
/// engine's in-process state, which only the original can see, so non-empty answers stay
/// there.
pub async fn company_live_runs_envelope(
    db: &PgPool,
    min_count_text: Option<&str>,
    limit_text: Option<&str>,
    distinct_tasks: bool,
    company_id: &str,
) -> Result<Option<bool>, sqlx::Error> {
    if distinct_tasks {
        // The dashboard-selection path enriches historical runs: original territory.
        return Ok(None);
    }
    let min_count = read_live_runs_query_int(min_count_text, 50.0, 0.0);
    let limit = read_live_runs_query_int(limit_text, 50.0, 50.0);
    if min_count.min(limit) > 0.0 {
        // Padding may add historical rows.
        return Ok(None);
    }
    let live = sqlx::query(
        "select 1 as one from heartbeat_runs \
         where company_id = $1::uuid and status in ('queued', 'running') limit 1",
    )
    .bind(company_id)
    .fetch_optional(db)
    .await?;
    Ok(Some(live.is_none()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limit_clamps_like_the_route_and_the_service() {
        assert_eq!(parse_limit(None), 200);
        assert_eq!(parse_limit(Some("50")), 50);
        assert_eq!(parse_limit(Some("5000")), 1000);
        // A parsed 0 is falsy in the source, so it takes the default before the clamp.
        assert_eq!(parse_limit(Some("0")), 200);
        assert_eq!(parse_limit(Some("-5")), 1);
        assert_eq!(parse_limit(Some("abc")), 200);
        assert_eq!(parse_limit(Some("")), 200);
    }

    #[test]
    fn storage_failure_messages_swap_to_the_held_text() {
        assert_eq!(
            present_storage_failure_message(Some("x"), Some(STORAGE_UNAVAILABLE_CODE)),
            Some("x".to_owned())
        );
        assert_eq!(
            present_storage_failure_message(Some(STORAGE_UNAVAILABLE_MESSAGE), None),
            Some(STORAGE_UNAVAILABLE_HELD_MESSAGE.to_owned())
        );
        assert_eq!(
            present_storage_failure_message(Some(STORAGE_CREDENTIALS_REJECTED_MESSAGE), None),
            Some(STORAGE_CREDENTIALS_REJECTED_HELD_MESSAGE.to_owned())
        );
        assert_eq!(present_storage_failure_message(Some("plain"), None), Some("plain".to_owned()));
        assert_eq!(present_storage_failure_message(None, None), None);
    }

    #[test]
    fn sql_statement_text_is_replaced_with_the_cause() {
        let message = "Run failed: Failed query: select * from x\nparams: []";
        assert_eq!(
            without_sql_statement_text(message, Some("40001")),
            "Run failed: Database query failed (40001)"
        );
        assert_eq!(
            without_sql_statement_text("Run failed: Failed query: select * from x\nparams: []", None),
            "Run failed: Database query failed"
        );
        // A bare statement after a parameter placeholder is also dropped.
        assert_eq!(
            without_sql_statement_text("update stuff set a=$1 where b=2", None),
            "Database query failed"
        );
        assert_eq!(without_sql_statement_text("plain adapter error", None), "plain adapter error");
        // An out-of-pattern cause is dropped.
        assert_eq!(
            without_sql_statement_text("Failed query: select 1", Some("has spaces!")),
            "Database query failed"
        );
    }

    #[test]
    fn without_sql_run_error_touches_only_object_errors() {
        let row = json!({"error": "wrapper: Failed query: select 1", "status": "failed"});
        let cleaned = without_sql_run_error(&row);
        assert_eq!(cleaned["error"], json!("wrapper: Database query failed"));
        assert_eq!(cleaned["status"], json!("failed"));
        // Unchanged errors come back as the same value; non-objects pass through.
        let row = json!({"error": "plain", "status": "failed"});
        assert_eq!(without_sql_run_error(&row), row);
        assert_eq!(without_sql_run_error(&json!(5)), json!(5));
    }

    #[test]
    fn context_snapshot_summary_keeps_only_non_empty_allowed_keys() {
        let snapshot = json!({"issueId": "i-1", "taskId": "", "extra": "no", "wakeReason": "on_demand"});
        assert_eq!(
            summarize_context_snapshot(Some(&snapshot)),
            json!({"issueId": "i-1", "wakeReason": "on_demand"})
        );
        assert_eq!(summarize_context_snapshot(Some(&json!({"a": 1}))), Value::Null);
        assert_eq!(summarize_context_snapshot(None), Value::Null);
    }

    #[test]
    fn result_json_summary_normalizes_costs_to_numbers() {
        assert_eq!(
            summarize_result_json(Some("did the thing"), None, Some("  "), Some("err"), Some("1.5"), Some("0.25"), Some("not-a-number")),
            json!({"summary": "did the thing", "error": "err", "total_cost_usd": 1.5, "cost_usd": 0.25})
        );
        assert_eq!(summarize_result_json(None, None, None, None, None, None, None), Value::Null);
    }

    fn sample_run() -> Value {
        json!({
            "id": "run-1",
            "companyId": "c-1",
            "agentId": "a-1",
            "scopeKind": "issue",
            "issueId": "i-1",
            "invocationSource": "on_demand",
            "status": "completed",
            "inputTokens": "100",
            "cachedInputTokens": null,
            "outputTokens": "50.5",
            "totalTokens": "150.5",
            "costUsd": "1.25",
            "startedAt": "2026-12-08T10:00:00.000Z",
            "finishedAt": "2026-12-08T10:01:00.000Z",
            "error": null,
            "createdAt": "2026-12-08T10:00:00.000Z",
            "updatedAt": "2026-12-08T10:01:00.000Z",
            "usageJson": {"inputTokens": 100, "outputTokens": 50},
            "contextSnapshot": {"issueId": "i-1"},
        })
    }

    #[test]
    fn unreadable_rows_collapse_to_the_locked_disclosure() {
        let now = Utc::now();
        let redacted = redact_heartbeat_run_list_row(&sample_run(), now);
        // Key order of the disclosure, exactly as the source builds it.
        assert_eq!(
            crate::js_json::stringify(&redacted),
            "{\"id\":\"run-1\",\"companyId\":\"c-1\",\"agentId\":\"a-1\",\"invocationSource\":\"on_demand\",\"status\":\"completed\",\"startedAt\":\"2026-12-08T10:00:00.000Z\",\"finishedAt\":\"2026-12-08T10:01:00.000Z\",\"createdAt\":\"2026-12-08T10:00:00.000Z\",\"updatedAt\":\"2026-12-08T10:01:00.000Z\",\"durationMs\":60000,\"costUsd\":1.25,\"usageJson\":{\"inputTokens\":100,\"cachedInputTokens\":null,\"outputTokens\":50,\"totalTokens\":null},\"redacted\":true}"
        );
    }

    #[test]
    fn token_counts_fall_back_to_the_list_columns_when_usage_json_is_absent() {
        let now = Utc::now();
        let mut row = sample_run();
        let object = row.as_object_mut().expect("object");
        object.remove("usageJson");
        let redacted = redact_heartbeat_run_list_row(&row, now);
        assert_eq!(
            redacted["usageJson"],
            json!({"inputTokens": 100.0, "cachedInputTokens": Value::Null, "outputTokens": 50.5, "totalTokens": 150.5})
        );
    }

    #[test]
    fn a_running_run_durations_from_now_and_null_usage_stays_null() {
        let now = Utc::now();
        let row = json!({
            "id": "run-2", "companyId": "c-1", "agentId": "a-1",
            "invocationSource": "on_demand", "status": "running",
            "startedAt": (now - chrono::Duration::seconds(30)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            "createdAt": now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            "updatedAt": now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        });
        let redacted = redact_heartbeat_run_list_row(&row, now);
        assert_eq!(redacted["durationMs"], number(30000.0));
        assert_eq!(redacted["costUsd"], Value::Null);
        assert_eq!(redacted["usageJson"], Value::Null);
        assert_eq!(redacted["finishedAt"], Value::Null);
    }

    #[test]
    fn live_runs_query_int_takes_the_fallback_and_clamps() {
        assert_eq!(read_live_runs_query_int(None, 50.0, 0.0), 0.0);
        assert_eq!(read_live_runs_query_int(Some(""), 50.0, 0.0), 0.0);
        assert_eq!(read_live_runs_query_int(Some("abc"), 50.0, 0.0), 0.0);
        assert_eq!(read_live_runs_query_int(Some("0"), 50.0, 0.0), 0.0);
        assert_eq!(read_live_runs_query_int(Some("-1"), 50.0, 0.0), 0.0);
        assert_eq!(read_live_runs_query_int(Some("3.9"), 50.0, 0.0), 3.0);
        assert_eq!(read_live_runs_query_int(Some("99"), 50.0, 0.0), 50.0);
        assert_eq!(read_live_runs_query_int(Some("10"), 50.0, 50.0), 10.0);
        assert_eq!(read_live_runs_query_int(None, 50.0, 50.0), 50.0);
    }

    #[test]
    fn latest_failures_keep_only_failed_latest_runs_per_agent() {
        let runs = vec![
            json!({"agentId": "a-1", "status": "completed", "createdAt": "2026-12-08T10:00:00.000Z"}),
            json!({"agentId": "a-1", "status": "failed", "createdAt": "2026-12-08T09:00:00.000Z"}),
            json!({"agentId": "a-2", "status": "timed_out", "createdAt": "2026-12-08T11:00:00.000Z"}),
            json!({"agentId": "a-3", "status": "failed", "createdAt": "2026-12-08T08:00:00.000Z"}),
        ];
        let kept = latest_failed_runs_by_agent(&runs);
        // a-1's latest run completed, so it drops entirely; a-2's timed-out run and a-3's
        // failure are each agent's latest.
        assert_eq!(
            serde_json::to_value(&kept).expect("array"),
            json!([
                {"agentId": "a-2", "status": "timed_out", "createdAt": "2026-12-08T11:00:00.000Z"},
                {"agentId": "a-3", "status": "failed", "createdAt": "2026-12-08T08:00:00.000Z"},
            ])
        );
    }
}
