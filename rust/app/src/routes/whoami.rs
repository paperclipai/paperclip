//! `GET /api/whoami`: which company and principal a headless caller acts as. In this envelope
//! the caller is always the implicit local board, with no profile or scope headers (any actor
//! header sends the request to the original, which resolves profiles and scopes itself).

use std::time::Instant;

use axum::extract::{Request, State};
use axum::http::{Method, StatusCode};
use axum::response::Response;

use crate::original::{self, Original};
use crate::routes::{enabled, express, local_board};

pub async fn whoami(State(original): State<Original>, req: Request) -> Response {
    let started = Instant::now();
    let is_read = matches!(*req.method(), Method::GET | Method::HEAD);
    let actor_headers = req.headers().contains_key("x-clippy-actor-profile")
        || req.headers().contains_key("x-clippy-actor-scopes");
    let backend = match local_board(&req) {
        Some(backend)
            if is_read && enabled("WHOAMI") && req.uri().query().is_none() && !actor_headers =>
        {
            backend
        }
        _ => return original::proxy(State(original), req).await,
    };
    // `deriveRequestApiBase`: no forwarded headers in this envelope, so the request's own host.
    let host = req
        .headers()
        .get(axum::http::header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("127.0.0.1:3100");
    let api_base = format!("http://{host}");
    match clippy_core::whoami::whoami_for(&backend.db, &api_base).await {
        Ok(body) => {
            let text = clippy_core::js_json::stringify(&body);
            express::json(req.method(), req.headers(), StatusCode::OK, text, started)
        }
        Err(e) => {
            eprintln!("clippy: GET /api/whoami in Rust failed, answering from the original: {e}");
            original::proxy(State(original), req).await
        }
    }
}

/// `GET /api/companies/resolve-default`: the same company resolution, alone.
pub async fn resolve_default(State(original): State<Original>, req: Request) -> Response {
    let started = Instant::now();
    let is_read = matches!(*req.method(), Method::GET | Method::HEAD);
    let actor_headers = req.headers().contains_key("x-clippy-actor-profile")
        || req.headers().contains_key("x-clippy-actor-scopes");
    let backend = match local_board(&req) {
        Some(backend)
            if is_read
                && enabled("COMPANIES_RESOLVE_DEFAULT")
                && req.uri().query().is_none()
                && !actor_headers =>
        {
            backend
        }
        _ => return original::proxy(State(original), req).await,
    };
    match clippy_core::whoami::resolve_default(&backend.db).await {
        Ok(body) => {
            let text = clippy_core::js_json::stringify(&body);
            express::json(req.method(), req.headers(), StatusCode::OK, text, started)
        }
        Err(e) => {
            eprintln!(
                "clippy: GET /api/companies/resolve-default in Rust failed, answering from the original: {e}"
            );
            original::proxy(State(original), req).await
        }
    }
}
