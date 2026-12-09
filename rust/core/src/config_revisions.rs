//! `GET /api/agents/:id/config-revisions` and `/config-revisions/:revisionId`: the board's
//! configuration-revision history, with both snapshots redacted. The agent-actor grant ladder
//! proxies; board reads are the envelope.

use crate::auth::actor::Actor;
use crate::auth::authz::{self, RequestCtx};
use serde_json::{Map, Value};
use sqlx::{PgPool, Row};

/// `redactRevisionSnapshot`: keep the snapshot's shape, redact the adapter config and the
/// runtime config (absent sections read as empty objects).
fn redact_revision_snapshot(snapshot: &Value) -> Value {
    let Some(record) = snapshot.as_object() else {
        return serde_json::json!({});
    };
    let mut out = record.clone();
    out.insert(
        "adapterConfig".into(),
        crate::redaction::redact_agent_adapter_config(
            &record
                .get("adapterConfig")
                .cloned()
                .unwrap_or(Value::Object(Map::new())),
        ),
    );
    out.insert(
        "runtimeConfig".into(),
        crate::redaction::redact_event_payload(
            Some(
                &record
                    .get("runtimeConfig")
                    .cloned()
                    .unwrap_or(Value::Object(Map::new())),
            ),
        )
        .unwrap_or(Value::Object(Map::new())),
    );
    Value::Object(out)
}

/// `redactConfigRevision`: both snapshots redacted, column order kept.
fn revision_json(revision: &Value) -> Value {
    let Some(record) = revision.as_object() else {
        return Value::Object(Map::new());
    };
    let mut out = record.clone();
    out.insert(
        "beforeConfig".into(),
        redact_revision_snapshot(&record.get("beforeConfig").cloned().unwrap_or(Value::Null)),
    );
    out.insert(
        "afterConfig".into(),
        redact_revision_snapshot(&record.get("afterConfig").cloned().unwrap_or(Value::Null)),
    );
    Value::Object(out)
}

fn revision_row(row: &sqlx::postgres::PgRow) -> Result<Value, sqlx::Error> {
    let opt_text = |name: &str| -> Result<Option<String>, sqlx::Error> {
        row.try_get::<Option<String>, _>(name)
    };
    let mut r = Map::new();
    r.insert("id".into(), Value::String(row.try_get::<String, _>("id")?));
    r.insert("companyId".into(), Value::String(row.try_get::<String, _>("company_id")?));
    r.insert("agentId".into(), Value::String(row.try_get::<String, _>("agent_id")?));
    r.insert(
        "createdByAgentId".into(),
        opt_text("created_by_agent_id")?.map_or(Value::Null, Value::String),
    );
    r.insert(
        "createdByUserId".into(),
        opt_text("created_by_user_id")?.map_or(Value::Null, Value::String),
    );
    r.insert("source".into(), Value::String(row.try_get::<String, _>("source")?));
    r.insert(
        "rolledBackFromRevisionId".into(),
        opt_text("rolled_back_from_revision_id")?.map_or(Value::Null, Value::String),
    );
    r.insert(
        "changedKeys".into(),
        row.try_get::<Value, _>("changed_keys")?,
    );
    r.insert("beforeConfig".into(), row.try_get::<Value, _>("before_config")?);
    r.insert("afterConfig".into(), row.try_get::<Value, _>("after_config")?);
    let created_at: chrono::DateTime<chrono::Utc> = row.try_get("created_at")?;
    r.insert("createdAt".into(), Value::String(crate::js_json::iso_date(created_at)));
    Ok(Value::Object(r))
}

/// `assertCanReadAgent`'s denial for the board envelope. `Ok(None)` reads; `Ok(Some(body))` is
/// the exact 404 (`Agent not found`, also for cross-tenant actors). Agent actors are a
/// documented stub: their `agent_config:read` grant ladder proxies.
pub async fn assert_can_read_agent(
    _db: &PgPool,
    ctx: &RequestCtx<'_>,
    company_id: &str,
) -> Result<Option<Value>, sqlx::Error> {
    if !authz::has_company_access(ctx, company_id) {
        return Ok(Some(serde_json::json!({ "error": "Agent not found" })));
    }
    if let Err(denial) = authz::assert_company_access(ctx, company_id) {
        let _ = denial;
        return Ok(Some(serde_json::json!({ "error": "Agent not found" })));
    }
    if !matches!(ctx.actor, Actor::Board(_)) {
        return Ok(Some(serde_json::json!({ "__proxy__": true })));
    }
    Ok(None)
}

/// The route outcome: proxy, or an exact status + body.
pub enum ConfigRevisions {
    Proxy,
    Body(u16, Value),
}

/// The list read.
pub async fn config_revisions(
    db: &PgPool,
    ctx: &RequestCtx<'_>,
    agent_id: &str,
) -> Result<ConfigRevisions, sqlx::Error> {
    let agent = sqlx::query(
        "select company_id::text from agents where id = $1::uuid limit 1",
    )
    .bind(agent_id.trim())
    .fetch_optional(db)
    .await?;
    let Some(agent) = agent else {
        return Ok(ConfigRevisions::Body(
            404,
            serde_json::json!({ "error": "Agent not found" }),
        ));
    };
    let company_id: String = agent.try_get(0)?;
    if let Some(body) = assert_can_read_agent(db, ctx, &company_id).await? {
        return Ok(if body.get("__proxy__").is_some() {
            ConfigRevisions::Proxy
        } else {
            ConfigRevisions::Body(404, body)
        });
    }
    let rows = sqlx::query(
        "select id::text, company_id::text, agent_id::text, created_by_agent_id::text, \
                created_by_user_id, source, rolled_back_from_revision_id::text, changed_keys, \
                before_config, after_config, created_at \
         from agent_config_revisions where agent_id = $1::uuid \
         order by created_at desc",
    )
    .bind(agent_id.trim())
    .fetch_all(db)
    .await?;
    let rows_json = rows
        .iter()
        .map(revision_row)
        .collect::<Result<Vec<Value>, sqlx::Error>>()?;
    let revisions: Vec<Value> = rows_json.iter().map(revision_json).collect();
    Ok(ConfigRevisions::Body(200, Value::Array(revisions)))
}

/// The single-revision read.
pub async fn config_revision(
    db: &PgPool,
    ctx: &RequestCtx<'_>,
    agent_id: &str,
    revision_id: &str,
) -> Result<ConfigRevisions, sqlx::Error> {
    let agent = sqlx::query(
        "select company_id::text from agents where id = $1::uuid limit 1",
    )
    .bind(agent_id.trim())
    .fetch_optional(db)
    .await?;
    let Some(agent) = agent else {
        return Ok(ConfigRevisions::Body(
            404,
            serde_json::json!({ "error": "Agent not found" }),
        ));
    };
    let company_id: String = agent.try_get(0)?;
    if let Some(body) = assert_can_read_agent(db, ctx, &company_id).await? {
        return Ok(if body.get("__proxy__").is_some() {
            ConfigRevisions::Proxy
        } else {
            ConfigRevisions::Body(404, body)
        });
    }
    let row = sqlx::query(
        "select id::text, company_id::text, agent_id::text, created_by_agent_id::text, \
                created_by_user_id, source, rolled_back_from_revision_id::text, changed_keys, \
                before_config, after_config, created_at \
         from agent_config_revisions where agent_id = $1::uuid and id = $2::uuid limit 1",
    )
    .bind(agent_id.trim())
    .bind(revision_id.trim())
    .fetch_optional(db)
    .await?;
    let Some(row) = row else {
        return Ok(ConfigRevisions::Body(
            404,
            serde_json::json!({ "error": "Revision not found" }),
        ));
    };
    Ok(ConfigRevisions::Body(
        200,
        revision_json(&revision_row(&row)?),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshots_redact_the_configs_and_keep_the_rest() {
        let snapshot = serde_json::json!({
            "name": "Grace",
            "adapterConfig": {"env": {"API_KEY": "opaque"}},
            "runtimeConfig": {"apiKey": "opaque"},
            "budgetMonthlyCents": 100,
        });
        let redacted = redact_revision_snapshot(&snapshot);
        assert_eq!(redacted["name"], "Grace");
        assert_eq!(redacted["budgetMonthlyCents"], 100);
        assert_eq!(
            redacted["adapterConfig"]["env"]["API_KEY"],
            serde_json::json!({"type": "plain", "value": "***REDACTED***"})
        );
        assert_eq!(redacted["runtimeConfig"]["apiKey"], "***REDACTED***");
        // Absent sections still gain the (redacted) keys, appended after the snapshot's own.
        let empty = redact_revision_snapshot(&serde_json::json!({"name": "x"}));
        assert_eq!(
            crate::js_json::stringify(&empty),
            "{\"name\":\"x\",\"adapterConfig\":{},\"runtimeConfig\":{}}"
        );
        // Non-objects fail closed to `{}`.
        assert_eq!(redact_revision_snapshot(&Value::Null), serde_json::json!({}));
    }

    #[test]
    fn revisions_keep_the_schema_column_order_with_redacted_snapshots_in_place() {
        let revision = serde_json::json!({
            "id": "rev-1", "companyId": "c-1", "agentId": "a-1",
            "createdByAgentId": null, "createdByUserId": null, "source": "patch",
            "rolledBackFromRevisionId": null, "changedKeys": ["name"],
            "beforeConfig": {"name": "x"}, "afterConfig": {"name": "y"},
            "createdAt": "2026-12-08T10:00:00.000Z",
        });
        let redacted = revision_json(&revision);
        assert_eq!(
            crate::js_json::stringify(&redacted),
            "{\"id\":\"rev-1\",\"companyId\":\"c-1\",\"agentId\":\"a-1\",\"createdByAgentId\":null,\"createdByUserId\":null,\"source\":\"patch\",\"rolledBackFromRevisionId\":null,\"changedKeys\":[\"name\"],\"beforeConfig\":{\"name\":\"x\",\"adapterConfig\":{},\"runtimeConfig\":{}},\"afterConfig\":{\"name\":\"y\",\"adapterConfig\":{},\"runtimeConfig\":{}},\"createdAt\":\"2026-12-08T10:00:00.000Z\"}"
        );
    }
}
