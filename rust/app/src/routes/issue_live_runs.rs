//! `GET /api/issues/:issueId/live-runs`: the queued/running runs a task's chat shows. The
//! Rust envelope answers the exact `[]` when the task has no queued or running run (and the
//! exact access-gate 404s); anything with a live run goes to the original, whose enrichment
//! reads its own in-process run state.

use std::time::Instant;

use axum::extract::{Request, State};
use axum::http::{Method, StatusCode};
use axum::response::Response;

use crate::original::{self, Original};
use crate::routes::{enabled, express, local_board};

/// The envelope: a local board read with no query (the original reads none) and an issue id
/// the access gate can resolve (identifiers and strict UUIDs; anything else keeps the
/// original authoritative for its parameter binding).
pub async fn live_runs(State(original): State<Original>, req: Request) -> Response {
    let started = Instant::now();
    let is_read = matches!(*req.method(), Method::GET | Method::HEAD);
    let Some(issue_id) = req
        .uri()
        .path()
        .strip_prefix("/api/issues/")
        .and_then(|rest| rest.strip_suffix("/live-runs"))
        .map(str::to_owned)
    else {
        return original::proxy(State(original), req).await;
    };
    let backend = match local_board(&req) {
        Some(backend) if is_read && enabled("ISSUE_LIVE_RUNS") && req.uri().query().is_none() => {
            backend
        }
        _ => return original::proxy(State(original), req).await,
    };
    let actor = clippy_core::auth::actor::implicit_board();
    let ctx = clippy_core::auth::authz::RequestCtx {
        method: req.method().as_str(),
        original_url: req.uri().path(),
        actor: &actor,
        params_id: None,
        hidden: clippy_core::auth::authz::HiddenSettings::default(),
        responsible_user_shadow_mode: false,
    };
    match clippy_core::issue_runs::issue_live_runs(&backend.db, &ctx, &issue_id).await {
        Ok(clippy_core::issue_runs::IssueLiveRuns::Empty) => express::json(
            req.method(),
            req.headers(),
            StatusCode::OK,
            "[]".to_owned(),
            started,
        ),
        Ok(clippy_core::issue_runs::IssueLiveRuns::NotFound) => express::json(
            req.method(),
            req.headers(),
            StatusCode::NOT_FOUND,
            r#"{"error":"Issue not found"}"#.to_owned(),
            started,
        ),
        Ok(clippy_core::issue_runs::IssueLiveRuns::Proxy) => {
            original::proxy(State(original), req).await
        }
        Err(e) => {
            eprintln!(
                "clippy: GET /api/issues/:issueId/live-runs in Rust failed, answering from the original: {e}"
            );
            original::proxy(State(original), req).await
        }
    }
}
