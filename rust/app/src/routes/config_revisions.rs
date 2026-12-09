//! `GET /api/agents/:id/config-revisions` (list) and `/config-revisions/:revisionId`: the
//! configuration-revision history with both snapshots redacted. Board reads are the envelope;
//! agent actors (the `agent_config:read` grant ladder) proxy.

use std::time::Instant;

use axum::extract::{Request, State};
use axum::http::{Method, StatusCode};
use axum::response::Response;

use crate::original::{self, Original};
use crate::routes::{enabled, express, local_board};

/// The two routes share one envelope: a local board read with no query (the original reads
/// none), a UUID agent id and a UUID revision id (a shortname rides the original's
/// `normalizeAgentReference` parameter middleware).
pub async fn config_revisions(State(original): State<Original>, req: Request) -> Response {
    let started = Instant::now();
    let is_read = matches!(*req.method(), Method::GET | Method::HEAD);
    let path = req.uri().path().to_owned();
    let parsed = path
        .strip_prefix("/api/agents/")
        .and_then(|rest| {
            let (agent_id, revision_id) = rest.split_once("/config-revisions")?;
            Some((agent_id.to_owned(), revision_id.to_owned()))
        });
    let Some((agent_id, revision)) = parsed else {
        return original::proxy(State(original), req).await;
    };
    let revision_id = match revision.strip_prefix('/') {
        Some(id) if revision != "" => Some(id.to_owned()),
        None if revision.is_empty() => None,
        _ => return original::proxy(State(original), req).await,
    };
    let backend = match local_board(&req) {
        Some(backend) if is_read && enabled("AGENT_CONFIG_REVISIONS") && req.uri().query().is_none() => backend,
        _ => return original::proxy(State(original), req).await,
    };
    if uuid::Uuid::parse_str(&agent_id).is_err()
        || revision_id
            .as_deref()
            .is_some_and(|id| uuid::Uuid::parse_str(id).is_err())
    {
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
    let outcome = match revision_id.as_deref() {
        None => clippy_core::config_revisions::config_revisions(&backend.db, &ctx, &agent_id).await,
        Some(revision_id) => {
            clippy_core::config_revisions::config_revision(&backend.db, &ctx, &agent_id, revision_id)
                .await
        }
    };
    match outcome {
        Ok(clippy_core::config_revisions::ConfigRevisions::Body(status, body)) => express::json(
            req.method(),
            req.headers(),
            StatusCode::from_u16(status).unwrap_or(StatusCode::OK),
            clippy_core::js_json::stringify(&body),
            started,
        ),
        _ => original::proxy(State(original), req).await,
    }
}
