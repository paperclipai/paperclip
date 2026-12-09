//! Clippy's server logic: data access and the services behind each route (ADR-027).

pub mod agent_commentary;
pub mod agent_configuration;
pub mod agent_detail;
pub mod agent_shared;
pub mod agents;
pub mod auth;
pub mod boundary;
pub mod companies;
pub mod config_revisions;
pub mod db;
pub mod health;
pub mod heartbeat_runs;
pub mod issue_runs;
pub mod js_json;
pub mod local_secrets;
pub mod redaction;
pub mod run_events;
pub mod run_issues;
pub mod whoami;
