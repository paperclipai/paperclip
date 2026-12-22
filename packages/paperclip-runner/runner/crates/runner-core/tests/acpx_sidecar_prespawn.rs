#![cfg(unix)]

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::Command as ProcessCommand;
use std::time::{Duration, Instant};

use paperclip_runner_core::acpx_provider_backend::AcpxCommandExecutor;
use paperclip_runner_core::durable::{
    AcpxLaunchProfile, Command, CommandExecutor, DurableRunnerConfig, QualifiedLaunchArtifact,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const PROFILE_DIGEST: &str =
    "sha256:443491f4e814501a5dc47347e4510e84faeec9c9382e2d4e53bfe69386d5aabc";

struct Fixture(PathBuf);
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn command(sequence: u64, kind: &str, payload: Value) -> Command {
    Command {
        schema: "paperclip.prp.command.v1".to_owned(),
        command_id: format!("command-{sequence}"),
        controller_seq: sequence,
        command_type: kind.to_owned(),
        issued_at: "2026-09-21T00:00:00.000Z".to_owned(),
        deadline_at: None,
        precondition: None,
        payload,
    }
}

fn wait_for_spawn_pid(spawn_log: &PathBuf, index: usize) -> u64 {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Ok(content) = fs::read_to_string(spawn_log) {
            if let Some(line) = content.lines().nth(index) {
                if let Ok(pid) = line.trim().parse::<u64>() {
                    return pid;
                }
            }
        }
        assert!(
            Instant::now() < deadline,
            "run.prepare did not pre-spawn sidecar #{index}"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn assert_process_exited(pid: u64) {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let alive = ProcessCommand::new("/bin/kill")
            .args(["-0", &pid.to_string()])
            .status()
            .map(|status| status.success())
            .unwrap_or(false);
        if !alive {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "pre-spawned sidecar pid {pid} remained alive"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn prepare_prespawns_sidecar_reused_by_cold_session_open_and_retires_on_close_or_shutdown() {
    let fixture =
        Fixture(std::env::temp_dir().join(format!("acpx-prespawn-{}", uuid::Uuid::new_v4())));
    fs::create_dir_all(&fixture.0).unwrap();
    fs::set_permissions(&fixture.0, fs::Permissions::from_mode(0o700)).unwrap();
    let real_sidecar = fixture.0.join("fake-sidecar-bin");
    fs::copy(env!("CARGO_BIN_EXE_fake-acpx-sidecar"), &real_sidecar).unwrap();
    fs::set_permissions(&real_sidecar, fs::Permissions::from_mode(0o700)).unwrap();

    let spawn_log = fixture.0.join("spawns.log");
    let wrapper = fixture.0.join("sidecar-wrapper");
    fs::write(
        &wrapper,
        format!(
            "#!/bin/sh\necho \"$$\" >> \"{}\"\nexec \"{}\" \"$@\"\n",
            spawn_log.display(),
            real_sidecar.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&wrapper, fs::Permissions::from_mode(0o700)).unwrap();
    let wrapper_sha = format!("sha256:{:x}", Sha256::digest(fs::read(&wrapper).unwrap()));
    let args = vec![
        "--mode".to_owned(),
        "suspend".to_owned(),
        "--profile-digest".to_owned(),
        PROFILE_DIGEST.to_owned(),
    ];
    let make_config = |state_dir: PathBuf, run_id: &str| DurableRunnerConfig {
        connect_url: "ws://127.0.0.1/runner".to_owned(),
        ca_bundle_path: None,
        state_dir,
        runner_instance_id: "runner-1".to_owned(),
        environment_lease_id: "lease-1".to_owned(),
        run_id: run_id.to_owned(),
        normalized_session_id: "session-1".to_owned(),
        turn_id: "turn-1".to_owned(),
        item_id: "item-1".to_owned(),
        runner_version: "0.0.0".to_owned(),
        runner_digest: format!("sha256:{}", "a".repeat(64)),
        acpx_launch_profile: Some(AcpxLaunchProfile {
            command: wrapper.clone(),
            args: args.clone(),
            artifacts: vec![QualifiedLaunchArtifact {
                path: wrapper.clone(),
                sha256: wrapper_sha.clone(),
            }],
            authority_digest: format!("sha256:{}", "d".repeat(64)),
            candidate_admission: None,
        }),
        opencode_launch_profile: None,
        cursor_cloud_launch_profile: None,
        max_outbox_bytes: 1024 * 1024,
        p0_reserve_bytes: 64 * 1024,
        max_frame_bytes: 1024 * 1024,
        reconnect_delay: Duration::from_millis(1),
        reconnect_grace: None,
        max_runtime: Duration::from_secs(30),
        turn_scoped: false,
        controller_silence: paperclip_runner_core::durable::DEFAULT_CONTROLLER_SILENCE,
    };
    let make_descriptor = |runtime_dir: &PathBuf, run_id: &str| {
        json!({
            "kind": "acpx", "provider": "acpx", "driver": "acpx_runtime",
            "providerVersion": "0.22.0", "agent": "codex", "model": "gpt-5.6-sol",
            "acpxVersion": "0.22.0", "agentServerPackage": "@agentclientprotocol/codex-acp",
            "agentServerVersion": "1.6.2", "agentRuntimePackage": "@openai/codex",
            "agentRuntimeVersion": "0.177.4", "commandDigest": PROFILE_DIGEST,
            "sidecarCommand": wrapper, "sidecarArgs": args, "runtimeDirectory": runtime_dir,
            "normalizedSessionId": "session-1", "runId": run_id, "cwd": runtime_dir,
            "instructions": "Complete the supplied work.",
            "permissionMode": "approve-all", "permissionModePinned": true,
        })
    };

    // 1. Cold run.prepare pre-spawns the sidecar and session.open reuses that exact PID.
    let state_open = fixture.0.join("open");
    fs::create_dir_all(&state_open).unwrap();
    fs::set_permissions(&state_open, fs::Permissions::from_mode(0o700)).unwrap();
    let config_open = make_config(state_open.clone(), "run-open");
    let mut executor = AcpxCommandExecutor::with_runner_config(&state_open, &config_open);
    executor
        .execute(&command(
            1,
            "run.prepare",
            json!({"provider": make_descriptor(&state_open, "run-open")}),
        ))
        .unwrap();
    let prefetched_pid = wait_for_spawn_pid(&spawn_log, 0);
    let opened = executor
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    assert_eq!(opened.result["processId"].as_u64(), Some(prefetched_pid));
    let logged_after_open = fs::read_to_string(&spawn_log).unwrap();
    assert_eq!(
        logged_after_open.lines().count(),
        1,
        "session.open must reuse the pre-spawned sidecar without double-spawning"
    );
    executor
        .execute(&command(3, "session.close", json!({})))
        .unwrap();
    executor.shutdown().unwrap();

    // 2. If session.close arrives before session.open, the pre-spawned sidecar exits before Drop.
    let state_close = fixture.0.join("close");
    fs::create_dir_all(&state_close).unwrap();
    fs::set_permissions(&state_close, fs::Permissions::from_mode(0o700)).unwrap();
    let config_close = make_config(state_close.clone(), "run-close");
    let mut closer = AcpxCommandExecutor::with_runner_config(&state_close, &config_close);
    closer
        .execute(&command(
            1,
            "run.prepare",
            json!({"provider": make_descriptor(&state_close, "run-close")}),
        ))
        .unwrap();
    let close_pid = wait_for_spawn_pid(&spawn_log, 1);
    let close_result = closer
        .execute(&command(2, "session.close", json!({})))
        .unwrap();
    assert_eq!(close_result.result["status"], "closed");
    assert_process_exited(close_pid);
    closer.shutdown().unwrap();

    // 3. If shutdown() runs before session.open, the pre-spawned sidecar exits before Drop.
    let state_shutdown = fixture.0.join("shutdown");
    fs::create_dir_all(&state_shutdown).unwrap();
    fs::set_permissions(&state_shutdown, fs::Permissions::from_mode(0o700)).unwrap();
    let config_shutdown = make_config(state_shutdown.clone(), "run-shutdown");
    let mut stopper = AcpxCommandExecutor::with_runner_config(&state_shutdown, &config_shutdown);
    stopper
        .execute(&command(
            1,
            "run.prepare",
            json!({"provider": make_descriptor(&state_shutdown, "run-shutdown")}),
        ))
        .unwrap();
    let shutdown_pid = wait_for_spawn_pid(&spawn_log, 2);
    stopper.shutdown().unwrap();
    assert_process_exited(shutdown_pid);
}
