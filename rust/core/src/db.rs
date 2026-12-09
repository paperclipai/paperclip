//! The database the server uses, resolved the way the server resolves it.

use std::path::Path;

use serde_json::Value;
use sqlx::PgPool;
use sqlx::postgres::PgPoolOptions;

/// The connection URL: `DATABASE_URL`, else the config file's `postgres` connection string, else
/// the embedded server. The embedded server listens on the port its `postmaster.pid` records (the
/// configured one may have been busy) and has one role and database, both named `role`.
pub fn url(config_file: &Path, role: &str) -> Result<String, String> {
    if let Some(url) = std::env::var("DATABASE_URL")
        .ok()
        .filter(|u| !u.trim().is_empty())
    {
        return Ok(url);
    }
    let text = std::fs::read_to_string(config_file)
        .map_err(|e| format!("reading {}: {e}", config_file.display()))?;
    let config: Value = serde_json::from_str(&text)
        .map_err(|e| format!("parsing {}: {e}", config_file.display()))?;
    let database = &config["database"];
    if database["mode"] == "postgres" {
        return database["connectionString"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| {
                "database.mode is postgres but database.connectionString is missing".into()
            });
    }
    let data_dir = database["embeddedPostgresDataDir"]
        .as_str()
        .ok_or("database.embeddedPostgresDataDir is missing")?;
    let pid_file = Path::new(data_dir).join("postmaster.pid");
    let pid = std::fs::read_to_string(&pid_file)
        .map_err(|e| format!("reading {}: {e}", pid_file.display()))?;
    // postmaster.pid: line 1 the pid, 2 the data directory, 3 the start time, 4 the port.
    let port: u16 = pid
        .lines()
        .nth(3)
        .and_then(|line| line.trim().parse().ok())
        .ok_or_else(|| format!("no port in {}", pid_file.display()))?;
    Ok(format!("postgres://{role}:{role}@127.0.0.1:{port}/{role}"))
}

/// A pool that connects on first use.
pub fn pool(url: &str) -> Result<PgPool, String> {
    PgPoolOptions::new()
        .max_connections(8)
        .connect_lazy(url)
        .map_err(|e| format!("database URL: {e}"))
}
