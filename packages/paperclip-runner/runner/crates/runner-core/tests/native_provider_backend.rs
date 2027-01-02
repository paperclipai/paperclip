use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

use paperclip_runner_core::durable::{
    AcpxLaunchProfile, Command, CommandExecutor, CursorCloudLaunchProfile, DurableRunnerConfig,
    OpenCodeLaunchProfile, PolledEvent, QualifiedLaunchArtifact, PROVIDER_STATE_INCOMPATIBLE,
};
use paperclip_runner_core::native_provider_backend::NativeProviderCommandExecutor;
use paperclip_runner_core::provider_bridge::{authorized_tool_catalog_digest, AuthorizedTool};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const CODEX_ACPX_DIGEST: &str =
    "sha256:443491f4e814501a5dc47347e4510e84faeec9c9382e2d4e53bfe69386d5aabc";
const PI_ACPX_DIGEST: &str =
    "sha256:7ae4ee8a0428c609c529c731aff30ca51c77d4ec2f4f02629a4dfb14ee77aaab";

fn temporary_directory(label: &str) -> PathBuf {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let directory = std::env::temp_dir().join(format!(
        "paperclip-native-provider-{label}-{}-{nonce}",
        std::process::id()
    ));
    fs::create_dir_all(&directory).unwrap();
    #[cfg(unix)]
    fs::set_permissions(&directory, fs::Permissions::from_mode(0o700)).unwrap();
    directory
}

#[test]
#[cfg(unix)]
fn credential_observation_allows_fresh_acpx_session_startup() {
    let directory = temporary_directory("fresh-observed-acpx");
    let config = acpx_config(&directory, "turns-reserved-result-terminal");
    let mut prepare = prepare_payload(&directory, "codex");
    prepare["observeCredentials"] = json!(true);
    let runtime = directory.join("acpx-runtime");
    assert!(!runtime.exists());
    let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    let prepared = executor
        .execute(&command(1, "run.prepare", prepare))
        .unwrap();
    assert_eq!(prepared.result["status"], "prepared");
    assert_eq!(
        fs::metadata(&runtime).unwrap().permissions().mode() & 0o777,
        0o700
    );
    executor
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    executor.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
#[cfg(unix)]
fn credential_updates_replay_through_the_native_executor_until_durable_ack() {
    exercise_credential_updates(false);
}

#[test]
#[cfg(unix)]
fn hosted_park_refreshes_credentials_without_selecting_a_provider() {
    exercise_credential_updates(true);
}

#[cfg(unix)]
fn exercise_credential_updates(parking: bool) {
    let root = temporary_directory("credential-updates");
    let root = fs::canonicalize(root).unwrap();
    let auth = root.join("auth.json");
    let write_auth = |marker: &str| {
        fs::write(
            &auth,
            serde_json::to_vec(&json!({"tokens":{
                "account_id":"account", "access_token":format!("access-{marker}"),
                "refresh_token":format!("refresh-{marker}")
            }}))
            .unwrap(),
        )
        .unwrap();
        fs::set_permissions(&auth, fs::Permissions::from_mode(0o600)).unwrap();
    };
    let state_path = root.join("credential-observer-state.json");
    fs::write(&state_path, serde_json::to_vec(&json!({
        "schema":"paperclip.runner.credential-observer.v1", "sessionId":"session-1",
        "provider":"codex", "path":auth, "snapshot":null, "revision":0, "armed":true, "pending":null
    })).unwrap()).unwrap();
    fs::set_permissions(&state_path, fs::Permissions::from_mode(0o600)).unwrap();
    let runner_config = config(&root);
    write_auth("initial");
    let mut executor = NativeProviderCommandExecutor::with_runner_config(&root, &runner_config);
    assert!(executor.poll_events().unwrap().is_empty());
    write_auth("refreshed");
    if parking {
        assert!(!executor.host_park_ready().unwrap());
    } else {
        let _ = executor.execute(&Command {
            schema: "paperclip.prp.command.v1".to_owned(),
            command_id: "close-unselected".to_owned(),
            controller_seq: 1,
            command_type: "session.close".to_owned(),
            issued_at: "2026-10-15T12:00:00.000Z".to_owned(),
            deadline_at: None,
            precondition: None,
            payload: json!({}),
        });
    }
    assert!(!root.join("codex-provider-state.json").exists());
    let updates = executor.retained_events().unwrap();
    assert_eq!(updates.len(), 1);
    assert_eq!(updates[0].event_type, "auth.credentials.updated");
    assert_eq!(
        updates[0].priority,
        paperclip_runner_core::durable::EventPriority::P0
    );
    drop(executor);
    let mut resumed = NativeProviderCommandExecutor::with_runner_config(&root, &runner_config);
    assert_eq!(resumed.poll_events().unwrap(), updates);
    assert_eq!(resumed.retained_runner_events().unwrap(), updates);
    resumed.acknowledge_events(1).unwrap();
    assert!(resumed.poll_events().unwrap().is_empty());
    fs::remove_dir_all(root).unwrap();
}

fn config(state_dir: &Path) -> DurableRunnerConfig {
    DurableRunnerConfig {
        connect_url: "ws://127.0.0.1/runner".to_owned(),
        ca_bundle_path: None,
        state_dir: state_dir.to_owned(),
        runner_instance_id: "runner-1".to_owned(),
        environment_lease_id: "lease-1".to_owned(),
        run_id: "run-1".to_owned(),
        normalized_session_id: "session-1".to_owned(),
        turn_id: "turn-1".to_owned(),
        item_id: "item-1".to_owned(),
        runner_version: "0.0.0".to_owned(),
        runner_digest: "sha256:test".to_owned(),
        acpx_launch_profile: None,
        opencode_launch_profile: None,
        cursor_cloud_launch_profile: None,
        max_outbox_bytes: 1024 * 1024,
        p0_reserve_bytes: 64 * 1024,
        max_frame_bytes: 1024 * 1024,
        reconnect_delay: Duration::from_millis(1),
        reconnect_grace: None,
        max_runtime: Duration::from_secs(60),
        turn_scoped: false,
        controller_silence: paperclip_runner_core::durable::DEFAULT_CONTROLLER_SILENCE,
    }
}

fn acpx_config(state_dir: &Path, mode: &str) -> DurableRunnerConfig {
    let mut config = config(state_dir);
    let command = PathBuf::from(env!("CARGO_BIN_EXE_fake-acpx-sidecar"));
    config.acpx_launch_profile = Some(AcpxLaunchProfile {
        candidate_admission: None,
        authority_digest: format!("sha256:{}", "d".repeat(64)),
        command: command.clone(),
        args: vec![
            "--mode".to_owned(),
            mode.to_owned(),
            "--profile-digest".to_owned(),
            CODEX_ACPX_DIGEST.to_owned(),
        ],
        artifacts: vec![QualifiedLaunchArtifact {
            sha256: format!("sha256:{:x}", Sha256::digest(fs::read(&command).unwrap())),
            path: command,
        }],
    });
    config
}

#[cfg(any(
    all(target_os = "macos", target_arch = "aarch64"),
    all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    )
))]
fn antigravity_fixture(
    directory: &Path,
    with_candidate_admission: bool,
) -> (DurableRunnerConfig, Value) {
    use paperclip_runner_core::acpx_candidate_admission::AcpxCandidateAdmission;
    let profiles: Value =
        serde_json::from_str(include_str!("../../../../acpx-profiles.json")).unwrap();
    let distributions: Value =
        serde_json::from_str(include_str!("../../../../antigravity-distributions.json")).unwrap();
    let profile = &profiles["profiles"]["antigravity"];
    let (platform, architecture) = if cfg!(target_os = "macos") {
        ("darwin", "arm64")
    } else if cfg!(target_arch = "x86_64") {
        ("linux", "x64")
    } else {
        ("linux", "arm64")
    };
    let digest = profile["commandDigest"].as_str().unwrap().to_owned();
    let mut config = acpx_config(directory, "turns-reserved-result-terminal");
    let launch = config.acpx_launch_profile.as_mut().unwrap();
    *launch.args.last_mut().unwrap() = digest.clone();
    if with_candidate_admission {
        let closure = format!(
            "sha256:{}",
            distributions["platforms"][format!("{platform}-{architecture}")]["closureSha256"]
                .as_str()
                .unwrap()
        );
        let expires_at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64
            + 60_000;
        let encoded = json!({
            "schema":"paperclip.acpx-candidate-admission.v1", "companyId":"company-1",
            "agent":"antigravity", "model":"explicit-test-model", "profileDigest":digest,
            "nativeClosureDigest":closure, "platform":platform, "architecture":architecture,
            "expiresAt":expires_at, "runId":"run-1", "normalizedSessionId":"session-1"
        })
        .to_string();
        assert!(
            AcpxCandidateAdmission::parse_json(&encoded).is_err(),
            "released Antigravity profile must reject candidate grants at parse_json"
        );
        launch.candidate_admission = Some(AcpxCandidateAdmission {
            schema: "paperclip.acpx-candidate-admission.v1".to_owned(),
            company_id: "company-1".to_owned(),
            agent: "antigravity".to_owned(),
            model: "explicit-test-model".to_owned(),
            profile_digest: digest,
            native_closure_digest: closure,
            platform: platform.to_owned(),
            architecture: architecture.to_owned(),
            expires_at,
            run_id: "run-1".to_owned(),
            normalized_session_id: "session-1".to_owned(),
        });
    }
    let mut payload = prepare_payload(directory, "antigravity");
    let provider = &mut payload["provider"];
    for field in [
        "agentServerPackage",
        "agentServerVersion",
        "agentRuntimePackage",
        "agentRuntimeVersion",
        "commandDigest",
    ] {
        provider[field] = profile[field].clone();
    }
    provider["sidecarArgs"] = json!(launch.args);
    provider["providerPolicy"] = json!({"readOnly":true});
    (config, payload)
}

#[test]
#[cfg(any(
    all(target_os = "macos", target_arch = "aarch64"),
    all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    )
))]
fn candidate_cannot_change_provider_kind_or_adopt_prior_activation() {
    let directory = temporary_directory("candidate-provider-authority");
    let (config, mut payload) = antigravity_fixture(&directory, true);
    for kind in [
        "codex",
        "opencode",
        "openai_dot",
        "grok_bot",
        "claude_duet",
        "muse",
        "claude_managed",
        "aws_agentcore",
    ] {
        let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
        let error = executor
            .execute(&command(
                1,
                "run.prepare",
                json!({"provider":{"kind":kind}}),
            ))
            .unwrap_err();
        assert!(
            error
                .to_string()
                .contains("cannot authorize another provider kind"),
            "{kind}: {error}"
        );
        assert!(!directory.join("acpx-runtime").exists());
    }
    payload["paperclipNextAuthority"] = json!({});
    let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    let attach_error = executor
        .execute(&command(1, "run.attach", payload))
        .unwrap_err()
        .to_string();
    assert!(
        attach_error.contains("cannot rotate a live runner authority")
            || attach_error
                .contains("ACPX candidate admission is missing, expired, or does not match"),
        "unexpected run.attach error: {attach_error}"
    );
    assert!(!directory.join("acpx-provider-state.json").exists());
    fs::write(directory.join("codex-provider-state.json"), b"{}").unwrap();
    let mut recovered = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    assert!(recovered
        .poll_events()
        .unwrap_err()
        .to_string()
        .contains("cannot adopt a prior durable runner activation"));
    fs::remove_dir_all(directory).unwrap();
}

#[test]
#[cfg(any(
    all(target_os = "macos", target_arch = "aarch64"),
    all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    )
))]
fn qualified_antigravity_session_opens_without_candidate_grant_and_suspends_cleanly() {
    let directory = temporary_directory("antigravity-qualified-session");
    let (stale_config, stale_payload) = antigravity_fixture(&directory, true);
    let mut stale_executor =
        NativeProviderCommandExecutor::with_runner_config(&directory, &stale_config);
    assert!(stale_executor
        .execute(&command(1, "run.prepare", stale_payload))
        .is_err());

    let (config, payload) = antigravity_fixture(&directory, false);
    let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    executor
        .execute(&command(1, "run.prepare", payload))
        .unwrap();
    let opened = executor
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    assert_eq!(opened.result["status"], "started");
    let suspended = executor
        .execute(&command(3, "runner.suspend", json!({})))
        .unwrap();
    assert_eq!(suspended.result["status"], "completed");
    let state: Value =
        serde_json::from_slice(&fs::read(directory.join("acpx-provider-state.json")).unwrap())
            .unwrap();
    assert_eq!(state["lifecycle"], "suspended");
    executor.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

fn pi_acpx_config(state_dir: &Path, mode: &str) -> DurableRunnerConfig {
    let mut config = acpx_config(state_dir, mode);
    *config
        .acpx_launch_profile
        .as_mut()
        .unwrap()
        .args
        .last_mut()
        .unwrap() = PI_ACPX_DIGEST.to_owned();
    config
}

fn qualified_artifact(path: PathBuf) -> QualifiedLaunchArtifact {
    QualifiedLaunchArtifact {
        sha256: format!("sha256:{:x}", Sha256::digest(fs::read(&path).unwrap())),
        path,
    }
}

fn opencode_config(state_dir: &Path) -> DurableRunnerConfig {
    let command = state_dir.join("qualified-opencode-proxy-command");
    let proxy_script = state_dir.join("qualified-opencode-proxy-script");
    let executable = state_dir.join("qualified-opencode-executable");
    fs::write(
        &command,
        "#!/bin/sh\nproxy=\"$1\"\nshift\nexec /bin/sh \"$proxy\" \"$@\"\n",
    )
    .unwrap();
    fs::write(
        &proxy_script,
        format!(
            "#!/bin/sh\nexec '{}' --state-file '{}' --call-log '{}' --require-completion-contract\n",
            env!("CARGO_BIN_EXE_fake-codex-app-server"),
            state_dir.join("fake-opencode-state.json").display(),
            state_dir.join("fake-opencode-calls.log").display(),
        ),
    )
    .unwrap();
    fs::write(&executable, "qualified OpenCode test executable\n").unwrap();
    #[cfg(unix)]
    for path in [&command, &proxy_script, &executable] {
        fs::set_permissions(path, fs::Permissions::from_mode(0o500)).unwrap();
    }
    let mut config = config(state_dir);
    config.opencode_launch_profile = Some(OpenCodeLaunchProfile {
        command: qualified_artifact(command),
        proxy_script: qualified_artifact(proxy_script),
        executable: qualified_artifact(executable),
    });
    config
}

fn cursor_cloud_config(state_dir: &Path) -> DurableRunnerConfig {
    cursor_cloud_config_with_args(state_dir, "")
}

fn cursor_cloud_config_with_args(state_dir: &Path, extra_args: &str) -> DurableRunnerConfig {
    let command = state_dir.join("qualified-cursor-cloud-proxy-command");
    let proxy_script = state_dir.join("qualified-cursor-cloud-proxy-script");
    fs::write(
        &command,
        "#!/bin/sh\nproxy=\"$1\"\nshift\nexec /bin/sh \"$proxy\" \"$@\"\n",
    )
    .unwrap();
    fs::write(
        &proxy_script,
        format!(
        "#!/bin/sh\nexec '{}' --state-file '{}' --call-log '{}' --require-completion-contract --durable-turn-ids --cursor-cloud-shutdown {}\n",
        env!("CARGO_BIN_EXE_fake-codex-app-server"),
        state_dir.join("fake-cursor-cloud-state.json").display(),
        state_dir.join("fake-cursor-cloud-calls.log").display(),
        extra_args,
    ),
    )
    .unwrap();
    #[cfg(unix)]
    for path in [&command, &proxy_script] {
        fs::set_permissions(path, fs::Permissions::from_mode(0o500)).unwrap();
    }
    let mut config = config(state_dir);
    config.cursor_cloud_launch_profile = Some(CursorCloudLaunchProfile {
        command: qualified_artifact(command),
        proxy_script: qualified_artifact(proxy_script),
    });
    config
}

fn cursor_cloud_prepare_payload(directory: &Path) -> Value {
    let mut payload = opencode_prepare_payload(directory);
    payload["provider"] = json!({
        "kind": "cursor_cloud", "provider": "cursor_cloud", "driver": "cursor_cloud_api",
        "providerVersion": "cursor-cloud-v1",
        "command": directory.join("qualified-cursor-cloud-proxy-command"),
        "args": [directory.join("qualified-cursor-cloud-proxy-script")],
        "cwd": directory, "model": "caller-selected-model", "approvalPolicy": "never",
        "instructions": "Complete the supplied task.", "conversationMode": "prepared",
    });
    payload
}

fn opencode_call_count(state_dir: &Path, method: &str) -> usize {
    fs::read_to_string(state_dir.join("fake-opencode-calls.log"))
        .unwrap_or_default()
        .lines()
        .filter(|line| *line == method)
        .count()
}

fn assert_valid_terminal(payload: &Value) {
    let schema: Value = serde_json::from_str(include_str!(
        "../../../../protocol/schemas/terminal.schema.json"
    ))
    .unwrap();
    let stop_reason: Value = serde_json::from_str(include_str!(
        "../../../../protocol/schemas/stop-reason.schema.json"
    ))
    .unwrap();
    let registry = jsonschema::Registry::new()
        .add(
            "https://paperclip.dev/schemas/prp/v1/stop-reason.schema.json",
            stop_reason,
        )
        .unwrap()
        .prepare()
        .unwrap();
    let validator = jsonschema::options()
        .with_registry(&registry)
        .build(&schema)
        .unwrap();
    validator.validate(payload).unwrap();
}

fn command(sequence: u64, command_type: &str, payload: Value) -> Command {
    Command {
        schema: "paperclip.prp.command.v1".to_owned(),
        command_id: format!("command-{sequence}"),
        controller_seq: sequence,
        command_type: command_type.to_owned(),
        issued_at: "2026-09-01T00:00:00.000Z".to_owned(),
        deadline_at: None,
        precondition: None,
        payload,
    }
}

fn prepare_payload(directory: &Path, agent: &str) -> Value {
    prepare_payload_with_mode(directory, agent, "turns-reserved-result-terminal")
}

fn prepare_payload_with_mode(directory: &Path, agent: &str, mode: &str) -> Value {
    let operations = Vec::new();
    let (runtime_package, runtime_version) = if agent == "codex" {
        (json!("@openai/codex"), json!("0.177.4"))
    } else {
        (Value::Null, Value::Null)
    };
    json!({
        "authorizedTools": {
            "schema": "paperclip.runner.authorized-tools.v1",
            "schemaVersion": 1,
            "catalogDigest": authorized_tool_catalog_digest(&operations).unwrap(),
            "operations": operations,
        },
        "provider": {
            "kind": "acpx",
            "provider": "acpx",
            "driver": "acpx_runtime",
            "providerVersion": "0.22.0",
            "agent": agent,
            "model": "explicit-test-model",
            "acpxVersion": "0.22.0",
            "agentServerPackage": "@agentclientprotocol/codex-acp",
            "agentServerVersion": "1.6.2",
            "agentRuntimePackage": runtime_package,
            "agentRuntimeVersion": runtime_version,
            "commandDigest": CODEX_ACPX_DIGEST,
            "sidecarCommand": env!("CARGO_BIN_EXE_fake-acpx-sidecar"),
            "sidecarArgs": [
                "--mode",
                mode,
                "--profile-digest",
                CODEX_ACPX_DIGEST,
            ],
            "runtimeDirectory": directory.join("acpx-runtime"),
            "normalizedSessionId": "session-1",
            "runId": "run-1",
            "cwd": directory,
            "instructions": "Complete the supplied task and report the semantic result.",
            "permissionMode": "approve-reads",
            "permissionModePinned": true,
            "runtimeContext": null,
        },
    })
}

fn pi_prepare_payload(directory: &Path, mode: &str) -> Value {
    let mut payload = prepare_payload_with_mode(directory, "pi", mode);
    let provider = &mut payload["provider"];
    provider["agentServerPackage"] = json!("pi-acp");
    provider["agentServerVersion"] = json!("0.0.33");
    provider["agentRuntimePackage"] = json!("@earendil-works/pi-coding-agent");
    provider["agentRuntimeVersion"] = json!("1.7.0");
    provider["commandDigest"] = json!(PI_ACPX_DIGEST);
    provider["sidecarArgs"][3] = json!(PI_ACPX_DIGEST);
    provider["providerPolicy"] = json!({"readOnly":true});
    provider["piThinkingLevel"] = json!("low");
    payload
}

fn pending_acpx_runtime_request(
    directory: &Path,
    mode: &str,
) -> (
    NativeProviderCommandExecutor,
    DurableRunnerConfig,
    String,
    u32,
) {
    let mut config = acpx_config(directory, mode);
    let mut payload = prepare_payload_with_mode(directory, "codex", mode);
    if mode.starts_with("permissions-") {
        // Codex's pinned runner policy does not allow interactive ACP permissions.
        let digest = "sha256:9d73d1f0f121fb96cc8badb28c22d5bff02d8582eb2e40360a81c189e1b9422a";
        *config
            .acpx_launch_profile
            .as_mut()
            .unwrap()
            .args
            .last_mut()
            .unwrap() = digest.into();
        let provider = &mut payload["provider"];
        provider["agent"] = json!("claude");
        provider["agentServerPackage"] = json!("@agentclientprotocol/claude-agent-acp");
        provider["agentServerVersion"] = json!("0.73.0");
        provider["agentRuntimePackage"] = json!("@anthropic-ai/claude-agent-sdk");
        provider["agentRuntimeVersion"] = json!("0.3.354");
        provider["commandDigest"] = json!(digest);
        provider["sidecarArgs"][3] = json!(digest);
    } else {
        let operations = vec![AuthorizedTool {
            operation_id: "issues.read".into(),
            version: 1,
            description: "Read an issue.".into(),
            input_schema: json!({"type":"object"}),
            response_schema: json!({"type":"object"}),
        }];
        payload["authorizedTools"]["catalogDigest"] =
            json!(authorized_tool_catalog_digest(&operations).unwrap());
        payload["authorizedTools"]["operations"] = json!(operations);
    }
    let mut executor = NativeProviderCommandExecutor::with_runner_config(directory, &config);
    executor
        .execute(&command(1, "run.prepare", payload))
        .unwrap();
    let opened = executor
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    let process_id = opened.result["processId"].as_u64().unwrap() as u32;
    executor
        .execute(&command(
            3,
            "turn.start",
            json!({"text":"Ask before continuing", "turnId":"turn-1"}),
        ))
        .unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    loop {
        let events = executor.poll_events().unwrap();
        let request_id = events
            .iter()
            .find(|event| event.event_type == "runtime_request.created")
            .and_then(|event| event.payload.pointer("/request/requestId"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        executor.acknowledge_events(events.len()).unwrap();
        if let Some(request_id) = request_id {
            return (executor, config, request_id, process_id);
        }
        assert!(
            std::time::Instant::now() < deadline,
            "request was not presented"
        );
    }
}

fn acpx_runtime_resolution(mode: &str, request_id: &str) -> Value {
    json!({"requestId":request_id, "turnId":"turn-1", "resolution":
        if mode.starts_with("permissions-") { json!({"action":"accept"}) }
        else { json!({"action":"submit", "response":{"schema":"paperclip.question_response.v1",
            "answers":{"target":{"selectedOptionIds":["first"]}}}}) }
    })
}

/// A turn lost to a runner restart is recorded once as a recoverable loss.
fn assert_restart_lost_turn(events: &[PolledEvent]) {
    let lost = events
        .iter()
        .filter(|event| event.event_type == "turn.failed")
        .collect::<Vec<_>>();
    assert_eq!(lost.len(), 1);
    assert_eq!(
        lost[0].payload["error"]["code"],
        "provider_turn_lost_on_restore"
    );
    assert_eq!(lost[0].payload["error"]["recoverable"], true);
    assert!(!events
        .iter()
        .any(|event| event.event_type == "run.terminal"));
}

/// Restarting the restored, idle session again replays no turn or request.
fn assert_no_replayed_turn_or_request(events: &[PolledEvent]) {
    assert!(events
        .iter()
        .all(|event| event.event_type == "session.resumed"));
}

fn shutdown_recovered_acpx_fixture(executor: &mut NativeProviderCommandExecutor, directory: &Path) {
    executor.shutdown().unwrap();
    let persisted: Value =
        serde_json::from_slice(&fs::read(directory.join("acpx-provider-state.json")).unwrap())
            .unwrap();
    assert_eq!(persisted["providerExitUnconfirmed"], false);
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn acpx_response_delivery_survives_crash_before_journaling_without_replaying_the_response() {
    for mode in [
        "permissions-interactive",
        "resolutions",
        "resolutions-projected-id",
    ] {
        let directory = temporary_directory(mode);
        let (mut executor, config, request_id, _) = pending_acpx_runtime_request(&directory, mode);
        let resolve = command(
            4,
            "request.resolve",
            acpx_runtime_resolution(mode, &request_id),
        );
        let delivered = executor.execute(&resolve).unwrap();
        assert_eq!(delivered.result["status"], "delivered");
        assert!(
            delivered.events.is_empty(),
            "settlement must use the durable provider outbox"
        );
        let persisted: Value =
            serde_json::from_slice(&fs::read(directory.join("acpx-provider-state.json")).unwrap())
                .unwrap();
        assert!(persisted["pendingRuntimeRequests"]
            .get(&request_id)
            .is_none());
        let retained = executor.retained_events().unwrap();
        assert_eq!(retained.len(), 1);
        assert_eq!(retained[0].event_type, "runtime_request.resolved");
        assert_eq!(retained[0].payload["requestId"], request_id);
        assert_eq!(
            persisted["pendingEvents"][0]["executorEventId"],
            retained[0].executor_event_id
        );
        assert!(executor
            .execute(&command(5, "request.resolve", resolve.payload.clone()))
            .is_err());
        assert_eq!(executor.retained_events().unwrap(), retained);

        // Simulate death after the sidecar ACK/state fsync, before the runner
        // journals this event or acknowledges the provider's retained prefix.
        drop(executor);
        let mut recovered = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
        let events = recovered.poll_events().unwrap();
        assert_eq!(events[0], retained[0]);
        assert_eq!(
            events
                .iter()
                .filter(|event| event.event_type.starts_with("runtime_request."))
                .count(),
            1
        );
        assert!(recovered
            .execute(&command(6, "request.resolve", resolve.payload))
            .is_err());
        assert_eq!(recovered.poll_events().unwrap(), events);
        // The lost turn's conversation is restored for one continuation. Its
        // outcome is a recoverable restart loss; the response is not replayed.
        assert_eq!(
            recovered
                .execute(&command(7, "session.snapshot", json!({})))
                .unwrap()
                .result["status"],
            "session_open"
        );
        assert_restart_lost_turn(&events);
        // Polling is not an ACK; only the journal's ACK retires the event.
        recovered.acknowledge_events(events.len()).unwrap();
        assert!(recovered.poll_events().unwrap().is_empty());
        drop(recovered);
        let mut recovered_again =
            NativeProviderCommandExecutor::with_runner_config(&directory, &config);
        assert_no_replayed_turn_or_request(&recovered_again.poll_events().unwrap());
        shutdown_recovered_acpx_fixture(&mut recovered_again, &directory);
        fs::remove_dir_all(directory).unwrap();
    }
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn acpx_delivered_response_is_acknowledged_once_before_session_close() {
    for mode in ["permissions-interactive", "resolutions"] {
        let directory = temporary_directory("response-ack");
        let (mut executor, _, request_id, _) = pending_acpx_runtime_request(&directory, mode);
        let response = acpx_runtime_resolution(mode, &request_id);
        executor
            .execute(&command(4, "request.resolve", response.clone()))
            .unwrap();
        let events = executor.poll_events().unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].event_type, "runtime_request.resolved");
        assert_eq!(executor.poll_events().unwrap(), events);
        executor.acknowledge_events(1).unwrap();
        assert!(executor
            .execute(&command(5, "request.resolve", response))
            .is_err());
        executor
            .execute(&command(6, "session.close", json!({})))
            .unwrap();
        assert!(
            executor.poll_events().unwrap().is_empty(),
            "close must not expire a delivered request"
        );
        executor.shutdown().unwrap();
        fs::remove_dir_all(directory).unwrap();
    }
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn acpx_uncommitted_delivery_expires_after_failed_state_write_without_replay() {
    for mode in ["permissions-interactive", "resolutions"] {
        let directory = temporary_directory("response-save-failure");
        let (mut executor, config, request_id, process_id) =
            pending_acpx_runtime_request(&directory, mode);
        let state_path = directory.join("acpx-provider-state.json");
        let previous_path = directory.join("previous-state.json");
        let previous = fs::read(&state_path).unwrap();
        fs::rename(&state_path, &previous_path).unwrap();
        // Force the atomic state replacement to fail after the real sidecar
        // has acknowledged delivery, without adding production fault hooks.
        fs::create_dir(&state_path).unwrap();
        let response = acpx_runtime_resolution(mode, &request_id);
        let error = executor
            .execute(&command(4, "request.resolve", response.clone()))
            .unwrap_err();
        assert!(error
            .to_string()
            .contains("atomically replace ACPX provider state"));
        assert_eq!(fs::read(&previous_path).unwrap(), previous);
        // Neither ordinary polling nor the explicit drain/ACK path may publish
        // a delivered response whose settlement failed to persist.
        for result in [
            executor.retained_events().map(|_| ()),
            executor.poll_events().map(|_| ()),
            executor.acknowledge_events(0),
            executor.acknowledge_events(1),
            executor
                .execute(&command(5, "runner.drain", json!({})))
                .map(|_| ()),
            executor
                .execute(&command(6, "request.resolve", response.clone()))
                .map(|_| ()),
            executor.shutdown(),
        ] {
            assert_eq!(result.unwrap_err().to_string(), error.to_string());
        }
        #[cfg(unix)]
        assert!(
            !std::process::Command::new("kill")
                .args(["-0", &process_id.to_string()])
                .env_clear()
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .unwrap()
                .success(),
            "failed durable cleanup must still reap the owned sidecar"
        );
        assert_eq!(fs::read(&previous_path).unwrap(), previous);
        fs::remove_dir(&state_path).unwrap();
        fs::rename(&previous_path, &state_path).unwrap();
        // Repairing the file path does not authorize this uncertain executor
        // to resume, retry an approval, or overwrite the recovery snapshot.
        assert!(executor.poll_events().is_err());
        assert!(executor.retained_events().is_err());
        assert!(executor.shutdown().is_err());
        assert_eq!(fs::read(&state_path).unwrap(), previous);
        drop(executor);

        let mut recovered = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
        let events = recovered.poll_events().unwrap();
        let requests: Vec<_> = events
            .iter()
            .filter(|event| event.event_type.starts_with("runtime_request."))
            .collect();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].event_type, "runtime_request.expired");
        assert_eq!(requests[0].payload["requestId"], request_id);
        assert_eq!(requests[0].payload["replayAllowed"], false);
        assert!(recovered
            .execute(&command(5, "request.resolve", response))
            .is_err());
        assert_eq!(recovered.poll_events().unwrap(), events);
        recovered.acknowledge_events(events.len()).unwrap();
        shutdown_recovered_acpx_fixture(&mut recovered, &directory);
        fs::remove_dir_all(directory).unwrap();
    }
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn acpx_failed_settlement_ack_replays_the_same_delivered_event_without_expiry() {
    for mode in ["permissions-interactive", "resolutions"] {
        let directory = temporary_directory("response-ack-save-failure");
        let (mut executor, config, request_id, _) = pending_acpx_runtime_request(&directory, mode);
        let response = acpx_runtime_resolution(mode, &request_id);
        executor
            .execute(&command(4, "request.resolve", response.clone()))
            .unwrap();
        let committed = executor.poll_events().unwrap();
        assert_eq!(committed.len(), 1);
        assert_eq!(committed[0].event_type, "runtime_request.resolved");
        let state_path = directory.join("acpx-provider-state.json");
        let previous_path = directory.join("previous-state.json");
        let previous = fs::read(&state_path).unwrap();
        fs::rename(&state_path, &previous_path).unwrap();
        fs::create_dir(&state_path).unwrap();
        // The journal has committed this executorEventId, but retiring the
        // provider's retained prefix must not escape a failed state write.
        let error = executor.acknowledge_events(1).unwrap_err();
        assert!(error
            .to_string()
            .contains("atomically replace ACPX provider state"));
        for result in [
            executor.retained_events().map(|_| ()),
            executor.poll_events().map(|_| ()),
            executor.acknowledge_events(0),
            executor
                .execute(&command(5, "request.resolve", response.clone()))
                .map(|_| ()),
            executor.shutdown(),
        ] {
            assert_eq!(result.unwrap_err().to_string(), error.to_string());
        }
        assert_eq!(fs::read(&previous_path).unwrap(), previous);
        fs::remove_dir(&state_path).unwrap();
        fs::rename(&previous_path, &state_path).unwrap();
        drop(executor);

        let mut recovered = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
        let events = recovered.poll_events().unwrap();
        assert_eq!(events[0], committed[0]);
        assert_eq!(
            events
                .iter()
                .filter(|event| event.event_type.starts_with("runtime_request."))
                .count(),
            1
        );
        assert!(recovered
            .execute(&command(6, "request.resolve", response))
            .is_err());
        assert_eq!(recovered.poll_events().unwrap(), events);
        assert_restart_lost_turn(&events);
        recovered.acknowledge_events(events.len()).unwrap();
        assert!(recovered.poll_events().unwrap().is_empty());
        shutdown_recovered_acpx_fixture(&mut recovered, &directory);
        drop(recovered);
        let mut recovered_again =
            NativeProviderCommandExecutor::with_runner_config(&directory, &config);
        assert_no_replayed_turn_or_request(&recovered_again.poll_events().unwrap());
        shutdown_recovered_acpx_fixture(&mut recovered_again, &directory);
        fs::remove_dir_all(directory).unwrap();
    }
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn acpx_uncommitted_expiry_and_cancellation_cannot_escape_through_poll_or_drain() {
    for (mode, close) in [
        ("permissions-wrong-ack", false),
        ("permissions-interactive", true),
        ("resolutions", true),
    ] {
        let directory = temporary_directory("expiry-save-failure");
        let (mut executor, config, request_id, _) = pending_acpx_runtime_request(&directory, mode);
        let state_path = directory.join("acpx-provider-state.json");
        let previous_path = directory.join("previous-state.json");
        let previous = fs::read(&state_path).unwrap();
        fs::rename(&state_path, &previous_path).unwrap();
        fs::create_dir(&state_path).unwrap();
        let response = acpx_runtime_resolution(mode, &request_id);
        let error = if close {
            executor
                .execute(&command(4, "session.close", json!({})))
                .unwrap_err()
        } else {
            assert!(executor
                .execute(&command(4, "request.resolve", response.clone()))
                .unwrap_err()
                .to_string()
                .contains("did not confirm permission resolution"));
            executor.poll_events().unwrap_err()
        };
        assert!(error
            .to_string()
            .contains("atomically replace ACPX provider state"));
        for result in [
            executor.retained_events().map(|_| ()),
            executor.poll_events().map(|_| ()),
            executor.acknowledge_events(1),
            executor
                .execute(&command(5, "runner.drain", json!({})))
                .map(|_| ()),
            executor
                .execute(&command(6, "request.resolve", response.clone()))
                .map(|_| ()),
            executor.shutdown(),
        ] {
            assert_eq!(result.unwrap_err().to_string(), error.to_string());
        }
        assert_eq!(fs::read(&previous_path).unwrap(), previous);
        fs::remove_dir(&state_path).unwrap();
        fs::rename(&previous_path, &state_path).unwrap();
        assert!(executor.shutdown().is_err());
        assert_eq!(fs::read(&state_path).unwrap(), previous);
        drop(executor);

        let mut recovered = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
        let events = recovered.poll_events().unwrap();
        let settlements: Vec<_> = events
            .iter()
            .filter(|event| event.event_type.starts_with("runtime_request."))
            .collect();
        assert_eq!(settlements.len(), 1);
        assert_eq!(settlements[0].event_type, "runtime_request.expired");
        assert_eq!(settlements[0].payload["requestId"], request_id);
        assert_eq!(settlements[0].payload["replayAllowed"], false);
        assert!(recovered
            .execute(&command(7, "request.resolve", response))
            .is_err());
        assert_eq!(recovered.poll_events().unwrap(), events);
        recovered.acknowledge_events(events.len()).unwrap();
        shutdown_recovered_acpx_fixture(&mut recovered, &directory);
        fs::remove_dir_all(directory).unwrap();
    }
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn acpx_failed_or_cancelled_responses_retain_one_durable_settlement() {
    for (mode, close) in [
        ("permissions-wrong-ack", false),
        ("permissions-interactive", true),
        ("resolutions", true),
    ] {
        let directory = temporary_directory("response-expiry");
        let (mut executor, config, request_id, _) = pending_acpx_runtime_request(&directory, mode);
        if close {
            executor
                .execute(&command(4, "session.close", json!({})))
                .unwrap();
        } else {
            let error = executor
                .execute(&command(
                    4,
                    "request.resolve",
                    acpx_runtime_resolution(mode, &request_id),
                ))
                .unwrap_err();
            assert!(error
                .to_string()
                .contains("did not confirm permission resolution"));
        }
        let events = executor.poll_events().unwrap();
        let requests: Vec<_> = events
            .iter()
            .filter(|event| event.event_type.starts_with("runtime_request."))
            .collect();
        assert_eq!(requests.len(), 1);
        assert_eq!(
            requests[0].event_type,
            if close {
                "runtime_request.cancelled"
            } else {
                "runtime_request.expired"
            }
        );
        assert_eq!(requests[0].payload["requestId"], request_id);
        assert_eq!(requests[0].payload["replayAllowed"], false);
        drop(executor);
        let mut recovered = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
        assert_eq!(recovered.poll_events().unwrap(), events);
        assert!(recovered
            .execute(&command(
                5,
                "request.resolve",
                acpx_runtime_resolution(mode, &request_id)
            ))
            .is_err());
        recovered.acknowledge_events(events.len()).unwrap();
        assert!(recovered.poll_events().unwrap().is_empty());
        shutdown_recovered_acpx_fixture(&mut recovered, &directory);
        fs::remove_dir_all(directory).unwrap();
    }
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn preserves_acpx_semantic_disposition_in_the_run_terminal() {
    let directory = temporary_directory("acpx-blocked");
    let config = acpx_config(&directory, "turns-reserved-block-terminal");
    let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);

    executor
        .execute(&command(
            1,
            "run.prepare",
            prepare_payload_with_mode(&directory, "codex", "turns-reserved-block-terminal"),
        ))
        .unwrap();
    executor
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    executor
        .execute(&command(
            3,
            "turn.start",
            json!({"text": "Wait.", "turnId": "provider-turn-blocked"}),
        ))
        .unwrap();

    let events = executor.poll_events().unwrap();
    let terminal = events
        .iter()
        .find(|event| event.event_type == "run.terminal")
        .expect("ACPX blocked result must become terminal");
    assert_valid_terminal(&terminal.payload);
    assert_eq!(terminal.payload["runTerminalState"], "succeeded");
    assert_eq!(terminal.payload["reportedWorkDisposition"], "blocked");

    executor.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

fn opencode_prepare_payload(directory: &Path) -> Value {
    let operations = Vec::new();
    json!({
        "authorizedTools": {
            "schema": "paperclip.runner.authorized-tools.v1",
            "schemaVersion": 1,
            "catalogDigest": authorized_tool_catalog_digest(&operations).unwrap(),
            "operations": operations,
        },
        "completionContract": {
            "revision": "revision-1",
            "criterionIds": ["criterion-1"],
        },
        "provider": {
            "kind": "opencode",
            "provider": "opencode",
            "driver": "opencode_server",
            "providerVersion": "1.18.34",
            "command": directory.join("qualified-opencode-proxy-command"),
            "args": [directory.join("qualified-opencode-proxy-script")],
            "cwd": directory,
            "model": "openrouter/model",
            "approvalPolicy": "never",
            "instructions": "Complete the supplied task.",
        },
    })
}

fn managed_prepare_payload(kind: &str) -> Value {
    let operations = Vec::new();
    let provider = match kind {
        "claude_managed" => json!({
            "kind": "claude_managed",
            "model": "claude-sonnet-5",
            "profileId": "profile-1",
            "anthropicAgentId": "agent-1",
            "agentVersion": "1",
            "environmentId": "environment-1",
            "betaVersion": "managed-agents-2026-04-01",
            "maxSessionListCostUsd": 1.0,
            "instructions": "Complete the supplied task.",
            "runtimeContext": null,
        }),
        "aws_agentcore" => json!({
            "kind": "aws_agentcore",
            "model": "global.anthropic.claude-sonnet-4-6",
            "profileId": "profile-1",
            "region": "us-east-1",
            "accountId": "123456789012",
            "harnessArn": "arn:aws:bedrock-agentcore:us-east-1:123456789012:harness/test",
            "harnessVersion": "1",
            "endpointArn": "arn:aws:bedrock-agentcore:us-east-1:123456789012:endpoint/test",
            "endpointQualifier": "1",
            "agentRuntimeArn": "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/test",
            "memoryArn": "arn:aws:bedrock-agentcore:us-east-1:123456789012:memory/test",
            "memoryId": "memory-1",
            "invocationRoleArn": "arn:aws:iam::123456789012:role/runner",
            "contextBucket": "context-bucket",
            "contextPrefix": "companies/company/profiles/profile",
            "contextKmsKeyArn": "arn:aws:kms:us-east-1:123456789012:key/test",
            "qualificationRevision": "aws-agentcore-harness-context-v2",
            "eventExpiryDays": 90,
            "maxEstimatedSessionCostUsd": 1.0,
            "maxIterations": 8,
            "maxOutputTokens": 4096,
            "timeoutSeconds": 300,
            "instructions": "Complete the supplied task.",
            "runtimeContext": null,
        }),
        _ => panic!("unsupported fixture"),
    };
    json!({
        "authorizedTools": {
            "schema": "paperclip.runner.authorized-tools.v1",
            "schemaVersion": 1,
            "catalogDigest": authorized_tool_catalog_digest(&operations).unwrap(),
            "operations": operations,
        },
        "provider": provider,
    })
}

#[test]
fn preserves_managed_provider_descriptors_through_the_native_selector() {
    for kind in ["claude_managed", "aws_agentcore"] {
        let directory = temporary_directory(kind);
        let config = config(&directory);
        let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
        let prepared = executor
            .execute(&command(1, "run.prepare", managed_prepare_payload(kind)))
            .unwrap();
        assert_eq!(prepared.result["provider"], kind);
        assert!(directory.join("managed-provider-state.json").exists());
        executor.shutdown().unwrap();
        fs::remove_dir_all(directory).unwrap();
    }
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn executes_a_qualified_acpx_profile_through_the_native_selector() {
    let directory = temporary_directory("acpx");
    let config = acpx_config(&directory, "turns-reserved-result-terminal");
    let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);

    let prepared = executor
        .execute(&command(
            1,
            "run.prepare",
            prepare_payload(&directory, "codex"),
        ))
        .unwrap();
    assert_eq!(prepared.result["provider"], "acpx");
    let opened = executor
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    assert_eq!(opened.result["driver"], "acpx_runtime");
    assert_eq!(opened.events[0].2["providerDescriptor"]["agent"], "codex");

    let started = executor
        .execute(&command(
            3,
            "turn.start",
            json!({"text": "Finish the task.", "turnId": "provider-turn-first"}),
        ))
        .unwrap();
    assert_eq!(started.events[0].0, "turn.started");

    let events = executor.poll_events().unwrap();
    assert!(events
        .iter()
        .any(|event| event.event_type == "run.result.proposed"));
    assert!(events
        .iter()
        .any(|event| event.event_type == "turn.completed"));
    assert!(events
        .iter()
        .any(|event| event.event_type == "run.terminal"));
    assert_valid_terminal(
        &events
            .iter()
            .find(|event| event.event_type == "run.terminal")
            .unwrap()
            .payload,
    );
    // runner.drain must see this exact terminal suffix without polling the
    // provider again. An empty default implementation strands the suffix and
    // makes shared native transport closure fail after a successful reply.
    assert_eq!(executor.retained_events().unwrap(), events);
    executor.acknowledge_events(events.len()).unwrap();
    assert!(executor.retained_events().unwrap().is_empty());
    executor
        .execute(&command(4, "session.close", json!({})))
        .unwrap();
    executor.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn routes_reserved_completion_feedback_with_the_full_controller_catalog() {
    let directory = temporary_directory("acpx-controller-completion");
    let mode = "turns-reserved-feedback-roundtrip";
    let config = acpx_config(&directory, mode);
    let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    let operations = ["paperclip_block", "paperclip_finish"]
        .map(|name| AuthorizedTool {
            operation_id: name.to_owned(),
            version: 1,
            description: "Report task completion to the server.".to_owned(),
            input_schema: json!({"type":"object"}),
            response_schema: json!({}),
        })
        .to_vec();
    let mut prepare = prepare_payload_with_mode(&directory, "codex", mode);
    prepare["authorizedTools"] = json!({
        "schema":"paperclip.runner.authorized-tools.v1", "schemaVersion":1,
        "catalogDigest":authorized_tool_catalog_digest(&operations).unwrap(),
        "operations":operations,
    });
    executor
        .execute(&command(1, "run.prepare", prepare))
        .unwrap();
    // The controller authorizes the built-ins, but cannot replace their fixed
    // provider schemas. Opening the real sidecar exercises that catalog split.
    executor
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    executor
        .execute(&command(
            3,
            "turn.start",
            json!({"text":"Finish", "turnId":"provider-turn-review"}),
        ))
        .unwrap();
    let events = executor.poll_events().unwrap();
    let first = events
        .iter()
        .find(|event| event.event_type == "semantic_tool.input")
        .unwrap();
    assert_eq!(first.payload["semantic_tool"]["callId"], "call-finish");
    assert!(!events
        .iter()
        .any(|event| event.event_type == "turn.completed"));
    executor.acknowledge_events(events.len()).unwrap();
    executor.execute(&command(4, "semantic_tool.result", json!({
        "callId":"call-finish", "operationId":"paperclip_finish", "isError":true,
        "result":{"success":false,"contentItems":[{"type":"inputText","text":"Name the reviewer and decision."}]},
    }))).unwrap();
    // The sidecar emits this correction only after receiving the exact reason.
    let events = executor.poll_events().unwrap();
    let corrected = events
        .iter()
        .find(|event| event.event_type == "semantic_tool.input")
        .unwrap();
    assert_eq!(
        corrected.payload["semantic_tool"]["callId"],
        "call-finish-2"
    );
    assert!(!events
        .iter()
        .any(|event| event.event_type == "turn.completed"));
    executor.acknowledge_events(events.len()).unwrap();
    assert!(executor.execute(&command(5, "semantic_tool.result", json!({
        "callId":"call-finish-2", "operationId":"paperclip_finish", "isError":false,
        "result":{"success":true,"contentItems":[{"type":"inputText","text":"Accepted"}],"unchecked":true},
    }))).is_err(), "Unexpected fields must not weaken the acknowledgement contract");
    executor.execute(&command(6, "semantic_tool.result", json!({
        "callId":"call-finish-2", "operationId":"paperclip_finish", "isError":false,
        "result":{"success":true,"contentItems":[{"type":"inputText","text":"Completion report accepted."}]},
    }))).unwrap();
    let events = executor.poll_events().unwrap();
    assert_eq!(
        events
            .iter()
            .filter(|event| event.event_type == "turn.completed")
            .count(),
        1
    );
    executor.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn acpx_transport_failure_retains_its_error_without_reopening_the_provider() {
    let directory = temporary_directory("acpx-transport-failure");
    let mode = "turns-malformed-activity";
    let config = acpx_config(&directory, mode);
    let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    executor
        .execute(&command(
            1,
            "run.prepare",
            prepare_payload_with_mode(&directory, "codex", mode),
        ))
        .unwrap();
    executor
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    executor
        .execute(&command(
            3,
            "turn.start",
            json!({"text":"Read the saved question", "turnId":"provider-turn-transport"}),
        ))
        .unwrap();
    let mut events = Vec::new();
    for _ in 0..20 {
        let batch = executor.poll_events().unwrap();
        executor.acknowledge_events(batch.len()).unwrap();
        events.extend(batch);
        if events
            .iter()
            .any(|event| event.event_type == "run.terminal")
        {
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    let failures: Vec<_> = events
        .iter()
        .filter(|event| event.event_type == "turn.failed")
        .collect();
    assert_eq!(failures.len(), 1);
    let failure = &failures[0].payload;
    assert_eq!(failure["providerTurnId"], "provider-turn-transport");
    assert_eq!(failure["providerTerminalObserved"], false);
    assert_eq!(failure["error"]["code"], "acpx_provider_transport_failed");
    assert!(failure["error"]["message"]
        .as_str()
        .unwrap()
        .contains("ACPX sidecar emitted invalid JSON"));
    assert_eq!(failure["error"]["recoverable"], false);
    let snapshot = executor
        .execute(&command(4, "session.snapshot", json!({})))
        .unwrap()
        .result;
    assert_eq!(snapshot["status"], "closed");
    assert_eq!(snapshot["activeProviderTurnId"], Value::Null);
    assert!(executor.poll_events().unwrap().is_empty());
    shutdown_recovered_acpx_fixture(&mut executor, &directory);
    fs::remove_dir_all(directory).unwrap();
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn acpx_control_failure_keeps_its_classification_in_the_durable_terminal() {
    let directory = temporary_directory("acpx-control-failure");
    let mode = "turns-tool-resolution-rejected";
    let config = acpx_config(&directory, mode);
    let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    let mut prepare = prepare_payload_with_mode(&directory, "codex", mode);
    let operations = vec![AuthorizedTool {
        operation_id: "issues.read".to_owned(),
        version: 1,
        description: "Read an issue.".to_owned(),
        input_schema: json!({"type":"object"}),
        response_schema: json!({"type":"object"}),
    }];
    prepare["authorizedTools"]["catalogDigest"] =
        json!(authorized_tool_catalog_digest(&operations).unwrap());
    prepare["authorizedTools"]["operations"] = json!(operations);
    executor
        .execute(&command(1, "run.prepare", prepare))
        .unwrap();
    executor
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    executor
        .execute(&command(
            3,
            "turn.start",
            json!({"text":"Read the issue", "turnId":"turn-1"}),
        ))
        .unwrap();
    let inputs = executor.poll_events().unwrap();
    assert!(inputs
        .iter()
        .any(|event| event.event_type == "semantic_tool.input"));
    executor.acknowledge_events(inputs.len()).unwrap();
    let rejected = executor.execute(&command(4, "semantic_tool.result", json!({
        "callId":"call-1", "operationId":"issues.read", "result":{"id":"issue-1"}, "isError":false
    }))).unwrap_err();
    assert!(rejected
        .to_string()
        .contains("classification=provider_tool_call_retired"));
    let events = executor.poll_events().unwrap();
    let failure = events
        .iter()
        .find(|event| event.event_type == "turn.failed")
        .unwrap();
    assert!(failure.payload["error"]["message"]
        .as_str()
        .unwrap()
        .contains("classification=provider_tool_call_retired"));
    assert!(failure.payload["error"]["providerFailure"].is_null());
    assert_eq!(failure.payload["error"]["recoverable"], false);
    assert_eq!(failure.payload["providerTerminalObserved"], false);
    let retained = executor.retained_events().unwrap();
    assert_eq!(retained, events);
    drop(executor);
    let mut recovered = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    assert_eq!(recovered.poll_events().unwrap(), retained);
    recovered.acknowledge_events(retained.len()).unwrap();
    assert!(recovered.poll_events().unwrap().is_empty());
    shutdown_recovered_acpx_fixture(&mut recovered, &directory);
    fs::remove_dir_all(directory).unwrap();
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn provider_death_expires_input_and_commits_failure_without_querying_the_dead_provider() {
    let directory = temporary_directory("acpx-provider-death");
    let mode = "turns-provider-death";
    let mut config = acpx_config(&directory, mode);
    let mut payload = prepare_payload_with_mode(&directory, "codex", mode);
    // Keep the death/expiry assertions on the active immutable profile. A
    // historical digest fails admission before a provider can die.
    let identity: Value =
        serde_json::from_str(include_str!("../../../../acpx-profiles.json")).unwrap();
    let digest = identity["profiles"]["copilot"]["commandDigest"]
        .as_str()
        .unwrap();
    *config
        .acpx_launch_profile
        .as_mut()
        .unwrap()
        .args
        .last_mut()
        .unwrap() = digest.to_owned();
    let provider = &mut payload["provider"];
    provider["agent"] = json!("copilot");
    provider["model"] = json!("gpt-5.6-luna");
    provider["permissionMode"] = json!("approve-paperclip");
    provider["agentServerPackage"] = json!("@github/copilot");
    provider["agentServerVersion"] = json!("1.0.88");
    provider["agentRuntimePackage"] = Value::Null;
    provider["agentRuntimeVersion"] = Value::Null;
    provider["providerPolicy"] = json!({"readOnly":false});
    provider["commandDigest"] = json!(digest);
    provider["sidecarArgs"][3] = json!(digest);
    let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    executor
        .execute(&command(1, "run.prepare", payload))
        .unwrap();
    executor
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    executor
        .execute(&command(
            3,
            "turn.start",
            json!({"text":"Write", "turnId":"provider-turn-dead"}),
        ))
        .unwrap();
    let mut events = Vec::new();
    for _ in 0..20 {
        let batch = executor.poll_events().unwrap();
        executor.acknowledge_events(batch.len()).unwrap();
        events.extend(batch);
        if events
            .iter()
            .any(|event| event.event_type == "run.terminal")
        {
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    let expired = events
        .iter()
        .position(|event| event.event_type == "runtime_request.expired")
        .unwrap_or_else(|| panic!("provider death did not expire input: {events:?}"));
    let failed = events
        .iter()
        .position(|event| event.event_type == "turn.failed")
        .unwrap();
    assert!(expired < failed);
    assert_eq!(events[expired].payload["reason"], "provider_process_lost");
    assert_eq!(events[expired].payload["replayAllowed"], false);
    assert_eq!(
        events[failed].payload["providerTurnId"],
        "provider-turn-dead"
    );
    assert_eq!(
        events[failed].payload["error"]["code"],
        "ACPX_PROVIDER_PROCESS_LOST"
    );
    assert_eq!(
        events
            .iter()
            .filter(|event| event.event_type == "turn.failed")
            .count(),
        1
    );
    let snapshot = executor
        .execute(&command(4, "session.snapshot", json!({})))
        .unwrap()
        .result;
    assert_eq!(snapshot["status"], "closed");
    assert_eq!(snapshot["activeProviderTurnId"], Value::Null);
    assert_eq!(snapshot["warmAttachReady"], false);
    assert!(executor
        .execute(&command(
            5,
            "turn.start",
            json!({"text":"Replay", "turnId":"replay-turn"})
        ))
        .is_err());
    executor
        .execute(&command(6, "session.close", json!({})))
        .unwrap();
    shutdown_recovered_acpx_fixture(&mut executor, &directory);
    fs::remove_dir_all(directory).unwrap();
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn resumes_an_idle_acpx_session_in_a_cold_replacement_runner() {
    let directory = temporary_directory("acpx-cold-idle-recovery");
    let config = acpx_config(&directory, "turns-reserved-result-terminal");
    let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    executor
        .execute(&command(
            1,
            "run.prepare",
            prepare_payload(&directory, "codex"),
        ))
        .unwrap();
    let original = executor
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    assert!(!executor.host_park_ready().unwrap());
    executor
        .execute(&command(
            3,
            "turn.start",
            json!({"text":"Acknowledge.", "turnId":"provider-turn-first"}),
        ))
        .unwrap();
    let events = executor.poll_events().unwrap();
    executor.acknowledge_events(events.len()).unwrap();
    // Generic ACPX recovery does not opt this provider into host parking.
    assert!(!executor.host_park_ready().unwrap());
    executor
        .execute(&command(4, "runner.suspend", json!({})))
        .unwrap();
    executor.shutdown().unwrap();
    drop(executor);

    let mut replacement_config = config.clone();
    replacement_config.run_id = "run-2".to_owned();
    replacement_config.turn_id = "turn-2".to_owned();
    let mut replacement =
        NativeProviderCommandExecutor::with_runner_config(&directory, &replacement_config);
    let mut payload = prepare_payload(&directory, "codex");
    payload["provider"]["runId"] = json!("run-2");
    let resumed = replacement
        .execute(&command(1, "run.attach", payload))
        .unwrap();
    assert_eq!(resumed.result["status"], "resumed");
    assert!(!replacement.host_park_ready().unwrap());
    assert_eq!(
        resumed.result["providerSessionId"],
        original.result["providerSessionId"]
    );
    // Admission itself must preserve the provider identity before any new
    // model turn. The fixture's scripted terminal events belong to run-1.
    replacement.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn keeps_native_acpx_semantic_events_on_the_durable_controller_turn() {
    let directory = temporary_directory("acpx-durable-turn-correlation");
    let config = acpx_config(&directory, "turns-tool");
    let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    let operations = vec![AuthorizedTool {
        operation_id: "issues.read".to_owned(),
        version: 1,
        description: "Read an issue.".to_owned(),
        input_schema: json!({"type":"object"}),
        response_schema: json!({"type":"object"}),
    }];
    let mut prepare = prepare_payload_with_mode(&directory, "codex", "turns-tool");
    prepare["authorizedTools"] = json!({
        "schema": "paperclip.runner.authorized-tools.v1",
        "schemaVersion": 1,
        "catalogDigest": authorized_tool_catalog_digest(&operations).unwrap(),
        "operations": operations,
    });

    executor
        .execute(&command(1, "run.prepare", prepare))
        .unwrap();
    executor
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    let started = executor
        .execute(&command(
            3,
            "turn.start",
            json!({"text": "Read the issue.", "turnId": "provider-turn-fresh"}),
        ))
        .unwrap();
    assert_eq!(started.result["providerTurnId"], "provider-turn-fresh");

    let events = executor.poll_events().unwrap();
    let semantic = events
        .iter()
        .find(|event| event.event_type == "semantic_tool.input")
        .expect("ACPX tool call must cross the native provider boundary");
    assert_eq!(
        semantic.payload["semantic_tool"]["correlation"]["turnId"],
        "turn-1"
    );

    executor.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn starts_a_distinct_acpx_provider_turn_for_same_run_recovery() {
    let directory = temporary_directory("acpx-same-run-recovery");
    let config = acpx_config(&directory, "turns-reserved-result-terminal");
    let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);

    executor
        .execute(&command(
            1,
            "run.prepare",
            prepare_payload(&directory, "codex"),
        ))
        .unwrap();
    executor
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    let first = executor
        .execute(&command(
            3,
            "turn.start",
            json!({"text": "First attempt.", "turnId": "provider-turn-first"}),
        ))
        .unwrap();
    assert_eq!(first.result["providerTurnId"], "provider-turn-first");

    let wait_for_completion = |executor: &mut NativeProviderCommandExecutor, turn_id: &str| {
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        let mut observed = Vec::new();
        loop {
            let events = executor.poll_events().unwrap();
            let count = events.len();
            observed.extend(events);
            // ACK each retained prefix so polling can advance to the terminal frame.
            executor.acknowledge_events(count).unwrap();
            if observed.iter().any(|event| {
                event.event_type == "turn.completed"
                    && event.payload["providerTurnId"] == turn_id
            }) || std::time::Instant::now() >= deadline
            {
                return observed;
            }
            // Provider replies and asynchronous terminal events are separate frames.
            std::thread::sleep(Duration::from_millis(1));
        }
    };
    let first_events = wait_for_completion(&mut executor, "provider-turn-first");
    assert!(first_events
        .iter()
        .any(|event| event.event_type == "turn.completed"));

    let recovered = executor
        .execute(&command(
            4,
            "turn.start",
            json!({
                "text": "Recover the missing disposition.",
                "turnId": "provider-turn-recovery",
            }),
        ))
        .unwrap();
    assert_eq!(recovered.result["providerTurnId"], "provider-turn-recovery");
    assert!(recovered.events.iter().any(|(event_type, _, payload)| {
        event_type == "turn.started" && payload["providerTurnId"] == "provider-turn-recovery"
    }));
    let recovered_events = wait_for_completion(&mut executor, "provider-turn-recovery");
    assert!(recovered_events.iter().any(|event| {
        event.event_type == "turn.completed"
            && event.payload["providerTurnId"] == "provider-turn-recovery"
    }));

    executor.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn executes_opencode_through_the_local_facade_without_codex_event_labels() {
    let directory = temporary_directory("opencode");
    let config = opencode_config(&directory);
    let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);

    let prepared = executor
        .execute(&command(
            1,
            "run.prepare",
            opencode_prepare_payload(&directory),
        ))
        .unwrap();
    assert_eq!(prepared.result["provider"], "opencode");
    let opened = executor
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    assert_eq!(opened.result["provider"], "opencode");
    executor
        .execute(&command(
            3,
            "turn.start",
            json!({"text": "Finish the task."}),
        ))
        .unwrap();

    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    let mut observed = Vec::new();
    while std::time::Instant::now() < deadline {
        let events = executor.poll_events().unwrap();
        let count = events.len();
        observed.extend(events);
        executor.acknowledge_events(count).unwrap();
        if observed
            .iter()
            .any(|event| event.event_type == "run.terminal")
        {
            break;
        }
        std::thread::sleep(Duration::from_millis(1));
    }
    assert!(observed
        .iter()
        .any(|event| event.event_type == "turn.completed"));
    let terminal = observed
        .iter()
        .find(|event| event.event_type == "run.terminal")
        .expect("OpenCode run must become terminal");
    assert_eq!(terminal.payload["provider"], "opencode");
    let result = observed
        .iter()
        .find(|event| event.event_type == "run.result.proposed")
        .expect("OpenCode terminal fallback must propose a result");
    assert_eq!(
        result.payload["evidence"][0]["ref"],
        "provider:opencode:agent-message"
    );
    assert!(observed.iter().any(|event| {
        event.event_type == "item.completed" && event.payload["provider"] == "opencode"
    }));

    executor
        .execute(&command(4, "session.close", json!({})))
        .unwrap();
    executor.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn cursor_cloud_facade_keeps_provider_labels_and_requires_semantic_completion() {
    let directory = temporary_directory("cursor-cloud");
    let config = cursor_cloud_config(&directory);
    let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    let prepared = executor
        .execute(&command(
            1,
            "run.prepare",
            cursor_cloud_prepare_payload(&directory),
        ))
        .unwrap();
    assert_eq!(prepared.result["provider"], "cursor_cloud");
    let opened = executor
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    assert_eq!(opened.result["provider"], "cursor_cloud");
    assert_eq!(opened.result["driver"], "cursor_cloud_api");
    executor
        .execute(&command(
            3,
            "turn.start",
            json!({"text": "Finish the task."}),
        ))
        .unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    let mut observed = Vec::new();
    while std::time::Instant::now() < deadline {
        let events = executor.poll_events().unwrap();
        let count = events.len();
        observed.extend(events);
        executor.acknowledge_events(count).unwrap();
        if observed
            .iter()
            .any(|event| event.event_type == "run.terminal")
        {
            break;
        }
        std::thread::sleep(Duration::from_millis(1));
    }
    assert!(observed
        .iter()
        .any(|event| event.event_type == "turn.completed"));
    let terminal = observed
        .iter()
        .find(|event| event.event_type == "run.terminal")
        .unwrap();
    assert_eq!(terminal.payload["provider"], "cursor_cloud");
    assert_eq!(terminal.payload["turnTerminalState"], "completed");
    assert_eq!(terminal.payload["runTerminalState"], "failed");
    let result = observed
        .iter()
        .find(|event| event.event_type == "run.result.proposed")
        .unwrap();
    assert_eq!(result.payload["reportedWorkDisposition"], "needs_review");
    assert_eq!(
        result.payload["completionClaim"]["objectiveSatisfied"],
        false
    );
    assert!(result.payload["evidence"].as_array().unwrap().is_empty());
    assert!(observed
        .iter()
        .any(|event| event.event_type == "item.completed"
            && event.payload["provider"] == "cursor_cloud"));
    executor
        .execute(&command(4, "session.close", json!({})))
        .unwrap();
    executor.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn cursor_cloud_replays_a_durable_terminal_batch_after_proxy_loss_and_a_lost_ack() {
    for (partial, finishes_between_reads) in [(false, false), (true, false), (false, true)] {
        let directory = temporary_directory("cursor-cloud-terminal-replay");
        let delivery_path = directory.join("terminal.json");
        let hold_ack = directory.join("terminal.json.hold-ack");
        let config = cursor_cloud_config_with_args(
            &directory,
            &format!(
                "--hold-turn --cursor-cloud-terminal-file '{}' {} {}",
                delivery_path.display(),
                if partial { "--held-final-message" } else { "" },
                if finishes_between_reads {
                    "--cursor-cloud-finish-between-reads"
                } else {
                    ""
                },
            ),
        );
        let mut first = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
        first
            .execute(&command(
                1,
                "run.prepare",
                cursor_cloud_prepare_payload(&directory),
            ))
            .unwrap();
        first
            .execute(&command(2, "session.open", json!({})))
            .unwrap();
        first
            .execute(&command(
                3,
                "turn.start",
                json!({"text":"Retain terminal delivery"}),
            ))
            .unwrap();
        let mut observed = Vec::new();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            let events = first.poll_events().unwrap();
            let count = events.len();
            observed.extend(events);
            first.acknowledge_events(count).unwrap();
            if observed.iter().any(|event| {
                event.event_type
                    == if partial {
                        "item.completed"
                    } else {
                        "turn.started"
                    }
            }) {
                break;
            }
            assert!(std::time::Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(1));
        }
        drop(first);
        let state_path = directory.join("codex-provider-state.json");
        let saved: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
        fs::write(&delivery_path, serde_json::to_vec(&json!({
            "schema":"paperclip.cursor-cloud.terminal-delivery.v1", "threadId":saved["threadId"],
            "turnId":saved["activeProviderTurnId"], "providerRunId":"run-terminal-fixture",
            "receiptId":"00000000-0000-4000-8000-000000000001", "status":"FINISHED", "interrupted":false,
            "result":"Durable Cloud final",
        })).unwrap()).unwrap();
        fs::write(&hold_ack, b"hold").unwrap();
        let mut resumed = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
        let recovered = resumed.poll_events().unwrap();
        assert!(
            recovered
                .iter()
                .any(|event| event.event_type == "turn.completed"),
            "{recovered:?}"
        );
        assert!(!recovered
            .iter()
            .any(|event| event.event_type == "turn.failed"));
        observed.extend(recovered.clone());
        assert_eq!(
            observed
                .iter()
                .filter(|event| event.event_type == "item.completed"
                    && event.payload.to_string().contains("Durable Cloud final"))
                .count(),
            1
        );
        assert!(recovered
            .iter()
            .any(|event| event.event_type == "run.terminal"
                && event.payload["runTerminalState"] == "failed"));
        resumed.acknowledge_events(recovered.len()).unwrap();
        assert!(delivery_path.exists());
        drop(resumed);
        fs::remove_file(&hold_ack).unwrap();
        let mut again = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
        let replay = again.poll_events().unwrap();
        assert!(!replay.iter().any(|event| matches!(
            event.event_type.as_str(),
            "item.completed" | "turn.completed" | "turn.failed" | "run.terminal"
        )));
        assert!(!delivery_path.exists());
        again.acknowledge_events(replay.len()).unwrap();
        again.shutdown().unwrap();
        fs::remove_dir_all(directory).unwrap();
    }
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn cursor_cloud_stop_saves_and_acknowledges_terminal_delivery_before_proxy_exit() {
    for hold_ack in [false, true] {
        let directory = temporary_directory("cursor-cloud-stop-terminal");
        let delivery_path = directory.join("terminal.json");
        let config = cursor_cloud_config_with_args(
            &directory,
            &format!(
                "--hold-turn --cursor-cloud-terminal-file '{}'",
                delivery_path.display()
            ),
        );
        let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
        executor
            .execute(&command(
                1,
                "run.prepare",
                cursor_cloud_prepare_payload(&directory),
            ))
            .unwrap();
        executor
            .execute(&command(2, "session.open", json!({})))
            .unwrap();
        executor
            .execute(&command(
                3,
                "turn.start",
                json!({"text":"Stop and retain the receipt"}),
            ))
            .unwrap();
        let state_path = directory.join("codex-provider-state.json");
        let saved: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
        fs::write(&delivery_path, serde_json::to_vec(&json!({
        "schema":"paperclip.cursor-cloud.terminal-delivery.v1", "threadId":saved["threadId"],
        "turnId":saved["activeProviderTurnId"], "providerRunId":"run-stopped-fixture",
        "receiptId":"00000000-0000-4000-8000-000000000002", "status":"CANCELLED", "interrupted":true,
        "result":null,
    })).unwrap()).unwrap();
        if hold_ack {
            fs::write(directory.join("terminal.json.hold-ack"), b"hold").unwrap();
        }
        executor
            .execute(&command(4, "turn.stop", json!({})))
            .unwrap();
        assert_eq!(
            delivery_path.exists(),
            hold_ack,
            "the Node receipt must be acknowledged after its durable save"
        );
        let retained: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
        assert_eq!(retained["lifecycle"], "prepared");
        assert_eq!(
            retained["cursorCloudTerminalReceipt"]["turnId"],
            saved["activeProviderTurnId"]
        );
        assert!(retained["pendingEvents"]
            .as_array()
            .unwrap()
            .iter()
            .any(|event| event["eventType"] == "turn.interrupted"));
        let pending = executor.poll_events().unwrap();
        executor.acknowledge_events(pending.len()).unwrap();
        if hold_ack {
            fs::remove_file(directory.join("terminal.json.hold-ack")).unwrap();
            executor
                .execute(&command(
                    5,
                    "run.attach",
                    cursor_cloud_prepare_payload(&directory),
                ))
                .unwrap();
            executor
                .execute(&command(6, "session.open", json!({})))
                .unwrap();
            assert!(
                !delivery_path.exists(),
                "fresh attachment must retry the saved receipt acknowledgment"
            );
        }
        executor.shutdown().unwrap();
        fs::remove_dir_all(directory).unwrap();
    }
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn cursor_cloud_run_attachment_reopens_the_same_thread_in_a_fresh_sidecar() {
    let directory = temporary_directory("cursor-cloud-cold-attachment");
    let config = cursor_cloud_config(&directory);
    let payload = cursor_cloud_prepare_payload(&directory);
    let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    executor
        .execute(&command(1, "run.prepare", payload.clone()))
        .unwrap();
    let opened = executor
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    executor
        .execute(&command(3, "run.attach", payload))
        .unwrap();
    let resumed = executor
        .execute(&command(4, "session.open", json!({})))
        .unwrap();
    assert_eq!(resumed.result["status"], "resumed");
    assert_eq!(
        resumed.result["providerSessionId"],
        opened.result["providerSessionId"]
    );
    assert_ne!(resumed.result["processId"], opened.result["processId"]);
    let calls = fs::read_to_string(directory.join("fake-cursor-cloud-calls.log")).unwrap();
    assert_eq!(
        calls.lines().filter(|line| *line == "thread/start").count(),
        1
    );
    assert_eq!(
        calls
            .lines()
            .filter(|line| *line == "thread/resume")
            .count(),
        1
    );
    assert_eq!(
        calls
            .lines()
            .filter(|line| *line == "paperclip/shutdown")
            .count(),
        1
    );
    executor.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn cursor_cloud_stop_preserves_active_ownership_until_remote_termination_is_confirmed() {
    let directory = temporary_directory("cursor-cloud-stop-confirmation");
    let control = directory.join("shutdown-control");
    fs::write(&control, "unconfirmed").unwrap();
    let config = cursor_cloud_config_with_args(
        &directory,
        &format!(
            "--hold-turn --cursor-cloud-shutdown-control '{}'",
            control.display()
        ),
    );
    let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    executor
        .execute(&command(
            1,
            "run.prepare",
            cursor_cloud_prepare_payload(&directory),
        ))
        .unwrap();
    executor
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    let started = executor
        .execute(&command(3, "turn.start", json!({"text": "Keep working."})))
        .unwrap();
    let turn_id = started.result["providerTurnId"].clone();
    let error = executor
        .execute(&command(4, "turn.stop", json!({})))
        .unwrap_err();
    assert!(error
        .to_string()
        .contains("remote termination is unconfirmed"));
    let state_path = directory.join("codex-provider-state.json");
    let retained: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    assert_eq!(retained["activeProviderTurnId"], turn_id);
    assert_eq!(retained["lifecycle"], "turn_active");
    assert!(retained["providerTerminationReceipt"].is_null());
    fs::write(&control, "confirmed").unwrap();
    let stopped = executor
        .execute(&command(5, "turn.stop", json!({})))
        .unwrap();
    assert_eq!(stopped.result["providerExitConfirmed"], true);
    assert_eq!(
        stopped.result["providerTerminationReceipt"]["remoteStopped"],
        true
    );
    assert_eq!(
        stopped.result["providerTerminationReceipt"]["remoteRunId"],
        "cursor-run-fixture"
    );
    let state: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    assert!(state["activeProviderTurnId"].is_null());
    assert_eq!(
        state["providerTerminationReceipt"]["remoteRunId"],
        "cursor-run-fixture"
    );
    let calls = fs::read_to_string(directory.join("fake-cursor-cloud-calls.log")).unwrap();
    assert_eq!(
        calls.lines().filter(|line| *line == "turn/start").count(),
        1
    );
    assert_eq!(
        calls
            .lines()
            .filter(|line| *line == "paperclip/shutdown")
            .count(),
        2
    );
    executor.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn cursor_cloud_launch_rejects_unpinned_commands_and_script_replacement() {
    let directory = temporary_directory("cursor-cloud-launch-fence");
    let config = cursor_cloud_config(&directory);
    let mut invalid = cursor_cloud_prepare_payload(&directory);
    invalid["provider"]["command"] = json!(env!("CARGO_BIN_EXE_fake-codex-app-server"));
    let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    assert!(executor
        .execute(&command(1, "run.prepare", invalid))
        .unwrap_err()
        .to_string()
        .contains("runner-owned qualified profile"));
    drop(executor);
    let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    executor
        .execute(&command(
            1,
            "run.prepare",
            cursor_cloud_prepare_payload(&directory),
        ))
        .unwrap();
    let script = &config
        .cursor_cloud_launch_profile
        .as_ref()
        .unwrap()
        .proxy_script
        .path;
    #[cfg(unix)]
    fs::set_permissions(script, fs::Permissions::from_mode(0o700)).unwrap();
    fs::write(script, "#!/bin/sh\nexit 7\n").unwrap();
    let error = executor
        .execute(&command(2, "session.open", json!({})))
        .unwrap_err();
    assert!(
        error
            .to_string()
            .contains("verified process artifact digest mismatch"),
        "{error}"
    );
    fs::remove_dir_all(directory).unwrap();
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn cursor_cloud_durable_recovery_rejects_a_changed_proxy_profile_without_rewriting_state() {
    let directory = temporary_directory("cursor-cloud-profile-recovery");
    let config = cursor_cloud_config(&directory);
    let mut first = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    first
        .execute(&command(
            1,
            "run.prepare",
            cursor_cloud_prepare_payload(&directory),
        ))
        .unwrap();
    first.shutdown().unwrap();
    drop(first);
    let state_path = directory.join("codex-provider-state.json");
    let saved = fs::read(&state_path).unwrap();
    let mut changed = config;
    changed
        .cursor_cloud_launch_profile
        .as_mut()
        .unwrap()
        .proxy_script
        .sha256 = format!("sha256:{}", "a".repeat(64));
    let mut recovered = NativeProviderCommandExecutor::with_runner_config(&directory, &changed);
    for sequence in 2..=3 {
        let error = recovered
            .execute(&command(
                sequence,
                "run.prepare",
                cursor_cloud_prepare_payload(&directory),
            ))
            .unwrap_err();
        assert!(error
            .to_string()
            .contains("Cursor Cloud runner launch profile changed across durable recovery"));
        assert_eq!(error.classification(), Some(PROVIDER_STATE_INCOMPATIBLE));
    }
    assert_eq!(fs::read(&state_path).unwrap(), saved);
    fs::remove_dir_all(directory).unwrap();
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn replacement_shutdown_restores_the_persisted_provider_before_cleanup() {
    let directory = temporary_directory("opencode-replacement-shutdown");
    let config = opencode_config(&directory);
    let mut first = NativeProviderCommandExecutor::with_runner_config(&directory, &config);

    first
        .execute(&command(
            1,
            "run.prepare",
            opencode_prepare_payload(&directory),
        ))
        .unwrap();
    first
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    first.shutdown().unwrap();
    drop(first);

    let resumes_before_cleanup = opencode_call_count(&directory, "thread/resume");
    let mut replacement = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    replacement.shutdown().unwrap();

    assert_eq!(
        opencode_call_count(&directory, "thread/resume"),
        resumes_before_cleanup + 1,
        "a replacement executor must restore the persisted provider before terminal cleanup",
    );
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn rejects_a_mutable_opencode_command_outside_the_runner_launch_profile() {
    let directory = temporary_directory("opencode-command-override");
    let config = opencode_config(&directory);
    let mut payload = opencode_prepare_payload(&directory);
    payload["provider"]["command"] = json!(env!("CARGO_BIN_EXE_fake-codex-app-server"));
    let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);

    let error = executor
        .execute(&command(1, "run.prepare", payload))
        .unwrap_err();
    assert!(error
        .to_string()
        .contains("does not match the runner-owned qualified profile"));

    executor.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn restart_lost_opencode_turn_records_a_recoverable_cause() {
    // A local OpenCode server restarts with runnerd, like Codex app-server:
    // the lost turn keeps its recoverable cause and the run stays open for
    // the controller's single same-conversation continuation.
    let directory = temporary_directory("opencode-restart-lost-turn");
    let mut config = opencode_config(&directory);
    let proxy_script = directory.join("qualified-opencode-proxy-script");
    #[cfg(unix)]
    fs::set_permissions(&proxy_script, fs::Permissions::from_mode(0o700)).unwrap();
    fs::write(
        &proxy_script,
        format!(
            "#!/bin/sh\nexec '{}' --state-file '{}' --call-log '{}' --require-completion-contract --durable-turn-ids --linger-after-turn-start\n",
            env!("CARGO_BIN_EXE_fake-codex-app-server"),
            directory.join("fake-opencode-state.json").display(),
            directory.join("fake-opencode-calls.log").display(),
        ),
    )
    .unwrap();
    #[cfg(unix)]
    fs::set_permissions(&proxy_script, fs::Permissions::from_mode(0o500)).unwrap();
    config
        .opencode_launch_profile
        .as_mut()
        .unwrap()
        .proxy_script = qualified_artifact(proxy_script);
    let mut first = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    first
        .execute(&command(
            1,
            "run.prepare",
            opencode_prepare_payload(&directory),
        ))
        .unwrap();
    first
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    first
        .execute(&command(3, "turn.start", json!({"text": "Edit the file."})))
        .unwrap();
    drop(first);
    let fake_state = directory.join("fake-opencode-state.json");
    let mut saved: Value = serde_json::from_slice(&fs::read(&fake_state).unwrap()).unwrap();
    saved["activeTurnId"] = Value::Null;
    fs::write(&fake_state, serde_json::to_vec(&saved).unwrap()).unwrap();

    let mut restored = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    restored
        .execute(&command(4, "session.snapshot", json!({})))
        .unwrap();
    let events = restored.poll_events().unwrap();
    let lost = events
        .iter()
        .find(|event| event.event_type == "turn.failed")
        .expect("the lost turn is terminated");
    assert_eq!(
        lost.payload["error"]["code"],
        "provider_turn_lost_on_restore"
    );
    assert_eq!(lost.payload["error"]["recoverable"], true);
    assert!(!events
        .iter()
        .any(|event| event.event_type == "run.terminal"));
    assert_eq!(opencode_call_count(&directory, "turn/start"), 1);
    restored.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn rejects_opencode_launch_profile_drift_across_fresh_recovery() {
    let directory = temporary_directory("opencode-profile-recovery");
    let config = opencode_config(&directory);
    let mut first = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    first
        .execute(&command(
            1,
            "run.prepare",
            opencode_prepare_payload(&directory),
        ))
        .unwrap();
    first.shutdown().unwrap();
    drop(first);

    let mut changed = config.clone();
    changed
        .opencode_launch_profile
        .as_mut()
        .unwrap()
        .executable
        .sha256 = format!("sha256:{}", "a".repeat(64));
    let mut recovered = NativeProviderCommandExecutor::with_runner_config(&directory, &changed);
    let state_path = directory.join("codex-provider-state.json");
    let state_before_recovery = fs::read(&state_path).unwrap();
    let error = recovered
        .execute(&command(
            2,
            "run.prepare",
            opencode_prepare_payload(&directory),
        ))
        .unwrap_err();
    assert!(error
        .to_string()
        .contains("launch profile changed across durable recovery"));
    assert_eq!(error.classification(), Some(PROVIDER_STATE_INCOMPATIBLE));
    let second_error = recovered
        .execute(&command(
            3,
            "run.prepare",
            opencode_prepare_payload(&directory),
        ))
        .unwrap_err();
    assert!(second_error
        .to_string()
        .contains("launch profile changed across durable recovery"));
    assert_eq!(
        second_error.classification(),
        Some(PROVIDER_STATE_INCOMPATIBLE)
    );
    assert_eq!(fs::read(&state_path).unwrap(), state_before_recovery);

    let shutdown_error = recovered
        .shutdown()
        .expect_err("invalid recovered launch authority also blocks cleanup");
    assert!(shutdown_error
        .to_string()
        .contains("launch profile changed across durable recovery"));
    fs::remove_dir_all(directory).unwrap();
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn prepared_opencode_state_follows_a_valid_new_proxy() {
    // A prepared run has no provider work in flight, so a controller proxy
    // upgrade re-binds it. The OpenCode release stays the admitted one.
    let directory = temporary_directory("opencode-proxy-upgrade-recovery");
    let config = opencode_config(&directory);
    let mut first = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    first
        .execute(&command(
            1,
            "run.prepare",
            opencode_prepare_payload(&directory),
        ))
        .unwrap();
    first.shutdown().unwrap();
    drop(first);
    let next = rebuild_opencode_proxy(&directory, &config);
    let mut recovered = NativeProviderCommandExecutor::with_runner_config(&directory, &next);
    recovered
        .execute(&command(
            2,
            "run.prepare",
            opencode_prepare_payload(&directory),
        ))
        .unwrap();
    recovered
        .execute(&command(3, "session.open", json!({})))
        .unwrap();
    recovered.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

/// Replace the qualified proxy with valid new bytes, as a controller rebuild or
/// deploy does, and return the launch profile that names those bytes.
fn rebuild_opencode_proxy(directory: &Path, config: &DurableRunnerConfig) -> DurableRunnerConfig {
    let proxy = directory.join("qualified-opencode-proxy-script");
    let mut rebuilt = fs::read(&proxy).unwrap();
    rebuilt.extend_from_slice(b"\n# rebuilt controller proxy\n");
    #[cfg(unix)]
    fs::set_permissions(&proxy, fs::Permissions::from_mode(0o700)).unwrap();
    fs::write(&proxy, &rebuilt).unwrap();
    #[cfg(unix)]
    fs::set_permissions(&proxy, fs::Permissions::from_mode(0o500)).unwrap();
    let mut next = config.clone();
    next.opencode_launch_profile.as_mut().unwrap().proxy_script = qualified_artifact(proxy);
    next
}

fn acknowledge_delivered_events(executor: &mut NativeProviderCommandExecutor) {
    let events = executor.poll_events().unwrap();
    executor.acknowledge_events(events.len()).unwrap();
}

fn poll_opencode_until(
    executor: &mut NativeProviderCommandExecutor,
    event_type: &str,
) -> Vec<PolledEvent> {
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    let mut observed = Vec::new();
    while std::time::Instant::now() < deadline {
        let events = executor.poll_events().unwrap();
        let count = events.len();
        observed.extend(events);
        executor.acknowledge_events(count).unwrap();
        if observed.iter().any(|event| event.event_type == event_type) {
            return observed;
        }
        std::thread::sleep(Duration::from_millis(1));
    }
    panic!("OpenCode did not emit {event_type}: {observed:?}");
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn settled_opencode_session_continues_after_a_controller_proxy_rebuild() {
    // A hard kill leaves a settled OpenCode conversation. The controller then
    // restarts on a rebuilt proxy bundle; the OpenCode release is unchanged.
    let directory = temporary_directory("opencode-settled-proxy-rebuild");
    let config = opencode_config(&directory);
    let mut first = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    first
        .execute(&command(
            1,
            "run.prepare",
            opencode_prepare_payload(&directory),
        ))
        .unwrap();
    first
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    acknowledge_delivered_events(&mut first);
    drop(first);
    let state_path = directory.join("codex-provider-state.json");
    let saved_binding = |field: &str| -> Value {
        serde_json::from_slice::<Value>(&fs::read(&state_path).unwrap()).unwrap()[field].clone()
    };
    let admitted_digest = saved_binding("opencodeLaunchProfileDigest");
    let admitted_release = saved_binding("opencodeReleaseDigest");
    assert!(admitted_digest.is_string() && admitted_release.is_string());

    let rebuilt = rebuild_opencode_proxy(&directory, &config);
    let resumes_before = opencode_call_count(&directory, "thread/resume");
    let mut recovered = NativeProviderCommandExecutor::with_runner_config(&directory, &rebuilt);
    recovered
        .execute(&command(3, "runner.drain", json!({})))
        .expect("a settled session re-binds to the rebuilt proxy");
    assert_eq!(
        opencode_call_count(&directory, "thread/resume"),
        resumes_before + 1,
        "recovery restores the same OpenCode conversation",
    );
    recovered
        .execute(&command(
            4,
            "turn.start",
            json!({"text": "Continue the task."}),
        ))
        .unwrap();
    let observed = poll_opencode_until(&mut recovered, "turn.completed");
    assert!(observed
        .iter()
        .any(|event| event.event_type == "turn.completed"));
    recovered.shutdown().unwrap();
    drop(recovered);

    // The re-bound digest is durable and the release binding is unchanged.
    let rebound_digest = saved_binding("opencodeLaunchProfileDigest");
    assert!(rebound_digest.is_string());
    assert_ne!(rebound_digest, admitted_digest);
    assert_eq!(saved_binding("opencodeReleaseDigest"), admitted_release);
    // The next recovery on the rebuilt profile matches the saved digest.
    let mut again = NativeProviderCommandExecutor::with_runner_config(&directory, &rebuilt);
    again
        .execute(&command(5, "session.snapshot", json!({})))
        .unwrap();
    again.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn settled_opencode_session_rebinds_across_moved_launch_profile_paths() {
    let directory = temporary_directory("opencode-settled-moved-paths");
    let config = opencode_config(&directory);
    let mut first = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    first
        .execute(&command(
            1,
            "run.prepare",
            opencode_prepare_payload(&directory),
        ))
        .unwrap();
    first
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    acknowledge_delivered_events(&mut first);
    drop(first);

    // Next run stages the same OpenCode release under a new pack/artifact root path.
    let moved_dir = directory.join("moved-pack");
    fs::create_dir_all(&moved_dir).unwrap();
    let moved_cmd = moved_dir.join("qualified-opencode-proxy-command");
    let moved_proxy = moved_dir.join("qualified-opencode-proxy-script");
    fs::copy(
        directory.join("qualified-opencode-proxy-command"),
        &moved_cmd,
    )
    .unwrap();
    fs::copy(
        directory.join("qualified-opencode-proxy-script"),
        &moved_proxy,
    )
    .unwrap();
    #[cfg(unix)]
    for path in [&moved_cmd, &moved_proxy] {
        fs::set_permissions(path, fs::Permissions::from_mode(0o500)).unwrap();
    }
    let mut moved = config.clone();
    let moved_profile = moved.opencode_launch_profile.as_mut().unwrap();
    moved_profile.command = qualified_artifact(moved_cmd.clone());
    moved_profile.proxy_script = qualified_artifact(moved_proxy.clone());

    let mut attach_payload = opencode_prepare_payload(&directory);
    attach_payload["provider"]["command"] = json!(moved_cmd);
    attach_payload["provider"]["args"] = json!([moved_proxy]);

    let mut recovered = NativeProviderCommandExecutor::with_runner_config(&directory, &moved);
    recovered
        .execute(&command(3, "run.attach", attach_payload))
        .expect("settled OpenCode session should rebind when launch profile paths move with the same release");
    recovered.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn opencode_release_change_still_refuses_a_settled_session() {
    let directory = temporary_directory("opencode-settled-release-change");
    let config = opencode_config(&directory);
    let mut first = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    first
        .execute(&command(
            1,
            "run.prepare",
            opencode_prepare_payload(&directory),
        ))
        .unwrap();
    first
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    acknowledge_delivered_events(&mut first);
    drop(first);
    let state_path = directory.join("codex-provider-state.json");
    let saved_state = fs::read(&state_path).unwrap();

    let executable = directory.join("qualified-opencode-executable");
    #[cfg(unix)]
    fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();
    fs::write(&executable, "next OpenCode release\n").unwrap();
    #[cfg(unix)]
    fs::set_permissions(&executable, fs::Permissions::from_mode(0o500)).unwrap();
    let mut released = rebuild_opencode_proxy(&directory, &config);
    released
        .opencode_launch_profile
        .as_mut()
        .unwrap()
        .executable = qualified_artifact(executable);
    let mut recovered = NativeProviderCommandExecutor::with_runner_config(&directory, &released);
    let error = recovered
        .execute(&command(3, "runner.drain", json!({})))
        .unwrap_err();
    assert!(error
        .to_string()
        .contains("launch profile changed across durable recovery"));
    assert_eq!(error.classification(), Some(PROVIDER_STATE_INCOMPATIBLE));
    assert_eq!(fs::read(&state_path).unwrap(), saved_state);
    drop(recovered);
    fs::remove_dir_all(directory).unwrap();
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn exited_opencode_session_continues_after_a_controller_proxy_rebuild() {
    // The turn completes, then the idle provider exits nonzero. The observed
    // exit leaves no provider work in flight, so a rebuilt proxy re-binds it.
    let directory = temporary_directory("opencode-exited-proxy-rebuild");
    let mut config = opencode_config(&directory);
    let proxy_script = directory.join("qualified-opencode-proxy-script");
    #[cfg(unix)]
    fs::set_permissions(&proxy_script, fs::Permissions::from_mode(0o700)).unwrap();
    fs::write(
        &proxy_script,
        format!(
            "#!/bin/sh\nexec '{}' --state-file '{}' --call-log '{}' --require-completion-contract --fail-after-turn-completion --fail-after-turn-completion-delay-ms 250\n",
            env!("CARGO_BIN_EXE_fake-codex-app-server"),
            directory.join("fake-opencode-state.json").display(),
            directory.join("fake-opencode-calls.log").display(),
        ),
    )
    .unwrap();
    #[cfg(unix)]
    fs::set_permissions(&proxy_script, fs::Permissions::from_mode(0o500)).unwrap();
    config
        .opencode_launch_profile
        .as_mut()
        .unwrap()
        .proxy_script = qualified_artifact(proxy_script);
    let mut first = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    first
        .execute(&command(
            1,
            "run.prepare",
            opencode_prepare_payload(&directory),
        ))
        .unwrap();
    first
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    first
        .execute(&command(
            3,
            "turn.start",
            json!({"text": "Finish the task."}),
        ))
        .unwrap();
    poll_opencode_until(&mut first, "session.failed");
    acknowledge_delivered_events(&mut first);
    drop(first);
    // The runner restarts an exited idle provider on its next poll. A hard
    // kill can land first and leave the observed exit as the saved lifecycle.
    let state_path = directory.join("codex-provider-state.json");
    let mut saved: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    assert!(saved["activeProviderTurnId"].is_null());
    assert_eq!(saved["pendingEvents"], json!([]));
    saved["lifecycle"] = json!("provider_exited");
    fs::write(&state_path, serde_json::to_vec(&saved).unwrap()).unwrap();

    let rebuilt = rebuild_opencode_proxy(&directory, &config);
    let resumes_before = opencode_call_count(&directory, "thread/resume");
    let mut recovered = NativeProviderCommandExecutor::with_runner_config(&directory, &rebuilt);
    recovered
        .execute(&command(4, "runner.drain", json!({})))
        .expect("an exited, settled session re-binds to the rebuilt proxy");
    assert_eq!(
        opencode_call_count(&directory, "thread/resume"),
        resumes_before + 1,
        "recovery restarts the same OpenCode conversation",
    );
    drop(recovered);
    fs::remove_dir_all(directory).unwrap();
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn opencode_proxy_rebuild_refuses_an_active_turn() {
    let directory = temporary_directory("opencode-active-proxy-rebuild");
    let mut config = opencode_config(&directory);
    let proxy_script = directory.join("qualified-opencode-proxy-script");
    #[cfg(unix)]
    fs::set_permissions(&proxy_script, fs::Permissions::from_mode(0o700)).unwrap();
    fs::write(
        &proxy_script,
        format!(
            "#!/bin/sh\nexec '{}' --state-file '{}' --call-log '{}' --require-completion-contract --durable-turn-ids --linger-after-turn-start\n",
            env!("CARGO_BIN_EXE_fake-codex-app-server"),
            directory.join("fake-opencode-state.json").display(),
            directory.join("fake-opencode-calls.log").display(),
        ),
    )
    .unwrap();
    #[cfg(unix)]
    fs::set_permissions(&proxy_script, fs::Permissions::from_mode(0o500)).unwrap();
    config
        .opencode_launch_profile
        .as_mut()
        .unwrap()
        .proxy_script = qualified_artifact(proxy_script);
    let mut first = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    first
        .execute(&command(
            1,
            "run.prepare",
            opencode_prepare_payload(&directory),
        ))
        .unwrap();
    first
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    first
        .execute(&command(3, "turn.start", json!({"text": "Edit the file."})))
        .unwrap();
    drop(first);
    let state_path = directory.join("codex-provider-state.json");
    let saved_state = fs::read(&state_path).unwrap();

    let rebuilt = rebuild_opencode_proxy(&directory, &config);
    let mut recovered = NativeProviderCommandExecutor::with_runner_config(&directory, &rebuilt);
    let error = recovered
        .execute(&command(4, "runner.drain", json!({})))
        .unwrap_err();
    assert_eq!(error.classification(), Some(PROVIDER_STATE_INCOMPATIBLE));
    assert_eq!(fs::read(&state_path).unwrap(), saved_state);
    drop(recovered);
    fs::remove_dir_all(directory).unwrap();
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn opencode_state_without_a_release_binding_stays_exact() {
    // State written before the release binding cannot prove which artifact
    // changed, so a changed profile keeps failing closed.
    let directory = temporary_directory("opencode-legacy-proxy-rebuild");
    let config = opencode_config(&directory);
    let mut first = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    first
        .execute(&command(
            1,
            "run.prepare",
            opencode_prepare_payload(&directory),
        ))
        .unwrap();
    first
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    acknowledge_delivered_events(&mut first);
    drop(first);
    let state_path = directory.join("codex-provider-state.json");
    let mut legacy: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    legacy
        .as_object_mut()
        .unwrap()
        .remove("opencodeReleaseDigest");
    fs::write(&state_path, serde_json::to_vec(&legacy).unwrap()).unwrap();

    let rebuilt = rebuild_opencode_proxy(&directory, &config);
    let mut recovered = NativeProviderCommandExecutor::with_runner_config(&directory, &rebuilt);
    let error = recovered
        .execute(&command(3, "runner.drain", json!({})))
        .unwrap_err();
    assert_eq!(error.classification(), Some(PROVIDER_STATE_INCOMPATIBLE));
    drop(recovered);
    fs::remove_dir_all(directory).unwrap();
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn resumes_opencode_after_cold_state_and_artifact_restore_into_a_new_allocation() {
    let root = temporary_directory("opencode-cold-artifact-restore");
    let account = root.join("owned-account");
    let old_state = root.join("old-controller-and-lease");
    let new_state = root.join("new-controller-and-lease");
    let old_cwd =
        root.join(".paperclip-workspaces/workspace-1-42fd5504-d7d5-4374-a622-b06335b61e61");
    let new_cwd = old_cwd.clone();
    for path in [&account, &old_state, &new_state, &old_cwd, &new_cwd] {
        fs::create_dir_all(path).unwrap();
    }
    let original_config = opencode_config(&account);
    let mut initial_config = original_config.clone();
    initial_config.state_dir = old_state.clone();
    let mut initial_payload = opencode_prepare_payload(&account);
    initial_payload["provider"]["cwd"] = json!(old_cwd);
    let mut first = NativeProviderCommandExecutor::with_runner_config(&old_state, &initial_config);
    first
        .execute(&command(1, "run.prepare", initial_payload))
        .unwrap();
    let opened = first
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    first.shutdown().unwrap();
    drop(first);
    let state = fs::read(old_state.join("codex-provider-state.json")).unwrap();
    let profile = original_config.opencode_launch_profile.as_ref().unwrap();
    let files = [
        &profile.command.path,
        &profile.proxy_script.path,
        &profile.executable.path,
    ];
    let saved: Vec<_> = files.iter().map(|path| fs::read(path).unwrap()).collect();
    for path in files {
        fs::remove_file(path).unwrap();
    }
    fs::remove_dir_all(&old_state).unwrap();
    fs::remove_dir_all(&old_cwd).unwrap();
    fs::create_dir_all(&new_cwd).unwrap();
    fs::write(new_state.join("codex-provider-state.json"), &state).unwrap();
    #[cfg(unix)]
    fs::set_permissions(
        new_state.join("codex-provider-state.json"),
        fs::Permissions::from_mode(0o600),
    )
    .unwrap();
    fs::write(
        new_cwd.join("retained-work.txt"),
        "original useful workspace content",
    )
    .unwrap();
    let mut recovered_config = original_config.clone();
    recovered_config.state_dir = new_state.clone();
    recovered_config.environment_lease_id = "new-allocation-lease".to_owned();
    let mut payload = opencode_prepare_payload(&account);
    payload["provider"]["cwd"] = json!(new_cwd);
    let calls_before = fs::read(account.join("fake-opencode-calls.log")).unwrap();
    let missing_state = root.join("rejected-controller-without-artifacts");
    fs::create_dir_all(&missing_state).unwrap();
    fs::write(missing_state.join("codex-provider-state.json"), &state).unwrap();
    #[cfg(unix)]
    fs::set_permissions(
        missing_state.join("codex-provider-state.json"),
        fs::Permissions::from_mode(0o600),
    )
    .unwrap();
    let mut missing_config = recovered_config.clone();
    missing_config.state_dir = missing_state.clone();
    let mut missing =
        NativeProviderCommandExecutor::with_runner_config(&missing_state, &missing_config);
    assert!(missing
        .execute(&command(3, "run.prepare", payload.clone()))
        .is_err());
    drop(missing);
    assert_eq!(
        fs::read(new_state.join("codex-provider-state.json")).unwrap(),
        state
    );
    assert_eq!(
        fs::read(account.join("fake-opencode-calls.log")).unwrap(),
        calls_before
    );
    for (path, bytes) in files.iter().zip(saved) {
        fs::write(path, bytes).unwrap();
        #[cfg(unix)]
        fs::set_permissions(path, fs::Permissions::from_mode(0o500)).unwrap();
    }
    let mut resumed =
        NativeProviderCommandExecutor::with_runner_config(&new_state, &recovered_config);
    resumed
        .execute(&command(4, "run.prepare", payload))
        .unwrap();
    let reopened = resumed
        .execute(&command(5, "session.open", json!({})))
        .unwrap();
    assert_eq!(reopened.result["provider"], opened.result["provider"]);
    assert_eq!(opencode_call_count(&account, "thread/start"), 1);
    assert_eq!(opencode_call_count(&account, "thread/resume"), 1);
    assert_eq!(opencode_call_count(&account, "turn/start"), 0);
    resumed
        .execute(&command(
            6,
            "turn.start",
            json!({"text":"Deliver useful output from retained work."}),
        ))
        .unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    let mut terminal = false;
    while std::time::Instant::now() < deadline {
        let events = resumed.poll_events().unwrap();
        terminal |= events
            .iter()
            .any(|event| event.event_type == "run.terminal");
        resumed.acknowledge_events(events.len()).unwrap();
        if terminal {
            break;
        }
        std::thread::sleep(Duration::from_millis(1));
    }
    assert!(
        terminal,
        "the resumed native provider must finish useful work"
    );
    assert_eq!(opencode_call_count(&account, "turn/start"), 1);
    assert_eq!(
        fs::read_to_string(new_cwd.join("retained-work.txt")).unwrap(),
        "original useful workspace content"
    );
    resumed.shutdown().unwrap();
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn rejects_pi_without_an_explicit_model_before_starting_a_sidecar() {
    let directory = temporary_directory("pi-model");
    let config = pi_acpx_config(&directory, "bootstrap");
    let mut payload = pi_prepare_payload(&directory, "bootstrap");
    // Distribution and policy are valid, but model selection is still required.
    payload["provider"]["model"] = json!(" ");
    let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    let error = executor
        .execute(&command(1, "run.prepare", payload))
        .unwrap_err();
    assert!(error
        .to_string()
        .contains("does not match a qualified immutable profile"));
    assert!(!directory.join("acpx-runtime").exists());
    assert!(!directory.join("acpx-provider-state.json").exists());
    fs::remove_dir_all(directory).unwrap();
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn pi_thinking_change_cannot_attach_to_an_existing_provider_identity() {
    let directory = temporary_directory("pi-thinking-attach");
    let config = pi_acpx_config(&directory, "bootstrap");
    let payload = pi_prepare_payload(&directory, "bootstrap");
    let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    executor
        .execute(&command(1, "run.prepare", payload.clone()))
        .unwrap();
    let opened = executor
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    assert_eq!(opened.result["piThinkingLevel"], json!("low"));
    assert_eq!(
        opened.events[0].2["providerDescriptor"]["piThinkingLevel"],
        json!("low")
    );
    let state_path = directory.join("acpx-provider-state.json");
    let prior = fs::read(&state_path).unwrap();
    for (index, mode) in ["off", "high", "max"].into_iter().enumerate() {
        let mut changed = payload.clone();
        changed["provider"]["piThinkingLevel"] = json!(mode);
        let error = executor
            .execute(&command(3 + index as u64, "run.attach", changed))
            .unwrap_err();
        assert!(
            error
                .to_string()
                .contains("requires the same settled ACPX provider profile and session"),
            "unexpected thinking identity rejection: {error}"
        );
        // The saved conversation is settled, so the controller may continue
        // the task in a fresh provider session.
        assert_eq!(error.classification(), Some(PROVIDER_STATE_INCOMPATIBLE));
        assert_eq!(fs::read(&state_path).unwrap(), prior);
    }
    executor
        .execute(&command(6, "run.attach", payload))
        .unwrap();
    executor.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn stops_an_idle_pi_provider_before_suspension_without_waiting_for_its_close_rpc() {
    let directory = temporary_directory("pi-idle-suspension");
    let mut config = pi_acpx_config(&directory, "bootstrap");
    config
        .acpx_launch_profile
        .as_mut()
        .unwrap()
        .args
        .extend(["--suspend-delay-ms".to_owned(), "8000".to_owned()]);
    let mut payload = pi_prepare_payload(&directory, "bootstrap");
    payload["provider"]["sidecarArgs"] = json!(config.acpx_launch_profile.as_ref().unwrap().args);
    let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    executor
        .execute(&command(1, "run.prepare", payload))
        .unwrap();
    executor
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    let state_path = directory.join("acpx-provider-state.json");
    let opened: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    let started = std::time::Instant::now();
    let stopped = executor
        .execute(&command(3, "turn.stop", json!({})))
        .unwrap();
    executor
        .execute(&command(4, "runner.drain", json!({})))
        .unwrap();
    executor
        .execute(&command(5, "runner.suspend", json!({})))
        .unwrap();
    let suspended: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    let elapsed = started.elapsed();
    executor.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();

    assert_eq!(stopped.result["status"], "stopped");
    assert_eq!(stopped.result["providerExitConfirmed"], true);
    assert!(
        elapsed < Duration::from_secs(3),
        "idle close took {elapsed:?}"
    );
    assert_eq!(suspended["lifecycle"], "suspended");
    assert_eq!(suspended["providerExitUnconfirmed"], false);
    assert_eq!(suspended["identity"], opened["identity"]);
    assert_eq!(suspended["activeProviderTurnId"], Value::Null);
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn idle_pi_stop_cannot_publish_a_reusable_identity_while_its_lifetime_fence_is_held() {
    let directory = temporary_directory("pi-idle-held-lifetime");
    // Linux can assign port 0 below the identity contract's dynamic-port range.
    // Keep this fixture distinct from the fake sidecar's default fence ports.
    let fence = (61_000..=u16::MAX)
        .filter_map(|port| std::net::TcpListener::bind(("127.0.0.1", port)).ok())
        .take(3)
        .collect::<Vec<_>>();
    assert_eq!(
        fence.len(),
        3,
        "three valid lifetime fence ports are required"
    );
    let ports = fence
        .iter()
        .map(|listener| listener.local_addr().unwrap().port().to_string())
        .collect::<Vec<_>>()
        .join(",");
    let mut config = pi_acpx_config(&directory, "bootstrap");
    config
        .acpx_launch_profile
        .as_mut()
        .unwrap()
        .args
        .extend(["--lifetime-fence-ports".to_owned(), ports]);
    let mut payload = pi_prepare_payload(&directory, "bootstrap");
    payload["provider"]["sidecarArgs"] = json!(config.acpx_launch_profile.as_ref().unwrap().args);
    let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    executor
        .execute(&command(1, "run.prepare", payload))
        .unwrap();
    executor
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    let state_path = directory.join("acpx-provider-state.json");
    let opened: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    let error = executor
        .execute(&command(3, "turn.stop", json!({})))
        .unwrap_err();
    assert!(error
        .to_string()
        .contains("original provider lifetime remains active"));
    let stopped: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    assert_eq!(stopped["lifecycle"], "prepared");
    assert_eq!(stopped["providerExitUnconfirmed"], true);
    assert_eq!(stopped["identity"], opened["identity"]);
    assert!(
        executor
            .execute(&command(4, "runner.suspend", json!({})))
            .is_err(),
        "unconfirmed lifetime cannot produce a suspension receipt"
    );
    let before_poll = fs::read(&state_path).unwrap();
    assert!(
        executor.poll_events().unwrap().is_empty(),
        "held lifetime cannot publish a resumed provider"
    );
    assert_eq!(
        fs::read(&state_path).unwrap(),
        before_poll,
        "polling cannot erase the unconfirmed lifetime boundary"
    );
    drop(fence);
    executor.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

fn rejected_turn_start_fixture(directory: &Path, fault: &str) -> (DurableRunnerConfig, Value) {
    let mut config = acpx_config(directory, "bootstrap");
    config
        .acpx_launch_profile
        .as_mut()
        .unwrap()
        .args
        .extend(["--reject-turn-start".to_owned(), fault.to_owned()]);
    let mut payload = prepare_payload_with_mode(directory, "codex", "bootstrap");
    payload["provider"]["sidecarArgs"] = json!(config.acpx_launch_profile.as_ref().unwrap().args);
    (config, payload)
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn rejected_turn_start_retains_only_the_definite_retryable_checkpoint() {
    for fault in [
        "resume",
        "permanent",
        "unknown",
        "lowercase",
        "message-only",
        "event",
        "wrong-id",
        "malformed",
    ] {
        let directory = temporary_directory(&format!("rejected-start-{fault}"));
        let (config, payload) = rejected_turn_start_fixture(&directory, fault);
        let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
        executor
            .execute(&command(1, "run.prepare", payload))
            .unwrap();
        executor
            .execute(&command(2, "session.open", json!({})))
            .unwrap();
        let path = directory.join("acpx-provider-state.json");
        let opened: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        executor
            .execute(&command(
                3,
                "turn.start",
                json!({"turnId":"rejected-turn", "text":"Continue saved work."}),
            ))
            .unwrap_err();
        let rejected: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(
            rejected["lifecycle"],
            if fault == "resume" {
                "prepared"
            } else {
                "closed"
            },
            "{fault}"
        );
        assert_eq!(rejected["providerExitUnconfirmed"], false, "{fault}");
        assert_eq!(rejected["identity"], opened["identity"], "{fault}");
        assert_eq!(rejected["activeTurnId"], Value::Null, "{fault}");
        executor
            .execute(&command(4, "runner.drain", json!({})))
            .unwrap();
        executor
            .execute(&command(5, "runner.suspend", json!({})))
            .unwrap();
        let suspended: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(
            suspended["lifecycle"],
            if fault == "resume" {
                "suspended"
            } else {
                "closed"
            },
            "{fault}"
        );
        executor.shutdown().unwrap();
        fs::remove_dir_all(directory).unwrap();
    }
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn rejected_turn_start_cannot_publish_a_checkpoint_while_its_provider_lifetime_is_held() {
    let directory = temporary_directory("rejected-start-held-lifetime");
    let fence = (61_000..=u16::MAX)
        .filter_map(|port| std::net::TcpListener::bind(("127.0.0.1", port)).ok())
        .take(3)
        .collect::<Vec<_>>();
    assert_eq!(fence.len(), 3);
    let ports = fence
        .iter()
        .map(|listener| listener.local_addr().unwrap().port().to_string())
        .collect::<Vec<_>>()
        .join(",");
    let (mut config, mut payload) = rejected_turn_start_fixture(&directory, "resume");
    config
        .acpx_launch_profile
        .as_mut()
        .unwrap()
        .args
        .extend(["--lifetime-fence-ports".to_owned(), ports]);
    payload["provider"]["sidecarArgs"] = json!(config.acpx_launch_profile.as_ref().unwrap().args);
    let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    executor
        .execute(&command(1, "run.prepare", payload))
        .unwrap();
    executor
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    let error = executor
        .execute(&command(
            3,
            "turn.start",
            json!({"turnId":"rejected-turn", "text":"Continue saved work."}),
        ))
        .unwrap_err();
    assert!(
        error
            .to_string()
            .contains("original provider lifetime remains active"),
        "{error}"
    );
    let path = directory.join("acpx-provider-state.json");
    let state: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(state["lifecycle"], "prepared");
    assert_eq!(state["providerExitUnconfirmed"], true);
    assert!(executor
        .execute(&command(4, "runner.suspend", json!({})))
        .is_err());
    assert!(executor.poll_events().unwrap().is_empty());
    let after_poll: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(after_poll, state);
    drop(fence);
    executor.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
#[cfg_attr(windows, ignore = "verified launch is not supported on Windows yet")]
fn publishes_only_changed_pi_controls_before_the_new_turn() {
    for (mode, initially_available, turn_available) in [
        ("controls-lazy", false, true),
        ("controls-downgrade", true, false),
        ("controls", true, true),
    ] {
        let directory = temporary_directory(mode);
        let config = pi_acpx_config(&directory, mode);
        let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
        executor
            .execute(&command(
                1,
                "run.prepare",
                pi_prepare_payload(&directory, mode),
            ))
            .unwrap();
        let opened = executor
            .execute(&command(2, "session.open", json!({})))
            .unwrap();
        assert_eq!(
            opened.events[0].2["providerDescriptor"]["turnControls"],
            json!({"steering":initially_available, "queuedFollowUp":initially_available})
        );

        let started = executor
            .execute(&command(
                3,
                "turn.start",
                json!({
                    "text":"Work", "turnId":"provider-turn-controls"
                }),
            ))
            .unwrap();
        assert_eq!(started.result["providerTurnId"], "provider-turn-controls");
        let expected_types = if initially_available != turn_available {
            vec!["session.capabilities.updated", "turn.started"]
        } else {
            vec!["turn.started"]
        };
        assert_eq!(
            started
                .events
                .iter()
                .map(|event| event.0.as_str())
                .collect::<Vec<_>>(),
            expected_types
        );
        if initially_available != turn_available {
            assert_eq!(
                started.events[0].2["turnControls"],
                json!({"steering":turn_available, "queuedFollowUp":turn_available})
            );
        }
        let turn = &started.events.last().unwrap().2;
        assert_eq!(turn["providerTurnId"], "provider-turn-controls");
        assert_eq!(turn["turn"]["id"], "provider-turn-controls");
        executor.shutdown().unwrap();
        fs::remove_dir_all(directory).unwrap();
    }
}
