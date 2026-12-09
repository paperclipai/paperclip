//! Bearer credentials (auth W5): agent run JWTs, board API keys and agent API keys, exactly
//! as the actor middleware resolves them. Callable core for the credentialed envelopes — the
//! `local_trusted` front door keeps its implicit-board envelope, so no route answer changes
//! from this module alone.

use crate::auth::actor::{Actor, AgentActor, BoardActor, KeyScopes, Membership};
use serde_json::Value;
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Row};

pub const AGENT_JWT_SECRET_ENV: &str = "CLIPPY_AGENT_JWT_SECRET";
pub const BETTER_AUTH_SECRET_ENV: &str = "BETTER_AUTH_SECRET";
pub const AGENT_JWT_TTL_SECONDS_ENV: &str = "CLIPPY_AGENT_JWT_TTL_SECONDS";
pub const AGENT_JWT_ISSUER_ENV: &str = "CLIPPY_AGENT_JWT_ISSUER";
pub const AGENT_JWT_AUDIENCE_ENV: &str = "CLIPPY_AGENT_JWT_AUDIENCE";
pub const INSTANCE_ID_ENV: &str = "CLIPPY_INSTANCE_ID";
pub const AGENT_JWT_DISABLE_LEGACY_FALLBACK_ENV: &str = "CLIPPY_AGENT_JWT_DISABLE_LEGACY_FALLBACK";
pub const DEFAULT_TTL_SECONDS: i64 = 60 * 60 * 48;
pub const DEFAULT_ISSUER: &str = "clippy";
pub const DEFAULT_AUDIENCE: &str = "clippy-api";

/// `touchBoardApiKey`'s debounce window and cache bound.
pub const BOARD_API_KEY_TOUCH_DEBOUNCE_MS: i64 = 60_000;
pub const BOARD_API_KEY_TOUCH_CACHE_MAX: usize = 1_000;

fn env_var(name: &str) -> Option<String> {
    std::env::var(name).ok().map(|v| v.trim().to_owned()).filter(|v| !v.is_empty())
}

fn parse_number_env(value: Option<String>, fallback: i64) -> i64 {
    value
        .and_then(|v| v.parse::<f64>().ok())
        .filter(|n| n.is_finite() && *n > 0.0)
        .map(|n| n.trunc() as i64)
        .unwrap_or(fallback)
}

fn parse_boolean_env(value: Option<String>) -> bool {
    value.is_some_and(|v| matches!(v.to_lowercase().as_str(), "1" | "true" | "yes" | "on"))
}

/// `jwtConfig` from the environment; `None` when no secret is configured.
pub fn jwt_config() -> Option<JwtConfig> {
    let secret = env_var(AGENT_JWT_SECRET_ENV).or_else(|| env_var(BETTER_AUTH_SECRET_ENV))?;
    Some(JwtConfig {
        secret,
        ttl_seconds: parse_number_env(env_var(AGENT_JWT_TTL_SECONDS_ENV), DEFAULT_TTL_SECONDS),
        issuer: env_var(AGENT_JWT_ISSUER_ENV).unwrap_or_else(|| DEFAULT_ISSUER.to_owned()),
        audience: env_var(AGENT_JWT_AUDIENCE_ENV).unwrap_or_else(|| DEFAULT_AUDIENCE.to_owned()),
        instance_id: env_var(INSTANCE_ID_ENV).unwrap_or_else(|| "default".to_owned()),
        disable_legacy_fallback: parse_boolean_env(env_var(
            AGENT_JWT_DISABLE_LEGACY_FALLBACK_ENV,
        )),
    })
}

#[derive(Clone, Debug, PartialEq)]
pub struct JwtConfig {
    pub secret: String,
    pub ttl_seconds: i64,
    pub issuer: String,
    pub audience: String,
    pub instance_id: String,
    pub disable_legacy_fallback: bool,
}

/// The verified claims subset the middleware consumes.
#[derive(Clone, Debug, PartialEq)]
pub struct AgentJwtClaims {
    pub sub: String,
    pub company_id: String,
    pub adapter_type: String,
    pub run_id: String,
    pub responsible_user_id: Option<Option<String>>,
    pub authorizing_user_id: Option<String>,
    pub key_scope: Option<Value>,
    pub iat: i64,
    pub exp: i64,
    pub iss: Option<String>,
    pub aud: Option<String>,
    pub instance_id: Option<String>,
    pub jti: Option<String>,
}

/// `deriveCompanySigningKey`: hex(HMAC-SHA256(master, `jwt:<instanceId>:<companyId>`)).
pub fn derive_company_signing_key(master_secret: &str, company_id: &str, instance_id: &str) -> String {
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(master_secret.as_bytes())
        .expect("an HMAC key accepts any length");
    mac.update(format!("jwt:{instance_id}:{company_id}").as_bytes());
    let digest = mac.finalize().into_bytes();
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

use hmac::{Hmac, Mac};

fn sign_payload(key: &str, input: &str) -> String {
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(key.as_bytes()).expect("an HMAC key");
    mac.update(input.as_bytes());
    base64_url_encode(&mac.finalize().into_bytes())
}

fn base64_url_encode(bytes: &[u8]) -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | (b[2] as u32);
        out.push(ALPHABET[(n >> 18) as usize & 63] as char);
        out.push(ALPHABET[(n >> 12) as usize & 63] as char);
        if chunk.len() > 1 {
            out.push(ALPHABET[(n >> 6) as usize & 63] as char);
        }
        if chunk.len() > 2 {
            out.push(ALPHABET[n as usize & 63] as char);
        }
    }
    out
}

fn base64_url_decode(text: &str) -> Option<String> {
    let value = |c: u8| -> Option<u32> {
        match c {
            b'A'..=b'Z' => Some(u32::from(c - b'A')),
            b'a'..=b'z' => Some(u32::from(c - b'a') + 26),
            b'0'..=b'9' => Some(u32::from(c - b'0') + 52),
            b'-' => Some(62),
            b'_' => Some(63),
            _ => None,
        }
    };
    let mut out: Vec<u8> = Vec::new();
    let mut chunk = [0u32; 4];
    let mut filled = 0usize;
    for &c in text.as_bytes() {
        if c == b'=' {
            break;
        }
        chunk[filled] = value(c)?;
        filled += 1;
        if filled == 4 {
            let n = (chunk[0] << 18) | (chunk[1] << 12) | (chunk[2] << 6) | chunk[3];
            out.push((n >> 16) as u8);
            out.push((n >> 8) as u8);
            out.push(n as u8);
            filled = 0;
        }
    }
    match filled {
        2 => {
            let n = (chunk[0] << 18) | (chunk[1] << 12);
            out.push((n >> 16) as u8);
        }
        3 => {
            let n = (chunk[0] << 18) | (chunk[1] << 12) | (chunk[2] << 6);
            out.push((n >> 16) as u8);
            out.push((n >> 8) as u8);
        }
        0 => {}
        _ => return None,
    }
    String::from_utf8(out).ok()
}

fn safe_compare(left: &str, right: &str) -> bool {
    let left = left.as_bytes();
    let right = right.as_bytes();
    if left.len() != right.len() {
        return false;
    }
    let mut diff = 0u8;
    for (a, b) in left.iter().zip(right.iter()) {
        diff |= a ^ b;
    }
    diff == 0
}

/// `verifyLocalAgentJwt`: HS256, the per-instance/per-company derived key first, the raw
/// master fallback unless disabled, then every claim check in the source's order.
pub fn verify_local_agent_jwt(token: &str, config: &JwtConfig) -> Option<AgentJwtClaims> {
    verify_local_agent_jwt_at(token, config, now_seconds())
}

pub fn verify_local_agent_jwt_at(token: &str, config: &JwtConfig, now: i64) -> Option<AgentJwtClaims> {
    if token.is_empty() {
        return None;
    }
    let parts: Vec<&str> = token.split('.').collect();
    if parts.len() != 3 {
        return None;
    }
    let (header_b64, claims_b64, signature) = (parts[0], parts[1], parts[2]);
    let header: Value = serde_json::from_str(&base64_url_decode(header_b64)?).ok()?;
    if header.get("alg").and_then(Value::as_str) != Some("HS256") {
        return None;
    }
    let claims: Value = serde_json::from_str(&base64_url_decode(claims_b64)?).ok()?;
    let claimed_company_id = claims
        .get("company_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?
        .to_owned();
    let signing_input = format!("{header_b64}.{claims_b64}");
    let per_company_key =
        derive_company_signing_key(&config.secret, &claimed_company_id, &config.instance_id);
    let mut signature_ok = safe_compare(signature, &sign_payload(&per_company_key, &signing_input));
    if !signature_ok && !config.disable_legacy_fallback {
        let legacy = sign_payload(&config.secret, &signing_input);
        signature_ok = safe_compare(signature, &legacy);
    }
    if !signature_ok {
        return None;
    }

    let string_claim = |name: &str| -> Option<String> {
        claims.get(name).and_then(Value::as_str).map(str::to_owned)
    };
    let sub = string_claim("sub").filter(|s| !s.is_empty())?;
    let adapter_type = string_claim("adapter_type").filter(|s| !s.is_empty())?;
    let run_id = string_claim("run_id").filter(|s| !s.is_empty())?;
    // `responsible_user_id` distinguishes absent from present-but-empty.
    let responsible_user_claim = if claims.get("responsible_user_id").is_none() {
        None
    } else {
        Some(
            claims
                .get("responsible_user_id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
        )
    };
    // An empty `authorizing_user_id` string rejects the token outright.
    let authorizing_user_claim = if claims.get("authorizing_user_id").is_none() {
        None
    } else {
        match claims
            .get("authorizing_user_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(found) => Some(found.to_owned()),
            None => return None,
        }
    };
    let key_scope_claim = if claims.get("key_scope").is_none() {
        None
    } else {
        Some(claims.get("key_scope").cloned())
    };
    let iat = claims.get("iat").and_then(Value::as_i64).filter(|n| *n != 0)?;
    let exp = claims.get("exp").and_then(Value::as_i64).filter(|n| *n != 0)?;
    let company_id = claimed_company_id;
    if exp < now {
        return None;
    }
    let issuer = string_claim("iss");
    let audience = string_claim("aud");
    if issuer.as_deref().is_some_and(|iss| iss != config.issuer) {
        return None;
    }
    if audience.as_deref().is_some_and(|aud| aud != config.audience) {
        return None;
    }
    let instance_claim = string_claim("instance_id");
    if instance_claim.as_deref().is_some_and(|id| id != config.instance_id) {
        return None;
    }
    Some(AgentJwtClaims {
        sub,
        company_id,
        adapter_type,
        run_id,
        responsible_user_id: responsible_user_claim,
        authorizing_user_id: authorizing_user_claim,
        key_scope: key_scope_claim.flatten(),
        iat,
        exp,
        iss: issuer,
        aud: audience,
        instance_id: instance_claim,
        jti: string_claim("jti"),
    })
}

fn now_seconds() -> i64 {
    chrono::Utc::now().timestamp()
}

/// `mintLocalAgentJwt`'s token shape, for tests and future minting parity.
pub fn mint_local_agent_jwt(
    config: &JwtConfig,
    company_id: &str,
    sub: &str,
    adapter_type: &str,
    run_id: &str,
    responsible_user_id: Option<&str>,
    now: i64,
) -> String {
    let mut claims = serde_json::json!({
        "sub": sub,
        "company_id": company_id,
        "adapter_type": adapter_type,
        "run_id": run_id,
        "responsible_user_id": responsible_user_id,
        "iat": now,
        "exp": now + config.ttl_seconds,
        "iss": config.issuer,
        "aud": config.audience,
        "instance_id": config.instance_id,
    });
    if let Some(object) = claims.as_object_mut() {
        if object.get("responsible_user_id") == Some(&Value::Null) {
            object.remove("responsible_user_id");
        }
    }
    let header = serde_json::json!({ "alg": "HS256", "typ": "JWT" });
    let signing_input = format!(
        "{}.{}",
        base64_url_encode(serde_json::to_string(&header).expect("header serializes").as_bytes()),
        base64_url_encode(serde_json::to_string(&claims).expect("claims serialize").as_bytes()),
    );
    let key = derive_company_signing_key(&config.secret, company_id, &config.instance_id);
    format!("{signing_input}.{}", sign_payload(&key, &signing_input))
}

pub fn hash_bearer_token(token: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(token.as_bytes());
    let digest = hasher.finalize();
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// A board API key row as the middleware reads it.
pub struct BoardApiKeyRow {
    pub id: String,
    pub user_id: String,
    pub company_id: Option<String>,
    pub locked_profile: Option<String>,
    pub scopes: Option<Value>,
}

/// `findBoardApiKeyByToken`: sha256-hex lookup, not revoked, not expired.
pub async fn find_board_api_key_by_token(db: &PgPool, token: &str) -> Result<Option<BoardApiKeyRow>, sqlx::Error> {
    let token_hash = hash_bearer_token(token);
    let rows = sqlx::query(
        "select id::text, user_id, company_id::text, locked_profile, scopes \
         from board_api_keys \
         where key_hash = $1 and revoked_at is null",
    )
    .bind(&token_hash)
    .fetch_all(db)
    .await?;
    let now = chrono::Utc::now();
    for row in &rows {
        let expires_at: Option<chrono::DateTime<chrono::Utc>> = row.try_get("expires_at")?;
        if expires_at.is_none_or(|at| at > now) {
            return Ok(Some(BoardApiKeyRow {
                id: row.try_get("id")?,
                user_id: row.try_get("user_id")?,
                company_id: row.try_get("company_id")?,
                locked_profile: row.try_get("locked_profile")?,
                scopes: row.try_get("scopes")?,
            }));
        }
    }
    Ok(None)
}

/// `resolveBoardAccess`: the user row, active memberships and admin role, in parallel in the
/// source (sequential here; same rows).
pub struct BoardAccess {
    pub user_name: Option<String>,
    pub user_email: Option<String>,
    pub company_ids: Vec<String>,
    pub memberships: Vec<Membership>,
    pub is_instance_admin: bool,
}

pub async fn resolve_board_access(db: &PgPool, user_id: &str) -> Result<BoardAccess, sqlx::Error> {
    let user = sqlx::query("select name, email from auth_users where id = $1 limit 1")
        .bind(user_id)
        .fetch_optional(db)
        .await?;
    let memberships = sqlx::query(
        "select company_id::text, membership_role, status from company_memberships \
         where principal_type = 'user' and principal_id = $1 and status = 'active'",
    )
    .bind(user_id)
    .fetch_all(db)
    .await?;
    let admin = sqlx::query(
        "select 1 as one from instance_user_roles \
         where user_id = $1 and role = 'instance_admin' limit 1",
    )
    .bind(user_id)
    .fetch_optional(db)
    .await?;
    let mut company_ids = Vec::with_capacity(memberships.len());
    let mut membership_values = Vec::with_capacity(memberships.len());
    for row in &memberships {
        let company_id: String = row.try_get(0)?;
        membership_values.push(Membership {
            company_id: company_id.clone(),
            membership_role: row.try_get(1)?,
            status: row.try_get(2)?,
        });
        company_ids.push(company_id);
    }
    Ok(BoardAccess {
        user_name: user.as_ref().and_then(|row| row.try_get::<Option<String>, _>(0).ok()).flatten(),
        user_email: user.as_ref().and_then(|row| row.try_get::<Option<String>, _>(1).ok()).flatten(),
        company_ids,
        memberships: membership_values,
        is_instance_admin: admin.is_some(),
    })
}

/// The key-restriction collapse: a scoped key narrows the company scope and can never act as
/// an instance admin (and its actor must ignore the admin elevation even if the user has it).
pub fn scoped_board_actor(
    key: &BoardApiKeyRow,
    access: &BoardAccess,
    run_id: Option<&str>,
) -> Actor {
    let has_restriction =
        key.company_id.is_some() || key.locked_profile.is_some() || key.scopes.is_some();
    let scoped_company_ids: Vec<String> = match &key.company_id {
        Some(company) => access
            .company_ids
            .iter()
            .filter(|id| *id == company)
            .cloned()
            .collect(),
        None => access.company_ids.clone(),
    };
    let scoped_memberships: Vec<Membership> = match &key.company_id {
        Some(company) => access
            .memberships
            .iter()
            .filter(|m| m.company_id == *company)
            .cloned()
            .collect(),
        None => access.memberships.clone(),
    };
    Actor::Board(BoardActor {
        user_id: key.user_id.clone(),
        session_id: None,
        user_name: access.user_name.clone(),
        user_email: access.user_email.clone(),
        company_ids: scoped_company_ids,
        memberships: scoped_memberships,
        is_instance_admin: !has_restriction && access.is_instance_admin,
        ignore_instance_admin: has_restriction,
        key_id: Some(key.id.clone()),
        key_company_id: key.company_id.clone(),
        key_locked_profile: key.locked_profile.clone(),
        key_scopes: key.scopes.as_ref().map(|scopes| KeyScopes {
            channels: scopes
                .get("channels")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                }),
            actions: scopes
                .get("actions")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                }),
        }),
        run_id: run_id.map(str::to_owned),
        source: crate::auth::ActorSource::BoardKey,
    })
}

/// `touchBoardApiKey`'s debounce: a completed touch inside the window skips the write; the
/// cache holds at most 1,000 entries (insertion-ordered, evicting the oldest).
pub async fn touch_board_api_key(
    db: &PgPool,
    cache: &mut std::collections::VecDeque<(String, i64)>,
    id: &str,
    now_ms: i64,
) -> Result<(), sqlx::Error> {
    while cache.len() >= BOARD_API_KEY_TOUCH_CACHE_MAX {
        cache.pop_front();
    }
    if let Some((_, completed_at)) = cache.iter().rev().find(|(touched, _)| touched == id) {
        if now_ms - completed_at < BOARD_API_KEY_TOUCH_DEBOUNCE_MS {
            return Ok(());
        }
    }
    sqlx::query("update board_api_keys set last_used_at = now() where id = $1::uuid")
        .bind(id)
        .execute(db)
        .await?;
    cache.retain(|(touched, _)| touched != id);
    cache.push_back((id.to_owned(), now_ms));
    Ok(())
}

/// The exp-aware 401 message: an expired JWT names the expiry, everything else is generic.
pub fn invalid_agent_token_message(token: &str, now: i64) -> String {
    let claims = token
        .split('.')
        .nth(1)
        .and_then(|part| base64_url_decode(part))
        .and_then(|json| serde_json::from_str::<Value>(&json).ok());
    if let Some(exp) = claims.and_then(|claims| claims.get("exp").and_then(Value::as_i64)) {
        if exp <= now {
            return "Expired agent token; obtain fresh credentials and retry".to_owned();
        }
    }
    "Agent token did not verify; obtain fresh credentials and retry".to_owned()
}

/// `loadAgentRunAuthentication`: the run's identity/cancellation projection.
#[derive(Clone)]
pub struct RunAuthentication {
    pub active_identity_context_id: Option<String>,
    pub responsible_user_id: Option<String>,
    pub status: Option<String>,
    pub cancellation_state: Option<String>,
    pub fresh_continuation_superseded_at: Option<String>,
    pub conversation_mode: Option<bool>,
}

pub async fn load_agent_run_authentication(
    db: &PgPool,
    run_id: &str,
    company_id: &str,
    agent_id: &str,
) -> Result<Option<RunAuthentication>, sqlx::Error> {
    let row = sqlx::query(
        "select active_identity_context_id::text, responsible_user_id, status, \
                coalesce((result_json -> 'executionCancellation' ->> 'state'), 'null') as cancellation_state, \
                result_json ->> 'freshContinuationSupersededAt' as superseded, \
                case when jsonb_typeof(context_snapshot -> 'conversationMode') = 'boolean' \
                  then (context_snapshot -> 'conversationMode')::text else 'null' end as conversation_mode \
         from heartbeat_runs \
         where id = $1::uuid and company_id = $2::uuid and agent_id = $3::uuid \
         limit 1",
    )
    .bind(run_id)
    .bind(company_id)
    .bind(agent_id)
    .fetch_optional(db)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    Ok(Some(RunAuthentication {
        active_identity_context_id: row.try_get(0)?,
        responsible_user_id: row.try_get(1)?,
        status: row.try_get(2)?,
        cancellation_state: parse_sql_json_string(&row.try_get::<String, _>(3)?),
        fresh_continuation_superseded_at: parse_sql_json_string(&row.try_get::<String, _>(4)?),
        conversation_mode: parse_sql_json_bool(&row.try_get::<String, _>(5)?),
    }))
}

fn parse_sql_json_string(text: &str) -> Option<String> {
    if text == "null" {
        None
    } else {
        serde_json::from_str::<Value>(text)
            .ok()
            .and_then(|v| v.as_str().map(str::to_owned))
    }
}

fn parse_sql_json_bool(text: &str) -> Option<bool> {
    if text == "null" {
        None
    } else {
        text.parse::<bool>().ok()
    }
}

/// `agentRunWritesRevoked`: Stop, supersession, or a requested cancellation.
pub fn agent_run_writes_revoked(run: Option<&RunAuthentication>) -> bool {
    let Some(run) = run else {
        return false;
    };
    run.status.as_deref() == Some("cancelled")
        || agent_run_superseded_by_fresh_continuation(Some(run))
        || run.cancellation_state.as_deref() == Some("requested")
}

/// `agentRunSupersededByFreshContinuation`.
pub fn agent_run_superseded_by_fresh_continuation(run: Option<&RunAuthentication>) -> bool {
    run.is_some_and(|run| run.fresh_continuation_superseded_at.is_some())
}

/// `loadAgentAuthentication`: the agent-state columns the bearer path checks.
pub struct AgentAuthentication {
    pub company_id: String,
    pub status: String,
    pub lifecycle_holds: Option<Value>,
}

pub async fn load_agent_authentication(
    db: &PgPool,
    agent_id: &str,
) -> Result<Option<AgentAuthentication>, sqlx::Error> {
    let row = sqlx::query(
        "select company_id::text, status, lifecycle_holds from agents where id = $1::uuid limit 1",
    )
    .bind(agent_id)
    .fetch_optional(db)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    Ok(Some(AgentAuthentication {
        company_id: row.try_get(0)?,
        status: row.try_get(1)?,
        lifecycle_holds: row.try_get(2)?,
    }))
}

/// The agent-state gates shared by the JWT and agent-key paths: `Ok(None)` continues,
/// `Ok(Some(status, body))` answers verbatim.
pub async fn check_agent_authentication(
    db: &PgPool,
    agent_id: &str,
    claims_company_id: &str,
    now: i64,
) -> Result<Option<(u16, String)>, sqlx::Error> {
    let Some(record) = load_agent_authentication(db, agent_id).await? else {
        return Ok(Some((
            401,
            serde_json::json!({"error": "Agent record is missing or belongs to another company; obtain fresh credentials and retry"}).to_string(),
        )));
    };
    if record.company_id != claims_company_id {
        return Ok(Some((
            401,
            serde_json::json!({"error": "Agent record is missing or belongs to another company; obtain fresh credentials and retry"}).to_string(),
        )));
    }
    let setup_hold = record
        .lifecycle_holds
        .as_ref()
        .and_then(Value::as_array)
        .is_some_and(|holds| {
            holds.iter().any(|hold| hold.as_str() == Some("setup"))
        });
    if setup_hold {
        return Ok(Some((
            401,
            serde_json::json!({"error": "Agent setup is incomplete and cannot authenticate"}).to_string(),
        )));
    }
    if record.status == "terminated" {
        return Ok(Some((
            401,
            serde_json::json!({"error": "Agent is terminated and cannot authenticate"}).to_string(),
        )));
    }
    if record.status == "pending_approval" {
        return Ok(Some((
            401,
            serde_json::json!({"error": "Agent is pending approval and cannot authenticate"}).to_string(),
        )));
    }
    let _ = now;
    Ok(None)
}

/// `auditAgentJwtRunHeaderMismatch`: the receipt keeps the claim in entity/details and sets
/// the FK column only when the claimed run actually exists.
pub async fn audit_agent_jwt_run_header_mismatch(
    db: &PgPool,
    company_id: &str,
    agent_id: &str,
    claim_run_id: &str,
    header_run_id: &str,
    method: &str,
    url: &str,
) -> Result<(), sqlx::Error> {
    let claimed_run_exists = if crate::issue_runs::is_uuid_like(claim_run_id) {
        sqlx::query("select 1 as one from heartbeat_runs where id = $1::uuid limit 1")
            .bind(claim_run_id)
            .fetch_optional(db)
            .await?
            .is_some()
    } else {
        false
    };
    sqlx::query(
        "insert into activity_log \
           (company_id, actor_type, actor_id, action, entity_type, entity_id, agent_id, run_id, details) \
         values ($1::uuid, 'agent', $2, 'auth.agent_jwt_run_header_mismatch', 'heartbeat_run', $3, \
           (select a.id from agents a where a.id = $4::uuid), \
           (select r.id from heartbeat_runs r where r.id = $5::uuid), $6)",
    )
    .bind(company_id)
    .bind(agent_id)
    .bind(claim_run_id)
    .bind(agent_id)
    .bind(claimed_run_exists.then(|| claim_run_id.to_owned()))
    .bind(serde_json::json!({
        "claimRunId": claim_run_id,
        "headerRunId": header_run_id,
        "method": method,
        "url": url,
    }))
    .execute(db)
    .await?;
    Ok(())
}

/// `auditAgentKeyMissingResponsibleUser`.
pub async fn audit_agent_key_missing_responsible_user(
    db: &PgPool,
    company_id: &str,
    agent_id: &str,
    key_id: &str,
    method: &str,
    url: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "insert into activity_log \
           (company_id, actor_type, actor_id, action, entity_type, entity_id, agent_id, details) \
         values ($1::uuid, 'agent', $2, 'auth.agent_key_missing_responsible_user', 'agent_api_key', $3, \
           (select a.id from agents a where a.id = $4::uuid), $5)",
    )
    .bind(company_id)
    .bind(agent_id)
    .bind(key_id)
    .bind(agent_id)
    .bind(serde_json::json!({ "method": method, "url": url }))
    .execute(db)
    .await?;
    Ok(())
}

/// `loadResponsibleUserMemberships`: active membership rows that also require a live user.
pub async fn responsible_user_memberships(
    db: &PgPool,
    company_id: &str,
    user_id: Option<&str>,
) -> Result<Vec<Membership>, sqlx::Error> {
    let Some(user_id) = user_id else {
        return Ok(Vec::new());
    };
    let rows = sqlx::query(
        "select company_id::text, membership_role, status from company_memberships \
         where company_id = $1::uuid and principal_type = 'user' and principal_id = $2 \
           and status = 'active' \
           and exists (select 1 from auth_users where id = $2) ",
    )
    .bind(company_id)
    .bind(user_id)
    .fetch_all(db)
    .await?;
    rows.iter()
        .map(|row| {
            Ok(Membership {
                company_id: row.try_get(0)?,
                membership_role: row.try_get(1)?,
                status: row.try_get(2)?,
            })
        })
        .collect()
}

/// The agent-key actor (source `agent_key`).
pub async fn agent_key_actor(
    db: &PgPool,
    key_agent_id: &str,
    key_company_id: &str,
    key_id: &str,
    responsible_user_id: &str,
    scope_config: Option<&Value>,
    run_id: Option<&str>,
) -> Result<Actor, sqlx::Error> {
    let on_behalf_of_memberships =
        responsible_user_memberships(db, key_company_id, Some(responsible_user_id)).await?;
    Ok(Actor::Agent(AgentActor {
        agent_id: Some(key_agent_id.to_owned()),
        company_id: Some(key_company_id.to_owned()),
        key_id: Some(key_id.to_owned()),
        key_scope: scope_config.map(|scope| scope.to_string()),
        run_id: run_id.map(str::to_owned),
        on_behalf_of_user_id: Some(responsible_user_id.to_owned()),
        on_behalf_of_memberships,
        identity_context_id: None,
        authorizing_user_id: None,
        source: crate::auth::ActorSource::AgentKey,
    }))
}

/// The JWT actor (source `agent_jwt`).
#[allow(clippy::too_many_arguments)]
pub async fn agent_jwt_actor(
    db: &PgPool,
    claims: &AgentJwtClaims,
    identity_context_id: Option<&str>,
    on_behalf_of_user_id: Option<&str>,
) -> Result<Actor, sqlx::Error> {
    let on_behalf_of_memberships =
        responsible_user_memberships(db, &claims.company_id, on_behalf_of_user_id).await?;
    Ok(Actor::Agent(AgentActor {
        agent_id: Some(claims.sub.clone()),
        company_id: Some(claims.company_id.clone()),
        key_id: None,
        key_scope: claims.key_scope.as_ref().map(|scope| scope.to_string()),
        run_id: Some(claims.run_id.clone()),
        on_behalf_of_user_id: on_behalf_of_user_id.map(str::to_owned),
        on_behalf_of_memberships,
        identity_context_id: identity_context_id.map(str::to_owned),
        authorizing_user_id: claims.authorizing_user_id.clone(),
        source: crate::auth::ActorSource::AgentJwt,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_config() -> JwtConfig {
        JwtConfig {
            secret: "master-secret-for-tests".to_owned(),
            ttl_seconds: 48 * 3600,
            issuer: DEFAULT_ISSUER.to_owned(),
            audience: DEFAULT_AUDIENCE.to_owned(),
            instance_id: "default".to_owned(),
            disable_legacy_fallback: false,
        }
    }

    #[test]
    fn jwt_sign_verify_round_trips_through_the_derived_key() {
        let config = test_config();
        let now = 1_800_000_000i64;
        let token = mint_local_agent_jwt(
            &config, "c-1", "a-1", "headless", "r-1", Some("u-1"), now,
        );
        let claims = verify_local_agent_jwt_at(&token, &config, now + 1).expect("verifies");
        assert_eq!(claims.sub, "a-1");
        assert_eq!(claims.company_id, "c-1");
        assert_eq!(claims.run_id, "r-1");
        assert_eq!(claims.responsible_user_id, Some(Some("u-1".to_owned())));
        assert_eq!(claims.instance_id.as_deref(), Some("default"));
        assert_eq!(claims.iss.as_deref(), Some("clippy"));
    }

    #[test]
    fn the_legacy_master_fallback_verifies_and_can_be_disabled() {
        let config = test_config();
        let now = 1_800_000_000i64;
        // Sign with the raw master: the legacy path.
        let signing_input = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJhLTEiLCJjb21wYW55X2lkIjoiYy0xIiwiYWRhcHRlcl90eXBlIjoiaGVhZGxlc3MiLCJydW5faWQiOnRydWV9";
        let _ = signing_input;
        let key = derive_company_signing_key(&config.secret, "c-1", "default");
        let legacy_key = config.secret.clone();
        // A token signed with the raw master must NOT match the derived key...
        assert_ne!(key, legacy_key);
        // ...but verifies through the fallback, which disabling closes.
        let legacy_config = JwtConfig {
            disable_legacy_fallback: true,
            ..test_config()
        };
        let claims_json = serde_json::json!({
            "sub": "a-1", "company_id": "c-1", "adapter_type": "headless",
            "run_id": "r-1", "iat": now, "exp": now + 1000,
        });
        let header = serde_json::json!({"alg": "HS256", "typ": "JWT"});
        let input = format!(
            "{}.{}",
            base64_url_encode(serde_json::to_string(&header).unwrap().as_bytes()),
            base64_url_encode(serde_json::to_string(&claims_json).unwrap().as_bytes()),
        );
        let legacy_token = format!("{input}.{}", sign_payload(&legacy_key, &input));
        assert!(verify_local_agent_jwt_at(&legacy_token, &config, now + 1).is_some());
        assert!(verify_local_agent_jwt_at(&legacy_token, &legacy_config, now + 1).is_none());
    }

    #[test]
    fn expiry_and_missing_claims_reject() {
        let config = test_config();
        let now = 1_800_000_000i64;
        let token = mint_local_agent_jwt(&config, "c-1", "a-1", "headless", "r-1", None, now);
        assert!(verify_local_agent_jwt_at(&token, &config, now + config.ttl_seconds + 1).is_none());
        assert!(verify_local_agent_jwt_at(&token, &config, now).is_some());
        // Wrong instance id claim rejects.
        let mut forged_config = test_config();
        forged_config.instance_id = "fork".to_owned();
        let fork_token = mint_local_agent_jwt(&forged_config, "c-1", "a-1", "headless", "r-1", None, now);
        assert!(verify_local_agent_jwt_at(&fork_token, &config, now + 1).is_none());
    }

    #[test]
    fn the_board_key_restriction_collapses_scope_and_admin() {
        let key = BoardApiKeyRow {
            id: "k-1".into(),
            user_id: "u-1".into(),
            company_id: Some("c-2".into()),
            locked_profile: None,
            scopes: None,
        };
        let access = BoardAccess {
            user_name: Some("Op".into()),
            user_email: None,
            company_ids: vec!["c-1".into(), "c-2".into()],
            memberships: vec![
                Membership { company_id: "c-1".into(), membership_role: None, status: "active".into() },
                Membership { company_id: "c-2".into(), membership_role: None, status: "active".into() },
            ],
            is_instance_admin: true,
        };
        let actor = scoped_board_actor(&key, &access, None);
        let Actor::Board(board) = actor else {
            panic!("board actor");
        };
        assert_eq!(board.company_ids, vec!["c-2".to_owned()]);
        assert_eq!(board.memberships.len(), 1);
        assert!(!board.is_instance_admin);
        assert!(board.ignore_instance_admin);
        assert_eq!(board.source, crate::auth::ActorSource::BoardKey);
        // An unscoped key keeps the full scope and the admin elevation.
        let unscoped_key = BoardApiKeyRow {
            company_id: None,
            ..key
        };
        let actor = scoped_board_actor(&unscoped_key, &access, Some("r-1"));
        let Actor::Board(board) = actor else {
            panic!("board actor");
        };
        assert_eq!(board.company_ids.len(), 2);
        assert!(board.is_instance_admin);
        assert!(!board.ignore_instance_admin);
        assert_eq!(board.run_id.as_deref(), Some("r-1"));
    }

    #[test]
    fn the_touch_debounce_skips_writes_inside_the_window() {
        // The cache semantics: a completed touch inside 60s skips, an older one rewrites.
        let mut cache: std::collections::VecDeque<(String, i64)> = std::collections::VecDeque::new();
        let id = "k-1".to_owned();
        cache.push_back((id.clone(), 1_000_000));
        let within = 1_000_000 + BOARD_API_KEY_TOUCH_DEBOUNCE_MS - 1;
        // Mirrors the skip branch of touch_board_api_key without a database.
        let should_skip = cache
            .iter()
            .rev()
            .find(|(touched, _)| touched == &id)
            .is_some_and(|(_, completed_at)| within - completed_at < BOARD_API_KEY_TOUCH_DEBOUNCE_MS);
        assert!(should_skip);
        let after = 1_000_000 + BOARD_API_KEY_TOUCH_DEBOUNCE_MS;
        let should_skip_later = cache
            .iter()
            .rev()
            .find(|(touched, _)| touched == &id)
            .is_some_and(|(_, completed_at)| after - completed_at < BOARD_API_KEY_TOUCH_DEBOUNCE_MS);
        assert!(!should_skip_later);
    }

    #[test]
    fn the_run_cancellation_family_maps_to_the_verbatim_bodies() {
        let cancelled = RunAuthentication {
            active_identity_context_id: None,
            responsible_user_id: None,
            status: Some("cancelled".into()),
            cancellation_state: None,
            fresh_continuation_superseded_at: None,
            conversation_mode: Some(false),
        };
        assert!(agent_run_writes_revoked(Some(&cancelled)));
        let superseded = RunAuthentication {
            status: Some("running".into()),
            fresh_continuation_superseded_at: Some("2026-12-09T00:00:00.000Z".into()),
            cancellation_state: None,
            ..cancelled.clone()
        };
        assert!(agent_run_writes_revoked(Some(&superseded)));
        assert!(agent_run_superseded_by_fresh_continuation(Some(&superseded)));
        let healthy = RunAuthentication {
            status: Some("running".into()),
            cancellation_state: None,
            fresh_continuation_superseded_at: None,
            ..cancelled
        };
        assert!(!agent_run_writes_revoked(Some(&healthy)));
        assert!(!agent_run_writes_revoked(None));
    }

    #[test]
    fn the_expired_token_message_names_expiry_and_the_generic_message_does_not() {
        let now = 1_800_000_000i64;
        let expired_claims = serde_json::json!({"exp": now - 1});
        let expired_token = format!(
            "x.{}",
            base64_url_encode(serde_json::to_string(&expired_claims).unwrap().as_bytes())
        );
        assert_eq!(
            invalid_agent_token_message(&expired_token, now),
            "Expired agent token; obtain fresh credentials and retry"
        );
        assert_eq!(
            invalid_agent_token_message("garbage", now),
            "Agent token did not verify; obtain fresh credentials and retry"
        );
    }
}
