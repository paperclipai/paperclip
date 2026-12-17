use super::*;
use crate::durable::QualifiedLaunchArtifact;
use sha2::{Digest, Sha256};
use std::os::unix::fs::PermissionsExt;

#[cfg(unix)]
fn node_binary() -> PathBuf {
    for candidate in [
        std::env::var_os("NODE").map(PathBuf::from),
        std::process::Command::new("which")
            .arg("node")
            .output()
            .ok()
            .filter(|output| output.status.success())
            .and_then(|output| String::from_utf8(output.stdout).ok())
            .map(|text| PathBuf::from(text.trim())),
    ]
    .into_iter()
    .flatten()
    {
        if candidate.is_file() {
            return fs::canonicalize(candidate).unwrap();
        }
    }
    panic!("node binary is required for OpenCode warm-park tests");
}

#[cfg(unix)]
fn qualified_artifact(path: &std::path::Path) -> QualifiedLaunchArtifact {
    QualifiedLaunchArtifact {
        path: path.to_path_buf(),
        sha256: format!("sha256:{:x}", Sha256::digest(fs::read(path).unwrap())),
    }
}

#[cfg(unix)]
fn opencode_test_profile(directory: &std::path::Path, proxy_source: &str) -> OpenCodeLaunchProfile {
    let proxy = directory.join("opencode-proxy.cjs");
    let executable = directory.join("opencode-bin");
    fs::write(&proxy, proxy_source).unwrap();
    fs::write(&executable, b"#!/bin/sh\nexit 0\n").unwrap();
    // The production launch path rejects group- or world-writable artifacts;
    // pin the proxy's mode so the suite does not depend on the runner umask.
    fs::set_permissions(&proxy, fs::Permissions::from_mode(0o644)).unwrap();
    fs::set_permissions(&executable, fs::Permissions::from_mode(0o755)).unwrap();
    // The launch path verifies the node interpreter itself as the "proxy
    // command" with the same mode rule, so a host node binary installed
    // group-writable (some CI runners) fails qualification through no fault
    // of the suite. Run against a per-suite copy pinned to 0755; the file is
    // named `node` so is_node_interpreter keeps the CommonJS argv contract.
    let node = directory.join("node");
    fs::copy(node_binary(), &node).unwrap();
    fs::set_permissions(&node, fs::Permissions::from_mode(0o755)).unwrap();
    OpenCodeLaunchProfile {
        command: qualified_artifact(&node),
        proxy_script: qualified_artifact(&proxy),
        executable: qualified_artifact(&executable),
    }
}

#[cfg(unix)]
fn opencode_test_config(
    cwd: &std::path::Path,
    profile: &OpenCodeLaunchProfile,
) -> CodexProviderConfig {
    CodexProviderConfig {
        provider: "opencode".to_owned(),
        driver: "opencode_server".to_owned(),
        provider_version: "1.18.34".to_owned(),
        command: profile.command.path.clone(),
        args: vec![profile.proxy_script.path.to_string_lossy().into_owned()],
        cwd: cwd.to_string_lossy().into_owned(),
        model: Some("openrouter/model".to_owned()),
        provider_session_id: None,
        instructions: String::new(),
        approval_policy: "never".to_owned(),
        externally_sandboxed: false,
        read_only: false,
        include_skill_instructions: None,
        conversation_mode: None,
    }
}

#[cfg(unix)]
fn make_opencode_proxy_script(thread_read_result_js: &str, emit_after_turn_js: &str) -> String {
    format!(
        r#"
const readline = require("node:readline");
const rl = readline.createInterface({{ input: process.stdin }});
const send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
rl.on("line", (line) => {{
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  switch (msg.method) {{
    case "initialize":
      send({{ id: msg.id, result: {{ user: {{ sessionId: "opencode" }}, serverInfo: {{ name: "opencode", version: "1.18.34" }} }} }});
      break;
    case "thread/start":
      send({{ id: msg.id, result: {{ thread: {{ id: "thread-oc-1", sessionId: "thread-oc-1" }} }} }});
      break;
    case "thread/resume":
      send({{ id: msg.id, result: {{ thread: {{ id: msg.params.threadId, sessionId: msg.params.threadId }} }} }});
      break;
    case "thread/read":
      send({{ id: msg.id, result: {thread_read_result_js} }});
      break;
    case "thread/goal/get":
      send({{ id: msg.id, error: {{ code: -32601, message: "OpenCode does not support thread/goal/get" }} }});
      break;
    case "turn/start":
      send({{ id: msg.id, result: {{ turn: {{ id: "turn-oc-1", status: "inProgress" }} }} }});
      send({{ method: "turn/started", params: {{ threadId: "thread-oc-1", turn: {{ id: "turn-oc-1", status: "inProgress" }} }} }});
      send({{ method: "item/agentMessage/delta", params: {{ threadId: "thread-oc-1", turnId: "turn-oc-1", itemId: "msg-1", delta: "Done." }} }});
      send({{ method: "turn/completed", params: {{ threadId: "thread-oc-1", turn: {{ id: "turn-oc-1", status: "completed" }} }} }});
      {emit_after_turn_js}
      break;
    default:
      send({{ id: msg.id, error: {{ code: -32601, message: "unsupported: " + msg.method }} }});
  }}
}});
"#
    )
}

#[cfg(unix)]
#[test]
fn opencode_host_park_ready_succeeds_after_settled_turn_and_fails_closed_otherwise() {
    let directory = std::env::temp_dir().join(format!(
        "paperclip-opencode-park-ready-{}",
        uuid::Uuid::new_v4()
    ));
    fs::create_dir_all(&directory).unwrap();
    let script = make_opencode_proxy_script(
        r#"{ thread: { id: "thread-oc-1", status: { type: "idle" }, turns: [] } }"#,
        "",
    );
    let profile = opencode_test_profile(&directory, &script);
    let config = opencode_test_config(&directory, &profile);

    let mut provider = CodexProvider::start_with_tools_for_generation(
        &config,
        [],
        None,
        1,
        Some(&profile),
        None,
        None,
    )
    .unwrap();
    provider.start_turn("Say hello", &config.cwd).unwrap();

    let mut state = CodexProviderState::new(config, None, ProviderToolBridge::default());
    state.thread_id = Some("thread-oc-1".to_owned());
    state.active_provider_turn_id = Some("turn-oc-1".to_owned());
    state.lifecycle = "turn_active".to_owned();
    state.provider_process_generation = provider.process_generation();

    let mut executor = CodexCommandExecutor::new(&directory);
    executor.opencode_launch_profile = Some(profile.clone());
    executor.event_identity = Some(ProviderEventIdentity {
        runner_instance_id: "runner-1".to_owned(),
        run_id: "run-1".to_owned(),
        normalized_session_id: "session-1".to_owned(),
        turn_id: "turn-1".to_owned(),
        item_id: "item-1".to_owned(),
    });
    executor.state = Some(state);
    executor.provider = Some(provider);
    executor.restore_checked = true;
    executor.save_state().unwrap();

    // While the turn is still active, parking must fail closed.
    assert!(!executor.host_park_ready().unwrap());

    // Poll until the turn settles.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        let events = executor.poll_events().unwrap();
        if events
            .iter()
            .any(|event| event.event_type == "turn.completed")
        {
            break;
        }
        assert!(std::time::Instant::now() < deadline);
        std::thread::sleep(std::time::Duration::from_millis(10));
    }

    // Unacknowledged pending events must block parking.
    assert!(!executor.host_park_ready().unwrap());

    // Once pending events are drained/acknowledged, OpenCode is ready to park.
    executor.state.as_mut().unwrap().pending_events.clear();
    executor.state.as_mut().unwrap().queued_events.clear();
    executor.save_state().unwrap();
    assert!(executor.host_park_ready().unwrap());

    // Remote facade provider (cursor_cloud) must remain excluded from local parking.
    executor.state.as_mut().unwrap().config.provider = "cursor_cloud".to_owned();
    executor.state.as_mut().unwrap().config.driver = "cursor_cloud_api".to_owned();
    assert!(!executor.host_park_ready().unwrap());

    executor.provider.as_mut().unwrap().shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[cfg(unix)]
fn dormant_opencode_executor(
    directory: &std::path::Path,
    profile: OpenCodeLaunchProfile,
) -> CodexCommandExecutor {
    let mut executor = CodexCommandExecutor::new(directory);
    let mut state = CodexProviderState::new(
        opencode_test_config(directory, &profile),
        None,
        ProviderToolBridge::default(),
    );
    executor.opencode_launch_profile = Some(profile);
    executor.recovery_pending_effects = Some(0);
    state.thread_id = Some("thread-oc-1".to_owned());
    state.lifecycle = "session_open".to_owned();
    state.completed_turn_authoritative = true;
    state.completed_turn_process_generation = Some(1);
    state.completed_provider_turn_id = Some("turn-oc-1".to_owned());
    state.provider_process_generation = 1;
    state.opencode_launch_profile_digest = executor
        .bind_opencode_launch_profile(&state.config)
        .unwrap();
    executor.state = Some(state);
    executor.restore_checked = true;
    executor.save_state().unwrap();
    executor
}

#[cfg(unix)]
#[test]
fn opencode_dormant_restore_verifies_idle_thread_without_goal_probe() {
    let directory = std::env::temp_dir().join(format!(
        "paperclip-opencode-dormant-ok-{}",
        uuid::Uuid::new_v4()
    ));
    fs::create_dir_all(&directory).unwrap();
    // Proxy returns an error on thread/goal/get to prove OpenCode dormant restore
    // never issues the Codex-only goal RPC.
    let script = make_opencode_proxy_script(
        r#"{ thread: { id: "thread-oc-1", status: { type: "idle" }, turns: [] } }"#,
        "",
    );
    let profile = opencode_test_profile(&directory, &script);
    let mut executor = dormant_opencode_executor(&directory, profile);

    executor.restore_provider_if_needed().unwrap();
    assert!(executor.provider.is_some());
    assert_eq!(
        executor.state.as_ref().unwrap().provider_process_generation,
        2
    );
    // A freshly restored process generation cannot immediately re-park before
    // completing a turn in its own generation (same fail-closed invariant as Codex).
    assert!(!executor.host_park_ready().unwrap());

    executor.provider.as_mut().unwrap().shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[cfg(unix)]
#[test]
fn opencode_dormant_restore_fails_closed_on_active_status_turn_or_wrong_thread() {
    for (label, read_result, expected_substring) in [
        (
            "active-status",
            r#"{ thread: { id: "thread-oc-1", status: { type: "active" }, turns: [] } }"#,
            "saved dormant OpenCode session resumed unexpected active work",
        ),
        (
            "in-progress-turn",
            r#"{ thread: { id: "thread-oc-1", status: { type: "idle" }, turns: [{ id: "turn-live", status: "inProgress" }] } }"#,
            "saved dormant OpenCode session resumed unexpected active work",
        ),
        (
            "wrong-thread",
            r#"{ thread: { id: "thread-other", status: { type: "idle" }, turns: [] } }"#,
            "dormant recovery thread probe returned a different OpenCode thread",
        ),
    ] {
        let directory = std::env::temp_dir().join(format!(
            "paperclip-opencode-dormant-fail-{label}-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&directory).unwrap();
        let script = make_opencode_proxy_script(read_result, "");
        let profile = opencode_test_profile(&directory, &script);
        let mut executor = dormant_opencode_executor(&directory, profile);

        let error = executor.restore_provider_if_needed().unwrap_err();
        assert!(
            error.to_string().contains(expected_substring),
            "case {label}: unexpected error: {error}"
        );
        assert!(executor.provider.is_none());
        fs::remove_dir_all(directory).unwrap();
    }
}

#[cfg(unix)]
#[test]
fn opencode_poll_disconnected_events_drains_live_local_provider() {
    let directory = std::env::temp_dir().join(format!(
        "paperclip-opencode-disconnected-poll-{}",
        uuid::Uuid::new_v4()
    ));
    fs::create_dir_all(&directory).unwrap();
    let script = make_opencode_proxy_script(
        r#"{ thread: { id: "thread-oc-1", status: { type: "idle" }, turns: [] } }"#,
        "",
    );
    let profile = opencode_test_profile(&directory, &script);
    let config = opencode_test_config(&directory, &profile);

    let mut provider = CodexProvider::start_with_tools_for_generation(
        &config,
        [],
        None,
        1,
        Some(&profile),
        None,
        None,
    )
    .unwrap();
    provider.start_turn("Say hello", &config.cwd).unwrap();

    let mut state = CodexProviderState::new(config, None, ProviderToolBridge::default());
    state.thread_id = Some("thread-oc-1".to_owned());
    state.active_provider_turn_id = Some("turn-oc-1".to_owned());
    state.lifecycle = "turn_active".to_owned();
    state.provider_process_generation = provider.process_generation();

    let mut executor = CodexCommandExecutor::new(&directory);
    executor.opencode_launch_profile = Some(profile);
    executor.event_identity = Some(ProviderEventIdentity {
        runner_instance_id: "runner-1".to_owned(),
        run_id: "run-1".to_owned(),
        normalized_session_id: "session-1".to_owned(),
        turn_id: "turn-1".to_owned(),
        item_id: "item-1".to_owned(),
    });
    executor.state = Some(state);
    executor.provider = Some(provider);
    executor.restore_checked = true;
    executor.save_state().unwrap();

    // Disconnected polling drains passive output durably while holding
    // terminal control settlement until the controller reconnects.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    let mut observed = Vec::new();
    loop {
        assert!(
            std::time::Instant::now() < deadline,
            "timed out waiting for disconnected output; observed={observed:?}"
        );
        let events = executor.poll_disconnected_events().unwrap();
        if events.is_empty() {
            std::thread::sleep(std::time::Duration::from_millis(10));
            continue;
        }
        assert!(
            !events
                .iter()
                .any(|event| event.event_type == "turn.completed"),
            "disconnected poll must hold terminal settlement for reconnect"
        );
        let count = events.len();
        observed.extend(events);
        executor.acknowledge_events(count).unwrap();
        if observed
            .iter()
            .any(|event| event.payload["text"] == "Done.")
        {
            break;
        }
    }

    // Reconnecting via poll_events settles the deferred terminal event.
    let settled = executor.poll_events().unwrap();
    assert!(settled
        .iter()
        .any(|event| event.event_type == "turn.completed"));

    executor.provider.as_mut().unwrap().shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}
