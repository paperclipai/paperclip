//! `GET /api/companies/:companyId/agent-commentary` (list) and `/:id` (detail): the board
//! read ladder — `commentary:view` for non-privileged boards, the personal-conversation
//! condition, the `Commentary not found` 404. Agent actors and invalid queries proxy.

use std::time::Instant;

use axum::extract::{Request, State};
use axum::http::{Method, StatusCode};
use axum::response::Response;

use crate::original::{self, Original};
use crate::routes::{enabled, express, local_board};

fn deny_request(req_method: &axum::http::Method, req_headers: &axum::http::HeaderMap, started: Instant, status: StatusCode, body: &str) -> Response {
    express::json(req_method, req_headers, status, body.to_owned(), started)
}

/// The envelope: a local board read (the `agent-commentary` POST is not this route) with only
/// the query keys the original reads.
pub async fn commentary(State(original): State<Original>, req: Request) -> Response {
    let started = Instant::now();
    let is_read = matches!(*req.method(), Method::GET | Method::HEAD);
    let rest = req
        .uri()
        .path()
        .strip_prefix("/api/companies/")
        .and_then(|path| path.strip_suffix("/agent-commentary"));
    let (company_id, id) = match rest {
        None => return original::proxy(State(original), req).await,
        Some(rest) => match rest.split_once('/') {
            None => (rest.to_owned(), None),
            Some((company, id)) => (company.to_owned(), Some(id.to_owned())),
        },
    };
    let backend = match local_board(&req) {
        Some(backend) if is_read && enabled("AGENT_COMMENTARY") => backend,
        _ => return original::proxy(State(original), req).await,
    };
    if uuid::Uuid::parse_str(&company_id).is_err() {
        return original::proxy(State(original), req).await;
    }
    let actor = clippy_core::auth::actor::implicit_board();
    let ctx = clippy_core::auth::authz::RequestCtx {
        method: req.method().as_str(),
        original_url: req.uri().path(),
        actor: &actor,
        params_id: None,
        hidden: clippy_core::auth::authz::HiddenSettings::default(),
        responsible_user_shadow_mode: false,
    };
    // `assertCompanyAccess` always passes for the local board; keep the check faithful.
    if let Err(e) = clippy_core::auth::authz::assert_company_access(&ctx, &company_id) {
        let _ = e;
        return original::proxy(State(original), req).await;
    }
    match clippy_core::agent_commentary::commentary_read(
        &backend.db,
        &ctx,
        &company_id,
        id.as_deref(),
        req.uri().query(),
        &actor_user_id(&actor),
    )
    .await
    {
        Ok(clippy_core::agent_commentary::Commentary::Body(status, body)) => express::json(
            req.method(),
            req.headers(),
            StatusCode::from_u16(status).unwrap_or(StatusCode::OK),
            clippy_core::js_json::stringify(&body),
            started,
        ),
        Ok(clippy_core::agent_commentary::Commentary::MissingPermission) => deny_request(
            req.method(),
            req.headers(),
            started,
            StatusCode::FORBIDDEN,
            r#"{"error":"Missing permission: commentary:view"}"#,
        ),
        _ => original::proxy(State(original), req).await,
    }
}

fn actor_user_id(actor: &clippy_core::auth::Actor) -> String {
    match actor {
        clippy_core::auth::Actor::Board(board) => board.user_id.clone(),
        _ => String::new(),
    }
}
