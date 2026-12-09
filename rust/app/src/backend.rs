//! What the routes answered in Rust need: the instance's database and deployment settings,
//! read once the server is up. Without them every request goes to the original.

use std::sync::OnceLock;

use serde_json::Value;
use sqlx::PgPool;

use crate::original::{self, Original};

pub struct Backend {
    pub db: PgPool,
    /// `local_trusted` or `authenticated`.
    pub deployment_mode: String,
    /// `private` or `public`.
    pub deployment_exposure: String,
    /// The instance home and its config file, which the health report reads.
    pub home: std::path::PathBuf,
    pub config_file: std::path::PathBuf,
    pub auth_ready: bool,
    pub version: String,
    pub server_version: String,
    /// When this server started, as the health report prints it.
    pub process_started_at: String,
}

static BACKEND: OnceLock<Backend> = OnceLock::new();

/// The backend, once `load` has succeeded.
pub fn get() -> Option<&'static Backend> {
    BACKEND.get()
}

/// Reads the launcher's handoff and the server's own health report. On any failure the routes
/// stay with the original, and the reason is logged.
pub async fn load(original: &Original) {
    match read(original).await {
        Ok(backend) => {
            let _ = BACKEND.set(backend);
        }
        Err(reason) => eprintln!("clippy: answering every request from the original: {reason}"),
    }
}

async fn read(original: &Original) -> Result<Backend, String> {
    let handoff_path = original::handoff_file();
    let handoff = std::fs::read_to_string(&handoff_path)
        .map_err(|e| format!("reading {}: {e}", handoff_path.display()))?;
    let _ = std::fs::remove_file(&handoff_path);
    let handoff: Value = serde_json::from_str(&handoff).map_err(|e| format!("handoff: {e}"))?;
    let config = handoff["config"]
        .as_str()
        .ok_or("handoff has no config path")?;
    let role = handoff["databaseRole"]
        .as_str()
        .ok_or("handoff has no database role")?;
    let url = clippy_core::db::url(std::path::Path::new(config), role)?;
    let db = clippy_core::db::pool(&url)?;

    let health: Value = original
        .client()
        .get(format!("{}/api/health", original.base()))
        .send()
        .await
        .map_err(|e| format!("health: {e}"))?
        .json()
        .await
        .map_err(|e| format!("health: {e}"))?;
    let field = |name: &str| {
        health[name]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| format!("health has no {name}"))
    };
    let started_at = chrono::Utc::now();
    Ok(Backend {
        db,
        deployment_mode: field("deploymentMode")?,
        deployment_exposure: field("deploymentExposure")?,
        home: std::path::PathBuf::from(handoff["home"].as_str().ok_or("handoff has no home")?),
        config_file: std::path::PathBuf::from(config),
        auth_ready: health["authReady"].as_bool().unwrap_or(true),
        version: field("version")?,
        server_version: field("serverVersion")?,
        process_started_at: clippy_core::js_json::iso_date(started_at),
    })
}
