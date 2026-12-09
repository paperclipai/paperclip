//! `GET /api/heartbeat-runs/:runId` detail, `/events` and `/log`: the run id gate (a
//! whitespace-padded or non-UUID-shaped id is the source's 400) and the access-gate 404 are
//! ported; an existing run proxies, because the detail enrichment and the log store read the
//! run engine's own state, and the events answer needs the task-panel registry for its
//! `plugin-panels` view.

use std::time::Instant;

use axum::extract::{Request, State};
use axum::http::{Method, StatusCode};
use axum::response::Response;

use crate::original::{self, Original};
use crate::routes::{enabled, express, local_board};

fn run_id_of(req: &Request, suffix: &str) -> Option<String> {
    req.uri()
        .path()
        .strip_prefix("/api/heartbeat-runs/")
        .and_then(|rest| rest.strip_suffix(suffix))
        .map(str::to_owned)
}

/// `readHeartbeatRunId`: the id gate the source runs first on every run route.
fn validate_run_id(run_id: &str) -> bool {
    run_id == run_id.trim() && clippy_core::issue_runs::is_uuid_like(run_id)
}

async fn run_row_exists(
    db: &sqlx::PgPool,
    run_id: &str,
    columns: &str,
) -> Result<bool, sqlx::Error> {
    let sql_text = format!(
        "select 1 as one from heartbeat_runs where id = $1::uuid{} limit 1",
        columns
    );
    Ok(sqlx::query(&sql_text)
        .bind(run_id.trim())
        .fetch_optional(db)
        .await?
        .is_some())
}

fn not_found(req_method: &axum::http::Method, req_headers: &axum::http::HeaderMap, started: Instant) -> Response {
    express::json(
        req_method,
        req_headers,
        StatusCode::NOT_FOUND,
        r#"{"error":"Heartbeat run not found"}"#.to_owned(),
        started,
    )
}

fn bad_request(req_method: &axum::http::Method, req_headers: &axum::http::HeaderMap, started: Instant) -> Response {
    express::json(
        req_method,
        req_headers,
        StatusCode::BAD_REQUEST,
        r#"{"error":"Invalid heartbeat run ID"}"#.to_owned(),
        started,
    )
}

/// `GET /api/heartbeat-runs/:runId`: the run detail.
pub async fn run_detail(State(original): State<Original>, req: Request) -> Response {
    let started = Instant::now();
    let is_read = matches!(*req.method(), Method::GET | Method::HEAD);
    let Some(run_id) = run_id_of(&req, "") else {
        return original::proxy(State(original), req).await;
    };
    let backend = match local_board(&req) {
        Some(backend) if is_read && enabled("HEARTBEAT_RUN_DETAIL") && req.uri().query().is_none() => backend,
        _ => return original::proxy(State(original), req).await,
    };
    if !validate_run_id(&run_id) {
        return bad_request(req.method(), req.headers(), started);
    }
    // `heartbeat.getRun`: the safe-column select; a row means the original answers, since the
    // detail body decorates from the run engine's own state.
    match run_row_exists(&backend.db, &run_id, "").await {
        Ok(false) => not_found(req.method(), req.headers(), started),
        _ => original::proxy(State(original), req).await,
    }
}

/// `GET /api/heartbeat-runs/:runId/events`: the event stream (default and conversation
/// views); `view=plugin-panels` and existing-run answers stay with the original.
/// `GET /api/heartbeat-runs/:runId/events`: the event stream (default and conversation
/// views); `view=plugin-panels` and existing-run answers stay with the original.
pub async fn events_view(State(original): State<Original>, req: Request) -> Response {

    let started = Instant::now();
    let is_read = matches!(*req.method(), Method::GET | Method::HEAD);
    let Some(run_id) = run_id_of(&req, "/events") else {
        return original::proxy(State(original), req).await;
    };
    let backend = match local_board(&req) {
        Some(backend) if is_read && enabled("HEARTBEAT_RUN_EVENTS") => backend,
        _ => return original::proxy(State(original), req).await,
    };
    if !validate_run_id(&run_id) {
        return bad_request(req.method(), req.headers(), started);
    }
    let mut known_query = true;
    if let Some(query) = req.uri().query() {
        for part in query.split('&') {
            let name = part.split('=').next().unwrap_or(part);
            if !matches!(name, "view" | "afterSeq" | "limit") {
                known_query = false;
            }
        }
    }
    if !known_query {
        return original::proxy(State(original), req).await;
    }
    fn query_param_of(req: &Request, key: &str) -> Option<String> {
        req.uri().query().and_then(|query| {
            query
                .split('&')
                .filter_map(|part| part.split_once('='))
                .find(|(name, _)| (*name) == key)
                .map(|(_, value)| value.replace('+', " "))
        })
    }
    let view = query_param_of(&req, "view");
    if view.as_deref() == Some("plugin-panels") {
        return original::proxy(State(original), req).await;
    }
    let actor = clippy_core::auth::actor::implicit_board();
    let ctx = clippy_core::auth::authz::RequestCtx {
        method: req.method().as_str(),
        original_url: req.uri().path(),
        actor: &actor,
        params_id: None,
        hidden: clippy_core::auth::authz::HiddenSettings::default(),
        responsible_user_shadow_mode: false,
    };
    let outcome = clippy_core::run_events::run_events(
        &backend.db,
        &ctx,
        &run_id,
        view.as_deref(),
        query_param_of(&req, "afterSeq").as_deref(),
        query_param_of(&req, "limit").as_deref(),
        Some(actor_user_id(&actor).as_str()),
    )
    .await;
    let method = req.method().clone();
    let headers = req.headers().clone();
    match outcome {
        Ok(clippy_core::run_events::RunEvents::BadRequest) => {
            drop(req);
            bad_request(&method, &headers, started)
        }
        Ok(clippy_core::run_events::RunEvents::NotFound) => {
            drop(req);
            not_found(&method, &headers, started)
        }
        Ok(clippy_core::run_events::RunEvents::Body(body)) => {
            drop(req);
            express::json(
                &method,
                &headers,
                StatusCode::OK,
                clippy_core::js_json::stringify(&body),
                started,
            )
        }
        _ => original::proxy(State(original), req).await,
    }
}


/// `GET /api/heartbeat-runs/:runId/log`: the id gate and 404 are ported; the log read itself
/// streams through the run-log store and stays with the original.
pub async fn run_log(State(original): State<Original>, req: Request) -> Response {
    let started = Instant::now();
    let is_read = matches!(*req.method(), Method::GET | Method::HEAD);
    let Some(run_id) = run_id_of(&req, "/log") else {
        return original::proxy(State(original), req).await;
    };
    let backend = match local_board(&req) {
        Some(backend) if is_read && enabled("HEARTBEAT_RUN_LOG") => backend,
        _ => return original::proxy(State(original), req).await,
    };
    if !validate_run_id(&run_id) {
        return bad_request(req.method(), req.headers(), started);
    }
    match run_row_exists(&backend.db, &run_id, "").await {
        Ok(false) => not_found(req.method(), req.headers(), started),
        _ => original::proxy(State(original), req).await,
    }
}

fn actor_user_id(actor: &clippy_core::auth::Actor) -> String {
    match actor {
        clippy_core::auth::Actor::Board(board) => board.user_id.clone(),
        _ => String::new(),
    }
}
