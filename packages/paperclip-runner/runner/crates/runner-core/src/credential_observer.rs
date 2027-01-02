use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::{Duration, Instant};

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::credential_write_back::{self, WriteBack, ACPX_AUTH_JSON_FILE_ENV};
use crate::durable::{
    create_private_temporary_file, open_private_regular_file, verify_private_directory,
    DurableRunnerError, EventPriority, PolledEvent,
};

const STATE_FILE: &str = "credential-observer-state.json";
const SCHEMA: &str = "paperclip.runner.credential-observer.v1";
const MAX_BYTES: u64 = 256 * 1024;
const MAX_REVISION: u64 = 9_007_199_254_740_991;
const SCAN_INTERVAL: Duration = Duration::from_secs(1);
const WRITE_BACK_ATTEMPTS: usize = 3;
const KEPT_DECISION_TTL: Duration = Duration::from_secs(60);
const KEPT_DECISIONS: usize = 2;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    identity: String,
    fingerprint: String,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct State {
    schema: String,
    session_id: String,
    provider: String,
    path: PathBuf,
    snapshot: Option<Snapshot>,
    revision: u64,
    armed: bool,
    pending: Option<PolledEvent>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    notify_after_ack: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    host_file: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    write_intent: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    silent: bool,
}

impl State {
    fn queue_update(&mut self) -> Result<(), DurableRunnerError> {
        self.revision = self
            .revision
            .checked_add(1)
            .filter(|n| *n <= MAX_REVISION)
            .ok_or_else(|| observer_error("revision exhausted"))?;
        self.pending = Some(update_event(&self.provider, self.revision));
        Ok(())
    }
}

pub(crate) struct CredentialObserver {
    state_path: PathBuf,
    session_id: String,
    state: Option<State>,
    loaded: bool,
    watcher: Option<RecommendedWatcher>,
    dirty: Arc<AtomicBool>,
    last_scan: Instant,
    now_ms: fn() -> f64,
    written: Vec<(String, Option<credential_write_back::HostStamp>, Instant)>,
}

impl CredentialObserver {
    pub(crate) fn new(state_dir: &Path, session_id: &str) -> Self {
        Self {
            state_path: state_dir.join(STATE_FILE),
            session_id: session_id.to_owned(),
            state: None,
            loaded: false,
            watcher: None,
            dirty: Arc::new(AtomicBool::new(true)),
            last_scan: Instant::now() - SCAN_INTERVAL,
            now_ms: credential_write_back::now_ms,
            written: Vec::new(),
        }
    }

    pub(crate) fn restore(&mut self) -> Result<(), DurableRunnerError> {
        self.restore_with_host_file(host_credential_file)
    }

    fn restore_with_host_file(
        &mut self,
        host_file: impl FnOnce() -> Result<Option<PathBuf>, DurableRunnerError>,
    ) -> Result<(), DurableRunnerError> {
        if self.loaded {
            return Ok(());
        }
        let file = match open_private_regular_file(&self.state_path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                self.loaded = true;
                return Ok(());
            }
            Err(_) => return Err(observer_error("state is unavailable")),
        };
        if file
            .metadata()
            .map_err(|_| observer_error("state is unavailable"))?
            .len()
            > MAX_BYTES
        {
            return Err(observer_error("state exceeds its bound"));
        }
        let state: State = serde_json::from_reader(file.take(MAX_BYTES + 1))
            .map_err(|_| observer_error("state is malformed"))?;
        let valid_digest =
            |value: &str| value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit());
        if state.schema != SCHEMA
            || state.session_id != self.session_id
            || !matches!(state.provider.as_str(), "codex" | "grok" | "antigravity")
            || !state.path.is_absolute()
            || state.path.file_name().is_none_or(|name| {
                name != if state.provider == "antigravity" {
                    "acp_token.json"
                } else {
                    "auth.json"
                }
            })
            || state.write_intent.as_ref().is_some_and(|digest| {
                state.provider != "antigravity"
                    || state.host_file.is_none()
                    || !valid_digest(digest)
            })
            || (state.notify_after_ack
                && (state.provider != "antigravity" || state.pending.is_none()))
            || state.revision > MAX_REVISION
            || state
                .snapshot
                .as_ref()
                .is_some_and(|s| !valid_digest(&s.identity) || !valid_digest(&s.fingerprint))
            || state.pending.as_ref().is_some_and(|event| {
                event != &update_event(&state.provider, state.revision)
                    || state.revision == 0
                    || state.silent
            })
            || state
                .host_file
                .as_ref()
                .is_some_and(|path| !path.is_absolute())
        {
            return Err(observer_error("state has an invalid session binding"));
        }
        self.state = Some(state);
        self.reconcile_host_file(host_file()?)?;
        self.loaded = true;
        self.watch_directory();
        Ok(())
    }

    fn reconcile_host_file(
        &mut self,
        host_file: Option<PathBuf>,
    ) -> Result<(), DurableRunnerError> {
        let Some(state) = self.state.as_ref() else {
            return Ok(());
        };
        if state.host_file == host_file {
            return Ok(());
        }
        if host_file.is_some() && !is_acpx_credential_path(&state.provider, &state.path) {
            return Err(observer_error(
                "credential file requires a supported ACPX session",
            ));
        }
        let mut next = state.clone();
        next.host_file = host_file;
        next.write_intent = None;
        self.save(&next)?;
        self.state = Some(next);
        self.written.clear();
        self.dirty.store(true, Ordering::Relaxed);
        Ok(())
    }

    pub(crate) fn configure(&mut self, payload: &Value) -> Result<(), DurableRunnerError> {
        self.restore()?;
        if self.state.is_some() {
            return Ok(());
        }
        self.configure_with_host_file(payload, host_credential_file()?)
    }

    fn configure_with_host_file(
        &mut self,
        payload: &Value,
        host_file: Option<PathBuf>,
    ) -> Result<(), DurableRunnerError> {
        self.configure_with_host_file_and_env(payload, host_file, |name| std::env::var(name).ok())
    }

    pub(crate) fn configure_with_host_file_and_env(
        &mut self,
        payload: &Value,
        host_file: Option<PathBuf>,
        env_var: impl Fn(&str) -> Option<String>,
    ) -> Result<(), DurableRunnerError> {
        let observe = payload.get("observeCredentials") == Some(&Value::Bool(true));
        if !observe && host_file.is_none() {
            return Ok(());
        }
        let provider = &payload["provider"];
        let kind = provider
            .get("kind")
            .or_else(|| provider.get("provider"))
            .and_then(Value::as_str);
        let acpx_file_agent = kind == Some("acpx")
            && matches!(
                provider["agent"].as_str(),
                Some("grok" | "codex" | "antigravity")
            );
        if host_file.is_some() && kind.is_some() && !acpx_file_agent {
            return Err(observer_error(
                "credential file requires a supported ACPX session",
            ));
        }
        let (name, path, mut seed) = match kind {
            Some("codex") => {
                let Some(home) = std::env::var_os("CODEX_HOME") else {
                    return Ok(());
                };
                let home = PathBuf::from(home);
                if !home.is_absolute() {
                    return Err(observer_error("credential home is not absolute"));
                }
                let home = fs::canonicalize(home)
                    .map_err(|_| observer_error("credential home is unavailable"))?;
                ("codex", home.join("auth.json"), None)
            }
            Some("acpx") if acpx_file_agent => {
                let Some(root) = provider["runtimeDirectory"].as_str() else {
                    return Ok(());
                };
                let Some(session) = provider["normalizedSessionId"].as_str() else {
                    return Ok(());
                };
                if session != self.session_id {
                    return Err(observer_error("descriptor session mismatch"));
                }
                let name = provider["agent"].as_str().expect("matched agent");
                crate::acpx_provider_backend::secure_directory(Path::new(root), "ACPX runtime")
                    .map_err(|_| observer_error("runtime home is unavailable"))?;
                let root = match provider["harnessStateDirectory"].as_str() {
                    Some(directory) => fs::canonicalize(directory)
                        .map_err(|_| observer_error("harness state home is unavailable"))?,
                    None => fs::canonicalize(root)
                        .map_err(|_| observer_error("runtime home is unavailable"))?,
                };
                let path = root
                    .join("acpx")
                    .join(acpx_session_directory(session))
                    .join(format!("{name}-home"))
                    .join(if name == "antigravity" {
                        "antigravity-acp/acp_token.json"
                    } else {
                        "auth.json"
                    });
                let seed = if let Some(file) = host_file.as_deref() {
                    credential_write_back::read_host_credential(file)
                        .ok()
                        .map(|(bytes, _)| bytes)
                } else if name == "grok" || name == "antigravity" {
                    env_var(if name == "grok" {
                        "PAPERCLIP_ACPX_GROK_AUTH_JSON_SECRET"
                    } else {
                        "PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET"
                    })
                    .filter(|value| !value.trim().is_empty())
                    .map(String::into_bytes)
                } else {
                    None
                };
                (name, path, seed)
            }
            _ => return Ok(()),
        };
        if !path.is_absolute() {
            return Err(observer_error("credential home is not absolute"));
        }
        if name == "antigravity" && seed.is_none() {
            if host_file.is_some() {
                return Err(observer_error("bound Google credential unavailable"));
            }
            return Ok(());
        }
        let env_seeded = host_file.is_none() && seed.is_some();
        let parsed_seed = seed.as_ref().and_then(|bytes| parse_snapshot(name, bytes));
        if let Some(bytes) = seed.as_mut() {
            bytes.fill(0);
        }
        if env_seeded && parsed_seed.is_none() {
            return Err(observer_error(if name == "antigravity" {
                "invalid Google credential seed"
            } else if name == "grok" {
                "invalid Grok credential seed"
            } else {
                "invalid credential seed"
            }));
        }
        let snapshot = parsed_seed.or_else(|| {
            if name == "antigravity" {
                None
            } else {
                read_snapshot(name, &path)
            }
        });
        if name == "antigravity" && snapshot.is_none() {
            return Err(observer_error("invalid Google credential seed"));
        }
        let state = State {
            schema: SCHEMA.to_owned(),
            session_id: self.session_id.clone(),
            provider: name.to_owned(),
            path,
            snapshot,
            revision: 0,
            armed: false,
            pending: None,
            notify_after_ack: false,
            write_intent: None,
            host_file,
            silent: !observe,
        };
        self.save(&state)?;
        self.state = Some(state);
        self.watch_directory();
        Ok(())
    }

    fn watch_directory(&mut self) {
        if self.watcher.is_some() {
            return;
        }
        let Some(parent) = self.state.as_ref().and_then(|s| s.path.parent()) else {
            return;
        };
        let dirty = Arc::clone(&self.dirty);
        if let Ok(mut watcher) = notify::recommended_watcher(move |_| {
            dirty.store(true, Ordering::Relaxed);
        }) {
            let cli = self
                .state
                .as_ref()
                .filter(|state| state.provider == "antigravity")
                .and_then(|_| parent.parent())
                .map(|home| home.join("antigravity-cli"));
            let watching_cli =
                cli.is_some_and(|dir| watcher.watch(&dir, RecursiveMode::NonRecursive).is_ok());
            if watcher.watch(parent, RecursiveMode::NonRecursive).is_ok() || watching_cli {
                self.watcher = Some(watcher);
            }
        }
    }

    pub(crate) fn poll(&mut self, force: bool) -> Result<(), DurableRunnerError> {
        self.restore()?;
        if self.state.as_ref().is_none_or(|state| {
            !state.armed || (state.host_file.is_none() && (state.pending.is_some() || state.silent))
        }) {
            return Ok(());
        }
        if !force
            && !self.dirty.swap(false, Ordering::Relaxed)
            && self.last_scan.elapsed() < SCAN_INTERVAL
        {
            return Ok(());
        }
        self.last_scan = Instant::now();
        self.watch_directory();
        let state = self.state.as_ref().expect("configured observer");
        if state.provider == "antigravity" {
            return self.poll_antigravity();
        }
        let auth = read_private_credential(&state.path);
        let auth_missing = auth.is_none()
            && fs::symlink_metadata(&state.path)
                .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound);
        let refresh = (auth_missing || state.host_file.is_some())
            .then(|| read_private_credential(&state.path.with_file_name("auth-refresh.json")))
            .flatten();
        let (mut bytes, mut retained) = if auth_missing {
            (refresh, None)
        } else {
            (auth, refresh)
        };
        let host_file = state.host_file.clone();
        let provider = state.provider.clone();
        let written = host_file.map_or(Ok(()), |host_file| {
            [retained.as_deref(), bytes.as_deref()]
                .into_iter()
                .flatten()
                .try_for_each(|candidate| self.write_back(&provider, candidate, &host_file))
        });
        let snapshot = bytes
            .as_deref()
            .and_then(|bytes| parse_snapshot(&provider, bytes));
        for buffer in [bytes.as_mut(), retained.as_mut()].into_iter().flatten() {
            buffer.fill(0);
        }
        written?;
        let state = self.state.as_ref().expect("configured observer");
        let Some(snapshot) = snapshot.filter(|_| !state.silent && state.pending.is_none()) else {
            return Ok(());
        };
        if state.snapshot.as_ref() == Some(&snapshot) {
            return Ok(());
        }
        let mut next = state.clone();
        if next.snapshot.is_some() {
            next.queue_update()?;
        }
        next.snapshot = Some(snapshot);
        self.save(&next)?;
        self.state = Some(next);
        Ok(())
    }

    fn poll_antigravity(&mut self) -> Result<(), DurableRunnerError> {
        let mut state = self.state.clone().expect("configured observer");
        if let (Some(intent), Some(file)) = (&state.write_intent, &state.host_file) {
            let (mut bytes, _) = credential_write_back::read_host_credential(file)
                .map_err(|_| observer_error("cannot recover the bound Google credential"))?;
            let host = parse_snapshot("antigravity", &bytes);
            bytes.fill(0);
            if let Some(host) = host.filter(|host| &host.fingerprint == intent) {
                self.finish_antigravity_rotation(state, host)?;
                state = self.state.clone().expect("recovered observer");
            }
        }
        let acp = state
            .path
            .parent()
            .ok_or_else(|| observer_error("missing credential directory"))?;
        let home = acp
            .parent()
            .ok_or_else(|| observer_error("missing harness home"))?;
        let cli = home.join("antigravity-cli/antigravity-oauth-token");
        let mut bytes = None;
        for path in [&cli, &state.path, &acp.join("auth-refresh.json")] {
            if fs::symlink_metadata(path)
                .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
            {
                continue;
            }
            bytes = read_private_credential(path);
            break;
        }
        let Some(mut bytes) = bytes else {
            return Ok(());
        };
        let candidate = serde_json::from_slice::<Value>(&bytes).ok();
        bytes.fill(0);
        let Some(token) = candidate.as_ref().and_then(antigravity_refresh_token) else {
            return Ok(());
        };
        let snapshot = antigravity_snapshot(token);
        if state.snapshot.as_ref() == Some(&snapshot) {
            return Ok(());
        }
        if let Some(previous) = &state.snapshot {
            if let Some(file) = &state.host_file {
                let (mut content, metadata) = credential_write_back::read_host_credential(file)
                    .map_err(|_| observer_error("cannot read the bound Google credential"))?;
                let doc = serde_json::from_slice::<Value>(&content);
                content.fill(0);
                let mut doc = doc.map_err(|_| observer_error("invalid bound Google credential"))?;
                let current = doc
                    .get("refresh_token")
                    .and_then(Value::as_str)
                    .ok_or_else(|| observer_error("missing bound Google token"))?;
                if current != token {
                    if antigravity_snapshot(current) != *previous {
                        return Ok(());
                    }
                    doc["refresh_token"] = Value::String(token.to_owned());
                    let mut output = serde_json::to_vec(&doc)
                        .map_err(|_| observer_error("invalid Google credential"))?;
                    let mut intent = state.clone();
                    intent.write_intent = Some(snapshot.fingerprint.clone());
                    self.save(&intent)?;
                    self.state = Some(intent);
                    let written =
                        credential_write_back::replace_if_unchanged(&output, file, &metadata);
                    output.fill(0);
                    match written {
                        Ok(WriteBack::Written) => {}
                        Ok(_) => return Ok(()),
                        Err(_) => {
                            return Err(observer_error("cannot save the bound Google credential"))
                        }
                    }
                }
            }
        }
        self.finish_antigravity_rotation(state, snapshot)
    }

    fn finish_antigravity_rotation(
        &mut self,
        mut next: State,
        snapshot: Snapshot,
    ) -> Result<(), DurableRunnerError> {
        if next.pending.is_some() {
            // The published event stays immutable until acknowledged. The file can advance now.
            next.notify_after_ack = true;
        } else if !next.silent {
            next.queue_update()?;
        }
        next.write_intent = None;
        next.snapshot = Some(snapshot);
        self.save(&next)?;
        self.state = Some(next);
        Ok(())
    }

    fn write_back(
        &mut self,
        provider: &str,
        bytes: &[u8],
        host_file: &Path,
    ) -> Result<(), DurableRunnerError> {
        let digest = format!("{:x}", Sha256::digest(bytes));
        if self.written.iter().any(|(written, stamp, decided)| {
            *written == digest
                && decided.elapsed() < KEPT_DECISION_TTL
                && stamp.as_ref().is_none_or(|stamp| {
                    credential_write_back::host_stamp(host_file).as_ref() == Some(stamp)
                })
        }) {
            return Ok(());
        }
        for _ in 0..WRITE_BACK_ATTEMPTS {
            match credential_write_back::write_back(provider, bytes, host_file, (self.now_ms)()) {
                Ok(WriteBack::Kept(stamp)) => {
                    self.written.retain(|(written, ..)| *written != digest);
                    if self.written.len() == KEPT_DECISIONS {
                        self.written.remove(0);
                    }
                    self.written.push((digest, stamp, Instant::now()));
                    return Ok(());
                }
                Ok(WriteBack::Written) => {
                    self.written.clear();
                    return Ok(());
                }
                Ok(WriteBack::Raced) => {}
                Err(error) => {
                    return Err(observer_error(&format!(
                        "{provider} write-back to the host credential file failed ({:?})",
                        error.kind()
                    )))
                }
            }
        }
        Err(observer_error(&format!(
            "{provider} write-back to the host credential file failed: the file kept changing"
        )))
    }

    pub(crate) fn pending(&self) -> Option<PolledEvent> {
        self.state.as_ref().and_then(|state| state.pending.clone())
    }

    pub(crate) fn activate(&mut self) -> Result<(), DurableRunnerError> {
        if let Some(state) = self.state.as_ref().filter(|state| !state.armed) {
            let mut next = state.clone();
            next.armed = true;
            self.save(&next)?;
            self.state = Some(next);
        }
        self.poll(true)
    }

    pub(crate) fn acknowledge(&mut self, count: usize) -> Result<(), DurableRunnerError> {
        if count != 1 || self.pending().is_none() {
            return Err(observer_error("invalid event acknowledgement"));
        }
        let mut next = self.state.clone().expect("pending observer");
        next.pending = None;
        if next.notify_after_ack {
            next.queue_update()?;
            next.notify_after_ack = false;
        }
        self.save(&next)?;
        self.state = Some(next);
        self.dirty.store(true, Ordering::Relaxed);
        Ok(())
    }

    fn save(&self, state: &State) -> Result<(), DurableRunnerError> {
        let parent = self.state_path.parent().expect("state directory");
        verify_private_directory(parent)?;
        let (temporary, mut file) = create_private_temporary_file(&self.state_path)?;
        let result = (|| -> std::io::Result<()> {
            file.write_all(&serde_json::to_vec(state)?)?;
            file.sync_all()?;
            drop(file);
            fs::rename(&temporary, &self.state_path)?;
            File::open(parent)?.sync_all()?;
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(temporary);
        }
        result.map_err(|_| observer_error("state could not be persisted"))
    }
}

fn observer_error(message: &str) -> DurableRunnerError {
    DurableRunnerError::invalid(format!("credential observer {message}"))
}

fn update_event(provider: &str, revision: u64) -> PolledEvent {
    PolledEvent {
        executor_event_id: format!("credential_update_{revision:016}"),
        event_type: "auth.credentials.updated".to_owned(),
        priority: EventPriority::P0,
        payload: json!({ "schema": "paperclip.auth.credentials.updated.v1", "provider": provider,
            "bindingId": "harness-auth", "revision": revision, "detection": "credential_store" }),
    }
}

fn is_acpx_credential_path(provider: &str, path: &Path) -> bool {
    let home = if provider == "antigravity" {
        path.parent().and_then(Path::parent)
    } else {
        path.parent()
    };
    home.and_then(Path::file_name)
        .is_some_and(|name| name == format!("{provider}-home").as_str())
        && home
            .and_then(Path::parent)
            .and_then(Path::parent)
            .and_then(Path::file_name)
            .is_some_and(|name| name == "acpx")
}

fn acpx_session_directory(session: &str) -> String {
    let readable: String = session
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || "._-".contains(c) {
                c
            } else {
                '_'
            }
        })
        .collect();
    let readable = if readable.chars().all(|c| c == '.') {
        "session"
    } else {
        &readable
    };
    let readable: String = readable.chars().take(80).collect();
    let suffix = format!("{:x}", Sha256::digest(session.as_bytes()));
    format!(
        "{}-{}",
        if readable.is_empty() {
            "session"
        } else {
            &readable
        },
        &suffix[..16]
    )
}

fn antigravity_refresh_token(value: &Value) -> Option<&str> {
    value
        .get("refresh_token")
        .or_else(|| value.get("token")?.get("refresh_token"))?
        .as_str()
        .filter(|token| {
            !token.is_empty() && token.len() <= 16384 && !token.bytes().any(|b| b <= 32 || b == 127)
        })
}

fn antigravity_snapshot(token: &str) -> Snapshot {
    Snapshot {
        identity: format!("{:x}", Sha256::digest(b"antigravity")),
        fingerprint: format!("{:x}", Sha256::digest(token.as_bytes())),
    }
}

fn parse_snapshot(provider: &str, bytes: &[u8]) -> Option<Snapshot> {
    if bytes.len() as u64 > MAX_BYTES {
        return None;
    }
    let value: Value = serde_json::from_slice(bytes).ok()?;
    if provider == "antigravity" {
        return antigravity_refresh_token(&value).map(antigravity_snapshot);
    }
    let nonempty = |v: &Value| {
        v.as_str()
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
    };
    let (identity, credentials) = match provider {
        "codex" => {
            let tokens = &value["tokens"];
            let account = nonempty(&tokens["account_id"])?;
            let access = nonempty(&tokens["access_token"])?;
            let refresh = nonempty(&tokens["refresh_token"])?;
            (account, json!([access, refresh, tokens.get("id_token")]))
        }
        "grok" => {
            let object = value.as_object()?;
            if object.len() != 1 {
                return None;
            }
            let (identity, auth) = object.iter().next()?;
            if !credential_write_back::is_grok_identity(identity) {
                return None;
            }
            let key = nonempty(&auth["key"])?;
            let refresh = nonempty(&auth["refresh_token"])?;
            let account_identity = if credential_write_back::is_grok_uuid_identity(identity) {
                identity.clone()
            } else {
                format!("{identity}\0{refresh}")
            };
            (account_identity, json!([key, refresh]))
        }
        _ => return None,
    };
    let mut fingerprint = Sha256::new();
    fingerprint.update(provider.as_bytes());
    fingerprint.update(serde_json::to_vec(&credentials).ok()?);
    Some(Snapshot {
        identity: format!("{:x}", Sha256::digest(identity.as_bytes())),
        fingerprint: format!("{:x}", fingerprint.finalize()),
    })
}

fn read_snapshot(provider: &str, path: &Path) -> Option<Snapshot> {
    let mut bytes = read_private_credential(path)?;
    let snapshot = parse_snapshot(provider, &bytes);
    bytes.fill(0);
    snapshot
}

fn host_credential_file() -> Result<Option<PathBuf>, DurableRunnerError> {
    parse_host_credential_file(std::env::var_os(ACPX_AUTH_JSON_FILE_ENV))
}

fn parse_host_credential_file(
    value: Option<std::ffi::OsString>,
) -> Result<Option<PathBuf>, DurableRunnerError> {
    let Some(path) = value.filter(|value| !value.to_string_lossy().trim().is_empty()) else {
        return Ok(None);
    };
    let path = PathBuf::from(path);
    if !path.is_absolute() {
        return Err(observer_error("credential file is not absolute"));
    }
    Ok(Some(path))
}

#[cfg(unix)]
fn read_private_credential(path: &Path) -> Option<Vec<u8>> {
    use rustix::fs::{open, openat, Mode, OFlags};
    use std::os::unix::fs::MetadataExt;
    let parent = path.parent()?;
    if !parent.is_absolute() {
        return None;
    }
    let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let mut directory = open("/", flags, Mode::empty()).ok()?;
    for component in parent.components() {
        match component {
            Component::RootDir => {}
            Component::Normal(name) => {
                directory = openat(&directory, name, flags, Mode::empty()).ok()?;
            }
            _ => return None,
        }
    }
    let owner = File::from(directory.try_clone().ok()?)
        .metadata()
        .ok()?
        .uid();
    let fd = openat(
        &directory,
        path.file_name()?,
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .ok()?;
    let mut file = File::from(fd);
    let before = file.metadata().ok()?;
    if !before.is_file()
        || before.uid() != owner
        || before.mode() & 0o777 != 0o600
        || before.len() > MAX_BYTES
    {
        return None;
    }
    let mut bytes = Vec::new();
    let read = (&mut file).take(MAX_BYTES + 1).read_to_end(&mut bytes);
    let after = file.metadata().ok();
    let stable = after.is_some_and(|after| {
        before.len() == after.len()
            && before.mtime() == after.mtime()
            && before.mtime_nsec() == after.mtime_nsec()
    });
    if read.is_ok() && stable {
        Some(bytes)
    } else {
        bytes.fill(0);
        None
    }
}

#[cfg(not(unix))]
fn read_private_credential(_path: &Path) -> Option<Vec<u8>> {
    None
}

#[cfg(all(test, unix))]
#[path = "tests/credential_observer.rs"]
mod tests;
