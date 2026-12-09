//! `GET /api/agents/:id/configuration`: the board-facing configuration view with its HMAC
//! revision stamp. The stamp is computed from the raw (pre-redaction) spec with the instance
//! decision-signing key, so a board save's optimistic-concurrency check sees the same value
//! from either implementation.

use crate::agent_detail::{normalize_agent_permissions, select_agent};
use crate::auth::authz::RequestCtx;
use serde_json::{Map, Value};
use sqlx::PgPool;

pub const DECISION_SIGNING_SECRET_ENV: &str = "CLIPPY_DECISION_SIGNING_SECRET";

/// `resolveDecisionSigningSecret` (read path): the env override or the generated key file
/// next to the master key.
pub fn resolve_decision_signing_secret(
    home: &std::path::Path,
    instance_id: &str,
) -> Result<String, String> {
    if let Ok(env_value) = std::env::var(DECISION_SIGNING_SECRET_ENV) {
        let trimmed = env_value.trim().to_owned();
        if !trimmed.is_empty() {
            if trimmed.len() < 32 {
                return Err("DecisionSigning: the decision signing secret must be at least 32 characters when set".to_owned());
            }
            return Ok(trimmed);
        }
    }
    let key_path = home
        .join("instances")
        .join(instance_id)
        .join("secrets")
        .join("decision-signing.key");
    let existing = std::fs::read_to_string(&key_path)
        .map_err(|e| format!("DecisionSigning: key file is missing: {}: {e}", key_path.display()))?
        .trim()
        .to_owned();
    if existing.len() < 32 {
        return Err(format!(
            "DecisionSigning: invalid decision signing key at {} (must be at least 32 characters)",
            key_path.display()
        ));
    }
    Ok(existing)
}

/// `canonicalAgentConfiguration`: JSON.stringify with every object's keys sorted.
pub fn canonical_agent_configuration(value: &Value) -> String {
    fn sort(value: &Value) -> Value {
        match value {
            Value::Object(map) => {
                let mut sorted: Vec<(&String, &Value)> = map.iter().collect();
                sorted.sort_by(|(a, _), (b, _)| a.cmp(b));
                let mut out = Map::new();
                for (key, item) in sorted {
                    out.insert(key.clone(), sort(item));
                }
                Value::Object(out)
            }
            Value::Array(items) => Value::Array(items.iter().map(sort).collect()),
            other => other.clone(),
        }
    }
    crate::js_json::stringify(&sort(value))
}

/// `agentConfigurationRevision`: HMAC-SHA256 of the canonical raw spec.
pub fn agent_configuration_revision(
    secret: &str,
    agent_id: &str,
    spec: &Value,
    normalized_permissions: &Value,
) -> Result<String, String> {
    use hmac::{Hmac, Mac};
    let mut full_input = Vec::new();
    full_input.extend_from_slice(b"agent-configuration-v1:");
    let mut source = Map::new();
    source.insert("id".into(), Value::String(agent_id.to_owned()));
    if let Some(object) = spec.as_object() {
        for (key, value) in object {
            source.insert(key.clone(), value.clone());
        }
    }
    source.insert("permissions".into(), normalized_permissions.clone());
    full_input.extend_from_slice(canonical_agent_configuration(&Value::Object(source)).as_bytes());
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(secret.as_bytes())
        .map_err(|e| format!("DecisionSigning: bad hmac key: {e}"))?;
    mac.update(&full_input);
    Ok(hex_encode(&mac.finalize().into_bytes()))
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// The route outcome.
pub enum AgentConfiguration {
    NotFound,
    Proxy,
    Body(Value),
}

/// The whole route read for `GET /api/agents/:id/configuration`. Board reads are the
/// envelope; agent actors (the `agent_config:read` grant ladder) proxy.
pub async fn agent_configuration(
    db: &PgPool,
    ctx: &RequestCtx<'_>,
    agent_id: &str,
    home: &std::path::Path,
    instance_id: &str,
) -> Result<AgentConfiguration, sqlx::Error> {
    let gate = crate::config_revisions::assert_can_read_agent(db, ctx, "").await?;
    let _ = gate; // the company gate runs below against the agent's own company
    let Some(row) = select_agent(db, agent_id).await? else {
        return Ok(AgentConfiguration::NotFound);
    };
    if let Some(body) = crate::config_revisions::assert_can_read_agent(db, ctx, &row.company_id)
        .await?
    {
        return Ok(if body.get("__proxy__").is_some() {
            AgentConfiguration::Proxy
        } else {
            AgentConfiguration::NotFound
        });
    }
    // The raw (pre-redaction) source the revision stamp hashes.
    let appearance = row
        .appearance
        .as_ref()
        .map(|a| crate::agent_shared::resolve_agent_appearance(Some(a), &row.id))
        .unwrap_or_else(|| crate::agent_shared::legacy_agent_appearance(&row.id));
    let spec = serde_json::json!({
        "name": row.name,
        "role": row.role,
        "title": row.title,
        "icon": row.icon,
        "appearance": appearance,
        "reportsTo": row.reports_to,
        "capabilities": row.capabilities,
        "adapterType": row.adapter_type,
        "adapterConfig": row.adapter_config.clone().unwrap_or(Value::Null),
        "runtimeConfig": row.runtime_config.clone().unwrap_or(Value::Null),
        "defaultEnvironmentId": row.default_environment_id,
        "budgetMonthlyCents": row.budget_monthly_cents,
        "metadata": row.metadata,
    });
    let normalized_permissions = normalize_agent_permissions(row.permissions.as_ref(), None);
    let secret = resolve_decision_signing_secret(home, instance_id).map_err(|e| {
        sqlx::Error::Configuration(Box::new(std::io::Error::other(e)))
    })?;
    let revision = agent_configuration_revision(
        &secret,
        &row.id,
        &spec,
        &normalized_permissions,
    )
    .map_err(|e| sqlx::Error::Configuration(Box::new(std::io::Error::other(e))))?;

    let mut spec_object = spec.as_object().cloned().unwrap_or_else(Map::new);
    // The response layout: the spec keys first (adapter config and runtime config redacted at
    // their own positions), the revision, then the duplicated identity keys and the stamp.
    spec_object.insert(
        "adapterConfig".into(),
        crate::redaction::redact_agent_adapter_config(
            &row.adapter_config.clone().unwrap_or(Value::Null),
        ),
    );
    spec_object.insert(
        "runtimeConfig".into(),
        crate::redaction::redact_event_payload(Some(
            &row.runtime_config.clone().unwrap_or(Value::Null),
        ))
        .unwrap_or(Value::Null),
    );
    spec_object.insert("configurationRevision".into(), Value::String(revision));
    spec_object.insert("id".into(), Value::String(row.id.clone()));
    spec_object.insert("companyId".into(), Value::String(row.company_id.clone()));
    spec_object.insert("status".into(), Value::String(row.status.clone()));
    spec_object.insert("permissions".into(), row.permissions.clone().unwrap_or(Value::Null));
    spec_object.insert(
        "updatedAt".into(),
        Value::String(crate::js_json::iso_date(row.updated_at)),
    );
    Ok(AgentConfiguration::Body(Value::Object(spec_object)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_configuration_sorts_object_keys_at_every_level() {
        let value = serde_json::json!({"b": {"d": 1, "c": [ {"z": 1, "a": 2} ]}, "a": 3});
        assert_eq!(
            canonical_agent_configuration(&value),
            r#"{"a":3,"b":{"c":[{"a":2,"z":1}],"d":1}}"#
        );
    }

    #[test]
    fn the_revision_stamps_the_canonical_raw_spec() {
        let spec = serde_json::json!({"name": "Grace"});
        let permissions = serde_json::json!({"canCreateAgents": true, "canCreateSkills": true});
        let first = agent_configuration_revision("secret-secret-secret-secret-32!", "a-1", &spec, &permissions);
        let second = agent_configuration_revision("secret-secret-secret-secret-32!", "a-1", &spec, &permissions);
        assert_eq!(first, second);
        assert_eq!(first.as_ref().map(|s| s.len()), Ok(64));
        // A different spec or id changes the stamp.
        let other = agent_configuration_revision("secret-secret-secret-secret-32!", "a-2", &spec, &permissions);
        assert_ne!(first, other);
    }
}
