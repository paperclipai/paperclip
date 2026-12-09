//! `GET /api/agents/:id/configuration`: the board-facing configuration view with its HMAC
//! revision stamp. Agent actors (the `agent_config:read` grant ladder) proxy; a missing or
//! unreadable decision-signing key also sends the request to the original (the source's read
//! would fail there too).

use std::time::Instant;

use axum::extract::{Request, State};
use axum::http::{Method, StatusCode};
use axum::response::Response;

use crate::original::{self, Original};
use crate::routes::{enabled, express, local_board};

/// The envelope: a local board read with no query and a UUID agent id (a shortname rides the
/// original's `normalizeAgentReference` parameter middleware).
pub async fn configuration(State(original): State<Original>, req: Request) -> Response {
    let started = Instant::now();
    let is_read = matches!(*req.method(), Method::GET | Method::HEAD);
    let Some(id) = req
        .uri()
        .path()
        .strip_prefix("/api/agents/")
        .and_then(|rest| rest.strip_suffix("/configuration"))
        .map(str::to_owned)
    else {
        return original::proxy(State(original), req).await;
    };
    let backend = match local_board(&req) {
        Some(backend)
            if is_read && enabled("AGENTS_CONFIGURATION") && req.uri().query().is_none() =>
        {
            backend
        }
        _ => return original::proxy(State(original), req).await,
    };
    if uuid::Uuid::parse_str(&id).is_err() {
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
    match clippy_core::agent_configuration::agent_configuration(
        &backend.db,
        &ctx,
        &id,
        &backend.home,
        "default",
    )
    .await
    {
        Ok(clippy_core::agent_configuration::AgentConfiguration::Body(body)) => express::json(
            req.method(),
            req.headers(),
            StatusCode::OK,
            clippy_core::js_json::stringify(&body),
            started,
        ),
        Ok(clippy_core::agent_configuration::AgentConfiguration::NotFound) => express::json(
            req.method(),
            req.headers(),
            StatusCode::NOT_FOUND,
            r#"{"error":"Agent not found"}"#.to_owned(),
            started,
        ),
        _ => original::proxy(State(original), req).await,
    }
}
