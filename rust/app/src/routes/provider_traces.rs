//! The provider-trace reads: the run trace + download and the company trace-metadata list.
//! All three gate on `assertInstanceAdmin` first, then the run/company access; the recorded
//! envelope is the 404/`[]` answers, which carry no object-store reads. Existing traces stay
//! with the original (the trace bodies live in the object store), documented per route.

use std::time::Instant;

use axum::extract::{Request, State};
use axum::http::{Method, StatusCode};
use axum::response::Response;

use crate::original::{self, Original};
use crate::routes::{enabled, express, local_board};

fn validate_run_id(run_id: &str) -> bool {
    run_id == run_id.trim() && clippy_core::issue_runs::is_uuid_like(run_id)
}

fn not_found_run(started: Instant, method: &Method, headers: &axum::http::HeaderMap) -> Response {
    express::json(
        method,
        headers,
        StatusCode::NOT_FOUND,
        r#"{"error":"Heartbeat run not found"}"#.to_owned(),
        started,
    )
}

fn bad_request_id(started: Instant, method: &Method, headers: &axum::http::HeaderMap) -> Response {
    express::json(
        method,
        headers,
        StatusCode::BAD_REQUEST,
        r#"{"error":"Invalid heartbeat run ID"}"#.to_owned(),
        started,
    )
}

/// `logActivity` for the three provider-trace receipt kinds: the narrow insert shape (id,
/// timestamps and the live publication are the server's own; the receipt details carry no
/// secrets, so the details-redaction pass is identity here).
async fn log_provider_trace_activity(
    db: &sqlx::PgPool,
    company_id: &str,
    actor_id: &str,
    action: &str,
    entity_id: &str,
    details: &serde_json::Value,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "insert into activity_log \
           (company_id, actor_type, actor_id, action, entity_type, entity_id, details) \
         values ($1::uuid, 'user', $2, $3, $4, $5, $6)",
    )
    .bind(company_id)
    .bind(actor_id)
    .bind(action)
    .bind("heartbeat_run")
    .bind(entity_id)
    .bind(details)
    .execute(db)
    .await?;
    Ok(())
}

fn actor_id(_req: &Request) -> String {
    // The implicit local board answers as `local-admin` in the source's fallback.
    "local-board".to_owned()
}

/// `GET /heartbeat-runs/:runId/provider-trace`.
pub async fn provider_trace(State(original): State<Original>, req: Request) -> Response {
    let started = Instant::now();
    let is_read = matches!(*req.method(), Method::GET | Method::HEAD);
    let Some(run_id) = req
        .uri()
        .path()
        .strip_prefix("/api/heartbeat-runs/")
        .and_then(|rest| rest.strip_suffix("/provider-trace"))
        .map(str::to_owned)
    else {
        return original::proxy(State(original), req).await;
    };
    let backend = match local_board(&req) {
        Some(backend) if is_read && enabled("PROVIDER_TRACE") && req.uri().query().is_none() => backend,
        _ => return original::proxy(State(original), req).await,
    };
    if !validate_run_id(&run_id) {
        return bad_request_id(started, req.method(), req.headers());
    }
    // assertInstanceAdmin: the implicit local board passes; the run must exist.
    match run_exists(&backend.db, &run_id).await {
        Ok(false) => not_found_run(started, req.method(), req.headers()),
        // An existing run's inspection reads the object store and writes a
        // `provider_trace.redacted_viewed` receipt: original territory.
        _ => original::proxy(State(original), req).await,
    }
}

/// `GET /heartbeat-runs/:runId/provider-trace/download`: the same gates; the ndjson
/// attachment itself streams from the object store, so only the 404 envelope is ported.
pub async fn provider_trace_download(State(original): State<Original>, req: Request) -> Response {
    let started = Instant::now();
    let is_read = matches!(*req.method(), Method::GET | Method::HEAD);
    let Some(run_id) = req
        .uri()
        .path()
        .strip_prefix("/api/heartbeat-runs/")
        .and_then(|rest| rest.strip_suffix("/provider-trace/download"))
        .map(str::to_owned)
    else {
        return original::proxy(State(original), req).await;
    };
    let backend = match local_board(&req) {
        Some(backend) if is_read && enabled("PROVIDER_TRACE_DOWNLOAD") && req.uri().query().is_none() => backend,
        _ => return original::proxy(State(original), req).await,
    };
    if !validate_run_id(&run_id) {
        return bad_request_id(started, req.method(), req.headers());
    }
    match run_exists(&backend.db, &run_id).await {
        Ok(false) => not_found_run(started, req.method(), req.headers()),
        _ => original::proxy(State(original), req).await,
    }
}

/// `GET /companies/:companyId/provider-traces`: the metadata list. With no `runIds` the list
/// is empty; the `provider_trace.metadata_listed` receipt is written narrowly. A non-empty
/// `runIds` list reads real traces: original territory.
pub async fn company_provider_traces(
    State(original): State<Original>,
    req: Request,
) -> Response {
    let started = Instant::now();
    let is_read = matches!(*req.method(), Method::GET | Method::HEAD);
    let Some(company_id) = req
        .uri()
        .path()
        .strip_prefix("/api/companies/")
        .and_then(|rest| rest.strip_suffix("/provider-traces"))
        .map(str::to_owned)
    else {
        return original::proxy(State(original), req).await;
    };
    let backend = match local_board(&req) {
        Some(backend) if is_read && enabled("PROVIDER_TRACES") => backend,
        _ => return original::proxy(State(original), req).await,
    };
    if uuid::Uuid::parse_str(&company_id).is_err() {
        return original::proxy(State(original), req).await;
    }
    let run_ids: Vec<String> = req
        .uri()
        .query()
        .and_then(|query| {
            query
                .split('&')
                .filter_map(|part| part.split_once('='))
                .find(|(name, _)| (*name) == "runIds")
                .map(|(_, value)| value.to_owned())
        })
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .take(100)
        .map(str::to_owned)
        .collect();
    if !run_ids.is_empty() {
        return original::proxy(State(original), req).await;
    }
    // The receipt write for the empty list, exactly as the source logs it.
    if let Err(e) = log_provider_trace_activity(
        &backend.db,
        &company_id,
        &actor_id(&req),
        "provider_trace.metadata_listed",
        &company_id,
        &serde_json::json!({ "requestedRunCount": 0, "traceCount": 0, "payloadLogged": false }),
    )
    .await
    {
        eprintln!(
            "clippy: GET /api/companies/:companyId/provider-traces activity write failed, answering from the original: {e}"
        );
        return original::proxy(State(original), req).await;
    }
    express::json_with(
        req.method(),
        req.headers(),
        StatusCode::OK,
        "[]".to_owned(),
        started,
        &[("cache-control", "no-cache, no-store")],
    )
}

async fn run_exists(db: &sqlx::PgPool, run_id: &str) -> Result<bool, sqlx::Error> {
    Ok(sqlx::query("select 1 as one from heartbeat_runs where id = $1::uuid limit 1")
        .bind(run_id.trim())
        .fetch_optional(db)
        .await?
        .is_some())
}
