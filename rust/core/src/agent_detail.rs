//! `GET /api/agents/:id`: the agent detail — the full normalized agent row (lifecycle, org
//! chain health, month spend, url key, avatar), the chain of command, and the access state
//! (membership + grants). Board actors read the full detail; the restricted and self-trust
//! views are agent-only and proxy with the rest of that envelope.

use crate::agent_shared;
use crate::js_json::{date_or_null, iso_date, number};
use serde_json::{Map, Value};
use sqlx::{PgPool, Row};

/// The public agent row: schema order minus the four server-only columns.
pub struct AgentRow {
    pub id: String,
    pub company_id: String,
    pub name: String,
    pub role: String,
    pub title: Option<String>,
    pub icon: Option<String>,
    pub appearance: Option<Value>,
    pub status: String,
    pub lifecycle_state: String,
    pub lifecycle_holds: Option<Value>,
    pub lifecycle_version: i32,
    pub lifecycle_error: Option<String>,
    pub reports_to: Option<String>,
    pub capabilities: Option<String>,
    pub adapter_type: String,
    pub adapter_config: Option<Value>,
    pub runtime_config: Option<Value>,
    pub default_environment_id: Option<String>,
    pub budget_monthly_cents: i32,
    pub spend_month_utc: Option<String>,
    pub spent_monthly_cents: Option<f64>,
    pub pause_reason: Option<String>,
    pub paused_at: Option<chrono::DateTime<chrono::Utc>>,
    pub error_reason: Option<String>,
    pub permissions: Option<Value>,
    pub last_heartbeat_at: Option<chrono::DateTime<chrono::Utc>>,
    pub metadata: Option<Value>,
    pub created_by_user_id: Option<String>,
    pub created_at: chrono::DateTime<chrono::Utc>,
    pub updated_at: chrono::DateTime<chrono::Utc>,
}

pub async fn select_agent(db: &PgPool, id: &str) -> Result<Option<AgentRow>, sqlx::Error> {
    let row = sqlx::query(
        "select id::text, company_id::text, name, role, title, icon, appearance, status, \
                lifecycle_state, lifecycle_holds, lifecycle_version, lifecycle_error, \
                reports_to::text, capabilities, adapter_type, adapter_config, runtime_config, \
                default_environment_id::text, budget_monthly_cents, spend_month_utc, \
                spent_monthly_cents, pause_reason, paused_at, error_reason, permissions, \
                last_heartbeat_at, metadata, created_by_user_id, created_at, updated_at \
         from agents where id = $1::uuid limit 1",
    )
    .bind(id)
    .fetch_optional(db)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    Ok(Some(AgentRow {
        id: row.try_get(0)?,
        company_id: row.try_get(1)?,
        name: row.try_get(2)?,
        role: row.try_get(3)?,
        title: row.try_get(4)?,
        icon: row.try_get(5)?,
        appearance: row.try_get(6)?,
        status: row.try_get(7)?,
        lifecycle_state: row.try_get(8)?,
        lifecycle_holds: row.try_get(9)?,
        lifecycle_version: row.try_get(10)?,
        lifecycle_error: row.try_get(11)?,
        reports_to: row.try_get(12)?,
        capabilities: row.try_get(13)?,
        adapter_type: row.try_get(14)?,
        adapter_config: row.try_get(15)?,
        runtime_config: row.try_get(16)?,
        default_environment_id: row.try_get(17)?,
        budget_monthly_cents: row.try_get(18)?,
        spend_month_utc: row.try_get(19)?,
        spent_monthly_cents: row.try_get(20)?,
        pause_reason: row.try_get(21)?,
        paused_at: row.try_get(22)?,
        error_reason: row.try_get(23)?,
        permissions: row.try_get(24)?,
        last_heartbeat_at: row.try_get(25)?,
        metadata: row.try_get(26)?,
        created_by_user_id: row.try_get(27)?,
        created_at: row.try_get(28)?,
        updated_at: row.try_get(29)?,
    }))
}

/// `readAgentReportingChain`: the recursive manager chain within the company.
async fn reporting_chain(db: &PgPool, company_id: &str, reports_to: Option<&str>) -> Result<Vec<Value>, sqlx::Error> {
    let Some(reports_to) = reports_to else {
        return Ok(Vec::new());
    };
    let rows = sqlx::query(
        "with recursive chain(id, company_id, name, reports_to, status) as ( \
           select id, company_id, name, reports_to, status from agents \
             where company_id = $1::uuid and id = $2::uuid \
           union \
           select manager.id, manager.company_id, manager.name, manager.reports_to, manager.status \
             from agents manager inner join chain on manager.id = chain.reports_to \
             where manager.company_id = $1::uuid \
         ) select id::text, company_id::text, name, reports_to::text, status from chain",
    )
    .bind(company_id)
    .bind(reports_to)
    .fetch_all(db)
    .await?;
    rows.iter()
        .map(|row| {
            Ok(serde_json::json!({
                "id": row.try_get::<String, _>(0)?,
                "companyId": row.try_get::<String, _>(1)?,
                "name": row.try_get::<String, _>(2)?,
                "reportsTo": row.try_get::<Option<String>, _>(3)?,
                "status": row.try_get::<String, _>(4)?,
            }))
        })
        .collect()
}

/// `hydrateAgentSpend`: this UTC month's cost-event sum for the agent.
async fn month_spend(db: &PgPool, company_id: &str, agent_id: &str, now: chrono::DateTime<chrono::Utc>) -> Result<f64, sqlx::Error> {
    let (start, end) = crate::companies::month_window(now);
    let row = sqlx::query(
        "select coalesce(sum(cost_cents), 0)::double precision as spent from cost_events \
         where company_id = $1::uuid and agent_id = $2::uuid \
           and occurred_at >= $3 and occurred_at < $4",
    )
    .bind(company_id)
    .bind(agent_id)
    .bind(start)
    .bind(end)
    .fetch_one(db)
    .await?;
    Ok(row.try_get::<Option<f64>, _>(0)?.unwrap_or(0.0))
}

/// `normalizeAgentPermissions` (stored context): the fail-closed defaults, the recorded
/// values, and the CEO hiring-denial interaction.
pub fn normalize_agent_permissions(permissions: Option<&Value>, role: Option<&str>) -> Value {
    fn as_object(value: Option<&Value>) -> Option<&Map<String, Value>> {
        value.and_then(Value::as_object)
    }
    let record = as_object(permissions);
    let low_trust = permissions_imply_low_trust(permissions);
    let default_can_create_agents = role == Some("ceo") && !low_trust;
    let Some(record) = record else {
        return serde_json::json!({
            "canCreateAgents": default_can_create_agents,
            "canCreateSkills": true,
        });
    };
    const DENIAL_KEY: &str = "ceoHiringDeniedBy";
    let mut rest = Map::new();
    for (key, value) in record {
        if key == DENIAL_KEY {
            continue;
        }
        rest.insert(key.clone(), value.clone());
    }
    let denial = record.get(DENIAL_KEY).and_then(|d| {
        let denial = d.as_object()?;
        let actor_type = denial.get("actorType").and_then(Value::as_str)?;
        if actor_type != "user" && actor_type != "agent" {
            return None;
        }
        let at = denial.get("at").and_then(Value::as_str)?;
        if denial
            .get("actorId")
            .is_some_and(|a| !a.is_string() && !a.is_null())
        {
            return None;
        }
        Some(serde_json::json!({
            "actorType": actor_type,
            "actorId": denial.get("actorId").cloned().unwrap_or(Value::Null),
            "at": at,
        }))
    });
    let mut can_create_agents = match record.get("canCreateAgents") {
        Some(Value::Bool(b)) => *b,
        _ => default_can_create_agents,
    };
    // An unrecorded false on a CEO is not a restriction the board chose.
    if role == Some("ceo") && !can_create_agents && denial.is_none() {
        can_create_agents = !low_trust;
    }
    if !can_create_agents {
        if let Some(denial) = denial {
            rest.insert(DENIAL_KEY.to_owned(), denial);
        }
    }
    let can_create_skills = match record.get("canCreateSkills") {
        Some(Value::Bool(b)) => *b,
        _ => true,
    };
    rest.insert("canCreateAgents".into(), Value::Bool(can_create_agents));
    rest.insert("canCreateSkills".into(), Value::Bool(can_create_skills));
    Value::Object(rest)
}

/// `permissionsImplyLowTrust`: the low-trust markers the source consumes.
fn permissions_imply_low_trust(permissions: Option<&Value>) -> bool {
    const LOW_TRUST_REVIEW_PRESET: &str = "low_trust_review";
    let Some(record) = permissions.and_then(Value::as_object) else {
        return false;
    };
    let authorization_policy = record.get("authorizationPolicy").and_then(Value::as_object);
    record.get("trustPreset").and_then(Value::as_str) == Some(LOW_TRUST_REVIEW_PRESET)
        || authorization_policy
            .and_then(|p| p.get("trustPreset"))
            .and_then(Value::as_str)
            == Some(LOW_TRUST_REVIEW_PRESET)
        || authorization_policy
            .and_then(|p| p.get("reviewPreset"))
            .and_then(Value::as_object)
            .and_then(|p| p.get("id"))
            .and_then(Value::as_str)
            == Some(LOW_TRUST_REVIEW_PRESET)
        || record
            .get("trustPreset")
            .and_then(Value::as_object)
            .and_then(|p| p.get("id"))
            .and_then(Value::as_str)
            == Some(LOW_TRUST_REVIEW_PRESET)
        || record
            .get("trustBoundary")
            .and_then(Value::as_object)
            .is_some()
        || authorization_policy
            .and_then(|p| p.get("trustBoundary"))
            .and_then(Value::as_object)
            .is_some()
}

/// `getAgentOrgChainHealth`: the full chain, the invalid ancestors and the escalation warning.
pub fn org_chain_health(agent: &Value, agents: &[Value]) -> Value {
    let by_id: Map<String, Value> = agents
        .iter()
        .filter_map(|a| {
            a.get("id")
                .and_then(Value::as_str)
                .map(|id| (id.to_owned(), a.clone()))
        })
        .collect();
    let agent_id = agent.get("id").and_then(Value::as_str).unwrap_or_default().to_owned();
    let agent_company = agent.get("companyId").and_then(Value::as_str).unwrap_or_default().to_owned();
    let agent_name = agent.get("name").and_then(Value::as_str).unwrap_or_default().to_owned();
    let chain_entry = |a: &Value, depth: i64, relation: &str| -> Value {
        serde_json::json!({
            "id": a.get("id").cloned().unwrap_or(Value::Null),
            "companyId": a.get("companyId").cloned().unwrap_or(Value::Null),
            "name": a.get("name").cloned().unwrap_or(Value::Null),
            "status": a.get("status").cloned().unwrap_or(Value::Null),
            "reportsTo": a.get("reportsTo").cloned().unwrap_or(Value::Null),
            "depth": depth,
            "relation": relation,
        })
    };
    let invalid = |id: &str, name: &str, status: &str| -> Value {
        serde_json::json!({ "id": id, "name": name, "status": status })
    };
    let mut full_chain = vec![chain_entry(agent, 0, "self")];
    let mut invalid_ancestors: Vec<Value> = Vec::new();
    let mut paused_ancestors: Vec<Value> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    seen.insert(agent_id.clone());

    let mut current = agent.clone();
    let mut depth = 1i64;
    loop {
        let reports_to = current
            .get("reportsTo")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let Some(reports_to) = reports_to else {
            break;
        };
        if seen.contains(&reports_to) {
            let cycle_agent = by_id.get(&reports_to);
            let invalid_entry = invalid(
                &reports_to,
                cycle_agent
                    .and_then(|a| a.get("name"))
                    .and_then(Value::as_str)
                    .unwrap_or(&reports_to),
                "cycle",
            );
            full_chain.push(serde_json::json!({
                "id": invalid_entry["id"],
                "companyId": agent_company,
                "name": invalid_entry["name"],
                "status": "cycle",
                "reportsTo": cycle_agent.and_then(|a| a.get("reportsTo")).cloned().unwrap_or(Value::Null),
                "depth": depth,
                "relation": "ancestor",
            }));
            invalid_ancestors.push(invalid_entry);
            break;
        }
        seen.insert(reports_to.clone());

        let parent = by_id.get(&reports_to);
        let parent_valid = parent
            .map(|p| {
                p.get("companyId").and_then(Value::as_str) == Some(agent_company.as_str())
            })
            .unwrap_or(false);
        if !parent_valid {
            let invalid_entry = invalid(&reports_to, &reports_to, "missing");
            full_chain.push(serde_json::json!({
                "id": invalid_entry["id"],
                "companyId": agent_company,
                "name": invalid_entry["name"],
                "status": "missing",
                "reportsTo": Value::Null,
                "depth": depth,
                "relation": "ancestor",
            }));
            invalid_ancestors.push(invalid_entry);
            break;
        }
        let parent = parent.expect("checked parent_valid above");
        full_chain.push(chain_entry(parent, depth, "ancestor"));
        if parent.get("status").and_then(Value::as_str) == Some("terminated") {
            invalid_ancestors.push(invalid(
                parent.get("id").and_then(Value::as_str).unwrap_or_default(),
                parent.get("name").and_then(Value::as_str).unwrap_or_default(),
                "terminated",
            ));
        }
        if parent.get("status").and_then(Value::as_str) == Some("paused") {
            paused_ancestors.push(serde_json::json!({
                "id": parent.get("id").cloned().unwrap_or(Value::Null),
                "name": parent.get("name").cloned().unwrap_or(Value::Null),
                "status": "paused",
            }));
        }
        current = parent.clone();
        depth += 1;
    }

    let first_invalid = invalid_ancestors.first().cloned();
    let agent_can_work = matches!(
        agent.get("status").and_then(Value::as_str),
        Some("active") | Some("idle") | Some("running") | Some("error")
    );
    let first_paused = paused_ancestors.first().cloned();
    let escalation_warning = if agent_can_work {
        first_paused.and_then(|paused| {
            let name = paused.get("name").and_then(Value::as_str)?;
            Some(format!(
                "Escalations from {agent_name} route to paused agent {name}. Work assigned to a paused agent never runs; unpause {name} or change who this agent reports to."
            ))
        })
    } else {
        None
    };
    let repair_guidance = first_invalid.as_ref().map(|first| {
        let first_name = first.get("name").and_then(Value::as_str).unwrap_or_default();
        let first_status = first.get("status").and_then(Value::as_str).unwrap_or_default();
        match first_status {
            "missing" => format!(
                "{agent_name} reports to missing manager {}. Reassign {agent_name} or the nearest affected ancestor under an active manager/root, or explicitly pause or terminate the invalid subtree before assigning work or starting runs.",
                first.get("id").and_then(Value::as_str).unwrap_or_default()
            ),
            "cycle" => format!(
                "{agent_name} has a cycle in its reporting chain at {first_name}. Break the cycle by assigning one affected agent to an active manager/root, or explicitly pause or terminate the invalid subtree before assigning work or starting runs."
            ),
            _ => format!(
                "{agent_name} reports through terminated ancestor {first_name}. Reassign {agent_name} or the nearest affected ancestor under an active manager/root, or explicitly pause or terminate the invalid subtree before assigning work or starting runs."
            ),
        }
    });
    serde_json::json!({
        "status": if first_invalid.is_some() { "invalid_org_chain" } else { "healthy" },
        "reason": first_invalid.as_ref().map(|first| {
            match first.get("status").and_then(Value::as_str) {
                Some("missing") => "missing_manager",
                Some("cycle") => "cycle",
                _ => "terminated_ancestor",
            }
        }).unwrap_or("healthy"),
        "fullChain": full_chain,
        "firstInvalidAncestor": first_invalid.unwrap_or(Value::Null),
        "invalidAncestors": invalid_ancestors,
        "repairGuidance": repair_guidance.map_or(Value::Null, Value::String),
        "pausedAncestors": paused_ancestors,
        "escalationWarning": escalation_warning.map_or(Value::Null, Value::String),
    })
}

/// The normalized detail row: schema-order public columns, normalized permissions, `urlKey`,
/// resolved appearance + `avatarUrl`, and `orgChainHealth`.
#[allow(clippy::too_many_arguments)]
fn detail_row_json(
    row: &AgentRow,
    spend: f64,
    chain_rows: &[Value],
    now: chrono::DateTime<chrono::Utc>,
) -> Value {
    let mut r = Map::new();
    let text = |value: Option<&str>| value.map_or(Value::Null, |s| Value::String(s.to_owned()));
    let date = |at: Option<chrono::DateTime<chrono::Utc>>| date_or_null(at);
    r.insert("id".into(), Value::String(row.id.clone()));
    r.insert("companyId".into(), Value::String(row.company_id.clone()));
    r.insert("name".into(), Value::String(row.name.clone()));
    r.insert("role".into(), Value::String(row.role.clone()));
    r.insert("title".into(), text(row.title.as_deref()));
    r.insert("icon".into(), text(row.icon.as_deref()));
    r.insert(
        "appearance".into(),
        row.appearance
            .as_ref()
            .map(|a| agent_shared::resolve_agent_appearance(Some(a), &row.id))
            .unwrap_or_else(|| agent_shared::legacy_agent_appearance(&row.id)),
    );
    r.insert("status".into(), Value::String(row.status.clone()));
    r.insert("lifecycleState".into(), Value::String(row.lifecycle_state.clone()));
    r.insert(
        "lifecycleHolds".into(),
        row.lifecycle_holds.clone().unwrap_or_else(|| Value::Array(Vec::new())),
    );
    r.insert("lifecycleVersion".into(), Value::Number(row.lifecycle_version.into()));
    r.insert("lifecycleError".into(), text(row.lifecycle_error.as_deref()));
    r.insert("reportsTo".into(), text(row.reports_to.as_deref()));
    r.insert("capabilities".into(), text(row.capabilities.as_deref()));
    r.insert("adapterType".into(), Value::String(row.adapter_type.clone()));
    r.insert(
        "adapterConfig".into(),
        row.adapter_config.clone().unwrap_or_else(|| Value::Object(Map::new())),
    );
    r.insert(
        "runtimeConfig".into(),
        row.runtime_config.clone().unwrap_or_else(|| Value::Object(Map::new())),
    );
    r.insert("defaultEnvironmentId".into(), text(row.default_environment_id.as_deref()));
    r.insert("budgetMonthlyCents".into(), Value::Number(row.budget_monthly_cents.into()));
    r.insert("spendMonthUtc".into(), text(row.spend_month_utc.as_deref()));
    // `hydrateAgentSpend` overwrites the stored month spend with the current sum.
    r.insert("spentMonthlyCents".into(), number(spend));
    r.insert("pauseReason".into(), text(row.pause_reason.as_deref()));
    r.insert("pausedAt".into(), date(row.paused_at));
    r.insert("errorReason".into(), text(row.error_reason.as_deref()));
    r.insert(
        "permissions".into(),
        normalize_agent_permissions(row.permissions.as_ref(), Some(&row.role)),
    );
    r.insert("lastHeartbeatAt".into(), date(row.last_heartbeat_at));
    r.insert("metadata".into(), row.metadata.clone().unwrap_or(Value::Null));
    r.insert("createdByUserId".into(), text(row.created_by_user_id.as_deref()));
    r.insert("createdAt".into(), date(Some(row.created_at)));
    r.insert("updatedAt".into(), date(Some(row.updated_at)));
    r.insert(
        "urlKey".into(),
        Value::String(
            agent_shared::normalize_agent_url_key(Some(&row.name)).unwrap_or_else(|| row.id.clone()),
        ),
    );
    let appearance = r["appearance"].clone();
    r.insert("avatarUrl".into(), Value::String(agent_shared::agent_avatar_url(&appearance, 512)));
    let eligibility_agent = serde_json::json!({
        "id": row.id,
        "companyId": row.company_id,
        "name": row.name,
        "status": row.status,
        "reportsTo": row.reports_to,
    });
    r.insert(
        "orgChainHealth".into(),
        org_chain_health(&eligibility_agent, chain_rows),
    );
    let _ = (now, iso_date(now));
    Value::Object(r)
}

/// `svc.getChainOfCommand`: managers up the chain, capped at 50.
async fn chain_of_command(db: &PgPool, agent_id: &str, reports_to: Option<&str>) -> Result<Vec<Value>, sqlx::Error> {
    let mut chain = Vec::new();
    let mut visited: std::collections::HashSet<String> = std::collections::HashSet::new();
    visited.insert(agent_id.to_owned());
    let mut current = reports_to.map(str::to_owned);
    while let Some(id) = current {
        if visited.contains(&id) || chain.len() >= 50 {
            break;
        }
        visited.insert(id.clone());
        let row = sqlx::query(
            "select id::text, name, role, title, reports_to::text from agents where id = $1::uuid limit 1",
        )
        .bind(&id)
        .fetch_optional(db)
        .await?;
        let Some(row) = row else {
            break;
        };
        chain.push(serde_json::json!({
            "id": row.try_get::<String, _>(0)?,
            "name": row.try_get::<String, _>(1)?,
            "role": row.try_get::<String, _>(2)?,
            "title": row.try_get::<Option<String>, _>(3)?,
        }));
        current = row.try_get::<Option<String>, _>(4)?;
    }
    Ok(chain)
}

/// `buildAgentAccessState`: the task-assign source over the membership and its grants.
async fn access_state(db: &PgPool, agent_id: &str, company_id: &str, role: &str, can_create_agents: bool) -> Result<Value, sqlx::Error> {
    let membership_row = sqlx::query(
        "select id::text, company_id::text, principal_type, principal_id, status, \
                membership_role, created_at, updated_at \
         from company_memberships \
         where company_id = $1::uuid and principal_type = 'agent' and principal_id = $2 \
         limit 1",
    )
    .bind(company_id)
    .bind(agent_id)
    .fetch_optional(db)
    .await?;
    let membership = match membership_row {
        Some(row) => serde_json::json!({
            "id": row.try_get::<String, _>(0)?,
            "companyId": row.try_get::<String, _>(1)?,
            "principalType": row.try_get::<String, _>(2)?,
            "principalId": row.try_get::<String, _>(3)?,
            "status": row.try_get::<String, _>(4)?,
            "membershipRole": row.try_get::<Option<String>, _>(5)?,
            "createdAt": iso_date(row.try_get::<chrono::DateTime<chrono::Utc>, _>(6)?),
            "updatedAt": iso_date(row.try_get::<chrono::DateTime<chrono::Utc>, _>(7)?),
        }),
        None => Value::Null,
    };
    let grant_rows = sqlx::query(
        "select id::text, company_id::text, principal_type, principal_id, permission_key, \
                scope, granted_by_user_id, created_at \
         from principal_permission_grants \
         where company_id = $1::uuid and principal_type = 'agent' and principal_id = $2 \
         order by permission_key",
    )
    .bind(company_id)
    .bind(agent_id)
    .fetch_all(db)
    .await?;
    let grants: Vec<Value> = grant_rows
        .iter()
        .map(|row| {
            Ok(serde_json::json!({
                "id": row.try_get::<String, _>(0)?,
                "companyId": row.try_get::<String, _>(1)?,
                "principalType": row.try_get::<String, _>(2)?,
                "principalId": row.try_get::<String, _>(3)?,
                "permissionKey": row.try_get::<String, _>(4)?,
                "scope": row.try_get::<Option<Value>, _>(5)?.unwrap_or(Value::Null),
                "grantedByUserId": row.try_get::<Option<String>, _>(6)?.map_or(Value::Null, Value::String),
                "createdAt": iso_date(row.try_get::<chrono::DateTime<chrono::Utc>, _>(7)?),
            }))
        })
        .collect::<Result<_, sqlx::Error>>()?;
    let has_explicit_task_assign = grants.iter().any(|grant| {
        grant.get("permissionKey").and_then(Value::as_str) == Some("tasks:assign")
    });
    let membership_status = membership.get("status").and_then(Value::as_str);
    let (can_assign, source) = if role == "ceo" {
        (true, "ceo_role")
    } else if can_create_agents {
        (true, "agent_creator")
    } else if has_explicit_task_assign {
        (true, "explicit_grant")
    } else if membership_status == Some("active") {
        (true, "simple_default")
    } else {
        (false, "none")
    };
    Ok(serde_json::json!({
        "canAssignTasks": can_assign,
        "taskAssignSource": source,
        "membership": membership,
        "grants": grants,
    }))
}

/// The whole detail body, or `None` when no agent has this id (the route answers the exact
/// `Agent not found` 404). Board actors always read the full detail; the restricted view and
/// the self-trust presets are agent-only and unreachable behind the local-board envelope.
pub async fn agent_detail(db: &PgPool, agent_id: &str) -> Result<Option<Value>, sqlx::Error> {
    let Some(row) = select_agent(db, agent_id).await? else {
        return Ok(None);
    };
    let (chain_rows, spend) = (
        reporting_chain(db, &row.company_id, row.reports_to.as_deref()).await?,
        month_spend(db, &row.company_id, &row.id, chrono::Utc::now()).await?,
    );
    let mut detail = detail_row_json(&row, spend, &chain_rows, chrono::Utc::now());
    // `redactAgentRowForResponse`: the harness digest never ships, and the adapter config is
    // redacted here so plaintext env values never leave the API.
    if let Some(object) = detail.as_object_mut() {
        if let Some(adapter_config) = object.get("adapterConfig").cloned() {
            object.insert(
                "adapterConfig".into(),
                crate::redaction::redact_agent_adapter_config(&adapter_config),
            );
        }
    }
    let normalized_permissions = detail
        .get("permissions")
        .and_then(|p| p.get("canCreateAgents"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let command = chain_of_command(db, &row.id, row.reports_to.as_deref()).await?;
    let access = access_state(db, &row.id, &row.company_id, &row.role, normalized_permissions).await?;
    if let Some(object) = detail.as_object_mut() {
        object.insert("chainOfCommand".into(), Value::Array(command));
        object.insert("access".into(), access);
    }
    Ok(Some(detail))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn eligibility(id: &str, name: &str, status: &str, reports_to: Option<&str>) -> Value {
        serde_json::json!({
            "id": id, "companyId": "c-1", "name": name,
            "status": status, "reportsTo": reports_to,
        })
    }

    #[test]
    fn a_healthy_chain_lists_self_then_ancestors() {
        let agent = eligibility("a-1", "Grace", "paused", Some("a-2"));
        let agents = vec![agent.clone(), eligibility("a-2", "Ada", "paused", None)];
        let health = org_chain_health(&agent, &agents);
        assert_eq!(health["status"], "healthy");
        assert_eq!(health["reason"], "healthy");
        assert_eq!(health["fullChain"].as_array().expect("chain").len(), 2);
        assert_eq!(health["fullChain"][0]["relation"], "self");
        assert_eq!(health["fullChain"][1]["relation"], "ancestor");
        assert_eq!(health["firstInvalidAncestor"], Value::Null);
        // A paused ancestor of a paused agent warns on nothing.
        assert_eq!(health["escalationWarning"], Value::Null);
        assert_eq!(health["pausedAncestors"].as_array().expect("paused").len(), 1);
    }

    #[test]
    fn a_terminated_ancestor_is_invalid_with_repair_guidance() {
        let agent = eligibility("a-1", "Grace", "active", Some("a-2"));
        let agents = vec![agent.clone(), eligibility("a-2", "Ada", "terminated", None)];
        let health = org_chain_health(&agent, &agents);
        assert_eq!(health["status"], "invalid_org_chain");
        assert_eq!(health["reason"], "terminated_ancestor");
        assert_eq!(health["firstInvalidAncestor"]["name"], "Ada");
        assert!(health["repairGuidance"]
            .as_str()
            .expect("guidance")
            .starts_with("Grace reports through terminated ancestor Ada."));
    }

    #[test]
    fn a_missing_manager_and_a_cycle_are_named_failures() {
        let agent = eligibility("a-1", "Grace", "active", Some("ghost"));
        let health = org_chain_health(&agent, &[]);
        assert_eq!(health["reason"], "missing_manager");
        assert_eq!(health["firstInvalidAncestor"]["status"], "missing");

        let a = eligibility("a-1", "Grace", "active", Some("a-2"));
        let b = eligibility("a-2", "Ada", "active", Some("a-1"));
        let health = org_chain_health(&a, &[a.clone(), b]);
        assert_eq!(health["reason"], "cycle");
        // The cycle names the agent the walk came back to: a-1 itself.
        assert_eq!(health["firstInvalidAncestor"]["name"], "Grace");
    }

    #[test]
    fn a_paused_ancestor_warns_only_for_invokable_agents() {
        let active = eligibility("a-1", "Grace", "active", Some("a-2"));
        let paused_manager = eligibility("a-2", "Ada", "paused", None);
        let health = org_chain_health(&active, &[active.clone(), paused_manager.clone()]);
        assert!(health["escalationWarning"]
            .as_str()
            .expect("warning")
            .starts_with("Escalations from Grace route to paused agent Ada."));
        let paused_agent = eligibility("a-1", "Grace", "paused", Some("a-2"));
        let health = org_chain_health(&paused_agent, &[paused_agent.clone(), paused_manager]);
        assert_eq!(health["escalationWarning"], Value::Null);
    }

    #[test]
    fn permissions_normalize_with_fail_closed_defaults_and_the_ceo_rule() {
        // No record, stored context: fail closed.
        assert_eq!(
            normalize_agent_permissions(None, Some("engineer")),
            serde_json::json!({"canCreateAgents": false, "canCreateSkills": true})
        );
        // Explicit values pass through, extra keys keep their order.
        let stored = serde_json::json!({"canCreateAgents": true, "canCreateSkills": false, "extra": 1});
        assert_eq!(
            normalize_agent_permissions(Some(&stored), Some("engineer")),
            serde_json::json!({"extra": 1, "canCreateAgents": true, "canCreateSkills": false})
        );
        // A CEO without a recorded denial keeps legacy hiring authority.
        assert_eq!(
            normalize_agent_permissions(Some(&serde_json::json!({})), Some("ceo")),
            serde_json::json!({"canCreateAgents": true, "canCreateSkills": true})
        );
        // A CEO false with a recorded denial stays false and carries the denial.
        let denied = serde_json::json!({"canCreateAgents": false, "ceoHiringDeniedBy": {"actorType": "user", "actorId": "u-1", "at": "2026-12-08T00:00:00.000Z"}});
        assert_eq!(
            normalize_agent_permissions(Some(&denied), Some("ceo")),
            serde_json::json!({"ceoHiringDeniedBy": {"actorType": "user", "actorId": "u-1", "at": "2026-12-08T00:00:00.000Z"}, "canCreateAgents": false, "canCreateSkills": true})
        );
        // Low-trust markers close the CEO default.
        let low_trust = serde_json::json!({"trustPreset": "low_trust_review"});
        assert_eq!(
            normalize_agent_permissions(Some(&low_trust), Some("ceo")),
            serde_json::json!({"trustPreset": "low_trust_review", "canCreateAgents": false, "canCreateSkills": true})
        );
    }
}
