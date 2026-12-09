//! Small instance-level reads that are constant in the local-board envelope:
//! `GET /api/instance/lifecycle` (cloud-only, so always `not_cloud_managed` here) and
//! `GET /api/skills/index` (the shipped skills list).

use std::time::Instant;

use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::response::Response;
use serde_json::Value;

use crate::original::{self, Original};
use crate::routes::{enabled, express, local_board};

/// The shipped skills, as `GET /api/skills/index` lists them.
const SKILL_NAMES: [&str; 4] = [
    "clippy",
    "para-memory-files",
    "clippy-create-agent",
    "clippy-converting-plans-to-tasks",
];

/// `GET/HEAD /api/instance/lifecycle`: instance-admin reads the Cloud lifecycle summary. On a
/// local instance there is no Cloud stack to ask, so the answer is always this 404 — reached
/// only through the envelope below, where the implicit board passes the access check.
pub async fn lifecycle(State(original): State<Original>, req: Request) -> Response {
    let started = Instant::now();
    let is_read = matches!(
        *req.method(),
        axum::http::Method::GET | axum::http::Method::HEAD
    );
    let backend = match local_board(&req) {
        Some(backend)
            if is_read && enabled("INSTANCE_LIFECYCLE") && req.uri().query().is_none() =>
        {
            backend
        }
        _ => return original::proxy(State(original), req).await,
    };
    let _ = backend;
    express::json(
        req.method(),
        req.headers(),
        StatusCode::NOT_FOUND,
        r#"{"error":"not_cloud_managed"}"#.to_owned(),
        started,
    )
}

/// `GET/HEAD /api/skills/index`: the static shipped-skills list, any authenticated actor.
pub async fn skills_index(State(original): State<Original>, req: Request) -> Response {
    let started = Instant::now();
    let is_read = matches!(
        *req.method(),
        axum::http::Method::GET | axum::http::Method::HEAD
    );
    if !is_read || !enabled("SKILLS_INDEX") {
        return original::proxy(State(original), req).await;
    }
    // assertAuthenticated: the local board (and any agent run) passes; only anonymous
    // authenticated-mode callers are turned away, and they never reach this envelope.
    let skills: Vec<Value> = SKILL_NAMES
        .iter()
        .map(|name| {
            serde_json::json!({
                "name": name,
                "path": format!("/api/skills/{name}"),
            })
        })
        .collect();
    let body = clippy_core::js_json::stringify(&serde_json::json!({ "skills": skills }));
    express::json(req.method(), req.headers(), StatusCode::OK, body, started)
}
