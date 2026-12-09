//! `GET /api/agents/me`: an agent actor's own record. A caller without agent credentials is
//! the exact 401 the board sees; bearer-credential requests still go to the original until the
//! agent-JWT wave lands.

use std::time::Instant;

use axum::extract::{Request, State};
use axum::http::{Method, StatusCode};
use axum::response::Response;

use crate::original::{self, Original};
use crate::routes::{enabled, express, local_board};

pub async fn me(State(original): State<Original>, req: Request) -> Response {
    let started = Instant::now();
    let is_read = matches!(*req.method(), Method::GET | Method::HEAD);
    // Agent credentials change the answer entirely; this wave does not resolve them.
    let has_credentials = req
        .headers()
        .contains_key(axum::http::header::AUTHORIZATION);
    let backend = match local_board(&req) {
        Some(backend) if is_read && enabled("AGENTS_ME") && !has_credentials => backend,
        _ => return original::proxy(State(original), req).await,
    };
    let _ = backend;
    express::json(
        req.method(),
        req.headers(),
        StatusCode::UNAUTHORIZED,
        r#"{"error":"Agent authentication required"}"#.to_owned(),
        started,
    )
}
