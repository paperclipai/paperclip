//! `GET /api/companies/:companyId/heartbeat-runs`: the company's run list, with per-row read
//! decisions redacting unreadable rows instead of dropping them.

use std::time::Instant;

use axum::extract::{Request, State};
use axum::http::{Method, StatusCode};
use axum::response::Response;

use crate::original::{self, Original};
use crate::routes::{enabled, express, local_board};

/// The query keys the original route reads; any other key sends the request to the original.
const KNOWN_QUERY_KEYS: [&str; 4] = ["agentId", "limit", "summary", "latestFailuresOnly"];

fn query_param(req: &Request, key: &str) -> Option<String> {
    req.uri().query().and_then(|query| {
        form_urlencoded_next(query)
            .into_iter()
            .find(|(name, _)| name == key)
            .map(|(_, value)| value)
            .filter(|value| !value.is_empty())
    })
}

/// A minimal query-string splitter: `a=1&b=2`, with `+` as space and percent escapes.
fn form_urlencoded_next(query: &str) -> Vec<(String, String)> {
    let mut pairs = Vec::new();
    for part in query.split('&') {
        let Some((name, value)) = part.split_once('=') else {
            if !part.is_empty() {
                pairs.push((part.to_owned(), String::new()));
            }
            continue;
        };
        pairs.push((decode_component(name), decode_component(value)));
    }
    pairs
}

fn decode_component(text: &str) -> String {
    let replaced = text.replace('+', " ");
    let mut out = String::with_capacity(replaced.len());
    let bytes = replaced.as_bytes();
    let mut index = 0usize;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let hex = |b: u8| match b {
                b'0'..=b'9' => Some(b - b'0'),
                b'a'..=b'f' => Some(b - b'a' + 10),
                b'A'..=b'F' => Some(b - b'A' + 10),
                _ => None,
            };
            if let (Some(high), Some(low)) = (hex(bytes[index + 1]), hex(bytes[index + 2])) {
                out.push((high * 16 + low) as char);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index] as char);
        index += 1;
    }
    out
}

/// The envelope: a local board read, the company id (and `agentId` when present) a UUID the
/// database can take, and only the query keys the original reads. Access checks that the
/// local board always passes (`assertCompanyAccess`, `company_scope:read` telemetry allow).
pub async fn heartbeat_runs(State(original): State<Original>, req: Request) -> Response {
    let started = Instant::now();
    let is_read = matches!(*req.method(), Method::GET | Method::HEAD);
    let Some(company_id) = req
        .uri()
        .path()
        .strip_prefix("/api/companies/")
        .and_then(|rest| rest.strip_suffix("/heartbeat-runs"))
        .map(str::to_owned)
    else {
        return original::proxy(State(original), req).await;
    };
    let backend = match local_board(&req) {
        Some(backend) if is_read && enabled("HEARTBEAT_RUNS") => backend,
        _ => return original::proxy(State(original), req).await,
    };
    // Any query key the original does not read here keeps the original authoritative.
    if let Some(query) = req.uri().query() {
        for (name, _) in form_urlencoded_next(query) {
            if !KNOWN_QUERY_KEYS.contains(&name.as_str()) {
                return original::proxy(State(original), req).await;
            }
        }
    }
    let agent_id = query_param(&req, "agentId");
    if uuid::Uuid::parse_str(&company_id).is_err()
        || agent_id.as_deref().is_some_and(|id| uuid::Uuid::parse_str(id).is_err())
    {
        return original::proxy(State(original), req).await;
    }
    let summary = matches!(query_param(&req, "summary").as_deref(), Some("true") | Some("1"));
    let latest_failures_only = query_param(&req, "latestFailuresOnly").as_deref() == Some("true");
    let actor = clippy_core::auth::actor::implicit_board();
    let ctx = clippy_core::auth::authz::RequestCtx {
        method: req.method().as_str(),
        original_url: req.uri().path(),
        actor: &actor,
        params_id: None,
        hidden: clippy_core::auth::authz::HiddenSettings::default(),
        responsible_user_shadow_mode: false,
    };
    if let Err(e) = clippy_core::auth::authz::assert_company_access(&ctx, &company_id) {
        eprintln!("clippy: GET /api/companies/:companyId/heartbeat-runs access check failed: {e:?}");
        return original::proxy(State(original), req).await;
    }
    match clippy_core::auth::authz::decide_run_telemetry_read(&backend.db, &ctx, &company_id).await
    {
        Ok(decision) if decision.allowed => {}
        Ok(_) => {
            let denial = clippy_core::auth::authz::run_telemetry_denial();
            return express::json(
                req.method(),
                req.headers(),
                StatusCode::from_u16(denial.status).unwrap_or(StatusCode::FORBIDDEN),
                clippy_core::js_json::stringify(&denial.body),
                started,
            );
        }
        Err(e) => {
            eprintln!(
                "clippy: GET /api/companies/:companyId/heartbeat-runs telemetry decision failed, answering from the original: {e}"
            );
            return original::proxy(State(original), req).await;
        }
    }
    match clippy_core::heartbeat_runs::company_heartbeat_runs(
        &backend.db,
        &ctx,
        &company_id,
        agent_id.as_deref(),
        query_param(&req, "limit").as_deref(),
        summary,
        latest_failures_only,
        // The viewer identity feeds the credential-connection-name disclosure; the implicit
        // board carries the local operator's id.
        Some(actor_source_user_id(&actor)),
    )
    .await
    {
        Ok(body) => express::json(
            req.method(),
            req.headers(),
            StatusCode::OK,
            clippy_core::js_json::stringify(&body),
            started,
        ),
        Err(e) => {
            eprintln!(
                "clippy: GET /api/companies/:companyId/heartbeat-runs in Rust failed, answering from the original: {e}"
            );
            original::proxy(State(original), req).await
        }
    }
}

fn actor_source_user_id(actor: &clippy_core::auth::Actor) -> &str {
    match actor {
        clippy_core::auth::Actor::Board(board) => &board.user_id,
        _ => "",
    }
}
