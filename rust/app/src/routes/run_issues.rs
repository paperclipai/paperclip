//! `GET /api/heartbeat-runs/:runId/issues`: the tasks a run touched, for the local implicit
//! board only. Missing and cross-tenant runs answer the same `200 []` — the deliberate
//! anti-oracle — and every other actor or read condition keeps the original authoritative.

use std::time::Instant;

use axum::extract::{Request, State};
use axum::http::{Method, StatusCode};
use axum::response::Response;

use crate::original::{self, Original};
use crate::routes::{enabled, express, local_board};

/// The envelope: a local board read with no query (the original reads none) and a run id the
/// database can take (a non-UUID keeps the original's parameter binding error).
pub async fn run_issues(State(original): State<Original>, req: Request) -> Response {
    let started = Instant::now();
    let is_read = matches!(*req.method(), Method::GET | Method::HEAD);
    let Some(run_id) = req
        .uri()
        .path()
        .strip_prefix("/api/heartbeat-runs/")
        .and_then(|rest| rest.strip_suffix("/issues"))
        .map(str::to_owned)
    else {
        return original::proxy(State(original), req).await;
    };
    let backend = match local_board(&req) {
        Some(backend) if is_read && enabled("RUN_ISSUES") && req.uri().query().is_none() => backend,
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
    match clippy_core::run_issues::heartbeat_run_issues(&backend.db, &ctx, &run_id).await {
        Ok(clippy_core::run_issues::RunIssues::Readable(body)) => express::json(
            req.method(),
            req.headers(),
            StatusCode::OK,
            clippy_core::js_json::stringify(&body),
            started,
        ),
        // Missing, cross-tenant, unreadable: all the same `200 []`, exactly as the source.
        Ok(clippy_core::run_issues::RunIssues::Empty) => express::json(
            req.method(),
            req.headers(),
            StatusCode::OK,
            "[]".to_owned(),
            started,
        ),
        Ok(clippy_core::run_issues::RunIssues::Proxy) => {
            original::proxy(State(original), req).await
        }
        Err(e) => {
            eprintln!(
                "clippy: GET /api/heartbeat-runs/:runId/issues in Rust failed, answering from the original: {e}"
            );
            original::proxy(State(original), req).await
        }
    }
}
