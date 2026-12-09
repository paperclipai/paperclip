//! `GET /api/companies/:companyId/live-runs`: the dashboard's run cards. The Rust envelope
//! answers the exact `[]` when no queued or running run exists and no padding or dashboard
//! selection could add rows; every non-empty answer needs the run engine's in-process
//! enrichment (runtime status decoration, output silences) and stays with the original.

use std::time::Instant;

use axum::extract::{Request, State};
use axum::http::{Method, StatusCode};
use axum::response::Response;

use crate::original::{self, Original};
use crate::routes::{enabled, express, local_board};

/// The query keys the original reads; any other key sends the request to the original.
const KNOWN_QUERY_KEYS: [&str; 3] = ["minCount", "limit", "distinctTasks"];

fn query_param(req: &Request, key: &str) -> Option<String> {
    let key = key;
    req.uri().query().and_then(|query| {
        query
            .split('&')
            .filter_map(|part| part.split_once('='))
            .find(|(name, _)| (*name) == key)
            .map(|(_, value)| percent_decode(value.replace('+', " ").as_bytes()))
    })
}

fn percent_decode(bytes: &[u8]) -> String {
    let hex = |b: u8| match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    };
    let mut out = String::new();
    let mut index = 0usize;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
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

/// The envelope: a local board read, only the query keys the original reads, and an
/// answer that does not depend on the run engine's in-process state.
pub async fn live_runs(State(original): State<Original>, req: Request) -> Response {
    let started = Instant::now();
    let is_read = matches!(*req.method(), Method::GET | Method::HEAD);
    let Some(company_id) = req
        .uri()
        .path()
        .strip_prefix("/api/companies/")
        .and_then(|rest| rest.strip_suffix("/live-runs"))
        .map(str::to_owned)
    else {
        return original::proxy(State(original), req).await;
    };
    let backend = match local_board(&req) {
        Some(backend) if is_read && enabled("COMPANY_LIVE_RUNS") => backend,
        _ => return original::proxy(State(original), req).await,
    };
    if let Some(query) = req.uri().query() {
        for part in query.split('&') {
            let name = part.split('=').next().unwrap_or(part);
            if !KNOWN_QUERY_KEYS.contains(&name) {
                return original::proxy(State(original), req).await;
            }
        }
    }
    if uuid::Uuid::parse_str(&company_id).is_err() {
        return original::proxy(State(original), req).await;
    }
    let distinct_tasks = query_param(&req, "distinctTasks").as_deref() == Some("true");
    let min_count_text = query_param(&req, "minCount");
    let limit_text = query_param(&req, "limit");
    let actor = clippy_core::auth::actor::implicit_board();
    let ctx = clippy_core::auth::authz::RequestCtx {
        method: req.method().as_str(),
        original_url: req.uri().path(),
        actor: &actor,
        params_id: None,
        hidden: clippy_core::auth::authz::HiddenSettings::default(),
        responsible_user_shadow_mode: false,
    };
    // assertCompanyAccess always passes for the local board; the telemetry gate answers the
    // verbatim 403 when the company-scope decision denies.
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
                "clippy: GET /api/companies/:companyId/live-runs telemetry decision failed, answering from the original: {e}"
            );
            return original::proxy(State(original), req).await;
        }
    }
    match clippy_core::heartbeat_runs::company_live_runs_envelope(
        &backend.db,
        min_count_text.as_deref(),
        limit_text.as_deref(),
        distinct_tasks,
        &company_id,
    )
    .await
    {
        Ok(Some(true)) => express::json(
            req.method(),
            req.headers(),
            StatusCode::OK,
            "[]".to_owned(),
            started,
        ),
        _ => original::proxy(State(original), req).await,
    }
}
