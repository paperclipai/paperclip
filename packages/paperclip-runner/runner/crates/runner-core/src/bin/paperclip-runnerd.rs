use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::Duration;

#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};

use paperclip_runner_core::acpx_candidate_admission::AcpxCandidateAdmission;
use paperclip_runner_core::durable::{
    capture_bootstrap_ticket, redact_diagnostic_text, AcpxLaunchProfile, CursorCloudLaunchProfile,
    DurableRunnerConfig, OpenCodeLaunchProfile, QualifiedLaunchArtifact,
};
use paperclip_runner_core::local_runner::{run_local_runner, LocalRunnerError, RunnerConfig};
use paperclip_runner_core::native_provider_backend::NativeProviderCommandExecutor;
use paperclip_runner_core::oom_score::{parse_oom_score_adj, set_own_oom_score_adj};
use serde_json::json;

const RUNNERD_BUILD_METADATA_SCHEMA: &str = "paperclip-runner/runnerd-build-metadata/v1";
const RUNNER_DIAGNOSTIC_MAX_BYTES: usize = 64 * 1024;
const RUNNER_DIAGNOSTIC_TEMP_ATTEMPTS: usize = 32;

fn diagnostic_directory(args: &[String]) -> Option<PathBuf> {
    let index = args
        .iter()
        .position(|argument| argument == "--diagnostics-directory")?;
    args.get(index + 1).map(PathBuf::from)
}

fn bounded_redacted_diagnostic(message: &str) -> String {
    let mut diagnostic = redact_diagnostic_text(message);
    if diagnostic.len() <= RUNNER_DIAGNOSTIC_MAX_BYTES {
        return diagnostic;
    }
    let suffix = "…[truncated]";
    let byte_limit = RUNNER_DIAGNOSTIC_MAX_BYTES.saturating_sub(suffix.len());
    let boundary = diagnostic
        .char_indices()
        .map(|(index, _)| index)
        .take_while(|index| *index <= byte_limit)
        .last()
        .unwrap_or(0);
    diagnostic.truncate(boundary);
    diagnostic.push_str(suffix);
    diagnostic
}

fn verify_private_diagnostics_directory(directory: &Path) -> io::Result<()> {
    let metadata = fs::symlink_metadata(directory)?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "runner diagnostics path is not a real directory",
        ));
    }
    #[cfg(unix)]
    if metadata.permissions().mode() & 0o077 != 0 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "runner diagnostics directory is accessible by group or other users",
        ));
    }
    Ok(())
}

fn persist_runner_diagnostic(directory: &Path, message: &str) -> io::Result<()> {
    verify_private_diagnostics_directory(directory)?;
    let destination = directory.join("runnerd.stderr.log");
    let contents = bounded_redacted_diagnostic(message);
    let process_id = std::process::id();
    for attempt in 0..RUNNER_DIAGNOSTIC_TEMP_ATTEMPTS {
        let temporary = directory.join(format!(".runnerd.stderr.log.{process_id}.{attempt}.tmp"));
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options.mode(0o600);
        let mut file = match options.open(&temporary) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        };
        let write_result = (|| {
            file.write_all(contents.as_bytes())?;
            file.sync_all()?;
            drop(file);
            fs::rename(&temporary, &destination)
        })();
        if write_result.is_err() {
            let _ = fs::remove_file(&temporary);
        }
        return write_result;
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        "could not allocate a runner diagnostic temporary file",
    ))
}

fn install_diagnostic_panic_hook(directory: Option<PathBuf>) {
    let Some(directory) = directory else {
        return;
    };
    std::panic::set_hook(Box::new(move |panic| {
        let _ = persist_runner_diagnostic(&directory, &format!("paperclip-runnerd panic: {panic}"));
    }));
}

fn install_crypto_provider() {
    // The production dependency graph enables both rustls crypto backends.
    // Select the backend declared by this workspace before any TLS builder
    // asks rustls for the process-level default. An embedding process may have
    // already selected a provider, which is also a valid initialized state.
    let _ = rustls::crypto::ring::default_provider().install_default();
}

fn build_metadata() -> serde_json::Value {
    let mut metadata = json!({
        "schema": RUNNERD_BUILD_METADATA_SCHEMA,
        "binaryName": "paperclip-runnerd",
        "packageName": "@paperclipai/paperclip-runner",
        "packageVersion": env!("CARGO_PKG_VERSION"),
        "binaryContractVersion": 2,
        "recoveryIntegrityVersion": 1,
        "acpxRecoveryIntegrityVersion": 1,
        "opencodeRecoveryIntegrityVersion": 1,
        "durableSessionCapabilities": ["unlimited_runtime", "connection_lease_renewal"],
        "externalProviderCapabilities": ["openai_dot_mcp", "grok_bot_mcp", "claude_duet_mcp", "muse_external_v1"],
        "nativeExecutionVersion": 1,
        "harnessDriverVersion": 1,
        "prp": {
            "name": "paperclip.runner",
            "minimumVersion": 1,
            "maximumVersion": 2
        },
        "prpTransportModes": ["dial_ws_loopback", "dial_wss", "listen_ws", "listen_ws_loopback"]
    });
    if cfg!(unix) {
        metadata["privateHostControlVersion"] = json!(1);
        metadata["runtimeSkillPackagesVersion"] = json!(1);
    }
    metadata
}

// The publisher seals image installations. Check only path metadata at startup;
// no directory walk or provider executable runs here. Writable aliases are not trusted.
fn protected_pack_path(path: &Path) -> bool {
    #[cfg(unix)]
    return fs::symlink_metadata(path).is_ok_and(|metadata| {
        metadata.uid() == 0
            && metadata.permissions().mode() & 0o022 == 0
            && !metadata.file_type().is_symlink()
            && rustix::fs::access(path, rustix::fs::Access::WRITE_OK).is_err()
    });
    #[cfg(not(unix))]
    {
        let _ = path;
        false
    }
}

fn provider_pack_inventory(root: &Path) -> serde_json::Value {
    let read = || -> io::Result<serde_json::Value> {
        let resolved = fs::canonicalize(root)?;
        let manifest_path = resolved.join("provider-pack.json");
        if root != resolved
            || !resolved.ancestors().all(protected_pack_path)
            || !protected_pack_path(&manifest_path)
        {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "writable pack installation",
            ));
        }
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        options.custom_flags(
            (rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK).bits() as i32,
        );
        let file = options.open(&manifest_path)?;
        if !file.metadata()?.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "pack manifest is not a file",
            ));
        }
        let mut bytes = Vec::new();
        file.take(65_537).read_to_end(&mut bytes)?;
        if bytes.len() > 65_536 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "pack manifest too large",
            ));
        }
        Ok(serde_json::from_slice(&bytes)?)
    };
    match read() {
        Ok(manifest) => json!({"root": root, "manifest": manifest, "immutable": true}),
        Err(_) => json!({"root": root, "manifest": null, "immutable": false}),
    }
}

fn metadata_with_provider_packs(args: &[String]) -> Result<serde_json::Value, LocalRunnerError> {
    let mut metadata = build_metadata();
    let mut packs = Vec::new();
    let mut options = args[1..].chunks_exact(2);
    for pair in &mut options {
        if pair[0] != "--provider-pack-root"
            || packs.len() >= 3
            || !Path::new(&pair[1]).is_absolute()
        {
            return Err(LocalRunnerError::invalid(
                "invalid provider pack metadata request",
            ));
        }
        packs.push(provider_pack_inventory(Path::new(&pair[1])));
    }
    if !options.remainder().is_empty() {
        return Err(LocalRunnerError::invalid(
            "missing provider pack metadata root",
        ));
    }
    metadata["providerPacks"] = json!(packs);
    Ok(metadata)
}

fn value(args: &[String], name: &str) -> Result<String, LocalRunnerError> {
    let index = args
        .iter()
        .position(|argument| argument == name)
        .ok_or_else(|| LocalRunnerError::invalid(format!("missing required argument {name}")))?;
    args.get(index + 1)
        .cloned()
        .ok_or_else(|| LocalRunnerError::invalid(format!("missing value for {name}")))
}

fn optional_value(args: &[String], name: &str) -> Result<Option<String>, LocalRunnerError> {
    let Some(index) = args.iter().position(|argument| argument == name) else {
        return Ok(None);
    };
    args.get(index + 1)
        .cloned()
        .map(Some)
        .ok_or_else(|| LocalRunnerError::invalid(format!("missing value for {name}")))
}

/// Launches without `--lifecycle-mode` (older controllers) and warm launches
/// keep the turn-end provider restart; only an explicit per-turn lifecycle,
/// whose Runner exits with its run, skips it.
fn turn_scoped(args: &[String]) -> Result<bool, LocalRunnerError> {
    Ok(optional_value(args, "--lifecycle-mode")?.as_deref() == Some("per_turn"))
}

fn optional_u64(args: &[String], name: &str) -> Result<Option<u64>, LocalRunnerError> {
    let Some(index) = args.iter().position(|argument| argument == name) else {
        return Ok(None);
    };
    let value = args
        .get(index + 1)
        .ok_or_else(|| LocalRunnerError::invalid(format!("missing value for {name}")))?;
    value
        .parse::<u64>()
        .map(Some)
        .map_err(|error| LocalRunnerError::invalid(format!("invalid {name}: {error}")))
}

fn acpx_launch_profile(args: &[String]) -> Result<Option<AcpxLaunchProfile>, LocalRunnerError> {
    let candidate_admission = optional_value(args, "--acpx-candidate-admission-json")?
        .map(|encoded| AcpxCandidateAdmission::parse_json(&encoded))
        .transpose()?;
    let authority_digest = optional_value(args, "--acpx-launch-authority-digest")?;
    let command = optional_value(args, "--acpx-sidecar-command")?;
    let command_sha256 = optional_value(args, "--acpx-sidecar-command-sha256")?;
    let sidecar = optional_value(args, "--acpx-sidecar-script")?;
    let sidecar_sha256 = optional_value(args, "--acpx-sidecar-script-sha256")?;
    match (
        authority_digest,
        command,
        command_sha256,
        sidecar,
        sidecar_sha256,
    ) {
        (None, None, None, None, None) if candidate_admission.is_none() => Ok(None),
        (
            Some(authority_digest),
            Some(command),
            Some(command_sha256),
            Some(sidecar),
            Some(sidecar_sha256),
        ) => {
            let command = PathBuf::from(command);
            let sidecar = PathBuf::from(sidecar);
            Ok(Some(AcpxLaunchProfile {
                candidate_admission,
                authority_digest,
                command: command.clone(),
                args: vec![sidecar.to_string_lossy().into_owned()],
                artifacts: vec![
                    QualifiedLaunchArtifact {
                        path: command,
                        sha256: command_sha256,
                    },
                    QualifiedLaunchArtifact {
                        path: sidecar,
                        sha256: sidecar_sha256,
                    },
                ],
            }))
        }
        _ => Err(LocalRunnerError::invalid(
            "ACPX sidecar launch profile requires its authority, command, script, and both SHA-256 digests",
        )),
    }
}

fn opencode_launch_profile(
    args: &[String],
) -> Result<Option<OpenCodeLaunchProfile>, LocalRunnerError> {
    let command = optional_value(args, "--opencode-proxy-command")?;
    let command_sha256 = optional_value(args, "--opencode-proxy-command-sha256")?;
    let proxy_script = optional_value(args, "--opencode-proxy-script")?;
    let proxy_script_sha256 = optional_value(args, "--opencode-proxy-script-sha256")?;
    let executable = optional_value(args, "--opencode-executable")?;
    let executable_sha256 = optional_value(args, "--opencode-executable-sha256")?;
    match (
        command,
        command_sha256,
        proxy_script,
        proxy_script_sha256,
        executable,
        executable_sha256,
    ) {
        (None, None, None, None, None, None) => Ok(None),
        (
            Some(command),
            Some(command_sha256),
            Some(proxy_script),
            Some(proxy_script_sha256),
            Some(executable),
            Some(executable_sha256),
        ) => Ok(Some(OpenCodeLaunchProfile {
            command: QualifiedLaunchArtifact {
                path: PathBuf::from(command),
                sha256: command_sha256,
            },
            proxy_script: QualifiedLaunchArtifact {
                path: PathBuf::from(proxy_script),
                sha256: proxy_script_sha256,
            },
            executable: QualifiedLaunchArtifact {
                path: PathBuf::from(executable),
                sha256: executable_sha256,
            },
        })),
        _ => Err(LocalRunnerError::invalid(
            "OpenCode launch profile requires command, proxy, executable, and all SHA-256 digests",
        )),
    }
}

fn cursor_cloud_launch_profile(
    args: &[String],
) -> Result<Option<CursorCloudLaunchProfile>, LocalRunnerError> {
    let command = optional_value(args, "--cursor-cloud-proxy-command")?;
    let command_sha256 = optional_value(args, "--cursor-cloud-proxy-command-sha256")?;
    let proxy_script = optional_value(args, "--cursor-cloud-proxy-script")?;
    let proxy_script_sha256 = optional_value(args, "--cursor-cloud-proxy-script-sha256")?;
    match (command, command_sha256, proxy_script, proxy_script_sha256) {
        (None, None, None, None) => Ok(None),
        (Some(command), Some(command_sha256), Some(proxy_script), Some(proxy_script_sha256)) => {
            Ok(Some(CursorCloudLaunchProfile {
                command: QualifiedLaunchArtifact {
                    path: PathBuf::from(command),
                    sha256: command_sha256,
                },
                proxy_script: QualifiedLaunchArtifact {
                    path: PathBuf::from(proxy_script),
                    sha256: proxy_script_sha256,
                },
            }))
        }
        _ => Err(LocalRunnerError::invalid(
            "Cursor Cloud launch profile requires command, proxy, and both SHA-256 digests",
        )),
    }
}

fn usize_value(args: &[String], name: &str, default: usize) -> Result<usize, LocalRunnerError> {
    optional_u64(args, name)?.map_or(Ok(default), |value| {
        usize::try_from(value)
            .map_err(|error| LocalRunnerError::invalid(format!("invalid {name}: {error}")))
    })
}

fn durable_connect_url(args: &[String], run_id: &str) -> Result<String, LocalRunnerError> {
    let has_connect = args.iter().any(|argument| argument == "--connect-url");
    let has_listener = ["--listen-address", "--listen-port", "--listen-path"]
        .iter()
        .any(|name| args.iter().any(|argument| argument == name));
    match (has_connect, has_listener) {
        (true, false) => value(args, "--connect-url"),
        (false, true) => {
            let address = value(args, "--listen-address")?;
            let port = optional_u64(args, "--listen-port")?.unwrap_or(43127);
            if !(1..=u16::MAX as u64).contains(&port) {
                return Err(LocalRunnerError::invalid(
                    "runner listener port must be in 1..=65535",
                ));
            }
            let path = value(args, "--listen-path")?;
            if address != "0.0.0.0" && address != "127.0.0.1" {
                return Err(LocalRunnerError::invalid(
                    "runner listener requires --listen-address 0.0.0.0 or 127.0.0.1",
                ));
            }
            if path != format!("/api/runner/v1/connect/{run_id}") {
                return Err(LocalRunnerError::invalid(
                    "runner listener path must exactly match the configured run",
                ));
            }
            Ok(format!("listen://{address}:{port}{path}"))
        }
        _ => {
            return Err(LocalRunnerError::invalid(
                "durable runner requires exactly one connect URL or complete listener group",
            ))
        }
    }
}

fn run_durable(args: &[String]) -> Result<(), LocalRunnerError> {
    #[cfg(unix)]
    let host_control = if let Some(fd) = optional_u64(args, "--host-control-fd")? {
        use std::os::fd::{FromRawFd, OwnedFd};
        use std::os::unix::fs::FileTypeExt;
        if fd != 4
            || !fs::metadata("/dev/fd/4")
                .map(|metadata| metadata.file_type().is_socket())
                .unwrap_or(false)
        {
            return Err(LocalRunnerError::invalid(
                "host control requires an inherited socket at fd 4",
            ));
        }
        // SAFETY: fd 4 was inherited from the trusted host and verified open.
        // No other Runner owner takes or closes it; HostControl sets CLOEXEC
        // before any provider can spawn and validates connected AF_UNIX STREAM.
        let socket = std::os::unix::net::UnixStream::from(unsafe { OwnedFd::from_raw_fd(4) });
        Some(
            paperclip_runner_core::host_control::HostControl::new(socket)
                .map_err(|error| LocalRunnerError::invalid(error.to_string()))?,
        )
    } else {
        None
    };
    #[cfg(not(unix))]
    let host_control = if args.iter().any(|arg| arg == "--host-control-fd") {
        return Err(LocalRunnerError::invalid(
            "host control is unavailable on this platform",
        ));
    } else {
        None
    };
    let host_control = if args.iter().any(|arg| arg == "--acpx-park-relaunch") {
        #[cfg(unix)]
        {
            Some(
                host_control
                    .ok_or_else(|| {
                        LocalRunnerError::invalid(
                            "ACPX park relaunch requires private host control",
                        )
                    })?
                    .with_acpx_park_relaunch(),
            )
        }
        #[cfg(not(unix))]
        {
            return Err(LocalRunnerError::invalid(
                "ACPX park relaunch requires private host control",
            ));
        }
    } else {
        host_control
    };
    let ticket = capture_bootstrap_ticket()
        .map_err(|error| LocalRunnerError::invalid(error.to_string()))?
        .ok_or_else(|| {
            LocalRunnerError::invalid(
                "PAPERCLIP_RUNNER_BOOTSTRAP_TICKET is required for durable mode",
            )
        })?;
    let duration = |name: &str, default: u64| {
        optional_u64(args, name).map(|value| Duration::from_millis(value.unwrap_or(default)))
    };
    let state_dir = PathBuf::from(value(args, "--state-dir")?);
    let run_id = value(args, "--run-id")?;
    let connect_url = durable_connect_url(args, &run_id)?;
    let ca_bundle_path = args
        .iter()
        .any(|argument| argument == "--ca-bundle-path")
        .then(|| value(args, "--ca-bundle-path").map(PathBuf::from))
        .transpose()?;
    if ca_bundle_path.is_some() && !connect_url.starts_with("wss://") {
        return Err(LocalRunnerError::invalid(
            "--ca-bundle-path is accepted only with wss://",
        ));
    }
    let config = DurableRunnerConfig {
        connect_url,
        ca_bundle_path,
        state_dir: state_dir.clone(),
        runner_instance_id: value(args, "--runner-id")?,
        environment_lease_id: value(args, "--environment-lease-id")?,
        run_id,
        normalized_session_id: value(args, "--session-id")?,
        turn_id: value(args, "--turn-id")?,
        item_id: value(args, "--item-id")?,
        runner_version: value(args, "--runner-version")?,
        runner_digest: value(args, "--runner-digest")?,
        acpx_launch_profile: acpx_launch_profile(args)?,
        opencode_launch_profile: opencode_launch_profile(args)?,
        cursor_cloud_launch_profile: cursor_cloud_launch_profile(args)?,
        max_outbox_bytes: usize_value(args, "--max-outbox-bytes", 16 * 1024 * 1024)?,
        p0_reserve_bytes: usize_value(args, "--p0-reserve-bytes", 1024 * 1024)?,
        max_frame_bytes: usize_value(args, "--max-frame-bytes", 1024 * 1024)?,
        reconnect_delay: duration("--reconnect-delay-ms", 250)?,
        reconnect_grace: optional_u64(args, "--reconnect-grace-ms")?.map(Duration::from_millis),
        max_runtime: duration("--max-runtime-ms", 0)?,
        turn_scoped: turn_scoped(args)?,
        controller_silence: paperclip_runner_core::durable::DEFAULT_CONTROLLER_SILENCE,
    };
    if host_control.is_some() && !config.connect_url.starts_with("listen://") {
        return Err(LocalRunnerError::invalid(
            "host control requires trusted Runner listener mode",
        ));
    }
    #[cfg(unix)]
    std::env::set_var(
        paperclip_runner_core::runtime_notifications::CONTEXT_ENV,
        paperclip_runner_core::runtime_notifications::context_path(
            &std::path::absolute(&state_dir)
                .map_err(|error| LocalRunnerError::invalid(error.to_string()))?,
        ),
    );
    #[cfg(unix)]
    {
        let key = paperclip_runner_core::runtime_notifications::HELPER_ENV;
        std::env::remove_var(key);
        if let Ok(executable) = std::env::current_exe() {
            std::env::set_var(key, executable);
        }
    }
    // Journal every provider's process lineage before any provider starts, so
    // a controller can stop and prove gone the provider and its tools if this
    // process dies. Without the journal the controller keeps its fail-closed
    // cleanup quarantine; the run itself is unaffected.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    if let Err(error) = paperclip_runner_core::process_lineage::enable_journal(&state_dir) {
        eprintln!("paperclip-runnerd: process lineage journal unavailable: {error}");
    }
    let executor = NativeProviderCommandExecutor::with_runner_config(state_dir, &config);
    paperclip_runner_core::durable::run_durable_runner_with_host_control(
        config,
        ticket,
        executor,
        host_control,
    )
    .map_err(|error| LocalRunnerError::invalid(error.to_string()))
}

fn apply_oom_score_adj(args: &[String]) -> Result<(), LocalRunnerError> {
    let Some(value) = optional_value(args, "--oom-score-adj")? else {
        return Ok(());
    };
    let score = parse_oom_score_adj(&value).ok_or_else(|| {
        LocalRunnerError::invalid("invalid --oom-score-adj: expected -1000..=1000")
    })?;
    // Without the privilege, Runner is only less protected than requested.
    if let Err(error) = set_own_oom_score_adj(score) {
        eprintln!("paperclip-runnerd: failed to set --oom-score-adj: {error}");
    }
    Ok(())
}

/// `--trusted-launch-root <dir>`: the host asserts that `<dir>` is an
/// immutable, digest-pinned image (the agent computer's Runner ROM). Launch
/// artifacts the root admits run in place instead of from a sealed copy. A root
/// that fails its startup checks only loses that speedup, never protection.
fn apply_trusted_launch_root(args: &[String]) -> Result<(), LocalRunnerError> {
    let Some(path) = optional_value(args, "--trusted-launch-root")? else {
        return Ok(());
    };
    match paperclip_runner_core::qualified_launch::TrustedLaunchRoot::open(Path::new(&path)) {
        Ok(root) => paperclip_runner_core::qualified_launch::set_trusted_launch_root(root),
        Err(reason) => eprintln!(
            "paperclip-runnerd: ignoring --trusted-launch-root {path}: {reason}; launch artifacts keep sealed snapshots"
        ),
    }
    Ok(())
}

fn apply_task_memory_cgroup(args: &[String]) -> Result<(), LocalRunnerError> {
    if let Some(path) = optional_value(args, "--task-memory-cgroup")? {
        paperclip_runner_core::task_memory::set_task_cgroup(PathBuf::from(path));
    }
    Ok(())
}

/// `reap-lineage --state-dir <dir> --runner-pid <pid> [--grace-ms N] [--deadline-ms N]`
///
/// Run by the controller after it confirmed that runnerd exited. Prints one
/// JSON report and exits 0 only when every journalled process is proven gone.
fn reap_lineage(args: &[String]) -> Result<(), LocalRunnerError> {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        let state_dir = PathBuf::from(value(args, "--state-dir")?);
        let runner_pid = value(args, "--runner-pid")?
            .parse::<i32>()
            .ok()
            .filter(|pid| *pid > 1)
            .ok_or_else(|| LocalRunnerError::invalid("--runner-pid must be a process ID"))?;
        let grace = Duration::from_millis(optional_u64(args, "--grace-ms")?.unwrap_or(1_000));
        let deadline =
            Duration::from_millis(optional_u64(args, "--deadline-ms")?.unwrap_or(10_000));
        let report = paperclip_runner_core::process_lineage::reap_journals(
            &state_dir,
            runner_pid,
            grace,
            deadline.max(grace),
        );
        println!(
            "{}",
            serde_json::to_string(&report)
                .map_err(|error| LocalRunnerError::invalid(error.to_string()))?
        );
        if report.verified {
            Ok(())
        } else {
            Err(LocalRunnerError::invalid(format!(
                "process lineage not proven stopped: {}",
                report.reason.unwrap_or("unknown")
            )))
        }
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = args;
        Err(LocalRunnerError::invalid(
            "process lineage reaping is unavailable on this platform",
        ))
    }
}

fn run(args: &[String]) -> Result<(), LocalRunnerError> {
    #[cfg(unix)]
    if matches!(
        args.first().map(String::as_str),
        Some("notification-context" | "record-activity")
    ) {
        return paperclip_runner_core::runtime_notifications::run_cli(args)
            .map_err(|error| LocalRunnerError::invalid(error.to_string()));
    }
    if args.first().map(String::as_str) == Some("--stdio-mcp")
        && (args.len() == 2 || (args.len() == 3 && args[2] == "--content-images"))
    {
        return paperclip_runner_core::stdio_mcp::run_proxy(Path::new(&args[1]), args.len() == 3)
            .map_err(|e| LocalRunnerError::invalid(e.to_string()));
    }
    if args.first().map(String::as_str) == Some("reap-lineage") {
        return reap_lineage(args);
    }
    if args.first().map(String::as_str) == Some("--build-metadata") {
        println!("{}", metadata_with_provider_packs(args)?);
        return Ok(());
    }
    #[cfg(unix)]
    if args == ["runtime-skill-packages"] {
        let response = paperclip_runner_core::runtime_skills::deliver(io::stdin().lock())
            .map_err(|_| LocalRunnerError::invalid("runner_skill_delivery_failed"))?;
        println!("{response}");
        return Ok(());
    }
    if args.iter().any(|arg| arg == "--source-reconcile") {
        return Err(LocalRunnerError::invalid(
            "--source-reconcile is no longer supported; use ordinary durable recovery",
        ));
    }
    apply_oom_score_adj(args)?;
    apply_task_memory_cgroup(args)?;
    apply_trusted_launch_root(args)?;
    if args.iter().any(|argument| argument == "--connect-url")
        || args.iter().any(|argument| argument == "--listen-address")
        || args.iter().any(|argument| argument == "--listen-port")
        || args.iter().any(|argument| argument == "--listen-path")
    {
        return run_durable(args);
    }
    if args
        .iter()
        .any(|argument| argument == "--acpx-candidate-admission-json")
    {
        return Err(LocalRunnerError::invalid(
            "ACPX candidate admission requires trusted durable runner startup",
        ));
    }
    if args.iter().any(|arg| arg == "--host-control-fd") {
        return Err(LocalRunnerError::invalid(
            "host control requires trusted durable runner startup",
        ));
    }
    run_local_runner(RunnerConfig {
        run_id: value(args, "--run-id")?,
        normalized_session_id: value(args, "--session-id")?,
        runner_instance_id: value(args, "--runner-id")?,
        fake_harness_path: PathBuf::from(value(args, "--fake-harness")?),
        script_path: PathBuf::from(value(args, "--script")?),
        delay_override_ms: optional_u64(args, "--delay-ms")?,
        log_max_lines: usize_value(args, "--log-max-lines", 32)?,
        log_max_bytes: usize_value(args, "--log-max-bytes", 16_384)?,
        command_history_limit: usize_value(args, "--command-history-limit", 4096)?,
        controller_max_line_bytes: usize_value(args, "--controller-max-line-bytes", 64 * 1024)?,
        harness_max_line_bytes: usize_value(args, "--harness-max-line-bytes", 64 * 1024)?,
        shutdown_grace: Duration::from_millis(
            optional_u64(args, "--shutdown-grace-ms")?.unwrap_or(100),
        ),
    })
}

fn run_main(args: Vec<String>) -> ExitCode {
    let diagnostics_directory = diagnostic_directory(&args);
    install_diagnostic_panic_hook(diagnostics_directory.clone());
    install_crypto_provider();
    match run(&args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            let message = format!("paperclip-runnerd: {error}");
            if let Some(directory) = diagnostics_directory {
                if let Err(persist_error) = persist_runner_diagnostic(&directory, &message) {
                    eprintln!(
                        "paperclip-runnerd: failed to persist bounded diagnostic: {persist_error}"
                    );
                }
            } else {
                eprintln!("{message}");
            }
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_per_turn_lifecycle_is_turn_scoped() {
        let args = |values: &[&str]| {
            values
                .iter()
                .map(|value| value.to_string())
                .collect::<Vec<_>>()
        };
        assert!(turn_scoped(&args(&["--lifecycle-mode", "per_turn"])).unwrap());
        assert!(!turn_scoped(&args(&[
            "--lifecycle-mode",
            "warm",
            "--idle-timeout-ms",
            "1"
        ]))
        .unwrap());
        assert!(!turn_scoped(&args(&[])).unwrap());
        assert!(turn_scoped(&args(&["--lifecycle-mode"])).is_err());
    }

    #[test]
    fn cursor_cloud_launch_flags_are_optional_as_a_whole_and_required_as_an_exact_pin_set() {
        assert!(cursor_cloud_launch_profile(&[]).unwrap().is_none());
        let complete = vec![
            "--cursor-cloud-proxy-command",
            "/runtime/node",
            "--cursor-cloud-proxy-command-sha256",
            "sha256:node",
            "--cursor-cloud-proxy-script",
            "/runtime/cursor-cloud-proxy.cjs",
            "--cursor-cloud-proxy-script-sha256",
            "sha256:proxy",
        ]
        .into_iter()
        .map(str::to_owned)
        .collect::<Vec<_>>();
        let profile = cursor_cloud_launch_profile(&complete).unwrap().unwrap();
        assert_eq!(profile.command.path, PathBuf::from("/runtime/node"));
        assert_eq!(
            profile.proxy_script.path,
            PathBuf::from("/runtime/cursor-cloud-proxy.cjs")
        );
        for missing in (0..complete.len()).step_by(2) {
            let partial = complete
                .iter()
                .enumerate()
                .filter(|(index, _)| *index < missing || *index > missing + 1)
                .map(|(_, value)| value.clone())
                .collect::<Vec<_>>();
            assert!(cursor_cloud_launch_profile(&partial).is_err());
        }
    }

    #[test]
    fn listener_port_is_configurable_and_defaults_to_43127() {
        let base: Vec<String> = [
            "--listen-address",
            "0.0.0.0",
            "--listen-path",
            "/api/runner/v1/connect/run_1",
        ]
        .into_iter()
        .map(str::to_owned)
        .collect();
        assert_eq!(
            durable_connect_url(&base, "run_1").unwrap(),
            "listen://0.0.0.0:43127/api/runner/v1/connect/run_1"
        );
        for port in ["43000", "43999", "65535"] {
            let mut args = base.clone();
            args.extend(["--listen-port".to_owned(), port.to_owned()]);
            assert_eq!(
                durable_connect_url(&args, "run_1").unwrap(),
                format!("listen://0.0.0.0:{port}/api/runner/v1/connect/run_1")
            );
        }
        for port in ["0", "65536", "-1", "invalid", ""] {
            let mut args = base.clone();
            args.extend(["--listen-port".to_owned(), port.to_owned()]);
            assert!(durable_connect_url(&args, "run_1").is_err());
        }
        assert!(durable_connect_url(&base, "another_run").is_err());
        let mut mixed = base.clone();
        mixed.extend([
            "--connect-url".to_owned(),
            "wss://example.test/connect".to_owned(),
        ]);
        assert!(durable_connect_url(&mixed, "run_1").is_err());

        let loopback: Vec<String> = [
            "--listen-address",
            "127.0.0.1",
            "--listen-port",
            "43128",
            "--listen-path",
            "/api/runner/v1/connect/run_1",
        ]
        .into_iter()
        .map(str::to_owned)
        .collect();
        assert_eq!(
            durable_connect_url(&loopback, "run_1").unwrap(),
            "listen://127.0.0.1:43128/api/runner/v1/connect/run_1"
        );
        for address in ["192.168.1.50", "127.0.0.2", "::1", "localhost"] {
            let invalid: Vec<String> = [
                "--listen-address",
                address,
                "--listen-port",
                "43128",
                "--listen-path",
                "/api/runner/v1/connect/run_1",
            ]
            .into_iter()
            .map(str::to_owned)
            .collect();
            assert!(durable_connect_url(&invalid, "run_1").is_err());
        }
    }

    #[test]
    fn legacy_source_mode_is_rejected_before_any_startup() {
        let error = run(&[
            "--listen-port".to_owned(),
            "1234".to_owned(),
            "--source-reconcile".to_owned(),
        ])
        .unwrap_err();
        assert!(error.to_string().contains("no longer supported"));
    }

    #[test]
    fn build_metadata_advertises_the_remote_transport_contract() {
        let metadata = build_metadata();
        assert_eq!(metadata["recoveryIntegrityVersion"], 1);
        assert!(metadata.get("sourceRecoveryVersion").is_none());
        assert!(metadata.get("codexSourceRecoveryVersion").is_none());
        assert_eq!(metadata["acpxRecoveryIntegrityVersion"], 1);
        assert!(metadata.get("acpxSourceRecoveryVersion").is_none());
        assert_eq!(metadata["opencodeRecoveryIntegrityVersion"], 1);
        assert!(metadata.get("opencodeSourceRecoveryVersion").is_none());
        assert!(metadata.get("hostedParkingVersion").is_none());
        assert!(metadata.get("releaseResumeVersion").is_none());
        if cfg!(unix) {
            assert_eq!(metadata["privateHostControlVersion"], 1);
        } else {
            assert!(metadata.get("privateHostControlVersion").is_none());
        }
        assert_eq!(metadata["schema"], RUNNERD_BUILD_METADATA_SCHEMA);
        assert_eq!(metadata["binaryContractVersion"], 2);
        assert_eq!(
            metadata["externalProviderCapabilities"],
            json!([
                "openai_dot_mcp",
                "grok_bot_mcp",
                "claude_duet_mcp",
                "muse_external_v1"
            ])
        );
        assert_eq!(
            metadata["durableSessionCapabilities"],
            json!(["unlimited_runtime", "connection_lease_renewal"])
        );
        assert_eq!(
            metadata["prpTransportModes"],
            json!([
                "dial_ws_loopback",
                "dial_wss",
                "listen_ws",
                "listen_ws_loopback"
            ])
        );
    }

    #[test]
    #[cfg(unix)]
    fn host_control_rejects_other_fds_before_bootstrap_or_provider_startup() {
        let args = vec!["--host-control-fd".to_owned(), "3".to_owned()];
        assert_eq!(
            run_durable(&args).unwrap_err().to_string(),
            "host control requires an inherited socket at fd 4"
        );
        assert_eq!(
            run(&args).unwrap_err().to_string(),
            "host control requires trusted durable runner startup"
        );
    }

    #[test]
    #[cfg(any(
        all(target_os = "macos", target_arch = "aarch64"),
        all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        )
    ))]
    fn candidate_startup_requires_a_complete_trusted_launch_profile() {
        let profiles: serde_json::Value =
            serde_json::from_str(include_str!("../../../../../acpx-profiles.json")).unwrap();
        let distributions: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../../antigravity-distributions.json"
        ))
        .unwrap();
        let (platform, architecture) = if cfg!(target_os = "macos") {
            ("darwin", "arm64")
        } else if cfg!(target_arch = "x86_64") {
            ("linux", "x64")
        } else {
            ("linux", "arm64")
        };
        let encoded = json!({
            "schema":"paperclip.acpx-candidate-admission.v1", "companyId":"company-1", "agent":"antigravity", "model":"exact-model",
            "profileDigest":profiles["profiles"]["antigravity"]["commandDigest"],
            "nativeClosureDigest":format!("sha256:{}",distributions["platforms"][format!("{platform}-{architecture}")]["closureSha256"].as_str().unwrap()),
            "platform":platform, "architecture":architecture, "expiresAt":std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64 + 60_000,
            "runId":"run-1", "normalizedSessionId":"session-1"
        }).to_string();
        let mut args = vec!["--acpx-candidate-admission-json".to_owned(), encoded];
        assert!(acpx_launch_profile(&args).is_err());
        assert!(run(&args).is_err());
        args.extend([
            "--acpx-launch-authority-digest".to_owned(),
            format!("sha256:{}", "a".repeat(64)),
            "--acpx-sidecar-command".to_owned(),
            "/qualified/node".to_owned(),
            "--acpx-sidecar-command-sha256".to_owned(),
            format!("sha256:{}", "b".repeat(64)),
            "--acpx-sidecar-script".to_owned(),
            "/qualified/sidecar.cjs".to_owned(),
            "--acpx-sidecar-script-sha256".to_owned(),
            format!("sha256:{}", "c".repeat(64)),
        ]);
        // Released Antigravity refuses any candidate startup grant even with a
        // complete launch profile.
        assert!(acpx_launch_profile(&args).is_err());
        assert!(acpx_launch_profile(&[]).unwrap().is_none());
    }

    #[test]
    fn pack_inventory_rejects_task_owned_roots_and_writable_aliases() {
        let directory =
            std::env::temp_dir().join(format!("pack-inventory-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&directory).unwrap();
        fs::write(directory.join("provider-pack.json"), "{}").unwrap();
        let args = vec![
            "--build-metadata".to_owned(),
            "--provider-pack-root".to_owned(),
            directory.to_string_lossy().into_owned(),
        ];
        let metadata = metadata_with_provider_packs(&args).unwrap();
        assert_eq!(metadata["providerPacks"][0]["immutable"], false);
        assert_eq!(
            metadata["providerPacks"][0]["manifest"],
            serde_json::Value::Null
        );
        #[cfg(unix)]
        {
            let alias = directory.join("alias");
            std::os::unix::fs::symlink("/usr", &alias).unwrap();
            assert_eq!(provider_pack_inventory(&alias)["immutable"], false);
            assert!(!protected_pack_path(&alias));
            assert!(!protected_pack_path(&directory));
        }
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn pack_metadata_requests_are_bounded_and_missing_packs_do_not_hide_runner_metadata() {
        for options in [
            vec!["--provider-pack-root"],
            vec!["--other", "/opt"],
            vec!["--provider-pack-root", "relative"],
            vec![
                "--provider-pack-root",
                "/a",
                "--provider-pack-root",
                "/b",
                "--provider-pack-root",
                "/c",
                "--provider-pack-root",
                "/d",
            ],
        ] {
            let mut args = vec!["--build-metadata".to_owned()];
            args.extend(options.into_iter().map(str::to_owned));
            assert!(metadata_with_provider_packs(&args).is_err());
        }
        let missing_root = if cfg!(windows) {
            r"C:\missing-provider-pack"
        } else {
            "/missing-provider-pack"
        };
        let metadata = metadata_with_provider_packs(&[
            "--build-metadata".to_owned(),
            "--provider-pack-root".to_owned(),
            missing_root.to_owned(),
        ])
        .unwrap();
        assert_eq!(metadata["binaryContractVersion"], 2);
        assert_eq!(
            metadata["providerPacks"][0]["manifest"],
            serde_json::Value::Null
        );
    }

    #[test]
    fn startup_installs_a_crypto_provider_before_tls_initialization() {
        let _ = run_main(vec!["--build-metadata".to_owned()]);
        assert!(rustls::crypto::CryptoProvider::get_default().is_some());

        // Startup is process-global. A repeated startup call must remain
        // safe when a provider was selected earlier in the process lifetime.
        let _ = run_main(vec!["--build-metadata".to_owned()]);
        let _ = rustls::ClientConfig::builder();
    }

    #[test]
    fn persistent_diagnostic_is_private_bounded_and_redacted() {
        let unique = format!(
            "paperclip-runnerd-diagnostic-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("test clock is after the Unix epoch")
                .as_nanos()
        );
        let directory = std::env::temp_dir().join(unique);
        fs::create_dir(&directory).expect("create diagnostic test directory");
        #[cfg(unix)]
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o700))
            .expect("make diagnostic test directory private");
        let path = directory.join("runnerd.stderr.log");
        fs::write(&path, "").expect("create runner diagnostic placeholder");
        #[cfg(unix)]
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))
            .expect("make runner diagnostic placeholder private");

        let diagnostic = format!(
            "OPENAI_API_KEY=raw-secret Authorization: Bearer another-secret {}",
            "x".repeat(RUNNER_DIAGNOSTIC_MAX_BYTES * 4)
        );
        persist_runner_diagnostic(&directory, &diagnostic)
            .expect("persist bounded runner diagnostic");

        let persisted = fs::read_to_string(&path).expect("read runner diagnostic");
        assert!(persisted.len() <= RUNNER_DIAGNOSTIC_MAX_BYTES);
        assert!(!persisted.contains("raw-secret"));
        assert!(!persisted.contains("another-secret"));
        assert!(persisted.contains("[REDACTED]"));
        #[cfg(unix)]
        assert_eq!(
            fs::metadata(&path)
                .expect("read runner diagnostic metadata")
                .permissions()
                .mode()
                & 0o777,
            0o600
        );

        fs::remove_dir_all(directory).expect("remove diagnostic test directory");
    }
}

fn main() -> ExitCode {
    run_main(std::env::args().skip(1).collect())
}
