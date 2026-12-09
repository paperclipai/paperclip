//! `GET /api/health`: the instance's liveness and readiness report, in the shape the server
//! answers for a local board in `local_trusted` mode (full details, no auth gate, no bootstrap
//! query, no cloud or workspace block). Everything the original derives from the environment,
//! the config file and the backup directory it derives the same way here.

use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use chrono::{DateTime, Utc};
use serde_json::{Map, Value};

use crate::js_json::iso_date;

/// Everything the health report needs besides the database: read once at startup.
pub struct Context {
    /// The instance home (`CLIPPY_HOME`), which the default backup dir lives under.
    pub home: PathBuf,
    /// The instance's config file, whose `database.backup` block sets the backup policy.
    pub config_file: PathBuf,
    pub deployment_mode: String,
    pub deployment_exposure: String,
    pub auth_ready: bool,
    pub version: String,
    pub server_version: String,
    /// When this process started, as `new Date().toISOString()` would print it.
    pub process_started_at: String,
}

/// The report the local board sees. `now` is the answering instant, `cwd` the process working
/// directory, which decides whether the git probes run at all.
pub fn report(context: &Context, now: DateTime<Utc>, cwd: &Path) -> Value {
    let mut r = Map::new();
    r.insert("status".into(), Value::String("ok".into()));
    r.insert("version".into(), Value::String(context.version.clone()));
    r.insert(
        "serverVersion".into(),
        Value::String(context.server_version.clone()),
    );
    let commit = commit_value(cwd);
    r.insert("commit".into(), commit.clone());
    r.insert(
        "deploymentMode".into(),
        Value::String(context.deployment_mode.clone()),
    );
    r.insert(
        "deploymentExposure".into(),
        Value::String(context.deployment_exposure.clone()),
    );
    // Local stdio runtimes share the server host, so a local login is private-only policy:
    // every mode but authenticated-public supports it. Hosted Google sign-in always does.
    let local_ai_login = context.deployment_mode != "authenticated"
        || context.deployment_exposure != "public"
        || trusted_runtime_host();
    r.insert("localAiLoginSupported".into(), Value::Bool(local_ai_login));
    r.insert("hostedGoogleAiLoginSupported".into(), Value::Bool(true));
    r.insert("authReady".into(), Value::Bool(context.auth_ready));
    // The bootstrap (first instance admin) query runs in authenticated mode only; a local
    // trusted board is always ready with no invite.
    r.insert("bootstrapStatus".into(), Value::String("ready".into()));
    r.insert("bootstrapInviteActive".into(), Value::Bool(false));
    let mut features = Map::new();
    features.insert(
        "companyDeletionEnabled".into(),
        Value::Bool(company_deletion_enabled(&context.deployment_mode)),
    );
    r.insert("features".into(), Value::Object(features));
    r.insert("serverInfo".into(), server_info(context, cwd));
    let mut startup_recovery = Map::new();
    startup_recovery.insert("phase".into(), Value::String("ready".into()));
    startup_recovery.insert(
        "updatedAt".into(),
        Value::String(context.process_started_at.clone()),
    );
    r.insert("startupRecovery".into(), Value::Object(startup_recovery));
    // The native restart-recovery summary is empty on an instance the server started itself;
    // entries only appear after a native-runtime restart the server recovered.
    r.insert("nativeRecovery".into(), Value::Object(Map::new()));
    let database_backup = backup_health(&context.config_file, &context.home, now);
    let warnings = database_backup
        .get("warnings")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    r.insert("databaseBackup".into(), database_backup);
    r.insert("warnings".into(), Value::Array(warnings));
    Value::Object(r)
}

/// `PAPERCLIP_ENABLE_COMPANY_DELETION` (as `CLIPPY_…`), else the mode default.
fn company_deletion_enabled(deployment_mode: &str) -> bool {
    std::env::var("CLIPPY_ENABLE_COMPANY_DELETION")
        .map_or(deployment_mode == "local_trusted", |v| v == "true")
}

/// The trusted local stdio runtime host, under any of the names the server reads.
fn trusted_runtime_host() -> bool {
    [
        "CLIPPY_TRUSTED_MCP_RUNTIME_HOST",
        "CLIPPY_TOOL_RUNTIME_TRUSTED_HOST",
    ]
    .iter()
    .any(|name| std::env::var(name).is_ok_and(|v| !v.trim().is_empty()))
}

/// `serverInfo`: when this process started and what it runs, from the git probes the
/// diagnostics run. `git_unavailable` covers both a working directory outside a checkout and
/// git itself failing; a stamped build commit still counts as available there.
fn server_info(context: &Context, cwd: &Path) -> Value {
    let mut info = Map::new();
    info.insert(
        "processStartedAt".into(),
        Value::String(context.process_started_at.clone()),
    );
    info.insert("git".into(), git_info(cwd).value());
    Value::Object(info)
}

struct GitInfo {
    available: bool,
    unavailable_reason: &'static str,
    full_sha: Option<String>,
}

/// The commit the liveness probe reports: the full SHA when git answers, else null.
pub fn commit_value(cwd: &Path) -> Value {
    git_info(cwd).full_sha.map_or(Value::Null, Value::String)
}

impl GitInfo {
    fn value(self) -> Value {
        let mut git = Map::new();
        if self.available {
            git.insert("available".into(), Value::Bool(true));
            if let Some(sha) = self.full_sha {
                git.insert("fullSha".into(), Value::String(sha));
            }
        } else {
            git.insert("available".into(), Value::Bool(false));
            git.insert(
                "unavailableReason".into(),
                Value::String(self.unavailable_reason.into()),
            );
        }
        Value::Object(git)
    }
}

fn git_info(cwd: &Path) -> GitInfo {
    if !inside_git_checkout(cwd) {
        return build_commit_fallback(GitInfo {
            available: false,
            unavailable_reason: "git_unavailable",
            full_sha: None,
        });
    }
    // `git show -s --format=%H%n%h%n%s%n%cI HEAD`; the subject and commit date are diagnostics
    // fields this report does not reach, so only the SHAs matter here.
    let show = std::process::Command::new("git")
        .args(["show", "-s", "--format=%H%n%h%n%s%n%cI", "HEAD"])
        .current_dir(cwd)
        .output();
    let full_sha = show
        .ok()
        .filter(|out| out.status.success())
        .and_then(|out| {
            let text = String::from_utf8_lossy(&out.stdout).into_owned();
            let sha = text.lines().next().unwrap_or("").trim().to_owned();
            // A full SHA is 40 hex characters; anything else is invalid metadata.
            (sha.len() == 40 && sha.chars().all(|c| c.is_ascii_hexdigit())).then_some(sha)
        });
    match full_sha {
        Some(sha) => GitInfo {
            available: true,
            unavailable_reason: "",
            full_sha: Some(sha),
        },
        None => build_commit_fallback(GitInfo {
            available: false,
            unavailable_reason: "invalid_git_metadata",
            full_sha: None,
        }),
    }
}

fn inside_git_checkout(cwd: &Path) -> bool {
    if std::env::var_os("GIT_DIR").is_some() {
        return true;
    }
    let mut directory = Some(cwd);
    while let Some(dir) = directory {
        if dir.join(".git").exists() {
            return true;
        }
        directory = dir.parent();
    }
    false
}

/// A commit stamped into the build at CI time answers for a checkout git cannot read.
fn build_commit_fallback(info: GitInfo) -> GitInfo {
    if let Ok(stamped) = std::env::var("CLIPPY_BUILD_COMMIT") {
        let sha = stamped.trim().to_owned();
        if sha.len() == 40 && sha.chars().all(|c| c.is_ascii_hexdigit()) {
            return GitInfo {
                available: true,
                unavailable_reason: "",
                full_sha: Some(sha),
            };
        }
    }
    info
}

/// The `database.backup` block of the config file, with the server's defaults where it omits
/// one: backups on, every 60 minutes, under the instance's `data/backups`.
struct BackupConfig {
    enabled: bool,
    interval_minutes: u64,
    dir: PathBuf,
}

fn backup_config(config_file: &Path, home: &Path) -> BackupConfig {
    let file = std::fs::read_to_string(config_file)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok());
    let backup = file.as_ref().map(|f| &f["database"]["backup"]);
    let enabled = backup
        .and_then(|b| b.get("enabled"))
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let interval_minutes = backup
        .and_then(|b| b.get("intervalMinutes"))
        .and_then(Value::as_u64)
        .unwrap_or(60);
    let dir = backup
        .and_then(|b| b.get("dir"))
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .unwrap_or_else(|| default_backup_dir(home));
    BackupConfig {
        enabled,
        interval_minutes,
        dir,
    }
}

/// `instances/<id>/data/backups` under the home directory, the instance being the config
/// file's own directory.
fn default_backup_dir(home: &Path) -> PathBuf {
    home.join("instances")
        .join("default")
        .join("data")
        .join("backups")
}

/// `inspectDatabaseBackupHealth`: the newest `.sql.gz` in the backup dir against the maximum
/// age, plus any failure marker file, each as a warning on the report.
fn backup_health(config_file: &Path, home: &Path, now: DateTime<Utc>) -> Value {
    let backup = backup_config(config_file, home);
    let mut r = Map::new();
    r.insert("enabled".into(), Value::Bool(backup.enabled));
    let mut warnings: Vec<Value> = Vec::new();
    let max_age = max_age_hours(&backup) as f64;
    let backup_dir_text = backup.dir.to_string_lossy().into_owned();
    let latest = latest_backup(&backup.dir, now);
    let failure = last_failure(&backup.dir);
    match &latest {
        None => warnings.push(Value::Object({
            let mut w = Map::new();
            w.insert(
                "code".into(),
                Value::String("database_backup_missing".into()),
            );
            w.insert(
                "message".into(),
                Value::String(format!(
                    "No .sql.gz database backups found in {backup_dir_text}."
                )),
            );
            w
        })),
        Some(b) if b.age_hours > max_age => warnings.push(Value::Object({
            let mut w = Map::new();
            w.insert("code".into(), Value::String("database_backup_stale".into()));
            w.insert(
                "message".into(),
                Value::String(format!(
                    "Latest database backup is {}h old, exceeding {}h.",
                    b.age_hours, max_age
                )),
            );
            w
        })),
        Some(_) => {}
    }
    if let Some(failure) = &failure {
        warnings.push(Value::Object({
            let mut w = Map::new();
            w.insert(
                "code".into(),
                Value::String("database_backup_last_failure".into()),
            );
            w.insert("message".into(), Value::String(failure.message.clone()));
            w
        }));
    }

    r.insert(
        "status".into(),
        Value::String(if warnings.is_empty() { "ok" } else { "warning" }.into()),
    );
    r.insert("backupDir".into(), Value::String(backup_dir_text));
    r.insert("maxAgeHours".into(), Value::from(max_age_hours(&backup)));
    match latest {
        Some(b) => {
            let mut l = Map::new();
            l.insert("name".into(), Value::String(b.name));
            l.insert("path".into(), Value::String(b.path));
            l.insert("mtime".into(), Value::String(b.mtime));
            l.insert("ageHours".into(), crate::js_json::number(b.age_hours));
            l.insert("sizeBytes".into(), Value::from(b.size_bytes));
            r.insert("latestBackup".into(), Value::Object(l));
        }
        None => {
            r.insert("latestBackup".into(), Value::Null);
        }
    }
    r.insert(
        "lastFailure".into(),
        failure.map_or(Value::Null, |f| {
            let mut f_map = Map::new();
            f_map.insert("path".into(), Value::String(f.path));
            f_map.insert("mtime".into(), Value::String(f.mtime));
            f_map.insert("message".into(), Value::String(f.message));
            Value::Object(f_map)
        }),
    );
    r.insert("warnings".into(), Value::Array(warnings));
    Value::Object(r)
}

/// `max(1, CLIPPY_DB_BACKUP_MAX_AGE_HOURS || max(26, ceil(intervalMinutes / 60 * 2)))`.
fn max_age_hours(backup: &BackupConfig) -> u64 {
    let from_env = std::env::var("CLIPPY_DB_BACKUP_MAX_AGE_HOURS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|v| *v != 0);
    from_env.unwrap_or_else(|| std::cmp::max(26, backup.interval_minutes.div_ceil(60) * 2).max(1))
}

struct BackupFile {
    name: String,
    path: String,
    mtime: String,
    age_hours: f64,
    size_bytes: u64,
}

fn latest_backup(dir: &Path, now: DateTime<Utc>) -> Option<BackupFile> {
    let mut newest: Option<(PathBuf, std::fs::Metadata)> = None;
    for entry in std::fs::read_dir(dir).ok()?.flatten() {
        let path = entry.path();
        if !path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.ends_with(".sql.gz"))
        {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        let newer = newest.as_ref().is_none_or(|(_, m)| {
            meta.modified().ok().unwrap_or(UNIX_EPOCH) > m.modified().ok().unwrap_or(UNIX_EPOCH)
        });
        if newer {
            newest = Some((path, meta));
        }
    }
    let (path, meta) = newest?;
    let mtime = meta.modified().ok().unwrap_or(UNIX_EPOCH);
    let mtime: DateTime<Utc> = mtime.into();
    // `Math.round(value * 10) / 10`.
    let age_hours =
        ((now.signed_duration_since(mtime).num_milliseconds() as f64) / 3_600_000.0 * 10.0).round()
            / 10.0;
    Some(BackupFile {
        name: path.file_name()?.to_string_lossy().into_owned(),
        path: path.to_string_lossy().into_owned(),
        mtime: iso_date(mtime),
        age_hours,
        size_bytes: meta.len(),
    })
}

/// The newest failure marker across the alert files, newest mtime first; each carries the
/// first line of its file, or the default message when the marker is empty.
struct Failure {
    path: String,
    mtime: String,
    message: String,
}

fn last_failure(backup_dir: &Path) -> Option<Failure> {
    let mut candidates: Vec<PathBuf> = vec![
        std::env::var_os("CLIPPY_DB_BACKUP_ALERT_FILE").map(PathBuf::from),
        Some(backup_dir.join("db-backup-to-s3.failure")),
        Some(backup_dir.parent()?.join("db-backup-to-s3.failure")),
    ]
    .into_iter()
    .flatten()
    .collect();
    // `…/health/db-backup-to-s3.failure`, the server's own alert file, comes first when set;
    // the env var replaces it, the fixed candidates always ride along, deduplicated.
    let health_alert = backup_dir
        .parent()?
        .join("health")
        .join("db-backup-to-s3.failure");
    if std::env::var_os("CLIPPY_DB_BACKUP_ALERT_FILE").is_none() {
        candidates.insert(0, health_alert);
    }
    candidates.sort();
    candidates.dedup();
    candidates
        .iter()
        .filter_map(|path| {
            let meta = std::fs::metadata(path).ok()?;
            let modified: DateTime<Utc> = meta.modified().ok()?.into();
            let message = std::fs::read_to_string(path)
                .ok()
                .map(|text| {
                    text.trim()
                        .lines()
                        .next()
                        .filter(|l| !l.is_empty())
                        .unwrap_or("Database backup failure marker is present.")
                        .to_owned()
                })
                .unwrap_or_else(|| "Database backup failure marker is present.".into());
            Some((
                Failure {
                    path: path.to_string_lossy().into_owned(),
                    mtime: iso_date(modified),
                    message,
                },
                modified,
            ))
        })
        .max_by_key(|(_, modified)| *modified)
        .map(|(failure, _)| failure)
}
