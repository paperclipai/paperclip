//! `GET /api/whoami` for the local board: which company a headless caller lands on, mirrored
//! from `headlessIdentityService.whoami` → `resolveDefaultCompany` → `resolveHeadlessActor`
//! (local implicit board, no profile or scope headers).

use serde_json::{Map, Value};
use sqlx::{PgPool, Row};

/// The first active company by creation, creating the default `Workspace` when the board is
/// empty (under the same advisory lock the reference holds, so two callers cannot both create).
async fn default_company(
    db: &PgPool,
) -> Result<(String, String, String, Option<String>), sqlx::Error> {
    let existing = sqlx::query(
        "select id::text, name, issue_prefix, agent_identity_policy from companies \
         where status = 'active' order by created_at asc limit 1",
    )
    .fetch_optional(db)
    .await?;
    if let Some(row) = existing {
        let policy: Option<String> = row.try_get(3)?;
        return Ok((row.try_get(0)?, row.try_get(1)?, row.try_get(2)?, policy));
    }
    let mut tx = db.begin().await?;
    sqlx::query("select pg_advisory_xact_lock(hashtext('clippy:auto-default-company'))")
        .fetch_one(&mut *tx)
        .await?;
    let again = sqlx::query(
        "select id::text, name, issue_prefix, agent_identity_policy from companies \
         where status = 'active' order by created_at asc limit 1",
    )
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(row) = again {
        let policy: Option<String> = row.try_get(3)?;
        let row = (row.try_get(0)?, row.try_get(1)?, row.try_get(2)?, policy);
        tx.commit().await?;
        return Ok(row);
    }
    // `pickAvailableIssuePrefix(tx, "PC")`: the first free `PC`+`"A"*(n-1)` prefix.
    let taken: Vec<String> =
        sqlx::query("select issue_prefix from companies where left(issue_prefix, 2) = 'PC'")
            .fetch_all(&mut *tx)
            .await?
            .into_iter()
            .filter_map(|r| r.try_get::<String, _>(0).ok())
            .collect();
    let mut prefix = String::from("PC");
    for attempt in 1..=10_000 {
        let candidate = if attempt <= 1 {
            "PC".to_owned()
        } else {
            format!("PC{}", "A".repeat(attempt - 1))
        };
        if !taken.contains(&candidate) {
            prefix = candidate;
            break;
        }
    }
    let row = sqlx::query(
        "insert into companies (name, issue_prefix, status, default_responsible_user_id) \
         values ('Workspace', $1, 'active', 'local-board') \
         returning id::text, name, issue_prefix, agent_identity_policy",
    )
    .bind(&prefix)
    .fetch_one(&mut *tx)
    .await?;
    let policy: Option<String> = row.try_get(3)?;
    let company = (row.try_get(0)?, row.try_get(1)?, row.try_get(2)?, policy);
    tx.commit().await?;
    Ok(company)
}

/// The response body. `api_base` is the request's own scheme and host (the envelope never
/// carries forwarded headers).
pub fn whoami(api_base: &str, company: (String, String, String, Option<String>)) -> Value {
    let (id, name, prefix, stored_policy) = company;
    let mut r = Map::new();
    r.insert("apiBase".into(), Value::String(api_base.to_owned()));
    r.insert("companyId".into(), Value::String(id));
    r.insert("companyPrefix".into(), Value::String(prefix));
    r.insert("companyName".into(), Value::String(name));
    r.insert(
        "principalType".into(),
        Value::String("local_trusted".into()),
    );
    r.insert("userId".into(), Value::String("local-board".into()));
    r.insert("agentId".into(), Value::Null);
    r.insert("agentName".into(), Value::Null);
    r.insert("actorProfile".into(), Value::Null);
    r.insert(
        "agentIdentityPolicy".into(),
        Value::String(stored_policy.unwrap_or_else(|| "open_local_profiles".into())),
    );
    r.insert("scopes".into(), Value::Null);
    Value::Object(r)
}

/// The full read, as the route serves it.
pub async fn whoami_for(db: &PgPool, api_base: &str) -> Result<Value, sqlx::Error> {
    let company = default_company(db).await?;
    Ok(whoami(api_base, company))
}

/// `GET /api/companies/resolve-default`'s body: the company resolution alone.
pub async fn resolve_default(db: &PgPool) -> Result<Value, sqlx::Error> {
    let (id, name, prefix, stored_policy) = default_company(db).await?;
    let mut r = Map::new();
    r.insert("id".into(), Value::String(id));
    r.insert("name".into(), Value::String(name));
    r.insert("issuePrefix".into(), Value::String(prefix));
    r.insert(
        "agentIdentityPolicy".into(),
        Value::String(stored_policy.unwrap_or_else(|| "open_local_profiles".into())),
    );
    Ok(Value::Object(r))
}
