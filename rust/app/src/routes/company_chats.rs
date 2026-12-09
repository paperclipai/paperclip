//! `GET /api/companies/:companyId/chats`: the signed-in board user's personal conversation
//! tasks. The exact `[]` answer is ported for the empty case; a non-empty list needs the
//! batched issue:read decisions and the conversation read-state enrichment, which stay with
//! the original.

use std::time::Instant;

use axum::extract::{Request, State};
use axum::http::{Method, StatusCode};
use axum::response::Response;

use crate::original::{self, Original};
use crate::routes::{enabled, express, local_board};

/// The envelope: a local board read with no query (the original reads none) and a UUID
/// company id.
pub async fn chats(State(original): State<Original>, req: Request) -> Response {
    let started = Instant::now();
    let is_read = matches!(*req.method(), Method::GET | Method::HEAD);
    let Some(company_id) = req
        .uri()
        .path()
        .strip_prefix("/api/companies/")
        .and_then(|rest| rest.strip_suffix("/chats"))
        .map(str::to_owned)
    else {
        return original::proxy(State(original), req).await;
    };
    let backend = match local_board(&req) {
        Some(backend) if is_read && enabled("COMPANY_CHATS") && req.uri().query().is_none() => backend,
        _ => return original::proxy(State(original), req).await,
    };
    if uuid::Uuid::parse_str(&company_id).is_err() {
        return original::proxy(State(original), req).await;
    }
    // `assertCompanyAccess` + the board-user guard always pass for the implicit local board.
    match clippy_core::issue_runs::has_personal_conversations(
        &backend.db,
        &company_id,
        "local-board",
    )
    .await
    {
        Ok(false) => express::json(
            req.method(),
            req.headers(),
            StatusCode::OK,
            "[]".to_owned(),
            started,
        ),
        // A non-empty conversation list filters and enriches per task: original territory.
        _ => original::proxy(State(original), req).await,
    }
}
