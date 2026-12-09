//! Routes answered in Rust. Each answers only requests inside the envelope it reproduces exactly
//! and hands every other request, and any request it fails on, to the original.

mod agents_me;
mod agent_commentary;
mod agent_configuration;
mod agent_detail;
mod agents_state;
mod config_revisions;
mod agents_task_sessions;
mod chat_endpoints;
mod companies;
pub mod express;
mod company_chats;
mod company_live_runs;
mod health;
mod heartbeat_runs;
mod issue_live_runs;
mod misc;
mod probes;
mod provider_traces;
mod run_detail;
mod run_issues;
mod whoami;

use axum::Router;
use axum::extract::ConnectInfo;
use axum::extract::Request;
use axum::http::header;
use axum::routing::{any, get};
use std::net::SocketAddr;

use crate::backend::{self, Backend};
use crate::original::Original;

pub fn router() -> Router<Original> {
    Router::new()
        .route("/api/companies", any(companies::list))
        .route("/api/health", any(health::get))
        .route(
            "/api/liveness",
            get(probes::liveness).head(probes::liveness),
        )
        .route("/api/ready", get(probes::ready).head(probes::ready))
        .route(
            "/api/instance/lifecycle",
            get(misc::lifecycle).head(misc::lifecycle),
        )
        .route(
            "/api/skills/index",
            get(misc::skills_index).head(misc::skills_index),
        )
        .route(
            "/api/agents/{id}",
            any(agent_detail::agent_detail),
        )
        .route(
            "/api/agents/{id}/runtime-state",
            any(agents_state::runtime_state),
        )
        .route(
            "/api/agents/{id}/configuration",
            any(agent_configuration::configuration),
        )
        .route(
            "/api/agents/{id}/config-revisions",
            any(config_revisions::config_revisions),
        )
        .route(
            "/api/agents/{id}/config-revisions/{revisionId}",
            any(config_revisions::config_revisions),
        )
        .route(
            "/api/heartbeat-runs/{runId}/provider-trace",
            any(provider_traces::provider_trace),
        )
        .route(
            "/api/heartbeat-runs/{runId}/provider-trace/download",
            any(provider_traces::provider_trace_download),
        )
        .route(
            "/api/companies/{companyId}/provider-traces",
            any(provider_traces::company_provider_traces),
        )
        .route(
            "/api/chat-endpoints/{endpointId}",
            any(chat_endpoints::endpoint),
        )
        .route(
            "/api/chat-endpoints/{endpointId}/conversations",
            any(chat_endpoints::conversations),
        )
        .route(
            "/api/chat-endpoints/{endpointId}/activity",
            any(chat_endpoints::activity),
        )
        .route(
            "/api/agents/{id}/task-sessions",
            any(agents_task_sessions::task_sessions),
        )
        .route(
            "/api/companies/{companyId}/heartbeat-runs",
            any(heartbeat_runs::heartbeat_runs),
        )
        .route(
            "/api/issues/{issueId}/live-runs",
            any(issue_live_runs::live_runs),
        )
        .route(
            "/api/heartbeat-runs/{runId}",
            any(run_detail::run_detail),
        )
        .route(
            "/api/heartbeat-runs/{runId}/events",
            any(run_detail::events_view),
        )
        .route(
            "/api/heartbeat-runs/{runId}/log",
            any(run_detail::run_log),
        )
        .route(
            "/api/heartbeat-runs/{runId}/issues",
            any(run_issues::run_issues),
        )
        .route(
            "/api/companies/{companyId}/live-runs",
            any(company_live_runs::live_runs),
        )
        .route(
            "/api/companies/{companyId}/chats",
            any(company_chats::chats),
        )
        .route(
            "/api/companies/{companyId}/agent-commentary",
            any(agent_commentary::commentary),
        )
        .route(
            "/api/companies/{companyId}/agent-commentary/{id}",
            any(agent_commentary::commentary),
        )
        .route("/api/whoami", get(whoami::whoami).head(whoami::whoami))
        .route("/api/agents/me", get(agents_me::me).head(agents_me::me))
        .route(
            "/api/companies/resolve-default",
            get(whoami::resolve_default).head(whoami::resolve_default),
        )
}

/// `RUST_ANYTHING_UNIT_<NAME>=original` sends a route group back to the original.
fn enabled(unit: &str) -> bool {
    std::env::var(format!("RUST_ANYTHING_UNIT_{unit}")).map_or(true, |v| v != "original")
}

/// The request would reach the original as the implicit local board, with nothing a middleware in
/// front of the routes would act on: local trusted mode, a loopback Host the private-hostname guard
/// always allows, no forwarding headers, no credentials, and a peer the process boundary
/// classifies as an operator (not an agent run).
fn local_board(req: &Request) -> Option<&'static Backend> {
    let backend = backend::get()?;
    if backend.deployment_mode != "local_trusted" || backend.deployment_exposure != "private" {
        return None;
    }
    let headers = req.headers();
    if headers.contains_key(header::AUTHORIZATION)
        || headers.contains_key(header::FORWARDED)
        || headers
            .keys()
            .any(|k| k.as_str().starts_with("x-forwarded-"))
    {
        return None;
    }
    let host = headers
        .get(header::HOST)?
        .to_str()
        .ok()?
        .trim()
        .to_ascii_lowercase();
    let hostname = if let Some(rest) = host.strip_prefix('[') {
        rest.split_once(']').map(|(h, _)| h)?
    } else {
        host.split(':').next()?
    };
    if !matches!(hostname, "localhost" | "127.0.0.1" | "::1") {
        return None;
    }
    // Peer classification (local-agent-process-boundary): a loopback peer is the operator only
    // when its ancestry is visible and belongs to no agent run. Without an inspectable peer
    // address the request cannot be classified, so it goes to the original.
    let ConnectInfo(peer) = *req.extensions().get::<ConnectInfo<SocketAddr>>()?;
    let local = listening_addr()?;
    let socket = clippy_core::boundary::PeerSocket {
        remote_address: peer.ip().to_string(),
        remote_port: peer.port(),
        local_address: local.ip().to_string(),
        local_port: local.port(),
    };
    clippy_core::boundary::grants_implicit_board(&socket, std::process::id()).then_some(backend)
}

/// The address and port this server accepted the request on, recorded at bind time for the
/// peer classification's `/proc/net` match.
static LISTENING_ADDR: std::sync::OnceLock<SocketAddr> = std::sync::OnceLock::new();

pub fn record_listening_addr(addr: SocketAddr) {
    let _ = LISTENING_ADDR.set(addr);
}

fn listening_addr() -> Option<SocketAddr> {
    LISTENING_ADDR.get().copied()
}
