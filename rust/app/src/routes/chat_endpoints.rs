//! The `GET /api/chat-endpoints/:endpointId` family (detail, conversations, activity): the
//! connection-management guard's identifier gate and missing-endpoint 404 are ported; an
//! existing endpoint authorizes through the connection-management service and proxies.

use std::time::Instant;

use axum::extract::{Request, State};
use axum::http::{Method, StatusCode};
use axum::response::Response;

use crate::original::{self, Original};
use crate::routes::{enabled, express, local_board};

const NOT_FOUND_BODY: &str = r#"{"error":"Connection management resource not found"}"#;
const BAD_ID_BODY: &str = r#"{"error":"Expected a resource identifier"}"#;

async fn endpoint_exists(db: &sqlx::PgPool, endpoint_id: &str) -> Result<bool, sqlx::Error> {
    Ok(sqlx::query("select 1 as one from chat_endpoints where id = $1::uuid limit 1")
        .bind(endpoint_id.trim())
        .fetch_optional(db)
        .await?
        .is_some())
}

macro_rules! chat_endpoint_route {
    ($name:ident, $suffix:literal, $unit:literal) => {
        pub async fn $name(State(original): State<Original>, req: Request) -> Response {
            let started = Instant::now();
            let is_read = matches!(*req.method(), Method::GET | Method::HEAD);
            let Some(endpoint_id) = req
                .uri()
                .path()
                .strip_prefix("/api/chat-endpoints/")
                .and_then(|rest| rest.strip_suffix($suffix))
                .map(str::to_owned)
            else {
                return original::proxy(State(original), req).await;
            };
            let backend = match local_board(&req) {
                Some(backend) if is_read && enabled($unit) && req.uri().query().is_none() => backend,
                _ => return original::proxy(State(original), req).await,
            };
            if !clippy_core::issue_runs::is_uuid_like(&endpoint_id) {
                // `uuid(value)` in the guard rejects the shape with a 400.
                return express::json(
                    req.method(),
                    req.headers(),
                    StatusCode::BAD_REQUEST,
                    BAD_ID_BODY.to_owned(),
                    started,
                );
            }
            match endpoint_exists(&backend.db, &endpoint_id).await {
                // A missing endpoint answers the guard's exact 404; an existing one
                // authorizes and enriches through the connection-management service, which
                // stays with the original.
                Ok(false) => express::json(
                    req.method(),
                    req.headers(),
                    StatusCode::NOT_FOUND,
                    NOT_FOUND_BODY.to_owned(),
                    started,
                ),
                _ => original::proxy(State(original), req).await,
            }
        }
    };
}

chat_endpoint_route!(endpoint, "", "CHAT_ENDPOINT");
chat_endpoint_route!(conversations, "/conversations", "CHAT_ENDPOINT_CONVERSATIONS");
chat_endpoint_route!(activity, "/activity", "CHAT_ENDPOINT_ACTIVITY");
