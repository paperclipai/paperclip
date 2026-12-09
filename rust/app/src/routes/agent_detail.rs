//! `GET /api/agents/:id`: the agent detail. Board actors read the full detail; agent actors
//! (self-trust presets, restricted views) proxy with the rest of that envelope.

use std::time::Instant;

use axum::extract::{Request, State};
use axum::http::{Method, StatusCode};
use axum::response::Response;

use crate::original::{self, Original};
use crate::routes::{enabled, express, local_board};

/// The envelope: a local board read with no query and an id the database can take (a non-UUID
/// keeps the original's parameter binding error). Board actors always pass
/// `actorCanReadConfigurationsForCompany`, so the full detail is the answer.
pub async fn agent_detail(State(original): State<Original>, req: Request) -> Response {
    let started = Instant::now();
    let is_read = matches!(*req.method(), Method::GET | Method::HEAD);
    let Some(id) = req
        .uri()
        .path()
        .strip_prefix("/api/agents/")
        .map(str::to_owned)
        .filter(|rest| !rest.contains('/'))
    else {
        return original::proxy(State(original), req).await;
    };
    let backend = match local_board(&req) {
        Some(backend) if is_read && enabled("AGENTS_DETAIL") && req.uri().query().is_none() => backend,
        _ => return original::proxy(State(original), req).await,
    };
    if uuid::Uuid::parse_str(&id).is_err() {
        return original::proxy(State(original), req).await;
    }
    match clippy_core::agent_detail::agent_detail(&backend.db, &id).await {
        Ok(Some(body)) => express::json(
            req.method(),
            req.headers(),
            StatusCode::OK,
            clippy_core::js_json::stringify(&body),
            started,
        ),
        // Missing and cross-tenant: the access wrapper answers this exact 404 body.
        Ok(None) => express::json(
            req.method(),
            req.headers(),
            StatusCode::NOT_FOUND,
            r#"{"error":"Agent not found"}"#.to_owned(),
            started,
        ),
        Err(e) => {
            eprintln!(
                "clippy: GET /api/agents/:id in Rust failed, answering from the original: {e}"
            );
            original::proxy(State(original), req).await
        }
    }
}
