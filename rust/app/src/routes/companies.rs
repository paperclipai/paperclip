//! `GET /api/companies`: the company directory.

use std::time::Instant;

use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::response::Response;
use serde_json::Value;

use crate::original::{self, Original};
use crate::routes::{enabled, express, local_board};

/// The local board sees every company. A query (`scope`) is left to the original.
pub async fn list(State(original): State<Original>, req: Request) -> Response {
    let started = Instant::now();
    let is_read = matches!(
        *req.method(),
        axum::http::Method::GET | axum::http::Method::HEAD
    );
    let backend = match local_board(&req) {
        Some(backend) if is_read && enabled("COMPANIES") && req.uri().query().is_none() => backend,
        _ => return original::proxy(State(original), req).await,
    };
    match clippy_core::companies::list(&backend.db).await {
        Ok(companies) => {
            let body = clippy_core::js_json::stringify(&Value::Array(companies));
            express::json(req.method(), req.headers(), StatusCode::OK, body, started)
        }
        Err(e) => {
            eprintln!(
                "clippy: GET /api/companies in Rust failed, answering from the original: {e}"
            );
            original::proxy(State(original), req).await
        }
    }
}
