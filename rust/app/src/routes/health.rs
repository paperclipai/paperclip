//! `GET /api/health`: the instance's liveness and readiness report.

use std::time::Instant;

use axum::extract::{Request, State};
use axum::http::{Method, StatusCode};
use axum::response::Response;

use crate::original::{self, Original};
use crate::routes::{enabled, express, local_board};

/// The local board's health report. Any query, credentials or a non-local peer go to the
/// original, as does a non-`local_trusted` deployment, where the answer depends on the actor.
pub async fn get(State(original): State<Original>, req: Request) -> Response {
    let started = Instant::now();
    let is_read = matches!(*req.method(), Method::GET | Method::HEAD);
    let backend = match local_board(&req) {
        Some(backend) if is_read && enabled("HEALTH") && req.uri().query().is_none() => backend,
        _ => return original::proxy(State(original), req).await,
    };
    let context = clippy_core::health::Context {
        home: backend.home.clone(),
        config_file: backend.config_file.clone(),
        deployment_mode: backend.deployment_mode.clone(),
        deployment_exposure: backend.deployment_exposure.clone(),
        auth_ready: backend.auth_ready,
        version: backend.version.clone(),
        server_version: backend.server_version.clone(),
        process_started_at: backend.process_started_at.clone(),
    };
    let report = clippy_core::health::report(
        &context,
        chrono::Utc::now(),
        &std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from(".")),
    );
    let body = clippy_core::js_json::stringify(&report);
    express::json(req.method(), req.headers(), StatusCode::OK, body, started)
}
