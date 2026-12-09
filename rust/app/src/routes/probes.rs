//! `GET/HEAD /api/liveness` and `GET/HEAD /api/ready`: the routine probes. They report process
//! readiness without auth, SQL or provider I/O, so they answer every caller, not only the
//! local board.

use std::path::PathBuf;
use std::time::Instant;

use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::response::Response;
use serde_json::{Value, json};

use crate::original::{self, Original};
use crate::routes::{enabled, express};

/// `getStartupRecoveryState().phase` for this process: ready from startup on. The original
/// answers 503 (with `Retry-After: 1` on the readiness probe) only while still starting.
const PHASE: &str = "ready";

fn cwd() -> PathBuf {
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

fn status() -> StatusCode {
    if PHASE == "ready" {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    }
}

fn answer(req: &Request, body: Value, retry_after: bool) -> Response {
    let started = Instant::now();
    let mut extra: Vec<(&'static str, &str)> = vec![("cache-control", "no-store")];
    if retry_after {
        extra.push(("retry-after", "1"));
    }
    let text = clippy_core::js_json::stringify(&body);
    express::json_with(req.method(), req.headers(), status(), text, started, &extra)
}

/// `GET/HEAD /api/liveness`: `{ status, commit }` with `Cache-Control: no-store`.
pub async fn liveness(State(original): State<Original>, req: Request) -> Response {
    if !enabled("LIVENESS") {
        return original::proxy(State(original), req).await;
    }
    let commit = clippy_core::health::commit_value(&cwd());
    answer(&req, json!({ "status": "ok", "commit": commit }), false)
}

/// `GET/HEAD /api/ready`: `{ status: <phase> }`, `Retry-After: 1` while starting.
pub async fn ready(State(original): State<Original>, req: Request) -> Response {
    if !enabled("READY") {
        return original::proxy(State(original), req).await;
    }
    answer(&req, json!({ "status": PHASE }), PHASE != "ready")
}
