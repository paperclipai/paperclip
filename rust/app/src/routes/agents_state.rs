//! `GET /api/agents/:id/runtime-state`: the run state, session and accounting totals the board
//! shows for one agent.

use std::time::Instant;

use axum::extract::{Request, State};
use axum::http::{Method, StatusCode};
use axum::response::Response;

use crate::original::{self, Original};
use crate::routes::{enabled, express, local_board};

/// The envelope: a local board read with no query, the id a UUID the database can take (a
/// non-UUID keeps the original's parameter binding behavior), and access checks that the local
/// board always passes (`assertBoard`, full company access, instance-admin manage rights).
pub async fn runtime_state(State(original): State<Original>, req: Request) -> Response {
    let started = Instant::now();
    let is_read = matches!(*req.method(), Method::GET | Method::HEAD);
    let Some(id) = req
        .uri()
        .path()
        .strip_prefix("/api/agents/")
        .and_then(|rest| rest.strip_suffix("/runtime-state"))
        .map(str::to_owned)
    else {
        return original::proxy(State(original), req).await;
    };
    let backend = match local_board(&req) {
        Some(backend)
            if is_read && enabled("AGENTS_RUNTIME_STATE") && req.uri().query().is_none() =>
        {
            backend
        }
        _ => return original::proxy(State(original), req).await,
    };
    if uuid::Uuid::parse_str(&id).is_err() {
        return original::proxy(State(original), req).await;
    }
    match clippy_core::agents::runtime_state(&backend.db, &id).await {
        Ok(Some(state)) => {
            let body = clippy_core::js_json::stringify(&state);
            express::json(req.method(), req.headers(), StatusCode::OK, body, started)
        }
        // Unknown agent: the access wrapper answers this exact 404 body.
        Ok(None) => express::json(
            req.method(),
            req.headers(),
            StatusCode::NOT_FOUND,
            r#"{"error":"Agent not found"}"#.to_owned(),
            started,
        ),
        Err(e) => {
            eprintln!(
                "clippy: GET /api/agents/:id/runtime-state in Rust failed, answering from the original: {e}"
            );
            original::proxy(State(original), req).await
        }
    }
}
