//! Agents: the runtime state a board reads (`GET /api/agents/:id/runtime-state`), mirrored from
//! `heartbeat.getRuntimeStateWithSessions` and the accounting totals ledger.

use serde_json::{Map, Value};
use sqlx::{PgPool, Row};

use crate::js_json::{date_or_null, number};
use serde_json::Value as JsonValue;

/// The agent row the route needs, or `None` when no agent has this id.
struct Agent {
    id: String,
    company_id: String,
    adapter_type: String,
}

async fn get_agent(db: &PgPool, agent_id: &str) -> Result<Option<Agent>, sqlx::Error> {
    let row = sqlx::query(
        "select id::text, company_id::text, adapter_type from agents where id = $1::uuid",
    )
    .bind(agent_id)
    .fetch_optional(db)
    .await?;
    Ok(row.map(|r| Agent {
        id: r.get(0),
        company_id: r.get(1),
        adapter_type: r.get(2),
    }))
}

async fn get_runtime_state(
    db: &PgPool,
    agent_id: &str,
) -> Result<Option<sqlx::postgres::PgRow>, sqlx::Error> {
    sqlx::query(
        "select agent_id::text, company_id::text, adapter_type, session_id, state_json, \
                last_run_id::text, last_run_status, total_input_tokens, total_output_tokens, \
                total_cached_input_tokens, total_cost_cents, last_error, created_at, updated_at \
         from agent_runtime_state where agent_id = $1::uuid",
    )
    .bind(agent_id)
    .fetch_optional(db)
    .await
}

/// `ensureRuntimeState`: a missing row is created once, from the agent's own fields.
async fn ensure_runtime_state(
    db: &PgPool,
    agent: &Agent,
) -> Result<sqlx::postgres::PgRow, sqlx::Error> {
    if let Some(row) = get_runtime_state(db, &agent.id).await? {
        return Ok(row);
    }
    let inserted = sqlx::query(
        "insert into agent_runtime_state (agent_id, company_id, adapter_type, state_json) \
         values ($1::uuid, $2::uuid, $3, '{}'::jsonb) on conflict (agent_id) do nothing returning agent_id",
    )
    .bind(&agent.id)
    .bind(&agent.company_id)
    .bind(&agent.adapter_type)
    .fetch_optional(db)
    .await?;
    if inserted.is_some() {
        return get_runtime_state(db, &agent.id)
            .await?
            .ok_or_else(|| sqlx::Error::ColumnNotFound("agent_runtime_state after insert".into()));
    }
    get_runtime_state(db, &agent.id)
        .await?
        .ok_or_else(|| sqlx::Error::ColumnNotFound("agent_runtime_state conflict".into()))
}

/// `readRuntimeAccountingTotals`: baseline + ledger, or the frozen legacy row when no baseline
/// exists yet.
async fn accounting_totals(db: &PgPool, agent: &Agent) -> Result<[f64; 4], sqlx::Error> {
    let row = sqlx::query(
        "with ledger as (\
           select coalesce(sum(e.cost_cents), 0) as cents, coalesce(sum(e.input_tokens), 0) as input, \
                  coalesce(sum(e.cached_input_tokens), 0) as cached, coalesce(sum(e.output_tokens), 0) as output \
           from cost_events e join heartbeat_runs r on r.id = e.heartbeat_run_id and r.company_id = e.company_id \
           where r.company_id = $1::uuid and r.agent_id = $2::uuid \
             and r.cost_accounted_at is not null and r.accounting_projection_version in ('v2')\
         ) select \
           (case when b.agent_id is null then coalesce(a.total_cost_cents, 0) else b.cost_cents + l.cents end)::text, \
           (case when b.agent_id is null then coalesce(a.total_input_tokens, 0) else b.input_tokens + l.input end)::text, \
           (case when b.agent_id is null then coalesce(a.total_cached_input_tokens, 0) else b.cached_input_tokens + l.cached end)::text, \
           (case when b.agent_id is null then coalesce(a.total_output_tokens, 0) else b.output_tokens + l.output end)::text \
           from ledger l \
           left join accounting_runtime_baselines b on b.agent_id = $2::uuid and b.company_id = $1::uuid \
           left join agent_runtime_state a on a.agent_id = $2::uuid and a.company_id = $1::uuid",
    )
    .bind(&agent.company_id)
    .bind(&agent.id)
    .fetch_one(db)
    .await?;
    let cents: String = row.get(0);
    let input: String = row.get(1);
    let cached: String = row.get(2);
    let output: String = row.get(3);
    // `Number(<numeric text>)`: integer-valued numerics print without a fraction.
    Ok([
        cents.parse().unwrap_or(f64::NAN),
        input.parse().unwrap_or(f64::NAN),
        cached.parse().unwrap_or(f64::NAN),
        output.parse().unwrap_or(f64::NAN),
    ])
}

/// The response body of `GET /api/agents/:id/runtime-state`, or `None` when the agent is
/// unknown (which the route answers as a 404).
pub async fn runtime_state(db: &PgPool, agent_id: &str) -> Result<Option<Value>, sqlx::Error> {
    let Some(agent) = get_agent(db, agent_id).await? else {
        return Ok(None);
    };
    let state = ensure_runtime_state(db, &agent).await?;
    let text = |col: usize| -> Result<Value, sqlx::Error> {
        Ok(state
            .try_get::<Option<String>, _>(col)?
            .map_or(Value::Null, Value::String))
    };
    let mut r = Map::new();
    let agent_id_value: String = state.try_get(0)?;
    let company_id_value: String = state.try_get(1)?;
    r.insert("agentId".into(), Value::String(agent_id_value));
    r.insert("companyId".into(), Value::String(company_id_value));
    let adapter_type: String = state.try_get(2)?;
    r.insert("adapterType".into(), Value::String(adapter_type));
    r.insert("sessionId".into(), text(3)?);
    r.insert("stateJson".into(), state.try_get::<Value, _>(4)?);
    r.insert("lastRunId".into(), text(5)?);
    r.insert("lastRunStatus".into(), text(6)?);
    let created_at = state.try_get::<chrono::DateTime<chrono::Utc>, _>(12)?;
    let updated_at = state.try_get::<chrono::DateTime<chrono::Utc>, _>(13)?;
    // The accounting totals overwrite the row's own totals; in JavaScript object spread keeps
    // the keys where the row first put them.
    let [total_cost, total_input, total_cached, total_output] =
        accounting_totals(db, &agent).await?;
    r.insert("totalInputTokens".into(), number(total_input));
    r.insert("totalOutputTokens".into(), number(total_output));
    r.insert("totalCachedInputTokens".into(), number(total_cached));
    r.insert("totalCostCents".into(), number(total_cost));
    r.insert("lastError".into(), text(11)?);
    r.insert("createdAt".into(), date_or_null(Some(created_at)));
    r.insert("updatedAt".into(), date_or_null(Some(updated_at)));
    // The latest task session names the session for the board, or falls back to the row's own.
    let latest = sqlx::query(
        "select session_display_id, session_params_json from agent_task_sessions \
         where company_id = $1::uuid and agent_id = $2::uuid \
         order by updated_at desc limit 1",
    )
    .bind(&agent.company_id)
    .bind(&agent.id)
    .fetch_optional(db)
    .await?;
    let (display, params) = match latest {
        Some(row) => (
            row.try_get::<Option<String>, _>(0)?
                .map_or(Value::Null, Value::String),
            row.try_get::<Option<Value>, _>(1)?.unwrap_or(Value::Null),
        ),
        None => (text(3)?, Value::Null),
    };
    r.insert("sessionDisplayId".into(), display);
    r.insert("sessionParamsJson".into(), params);
    Ok(Some(Value::Object(r)))
}

/// One `agent_task_sessions` row exactly as `db.select().from(agentTaskSessions)` serializes
/// it (drizzle column order, camelCase keys, dates as ISO strings). Typed fields rather than a
/// row, so the shape is testable without a database.
#[allow(clippy::too_many_arguments)]
fn task_session_json(
    id: &str,
    company_id: &str,
    agent_id: &str,
    adapter_type: &str,
    task_key: &str,
    session_params_json: Option<&Value>,
    session_display_id: Option<&str>,
    last_run_id: Option<&str>,
    last_error: Option<&str>,
    goal_capability_json: Option<&Value>,
    goal_json: Option<&Value>,
    goal_status: Option<&str>,
    goal_desired_state: Option<&str>,
    goal_source_id: Option<&str>,
    goal_source_cursor: Option<i64>,
    goal_revision: i32,
    goal_observed_at: Option<chrono::DateTime<chrono::Utc>>,
    created_at: chrono::DateTime<chrono::Utc>,
    updated_at: chrono::DateTime<chrono::Utc>,
) -> Value {
    let mut r = Map::new();
    r.insert("id".into(), Value::String(id.to_owned()));
    r.insert("companyId".into(), Value::String(company_id.to_owned()));
    r.insert("agentId".into(), Value::String(agent_id.to_owned()));
    r.insert("adapterType".into(), Value::String(adapter_type.to_owned()));
    r.insert("taskKey".into(), Value::String(task_key.to_owned()));
    r.insert(
        "sessionParamsJson".into(),
        crate::redaction::redact_event_payload(session_params_json).unwrap_or(Value::Null),
    );
    r.insert(
        "sessionDisplayId".into(),
        session_display_id.map_or(Value::Null, |s| Value::String(s.to_owned())),
    );
    r.insert(
        "lastRunId".into(),
        last_run_id.map_or(Value::Null, |s| Value::String(s.to_owned())),
    );
    r.insert(
        "lastError".into(),
        last_error.map_or(Value::Null, |s| Value::String(s.to_owned())),
    );
    r.insert(
        "goalCapabilityJson".into(),
        goal_capability_json.cloned().unwrap_or(Value::Null),
    );
    r.insert("goalJson".into(), goal_json.cloned().unwrap_or(Value::Null));
    r.insert(
        "goalStatus".into(),
        goal_status.map_or(Value::Null, |s| Value::String(s.to_owned())),
    );
    r.insert(
        "goalDesiredState".into(),
        goal_desired_state.map_or(Value::Null, |s| Value::String(s.to_owned())),
    );
    r.insert(
        "goalSourceId".into(),
        goal_source_id.map_or(Value::Null, |s| Value::String(s.to_owned())),
    );
    // `bigint(..., { mode: "number" })`: the driver hands the count back as a JS number.
    r.insert(
        "goalSourceCursor".into(),
        goal_source_cursor.map_or(Value::Null, |n| {
            serde_json::Number::from_f64(n as f64).map_or(Value::Null, Value::Number)
        }),
    );
    r.insert(
        "goalRevision".into(),
        Value::Number(i64::from(goal_revision).into()),
    );
    r.insert(
        "goalObservedAt".into(),
        crate::js_json::date_or_null(goal_observed_at),
    );
    r.insert(
        "createdAt".into(),
        crate::js_json::date_or_null(Some(created_at)),
    );
    r.insert(
        "updatedAt".into(),
        crate::js_json::date_or_null(Some(updated_at)),
    );
    Value::Object(r)
}

/// `heartbeat.listTaskSessions` behind `GET /api/agents/:id/task-sessions`: every task session
/// of the agent, newest first, each with its session params redacted. `None` when no agent has
/// this id (the route answers that as the `Agent not found` 404; the service would throw the
/// same not-found again, a guard the route's own access check already covers).
pub async fn task_sessions(
    db: &PgPool,
    agent_id: &str,
) -> Result<Option<Vec<JsonValue>>, sqlx::Error> {
    let Some(agent) = get_agent(db, agent_id).await? else {
        return Ok(None);
    };
    let rows = sqlx::query(
        "select id::text, company_id::text, agent_id::text, adapter_type, task_key, \
                session_params_json, session_display_id, last_run_id::text, last_error, \
                goal_capability_json, goal_json, goal_status, goal_desired_state, \
                goal_source_id, goal_source_cursor, goal_revision, goal_observed_at, \
                created_at, updated_at \
         from agent_task_sessions \
         where company_id = $1::uuid and agent_id = $2::uuid \
         order by updated_at desc, created_at desc",
    )
    .bind(&agent.company_id)
    .bind(&agent.id)
    .fetch_all(db)
    .await?;
    let sessions = rows
        .iter()
        .map(|row| -> Result<JsonValue, sqlx::Error> {
            let text = |col: usize| -> Result<Option<String>, sqlx::Error> {
                row.try_get::<Option<String>, _>(col)
            };
            let json_value = |col: usize| -> Result<Option<JsonValue>, sqlx::Error> {
                row.try_get::<Option<Value>, _>(col)
            };
            Ok(task_session_json(
                &text(0)?.unwrap_or_default(),
                &text(1)?.unwrap_or_default(),
                &text(2)?.unwrap_or_default(),
                &text(3)?.unwrap_or_default(),
                &text(4)?.unwrap_or_default(),
                json_value(5)?.as_ref(),
                text(6)?.as_deref(),
                text(7)?.as_deref(),
                text(8)?.as_deref(),
                json_value(9)?.as_ref(),
                json_value(10)?.as_ref(),
                text(11)?.as_deref(),
                text(12)?.as_deref(),
                text(13)?.as_deref(),
                row.try_get::<Option<i64>, _>(14)?,
                row.try_get::<i32, _>(15)?,
                row.try_get::<Option<chrono::DateTime<chrono::Utc>>, _>(16)?,
                row.try_get::<chrono::DateTime<chrono::Utc>, _>(17)?,
                row.try_get::<chrono::DateTime<chrono::Utc>, _>(18)?,
            ))
        })
        .collect::<Result<Vec<JsonValue>, sqlx::Error>>()?;
    Ok(Some(sessions))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(y: i32, m: u32, d: u32) -> chrono::DateTime<chrono::Utc> {
        use chrono::TimeZone;
        chrono::Utc
            .with_ymd_and_hms(y, m, d, 13, 0, 0)
            .single()
            .unwrap_or_else(chrono::Utc::now)
    }

    #[test]
    fn task_session_json_follows_the_drizzle_column_order() {
        let session = task_session_json(
            "018f0a00-0000-7000-8000-000000000001",
            "018f0a00-0000-7000-8000-000000000002",
            "018f0a00-0000-7000-8000-000000000003",
            "claude-code",
            "issue-42",
            Some(&serde_json::json!({"apiKey": "opaque", "model": "x"})),
            Some("claude-code-abc"),
            Some("018f0a00-0000-7000-8000-000000000004"),
            Some("rate limited"),
            None,
            Some(&serde_json::json!({"goal": "ship it"})),
            Some("in_progress"),
            Some("done"),
            Some("issue-42"),
            Some(900_719_925_474_099_i64),
            3,
            Some(at(2026, 12, 7)),
            at(2026, 12, 1),
            at(2026, 12, 2),
        );
        // Key order is the drizzle schema order, with the redacted session params where the
        // spread put them.
        assert_eq!(
            crate::js_json::stringify(&session),
            "{\"id\":\"018f0a00-0000-7000-8000-000000000001\",\"companyId\":\"018f0a00-0000-7000-8000-000000000002\",\"agentId\":\"018f0a00-0000-7000-8000-000000000003\",\"adapterType\":\"claude-code\",\"taskKey\":\"issue-42\",\"sessionParamsJson\":{\"apiKey\":\"***REDACTED***\",\"model\":\"x\"},\"sessionDisplayId\":\"claude-code-abc\",\"lastRunId\":\"018f0a00-0000-7000-8000-000000000004\",\"lastError\":\"rate limited\",\"goalCapabilityJson\":null,\"goalJson\":{\"goal\":\"ship it\"},\"goalStatus\":\"in_progress\",\"goalDesiredState\":\"done\",\"goalSourceId\":\"issue-42\",\"goalSourceCursor\":900719925474099,\"goalRevision\":3,\"goalObservedAt\":\"2026-12-07T13:00:00.000Z\",\"createdAt\":\"2026-12-01T13:00:00.000Z\",\"updatedAt\":\"2026-12-02T13:00:00.000Z\"}"
        );
    }

    #[test]
    fn nullable_columns_carry_explicit_nulls() {
        let session = task_session_json(
            "id",
            "company",
            "agent",
            "codex",
            "task",
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            0,
            None,
            at(2026, 12, 1),
            at(2026, 12, 1),
        );
        for key in [
            "sessionParamsJson",
            "sessionDisplayId",
            "lastRunId",
            "lastError",
            "goalCapabilityJson",
            "goalJson",
            "goalStatus",
            "goalDesiredState",
            "goalSourceId",
            "goalSourceCursor",
            "goalObservedAt",
        ] {
            assert_eq!(session.get(key), Some(&Value::Null), "{key}");
        }
        // A `null` params payload stays `null` (the route redacts `?? null`).
        assert_eq!(session["sessionParamsJson"], Value::Null);
    }

    #[test]
    fn a_params_payload_that_is_not_an_object_passes_through_unredacted() {
        // `redactEventPayload` returns non-plain-object payloads as they are; a jsonb column
        // can hold an array.
        let session = task_session_json(
            "id",
            "company",
            "agent",
            "codex",
            "task",
            Some(&serde_json::json!([1, 2, 3])),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            0,
            None,
            at(2026, 12, 1),
            at(2026, 12, 1),
        );
        assert_eq!(session["sessionParamsJson"], serde_json::json!([1, 2, 3]));
    }
}
