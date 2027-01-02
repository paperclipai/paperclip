use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};

use paperclip_runner_core::codex_provider::{
    CodexProvider, CodexProviderConfig, CodexProviderEvent,
};
use paperclip_runner_core::durable::{
    Command, CommandDisposition, CommandExecutor, DurableRunnerConfig, DurableRunnerError,
    DurableStateStore, EventPriority, PolledEvent, TerminalDeliveryReconciliation,
};
use paperclip_runner_core::native_provider_backend::NativeProviderCommandExecutor;
use paperclip_runner_core::provider_backend::CodexCommandExecutor;
use paperclip_runner_core::provider_bridge::{
    authorized_tool_catalog_digest, AuthorizedTool, AuthorizedToolSet, ProviderToolBridge,
    ToolResult, TOOL_SET_SCHEMA,
};
use paperclip_runner_core::provider_events::normalize_codex_notification;
use serde_json::{json, Value};

#[path = "support/codex_assigned_tool_validation.rs"]
mod assigned_tool_validation;
#[path = "support/codex_human_input_validation.rs"]
mod human_input_validation;

static NEXT_DIRECTORY: AtomicU64 = AtomicU64::new(1);
static RECEIPT_LIMIT_TEST_LOCK: Mutex<()> = Mutex::new(());

const EVENT_WAIT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);

fn event_deadline() -> std::time::Instant {
    std::time::Instant::now() + EVENT_WAIT_TIMEOUT
}

fn lock_receipt_limit_test() -> MutexGuard<'static, ()> {
    RECEIPT_LIMIT_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// A process group leader that has already exited, as a provider launch
/// leaves behind when its runner is killed before admitting it.
#[cfg(unix)]
fn exited_provider_process_group() -> u32 {
    use std::os::unix::process::CommandExt;
    let mut child = std::process::Command::new("sleep")
        .arg("30")
        .process_group(0)
        .spawn()
        .expect("spawn a provider stand-in");
    let pid = child.id();
    child.kill().unwrap();
    child.wait().unwrap();
    pid
}

#[cfg(unix)]
#[test]
fn restart_relaunches_a_provider_whose_runner_died_before_admitting_it() {
    let directory = temporary_directory("orphaned-provider-startup");
    let runner_config = durable_config(&directory);
    let mut first = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    first
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": provider_config(&directory, &["--hold-turn"])}),
        ))
        .unwrap();
    first
        .execute(&command("open", 2, "session.open", json!({})))
        .unwrap();
    first
        .execute(&command(
            "start",
            3,
            "turn.start",
            json!({"text": "Survive a restart during provider relaunch."}),
        ))
        .unwrap();
    first.shutdown().unwrap();
    drop(first);

    // The next runner began restoring the provider, spawned it, and was
    // killed before admission. The spawned process group has since exited.
    let state_path = directory.join("codex-provider-state.json");
    let mut state: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    assert_eq!(state["lifecycle"], "turn_active");
    let pid = exited_provider_process_group();
    let generation = state["providerProcessGeneration"].as_u64().unwrap() + 1;
    state["startupAttempt"] = json!({
        "schema": "paperclip.provider_startup.v1",
        "launchId": "afd87635-67c2-4b18-8ce1-9a97da4be2f4",
        "phase": "spawned",
        "trigger": "restore",
        "attemptedProcessGeneration": generation,
        "origin": null,
        "command": {"commandId": "command_resume_probe_1", "controllerSeq": 9, "commandType": "runner.drain"},
        "configurationFingerprint": format!("sha256:{}", "a".repeat(64)),
        "requestedThreadId": state["threadId"],
        "authenticatedThreadId": null,
        "processId": pid,
        "processGroupId": pid,
        "failedStage": null,
        "directChildExitObserved": false,
        "exitCode": null,
        "signal": null,
        "processTreeRetired": false,
    });
    fs::write(&state_path, serde_json::to_vec(&state).unwrap()).unwrap();

    let resumes_before = call_count(&directory, "thread/resume");
    let mut recovered = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    recovered
        .execute(&command(
            "command_resume_probe_2",
            10,
            "runner.drain",
            json!({}),
        ))
        .expect("an exited, unadmitted provider launch no longer blocks recovery");
    assert_eq!(call_count(&directory, "thread/resume"), resumes_before + 1);
    let events = recovered.retained_events().unwrap();
    assert!(events
        .iter()
        .any(|event| event.event_type == "harness.diagnostic"
            && event.payload["code"] == "provider_startup_retired"
            && event.payload["startup"]["processId"] == pid));
    let saved: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    assert!(saved["startupAttempt"].is_null());
    recovered.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

/// A provider relaunch whose reply never came within the runner's 30 s request
/// deadline (a stalled or frozen host: restart-chaos TM2 freezes the runner
/// and the provider while the monotonic clock keeps running). The runner
/// retires that provider and records the failed startup. A later runner must
/// relaunch it instead of refusing every restore until the user clicks Retry.
#[cfg(unix)]
#[test]
fn restart_relaunches_a_provider_whose_relaunch_timed_out_without_a_reply() {
    let directory = temporary_directory("timed-out-provider-startup");
    let runner_config = durable_config(&directory);
    let mut first = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    first
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": provider_config(
                &directory,
                &["--hold-turn", "--stall-first-thread-resume-ms", "33000"],
            )}),
        ))
        .unwrap();
    first
        .execute(&command("open", 2, "session.open", json!({})))
        .unwrap();
    first
        .execute(&command(
            "start",
            3,
            "turn.start",
            json!({"text": "Survive a stalled provider relaunch."}),
        ))
        .unwrap();
    first.shutdown().unwrap();
    drop(first);

    // The next runner relaunches the provider; thread/resume gets no reply.
    let mut stalled = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    let error = stalled
        .execute(&command(
            "command_resume_probe_1",
            9,
            "runner.drain",
            json!({}),
        ))
        .unwrap_err();
    assert!(error.to_string().contains("timed out"), "{error}");
    drop(stalled);
    let state_path = directory.join("codex-provider-state.json");
    let saved: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    let fact = &saved["startupAttempt"];
    assert_eq!(fact["phase"], "initialization_failed");
    assert_eq!(fact["failedStage"], "thread_open");
    assert_eq!(fact["noReply"], true);
    assert_eq!(fact["directChildExitObserved"], true);

    let resumes_before = call_count(&directory, "thread/resume");
    let mut recovered = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    recovered
        .execute(&command(
            "command_resume_probe_2",
            10,
            "runner.drain",
            json!({}),
        ))
        .expect("a provider launch that timed out without a reply no longer blocks recovery");
    assert_eq!(call_count(&directory, "thread/resume"), resumes_before + 1);
    let events = recovered.retained_events().unwrap();
    assert!(events
        .iter()
        .any(|event| event.event_type == "harness.diagnostic"
            && event.payload["code"] == "provider_startup_retired"
            && event.payload["startup"]["phase"] == "initialization_failed"));
    let saved: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    assert!(saved["startupAttempt"].is_null());
    recovered.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

/// A provider that closed its stdout without replying failed; it was not a
/// silent stall. Its fence stays closed even after its process is gone.
#[cfg(unix)]
#[test]
fn restart_keeps_the_fence_for_a_provider_that_closed_stdout_without_a_reply() {
    let directory = temporary_directory("closed-stdout-provider-startup");
    let runner_config = durable_config(&directory);
    let mut first = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    first
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": provider_config(
                &directory,
                &["--hold-turn", "--close-stdout-on-first-thread-resume"],
            )}),
        ))
        .unwrap();
    first
        .execute(&command("open", 2, "session.open", json!({})))
        .unwrap();
    first
        .execute(&command(
            "start",
            3,
            "turn.start",
            json!({"text": "Fail a provider relaunch by closing stdout."}),
        ))
        .unwrap();
    first.shutdown().unwrap();
    drop(first);

    let mut failed = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    failed
        .execute(&command(
            "command_resume_probe_1",
            9,
            "runner.drain",
            json!({}),
        ))
        .unwrap_err();
    drop(failed);
    let state_path = directory.join("codex-provider-state.json");
    let saved: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    let fact = &saved["startupAttempt"];
    assert_eq!(fact["phase"], "initialization_failed");
    assert_eq!(fact["failedStage"], "thread_open");
    assert!(fact.get("noReply").is_none(), "{fact}");

    let mut restarted = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    let error = restarted
        .execute(&command(
            "command_resume_probe_2",
            10,
            "runner.drain",
            json!({}),
        ))
        .unwrap_err();
    assert!(error
        .to_string()
        .contains("provider startup ownership remains unadmitted"));
    fs::remove_dir_all(directory).unwrap();
}

fn temporary_directory(label: &str) -> PathBuf {
    let directory = std::env::temp_dir().join(format!(
        "paperclip-runner-codex-{label}-{}-{}",
        std::process::id(),
        NEXT_DIRECTORY.fetch_add(1, Ordering::Relaxed)
    ));
    let _ = fs::remove_dir_all(&directory);
    fs::create_dir_all(&directory).expect("create Codex integration-test directory");
    directory
}

fn provider_config(directory: &Path, switches: &[&str]) -> CodexProviderConfig {
    let mut args = vec![
        "--state-file".to_owned(),
        directory
            .join("fake-state.json")
            .to_string_lossy()
            .into_owned(),
        "--call-log".to_owned(),
        directory.join("calls.log").to_string_lossy().into_owned(),
    ];
    args.extend(switches.iter().map(|value| (*value).to_owned()));
    CodexProviderConfig {
        provider: "codex".to_owned(),
        driver: "codex_app_server".to_owned(),
        provider_version: "fake-1".to_owned(),
        command: PathBuf::from(env!("CARGO_BIN_EXE_fake-codex-app-server")),
        args,
        cwd: std::env::current_dir()
            .expect("resolve test cwd")
            .to_string_lossy()
            .into_owned(),
        model: Some("test-model".to_owned()),
        provider_session_id: None,
        instructions: "Stay inside the test workspace.".to_owned(),
        approval_policy: "never".to_owned(),
        externally_sandboxed: false,
        read_only: false,
        include_skill_instructions: None,
        conversation_mode: None,
    }
}

fn dormant_source_fixture(directory: &Path) -> (DurableRunnerConfig, Value) {
    dormant_source_fixture_with_switches(directory, &[])
}

fn dormant_source_fixture_with_switches(
    directory: &Path,
    switches: &[&str],
) -> (DurableRunnerConfig, Value) {
    let mut switches_with_defaults = vec!["--record-process-start", "--durable-turn-ids"];
    switches_with_defaults.extend_from_slice(switches);
    let config = durable_config(directory);
    let mut executor = CodexCommandExecutor::with_runner_config(directory, &config);
    executor
        .execute(&command(
            "prepare-source",
            1,
            "run.prepare",
            json!({"provider":provider_config(directory, &switches_with_defaults)}),
        ))
        .unwrap();
    executor
        .execute(&command("open-source", 2, "session.open", json!({})))
        .unwrap();
    executor
        .execute(&command(
            "source-turn",
            3,
            "turn.start",
            json!({"text":"Complete the source turn."}),
        ))
        .unwrap();
    wait_for_executor_event(&mut executor, "turn.completed");
    while !poll_and_ack(&mut executor).unwrap().is_empty() {}
    executor.shutdown().unwrap();
    let provider =
        serde_json::from_slice(&fs::read(directory.join("codex-provider-state.json")).unwrap())
            .unwrap();
    (config, provider)
}

#[test]
fn ordinary_recovery_restores_a_completed_idle_session() {
    let directory = temporary_directory("dormant-recovery");
    let (config, _) = dormant_source_fixture(&directory);
    let runner = DurableStateStore::new(&directory)
        .unwrap()
        .load_or_create(&config)
        .unwrap()
        .0;
    let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    executor.observe_recovery_state(&runner).unwrap();
    executor
        .execute(&command("restore", 1, "session.snapshot", json!({})))
        .unwrap();
    while !poll_and_ack(&mut executor).unwrap().is_empty() {}
    let snapshot = executor
        .execute(&command("snapshot", 2, "session.snapshot", json!({})))
        .unwrap();
    assert_eq!(
        snapshot.result["warmAttachReady"], true,
        "{}",
        snapshot.result
    );
    assert_eq!(call_count(&directory, "process-start"), 2);
    assert_eq!(call_count(&directory, "turn/start"), 1);
    // Warm attachment readiness does not prove this new provider generation
    // completed its own authoritative turn.
    assert!(!executor.host_park_ready().unwrap());
    executor.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn a_fresh_runner_waits_for_run_attach_before_restoring_a_saved_session() {
    let directory = temporary_directory("fresh-runner-attach");
    let (config, _) = dormant_source_fixture(&directory);
    let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    executor.observe_fresh_durable_state().unwrap();
    assert_waits_for_run_attach(&mut executor, &directory);

    let attached = executor
        .execute(&command(
            "attach",
            2,
            "run.attach",
            json!({"authorizedTools": task_context_tool_set()}),
        ))
        .expect("attach the new run to the saved session");
    assert!(attached
        .events
        .iter()
        .any(|(event_type, _, _)| event_type == "run.attached"));
    assert_eq!(call_count(&directory, "process-start"), 2);

    executor
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Continue the saved conversation."}),
        ))
        .expect("start the new run's turn");
    wait_for_executor_event(&mut executor, "turn.completed");
    assert_eq!(call_count(&directory, "process-start"), 2);
    assert_eq!(call_count(&directory, "turn/start"), 2);
    executor.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

fn assert_waits_for_run_attach(executor: &mut NativeProviderCommandExecutor, directory: &Path) {
    assert!(poll_and_ack(executor).unwrap().is_empty());
    executor
        .execute(&command("snapshot", 1, "session.snapshot", json!({})))
        .expect("a snapshot reads the saved session without restoring it");
    let refused = executor
        .execute(&command(
            "early-turn",
            1,
            "turn.start",
            json!({"text": "Start before attachment."}),
        ))
        .expect_err("a fresh runner must not start work before run.attach");
    assert!(
        refused
            .to_string()
            .contains("requires run.attach before commands from a new run"),
        "unexpected refusal: {refused}"
    );
    assert_eq!(call_count(directory, "process-start"), 1);
}

#[test]
fn a_fresh_runner_restarted_before_run_attach_still_waits_for_it() {
    let directory = temporary_directory("fresh-runner-restart");
    let (config, _) = dormant_source_fixture(&directory);
    let mut first = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    first.observe_fresh_durable_state().unwrap();
    assert_waits_for_run_attach(&mut first, &directory);
    drop(first);

    let mut restarted = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    assert_waits_for_run_attach(&mut restarted, &directory);
    let attached = restarted
        .execute(&command(
            "attach",
            2,
            "run.attach",
            json!({"authorizedTools": task_context_tool_set()}),
        ))
        .expect("attach the new run after the restart");
    assert!(attached
        .events
        .iter()
        .any(|(event_type, _, _)| event_type == "run.attached"));
    assert_eq!(call_count(&directory, "process-start"), 2);
    restarted.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn a_runner_lost_right_after_a_fresh_start_keeps_the_attach_wait() {
    let directory = temporary_directory("fresh-runner-lost");
    let (config, _) = dormant_source_fixture(&directory);
    NativeProviderCommandExecutor::with_runner_config(&directory, &config)
        .observe_fresh_durable_state()
        .unwrap();
    let mut restarted = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    assert_waits_for_run_attach(&mut restarted, &directory);
    restarted.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn a_recovered_runner_restores_a_saved_session_before_run_attach() {
    let directory = temporary_directory("recovered-runner-attach");
    let (config, _) = dormant_source_fixture(&directory);
    let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    let snapshot = executor
        .execute(&command("snapshot", 1, "session.snapshot", json!({})))
        .expect("a recovered runner serves its own saved session");
    assert_eq!(
        snapshot.result["status"], "session_open",
        "{}",
        snapshot.result
    );
    assert_eq!(call_count(&directory, "process-start"), 2);
    executor.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn ordinary_recovery_checks_saved_dormant_state_against_live_work() {
    for fault in ["active", "goal"] {
        let directory = temporary_directory("dormant-live-recovery");
        let (config, _) = dormant_source_fixture(&directory);
        let path = directory.join("fake-state.json");
        let mut live: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        if fault == "active" {
            live["activeTurnId"] = json!("unexpected-provider-turn");
        } else {
            live["goal"] = json!({"objective":"Unexpected autonomous work", "status":"active"});
        }
        fs::write(&path, serde_json::to_vec(&live).unwrap()).unwrap();
        let runner = DurableStateStore::new(&directory)
            .unwrap()
            .load_or_create(&config)
            .unwrap()
            .0;
        let mut recovered = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
        recovered.observe_recovery_state(&runner).unwrap();
        assert_eq!(call_count(&directory, "process-start"), 1);
        let error = recovered
            .execute(&command("snapshot", 1, "session.snapshot", json!({})))
            .unwrap_err();
        assert!(
            error.to_string().contains("saved dormant Codex"),
            "{fault}: {error}"
        );
        assert_eq!(call_count(&directory, "process-start"), 2);
        drop(recovered);
        fs::remove_dir_all(directory).unwrap();
    }
}

#[test]
fn dormant_recovery_rejects_goal_activation_during_the_final_thread_read() {
    let directory = temporary_directory("dormant-goal-during-read");
    let trigger = directory.join("activate-goal");
    let (config, _) = dormant_source_fixture_with_switches(
        &directory,
        &["--goal-on-thread-read-file", trigger.to_str().unwrap()],
    );
    fs::write(&trigger, b"active").unwrap();
    let runner = DurableStateStore::new(&directory)
        .unwrap()
        .load_or_create(&config)
        .unwrap()
        .0;
    let mut recovered = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    recovered.observe_recovery_state(&runner).unwrap();
    let result = recovered.execute(&command("snapshot", 1, "session.snapshot", json!({})));
    assert_eq!(call_count(&directory, "late-goal-on-thread-read"), 1);
    let error = result.expect_err("late goal activation must refuse dormant recovery");
    assert!(error.to_string().contains("saved dormant Codex"), "{error}");
    let state: Value =
        serde_json::from_slice(&fs::read(directory.join("codex-provider-state.json")).unwrap())
            .unwrap();
    assert_eq!(state["startupAttempt"]["directChildExitObserved"], true);
    #[cfg(unix)]
    assert!(
        !std::process::Command::new("kill")
            .args([
                "-0",
                &state["startupAttempt"]["processId"]
                    .as_u64()
                    .unwrap()
                    .to_string()
            ])
            .output()
            .unwrap()
            .status
            .success(),
        "provider must be reaped before refusal returns"
    );
    assert_eq!(call_count(&directory, "process-start"), 2);
    assert_eq!(call_count(&directory, "turn/start"), 1);
    drop(recovered);
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn dormant_recovery_delivers_a_paused_goal_observed_during_the_final_thread_read() {
    let directory = temporary_directory("paused-goal-during-read");
    let trigger = directory.join("paused-goal");
    let (config, _) = dormant_source_fixture_with_switches(
        &directory,
        &["--goal-on-thread-read-file", trigger.to_str().unwrap()],
    );
    fs::write(&trigger, b"paused").unwrap();
    let runner = DurableStateStore::new(&directory)
        .unwrap()
        .load_or_create(&config)
        .unwrap()
        .0;
    let mut recovered = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    recovered.observe_recovery_state(&runner).unwrap();
    recovered
        .execute(&command("snapshot", 1, "session.snapshot", json!({})))
        .unwrap();
    assert_eq!(call_count(&directory, "late-goal-on-thread-read"), 1);
    let update = wait_for_executor_event(&mut recovered, "session.goal.updated");
    assert_eq!(update.payload["goal"]["status"], "paused");
    drop(recovered);
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn ordinary_recovery_preserves_pending_same_run_goal_effects() {
    for status in ["pending", "indeterminate"] {
        let directory = temporary_directory("pending-goal-recovery");
        let (config, _) = dormant_source_fixture(&directory);
        let path = directory.join("fake-state.json");
        let mut live: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        live["goal"] = json!({"objective":"Already authorized same-run goal", "status":"active"});
        fs::write(&path, serde_json::to_vec(&live).unwrap()).unwrap();
        let store = DurableStateStore::new(&directory).unwrap();
        let mut runner = store.load_or_create(&config).unwrap().0;
        runner
            .begin_command(&command(
                "goal-in-flight",
                1,
                "session.goal.set",
                json!({"objective":"Already authorized same-run goal", "status":"active"}),
            ))
            .unwrap();
        if status == "indeterminate" {
            store.save(&runner).unwrap();
            runner = store.load_or_create(&config).unwrap().0;
        }
        assert_eq!(runner.processed_commands["goal-in-flight"].status, status);
        let mut recovered = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
        recovered.observe_recovery_state(&runner).unwrap();
        recovered
            .execute(&command("snapshot", 2, "session.snapshot", json!({})))
            .unwrap();
        let goal = recovered
            .execute(&command("goal-read", 3, "session.goal.get", json!({})))
            .unwrap();
        assert_eq!(goal.result["goal"]["status"], "active");
        assert_eq!(call_count(&directory, "turn/start"), 1);
        recovered.shutdown().unwrap();
        fs::remove_dir_all(directory).unwrap();
    }
}

#[test]
fn ordinary_recovery_does_not_restore_prepared_during_reads_or_cleanup() {
    let directory = temporary_directory("prepared-journal-recovery");
    let (config, mut provider) = dormant_source_fixture(&directory);
    provider["lifecycle"] = json!("prepared");
    provider["completedTurnAuthoritative"] = json!(false);
    provider["completedTurnProcessGeneration"] = Value::Null;
    provider["completedProviderTurnId"] = Value::Null;
    fs::write(
        directory.join("codex-provider-state.json"),
        serde_json::to_vec(&provider).unwrap(),
    )
    .unwrap();
    let runner = DurableStateStore::new(&directory)
        .unwrap()
        .load_or_create(&config)
        .unwrap()
        .0;
    let mut executor = NativeProviderCommandExecutor::with_runner_config(&directory, &config);
    executor.observe_recovery_state(&runner).unwrap();
    let snapshot = executor
        .execute(&command("snapshot", 1, "session.snapshot", json!({})))
        .unwrap();
    assert_eq!(snapshot.result["warmAttachReady"], false);
    executor
        .execute(&command("drain", 2, "runner.drain", json!({})))
        .unwrap();
    executor
        .execute(&command("stop", 3, "turn.stop", json!({})))
        .unwrap();
    assert_eq!(call_count(&directory, "process-start"), 1);
    executor.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn ordinary_recovery_preserves_command_replay_and_collision_checks() {
    let directory = temporary_directory("recovery-command-replay");
    let config = durable_config(&directory);
    let mut runner = DurableStateStore::new(&directory)
        .unwrap()
        .load_or_create(&config)
        .unwrap()
        .0;
    let recorded = command(
        "recorded-attach",
        1,
        "run.attach",
        json!({"paperclipNextAuthority":{}}),
    );
    assert!(matches!(
        runner.begin_command(&recorded).unwrap(),
        CommandDisposition::Execute
    ));
    runner
        .complete_command(&recorded, json!({"status":"attached"}))
        .unwrap();
    runner
        .enqueue_event(
            &config,
            "runner.diagnostic",
            EventPriority::P0,
            json!({"message":"unacknowledged fact"}),
        )
        .unwrap();
    assert!(
        matches!(runner.begin_command(&recorded).unwrap(), CommandDisposition::Replay(result) if result.status == "completed")
    );
    let mut collision = recorded.clone();
    collision.payload["changed"] = json!(true);
    assert!(runner
        .begin_command(&collision)
        .unwrap_err()
        .to_string()
        .contains("different command data"));
    let pending = command(
        "pending-goal",
        2,
        "session.goal.set",
        json!({"objective":"Original effect"}),
    );
    assert!(matches!(
        runner.begin_command(&pending).unwrap(),
        CommandDisposition::Execute
    ));
    assert!(
        matches!(runner.begin_command(&pending).unwrap(), CommandDisposition::Replay(result) if result.status == "pending")
    );
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn delegates_command_isolation_to_an_explicit_external_sandbox() {
    let directory = temporary_directory("external-sandbox");
    let mut config = provider_config(
        &directory,
        &["--require-external-sandbox", "--forbid-plan-collaboration"],
    );
    config.externally_sandboxed = true;
    config.read_only = false;

    let mut provider = CodexProvider::start(&config, None)
        .expect("start Codex with an externally owned sandbox boundary");
    provider
        .start_turn("Write the requested workspace file.", &config.cwd)
        .expect("start the turn with the external sandbox policy");
    provider.shutdown().expect("stop fake Codex provider");
    fs::remove_dir_all(directory).expect("remove external sandbox test directory");
}

#[test]
fn planning_in_an_external_sandbox_keeps_the_read_only_profile_on_thread_and_turn() {
    let directory = temporary_directory("external-sandbox-planning");
    let log = directory.join("requests.ndjson");
    let mut config = provider_config(&directory, &["--request-log", log.to_str().unwrap()]);
    config.externally_sandboxed = true;
    config.read_only = true;

    let mut provider = CodexProvider::start(&config, None)
        .expect("start a read-only Codex thread inside an external sandbox");
    provider
        .start_turn("Plan the change without editing files.", &config.cwd)
        .expect("start the planning turn");
    provider.shutdown().expect("stop fake Codex provider");

    let frames = skill_wire_requests(&directory);
    let thread = frames
        .iter()
        .find(|frame| frame["method"] == "thread/start")
        .expect("thread/start request");
    assert_eq!(
        thread["params"]["permissions"],
        "paperclip-runner-workspace-read-only"
    );
    assert!(thread["params"].get("sandbox").is_none());
    let turn = frames
        .iter()
        .find(|frame| frame["method"] == "turn/start")
        .expect("turn/start request");
    assert_eq!(
        turn["params"]["permissions"],
        "paperclip-runner-workspace-read-only"
    );
    assert!(turn["params"].get("sandboxPolicy").is_none());
    assert_eq!(turn["params"]["collaborationMode"]["mode"], "plan");
    fs::remove_dir_all(directory).expect("remove external sandbox planning test directory");
}

#[test]
fn provider_receives_the_isolated_codex_auth_home() {
    let directory = temporary_directory("isolated-auth-home");
    fs::write(directory.join("auth.json"), r#"{"auth_mode":"apikey"}"#)
        .expect("write isolated Codex auth fixture");

    // Run this assertion in a dedicated subprocess because environment
    // mutation is process-global and Rust executes tests concurrently.
    let test_binary = std::env::current_exe().expect("resolve current test binary");
    let status = std::process::Command::new(test_binary)
        .arg("provider_receives_isolated_codex_auth_home_subprocess")
        .arg("--exact")
        .arg("--ignored")
        .arg("--nocapture")
        .env("PAPERCLIP_CODEX_AUTH_TEST_HOME", &directory)
        .env("HOME", &directory)
        .env("CODEX_HOME", &directory)
        .env(
            "OTEL_EXPORTER_OTLP_LOGS_HEADERS",
            "authorization=Bearer%20logs-fixture",
        )
        .env(
            "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
            "authorization=Bearer%20traces-fixture",
        )
        .env(
            "OTEL_EXPORTER_OTLP_HEADERS",
            "authorization=unwanted-ambient",
        )
        .env("OTEL_EXPORTER_OTLP_ENDPOINT", "https://unwanted.example")
        .status()
        .expect("run isolated auth-home assertion");
    assert!(status.success());
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
#[ignore = "subprocess helper for provider_receives_the_isolated_codex_auth_home"]
fn provider_receives_isolated_codex_auth_home_subprocess() {
    let Some(directory) = std::env::var_os("PAPERCLIP_CODEX_AUTH_TEST_HOME").map(PathBuf::from)
    else {
        return;
    };
    let config = provider_config(
        &directory,
        &["--require-codex-home-auth", "--require-otel-environment"],
    );
    let mut provider = CodexProvider::start(&config, None)
        .expect("Codex provider should read auth from the isolated CODEX_HOME");
    provider.shutdown().expect("stop fake Codex provider");
}

#[cfg(unix)]
#[test]
fn provider_materializes_routed_codex_config_and_hydrates_provider_key_from_auth_file() {
    use std::os::unix::fs::PermissionsExt;

    let directory = temporary_directory("routed-codex-plugin-home");
    let home = directory.join("codex-home");
    let workspace = directory.join("workspace");
    fs::create_dir_all(&home).expect("create isolated codex home");
    fs::create_dir_all(&workspace).expect("create workspace");
    fs::write(
        home.join("auth.json"),
        r#"{"OPENAI_API_KEY":"pcfoundry_v1.synthetic-routed-token"}"#,
    )
    .expect("write routed Codex auth.json fixture");

    let base = provider_config(&workspace, &["--require-codex-home-auth"]);
    let observed_key_path = directory.join("observed-provider-key.txt");
    let observed_url_path = directory.join("observed-provider-url.txt");
    let wrapper = directory.join("codex-wrapper.sh");
    fs::write(
        &wrapper,
        format!(
            "#!/bin/sh\nprintf '%s' \"$PAPERCLIP_AI_PROVIDER_KEY\" > '{}'\nprintf '%s' \"$PAPERCLIP_AI_PROVIDER_URL\" > '{}'\nexec '{}' \"$@\"\n",
            observed_key_path.display(),
            observed_url_path.display(),
            base.command.display(),
        ),
    )
    .expect("write codex wrapper");
    let mut perms = fs::metadata(&wrapper).unwrap().permissions();
    perms.set_mode(0o700);
    fs::set_permissions(&wrapper, perms).unwrap();

    let test_binary = std::env::current_exe().expect("resolve current test binary");
    let status = std::process::Command::new(test_binary)
        .arg("provider_materializes_routed_codex_config_subprocess")
        .arg("--exact")
        .arg("--ignored")
        .arg("--nocapture")
        .env("PAPERCLIP_ROUTED_CODEX_TEST_DIR", &directory)
        .env("HOME", &home)
        .env("CODEX_HOME", &home)
        .env(
            "PAPERCLIP_CONFIGURED_ENV_KEYS",
            r#"["PAPERCLIP_AI_PROVIDER_URL"]"#,
        )
        .env(
            "PAPERCLIP_AI_PROVIDER_URL",
            "https://stack.example.test/api/mcp/foundry-inference/run-1/openai/v1",
        )
        .env_remove("PAPERCLIP_AI_PROVIDER_KEY")
        .status()
        .expect("run routed codex subprocess assertion");
    assert!(status.success());

    let generated_config =
        fs::read_to_string(home.join("config.toml")).expect("config.toml should be materialized");
    assert!(generated_config.contains("model_provider = \"paperclip\""));
    assert!(generated_config.contains(
        "base_url = \"https://stack.example.test/api/mcp/foundry-inference/run-1/openai/v1\""
    ));
    assert!(generated_config.contains("env_key = \"PAPERCLIP_AI_PROVIDER_KEY\""));
    assert_eq!(
        fs::read_to_string(&observed_key_path).expect("read observed provider key"),
        "pcfoundry_v1.synthetic-routed-token"
    );
    assert_eq!(
        fs::read_to_string(&observed_url_path).expect("read observed provider url"),
        "https://stack.example.test/api/mcp/foundry-inference/run-1/openai/v1"
    );
    fs::remove_dir_all(directory).expect("remove routed Codex integration-test directory");
}

#[cfg(unix)]
#[test]
#[ignore = "subprocess helper for provider_materializes_routed_codex_config_and_hydrates_provider_key_from_auth_file"]
fn provider_materializes_routed_codex_config_subprocess() {
    let Some(directory) = std::env::var_os("PAPERCLIP_ROUTED_CODEX_TEST_DIR").map(PathBuf::from)
    else {
        return;
    };
    let workspace = directory.join("workspace");
    let mut config = provider_config(&workspace, &["--require-codex-home-auth"]);
    config.command = directory.join("codex-wrapper.sh");
    let mut provider = CodexProvider::start(&config, None).expect(
        "Codex provider should materialize config.toml and hydrate PAPERCLIP_AI_PROVIDER_KEY",
    );
    provider.shutdown().expect("stop fake Codex provider");
}

#[cfg(unix)]
#[test]
fn preconfigured_home_reconciles_routed_codex_from_auth_file_without_provider_url_env() {
    use std::os::unix::fs::PermissionsExt;

    let directory = temporary_directory("unikraft-preconfigured-routed-codex");
    let home = directory.join("codex-home");
    let workspace = directory.join("workspace");
    fs::create_dir_all(&home).expect("create preconfigured codex home");
    fs::create_dir_all(&workspace).expect("create workspace");
    fs::write(
        home.join("config.toml"),
        "cli_auth_credentials_store = \"file\"\n[features]\nshell_snapshot = false\n",
    )
    .expect("seed agent-computer preconfigured config.toml");

    let base = provider_config(&workspace, &["--require-codex-home-auth"]);
    let observed_key_path = directory.join("observed-provider-key.txt");
    let wrapper = directory.join("codex-wrapper.sh");
    fs::write(
        &wrapper,
        format!(
            "#!/bin/sh\nprintf '%s' \"$PAPERCLIP_AI_PROVIDER_KEY\" > '{}'\nexec '{}' \"$@\"\n",
            observed_key_path.display(),
            base.command.display(),
        ),
    )
    .expect("write codex wrapper");
    let mut perms = fs::metadata(&wrapper).unwrap().permissions();
    perms.set_mode(0o700);
    fs::set_permissions(&wrapper, perms).unwrap();

    let run_subprocess = |ambient_url: Option<&str>| {
        let _ = fs::remove_file(&observed_key_path);
        let test_binary = std::env::current_exe().expect("resolve current test binary");
        let mut command = std::process::Command::new(test_binary);
        command
            .arg("provider_materializes_routed_codex_config_subprocess")
            .arg("--exact")
            .arg("--ignored")
            .arg("--nocapture")
            .env("PAPERCLIP_ROUTED_CODEX_TEST_DIR", &directory)
            .env("HOME", &home)
            .env("CODEX_HOME", &home)
            .env("PAPERCLIP_RUNNER_HOME_MODE", "preconfigured")
            .env_remove("PAPERCLIP_AI_PROVIDER_KEY")
            .env_remove("PAPERCLIP_CONFIGURED_ENV_KEYS");
        if let Some(url) = ambient_url {
            command.env("PAPERCLIP_AI_PROVIDER_URL", url);
        } else {
            command.env_remove("PAPERCLIP_AI_PROVIDER_URL");
        }
        let status = command
            .status()
            .expect("run preconfigured codex subprocess");
        assert!(status.success());
    };

    // Run 1: Unikraft launcher drops PAPERCLIP_AI_PROVIDER_URL and sets PAPERCLIP_RUNNER_HOME_MODE=preconfigured.
    fs::write(
        home.join("auth.json"),
        r#"{"OPENAI_API_KEY":"proxy-jwt-1","paperclip_routing":{"base_url":"https://tenant.example/api/mcp/foundry-inference/p1/openai/v1","auth":"bearer","openrouter":false}}"#,
    )
    .expect("write Run 1 routed auth.json");
    run_subprocess(None);

    let config_run1 = fs::read_to_string(home.join("config.toml")).expect("read Run 1 config.toml");
    assert!(config_run1.contains("model_provider = \"paperclip\""));
    assert!(config_run1
        .contains("base_url = \"https://tenant.example/api/mcp/foundry-inference/p1/openai/v1\""));
    assert!(config_run1.contains("env_key = \"PAPERCLIP_AI_PROVIDER_KEY\""));
    assert!(config_run1.contains("shell_snapshot = false"));
    assert!(
        !config_run1.contains("[projects"),
        "preconfigured home mode must not alter startup project trust tables: {config_run1}"
    );
    assert_eq!(
        fs::read_to_string(&observed_key_path).expect("read Run 1 provider key"),
        "proxy-jwt-1"
    );

    // Run 2: per-run Foundry proxy rotates base_url (p2) and JWT (proxy-jwt-2).
    fs::write(
        home.join("auth.json"),
        r#"{"OPENAI_API_KEY":"proxy-jwt-2","paperclip_routing":{"base_url":"https://tenant.example/api/mcp/foundry-inference/p2/openai/v1","auth":"bearer","openrouter":false}}"#,
    )
    .expect("write Run 2 routed auth.json");
    run_subprocess(None);

    let config_run2 = fs::read_to_string(home.join("config.toml")).expect("read Run 2 config.toml");
    assert!(config_run2
        .contains("base_url = \"https://tenant.example/api/mcp/foundry-inference/p2/openai/v1\""));
    assert!(!config_run2.contains("/p1/openai/v1"));
    assert!(config_run2.contains("shell_snapshot = false"));
    assert_eq!(
        fs::read_to_string(&observed_key_path).expect("read Run 2 provider key"),
        "proxy-jwt-2"
    );

    // Run 3: agent switches back to direct OpenAI API key; even if an ambient PAPERCLIP_AI_PROVIDER_URL
    // exists in env, preconfigured mode only trusts auth.json and cleans up [model_providers.paperclip].
    fs::write(home.join("auth.json"), r#"{"OPENAI_API_KEY":"sk-direct"}"#)
        .expect("write Run 3 direct auth.json");
    run_subprocess(Some("https://untrusted-ambient.example/v1"));

    let config_run3 = fs::read_to_string(home.join("config.toml")).expect("read Run 3 config.toml");
    assert!(
        !config_run3.contains("model_provider"),
        "stale paperclip model_provider should be removed on direct credential run: {config_run3}"
    );
    assert!(!config_run3.contains("Paperclip connection"));
    assert!(config_run3.contains("cli_auth_credentials_store = \"file\""));
    assert!(config_run3.contains("shell_snapshot = false"));
    assert_eq!(
        fs::read_to_string(&observed_key_path).expect("read Run 3 provider key"),
        ""
    );

    fs::remove_dir_all(directory).expect("remove Unikraft preconfigured Codex test directory");
}

fn task_context_tool() -> AuthorizedTool {
    AuthorizedTool {
        operation_id: "get_task_context".to_owned(),
        version: 1,
        description: "Read task context.".to_owned(),
        input_schema: json!({"type": "object"}),
        response_schema: json!({"type": "object"}),
    }
}

fn task_context_tool_set() -> AuthorizedToolSet {
    let operations = vec![task_context_tool()];
    AuthorizedToolSet {
        schema: TOOL_SET_SCHEMA.to_owned(),
        schema_version: 1,
        catalog_digest: authorized_tool_catalog_digest(&operations).unwrap(),
        operations,
    }
}

fn durable_config(directory: &Path) -> DurableRunnerConfig {
    DurableRunnerConfig {
        connect_url: "ws://127.0.0.1:3000/runner".to_owned(),
        ca_bundle_path: None,
        state_dir: directory.to_path_buf(),
        runner_instance_id: "runner-1".to_owned(),
        environment_lease_id: "lease-1".to_owned(),
        run_id: "run-1".to_owned(),
        normalized_session_id: "session-1".to_owned(),
        turn_id: "turn-1".to_owned(),
        item_id: "item-1".to_owned(),
        runner_version: "test-1".to_owned(),
        runner_digest: format!("sha256:{}", "a".repeat(64)),
        acpx_launch_profile: None,
        opencode_launch_profile: None,
        cursor_cloud_launch_profile: None,
        max_outbox_bytes: 16 * 1024 * 1024,
        p0_reserve_bytes: 1024 * 1024,
        max_frame_bytes: 1024 * 1024,
        reconnect_delay: std::time::Duration::from_millis(1),
        reconnect_grace: None,
        max_runtime: std::time::Duration::from_secs(5),
        turn_scoped: false,
        controller_silence: paperclip_runner_core::durable::DEFAULT_CONTROLLER_SILENCE,
    }
}

fn command(id: &str, sequence: u64, command_type: &str, payload: Value) -> Command {
    Command {
        schema: if command_type.starts_with("session.goal.") {
            "paperclip.prp.command.v2"
        } else {
            "paperclip.prp.command.v1"
        }
        .to_owned(),
        command_id: id.to_owned(),
        controller_seq: sequence,
        command_type: command_type.to_owned(),
        issued_at: "2026-08-24T00:00:00.000Z".to_owned(),
        deadline_at: None,
        precondition: None,
        payload,
    }
}

fn call_count(directory: &Path, method: &str) -> usize {
    fs::read_to_string(directory.join("calls.log"))
        .unwrap_or_default()
        .lines()
        .filter(|line| *line == method)
        .count()
}

#[test]
fn hosted_park_proof_requires_the_surviving_settled_native_codex_process() {
    let directory = temporary_directory("hosted-park-proof");
    let config = provider_config(&directory, &["--record-process-start"]);
    let mut executor =
        CodexCommandExecutor::with_runner_config(&directory, &durable_config(&directory));
    assert!(!executor.host_park_ready().unwrap());
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider":config}),
        ))
        .unwrap();
    assert!(!executor.host_park_ready().unwrap());
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .unwrap();
    assert!(!executor.host_park_ready().unwrap());
    executor
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text":"Complete the admitted native turn."}),
        ))
        .unwrap();
    assert!(!executor.host_park_ready().unwrap());
    wait_for_executor_event(&mut executor, "turn.completed");
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while !executor.host_park_ready().unwrap() {
        assert!(std::time::Instant::now() < deadline);
        poll_and_ack(&mut executor).unwrap();
    }
    assert_eq!(call_count(&directory, "process-start"), 1);
    assert_eq!(call_count(&directory, "turn/start"), 1);
    executor
        .execute(&command(
            "goal",
            4,
            "session.goal.set",
            json!({"objective":"Continue autonomous work.","status":"active"}),
        ))
        .unwrap();
    for _ in 0..8 {
        poll_and_ack(&mut executor).unwrap();
    }
    assert!(!executor.host_park_ready().unwrap());
    executor.shutdown().unwrap();
    assert!(!executor.host_park_ready().unwrap());
    assert_eq!(call_count(&directory, "process-start"), 1);
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn hosted_park_rejects_a_quiet_helper_after_parent_completion() {
    let directory = temporary_directory("hosted-park-helper");
    let config = provider_config(&directory, &["--quiet-helper-turn"]);
    let mut executor =
        CodexCommandExecutor::with_runner_config(&directory, &durable_config(&directory));
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider":config}),
        ))
        .unwrap();
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .unwrap();
    executor
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text":"Complete the parent while its helper keeps working."}),
        ))
        .unwrap();
    wait_for_executor_event(&mut executor, "turn.completed");
    while !poll_and_ack(&mut executor).unwrap().is_empty() {}
    let state: Value =
        serde_json::from_slice(&fs::read(directory.join("codex-provider-state.json")).unwrap())
            .unwrap();
    assert_eq!(state["completedTurnAuthoritative"], true);
    assert!(state["descendantThreadIds"]
        .as_array()
        .unwrap()
        .iter()
        .any(|id| id == "descendant-0"));
    assert!(!executor.host_park_ready().unwrap());
    executor.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn hosted_park_rejects_reconciled_finish_without_a_live_completion() {
    let directory = temporary_directory("hosted-park-reconciled-finish");
    let result_schema: Value = serde_json::from_slice(
        &fs::read(
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../../../protocol/schemas/result.schema.json"),
        )
        .unwrap(),
    )
    .unwrap();
    let input = json!({"schema":"paperclip.run_result.v1", "reportedWorkDisposition":"done", "summary":"Completed once",
        "completionClaim":{"contractRevision":"contract-1", "objectiveSatisfied":true,
            "criteria":[{"criterionId":"output", "status":"satisfied", "evidenceRefs":[]}], "remainingWork":[]},
        "evidence":[], "verification":[], "attentionRequests":[], "artifacts":[]});
    let input_path = directory.join("finish-input.json");
    fs::write(&input_path, serde_json::to_vec(&input).unwrap()).unwrap();
    let config = provider_config(
        &directory,
        &[
            "--record-process-start",
            "--durable-turn-ids",
            "--terminal-result-file",
            input_path.to_str().unwrap(),
        ],
    );
    let operation = AuthorizedTool {
        operation_id: "paperclip_finish".to_owned(),
        version: 1,
        description: "Report completed work.".to_owned(),
        input_schema: result_schema,
        response_schema: json!({"type":"object"}),
    };
    let tools = AuthorizedToolSet {
        schema: TOOL_SET_SCHEMA.to_owned(),
        schema_version: 1,
        catalog_digest: authorized_tool_catalog_digest(std::slice::from_ref(&operation)).unwrap(),
        operations: vec![operation],
    };
    let runner_config = durable_config(&directory);
    let mut first = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    first
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider":config, "authorizedTools":tools,
        "completionContract":{"revision":"contract-1", "criterionIds":["output"]}}),
        ))
        .unwrap();
    first
        .execute(&command("open", 2, "session.open", json!({})))
        .unwrap();
    first
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text":"Finish before the completion is journaled."}),
        ))
        .unwrap();
    wait_for_executor_event(&mut first, "semantic_tool.input");
    first
        .execute(&command(
            "accept",
            4,
            "semantic_tool.result",
            json!({"callId":"terminal-result-call",
        "operationId":"paperclip_finish", "result":{"accepted":true}, "isError":false}),
        ))
        .unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        let ended = fs::read(directory.join("fake-state.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .is_some_and(|live| live.get("activeTurnId") == Some(&Value::Null));
        if ended {
            break;
        }
        assert!(std::time::Instant::now() < deadline);
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    let state: Value =
        serde_json::from_slice(&fs::read(directory.join("codex-provider-state.json")).unwrap())
            .unwrap();
    assert!(state["activeProviderResultFingerprint"].is_string());
    assert_eq!(state["completedTurnAuthoritative"], false);
    drop(first);
    let mut recovered = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    recovered
        .execute(&command("restore", 5, "session.snapshot", json!({})))
        .unwrap();
    let mut events = Vec::new();
    loop {
        let next = poll_and_ack(&mut recovered).unwrap();
        if next.is_empty() {
            break;
        }
        events.extend(next);
    }
    assert_eq!(
        events
            .iter()
            .filter(|event| event.event_type == "run.terminal")
            .count(),
        1
    );
    let snapshot = recovered
        .execute(&command("snapshot", 6, "session.snapshot", json!({})))
        .unwrap();
    assert_eq!(snapshot.result["warmAttachReady"], true);
    assert_eq!(call_count(&directory, "process-start"), 2);
    assert_eq!(call_count(&directory, "turn/start"), 1);
    assert!(!recovered.host_park_ready().unwrap());
    recovered.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn hosted_park_preserves_goal_activation_during_tail_drain() {
    verify_late_goal_retention(false);
}

#[test]
fn hosted_park_preserves_goal_clear_during_tail_drain() {
    verify_late_goal_retention(true);
}

fn verify_late_goal_retention(clear_goal: bool) {
    let directory = temporary_directory("hosted-park-late-goal");
    let gate = directory.join("release-goal");
    let gate_arg = gate.to_string_lossy().into_owned();
    let config = provider_config(
        &directory,
        &[
            "--record-process-start",
            "--durable-turn-ids",
            "--late-accounting-tail-gate",
            &gate_arg,
            if clear_goal {
                "--late-goal-cleared"
            } else {
                "--late-active-goal"
            },
        ],
    );
    let mut executor =
        CodexCommandExecutor::with_runner_config(&directory, &durable_config(&directory));
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider":config}),
        ))
        .unwrap();
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .unwrap();
    executor
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text":"Complete one turn."}),
        ))
        .unwrap();
    wait_for_executor_event(&mut executor, "turn.completed");
    if clear_goal {
        executor
            .execute(&command(
                "paused-goal",
                4,
                "session.goal.set",
                json!({"objective":"Wait for work", "status":"paused"}),
            ))
            .unwrap();
    }
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while !executor.host_park_ready().unwrap() {
        assert!(std::time::Instant::now() < deadline);
        poll_and_ack(&mut executor).unwrap();
    }
    fs::write(&gate, "release").unwrap();
    while !gate.with_extension("sent").is_file() {
        assert!(std::time::Instant::now() < deadline);
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    // Do not poll the executor: the goal must first be observed by the park
    // probe's tail drain, after its initial saved-state eligibility check.
    assert!(!executor.host_park_ready().unwrap());
    assert!(!executor.host_park_ready().unwrap());
    let saved: Value =
        serde_json::from_slice(&fs::read(directory.join("codex-provider-state.json")).unwrap())
            .unwrap();
    let expected_status = if clear_goal {
        Value::Null
    } else {
        json!("active")
    };
    let expected_event = if clear_goal {
        "session.goal.cleared"
    } else {
        "session.goal.updated"
    };
    assert_eq!(saved["goal"]["status"], expected_status);
    let events = poll_and_ack(&mut executor).unwrap();
    assert!(events.iter().any(|event| event.event_type == expected_event
        && event.payload["goal"]["status"] == expected_status));
    assert_eq!(
        executor.host_park_ready().unwrap(),
        clear_goal,
        "only the cleared goal becomes parkable after event delivery"
    );
    assert_eq!(call_count(&directory, "process-start"), 1);
    assert_eq!(call_count(&directory, "turn/start"), 1);
    executor.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn failed_provider_startup_is_persistently_fenced_before_another_process_can_resume() {
    let directory = temporary_directory("failed-startup-fence");
    let mut config = provider_config(
        &directory,
        &[
            "--require-existing-resume-state",
            "--record-process-start",
            "--require-startup-spawn-receipt",
        ],
    );
    config.provider_session_id = Some("missing-original-thread".to_owned());
    let mut executor =
        CodexCommandExecutor::with_runner_config(&directory, &durable_config(&directory));
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config}),
        ))
        .unwrap();
    let failure = executor
        .execute(&command("open", 2, "session.open", json!({})))
        .unwrap_err();
    assert!(failure.to_string().contains("no rollout found"));
    assert_eq!(failure.provider_failure().unwrap()["provider"], "openai");
    let persisted: Value =
        serde_json::from_slice(&fs::read(directory.join("codex-provider-state.json")).unwrap())
            .unwrap();
    assert_eq!(
        persisted["startupAttempt"]["phase"],
        "initialization_failed"
    );
    assert_eq!(
        persisted["startupAttempt"]["authenticatedThreadId"],
        Value::Null
    );
    assert_eq!(
        persisted["startupAttempt"]["requestedThreadId"],
        "missing-original-thread"
    );
    assert_eq!(persisted["startupAttempt"]["directChildExitObserved"], true);
    assert_eq!(persisted["startupAttempt"]["processTreeRetired"], false);
    assert_eq!(persisted["providerProcessGeneration"], 0);
    assert!(executor.poll_events().is_err());
    assert!(executor
        .execute(&command("snapshot", 3, "session.snapshot", json!({})))
        .is_err());
    assert!(executor.shutdown().is_err());
    drop(executor);
    let status = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "failed_provider_startup_new_process_subprocess",
            "--exact",
            "--ignored",
        ])
        .env("PAPERCLIP_STARTUP_FENCE_TEST_DIR", &directory)
        .status()
        .unwrap();
    assert!(status.success());
    for (field, invalid) in [
        ("phase", json!("intent")),
        ("phase", json!("spawned")),
        ("failedStage", Value::Null),
        ("failedStage", json!("arbitrary")),
        ("processId", json!(0)),
        ("processGroupId", json!(1)),
        ("authenticatedThreadId", json!("unadmitted")),
        ("configurationFingerprint", json!("sha256:bad")),
        ("requestedThreadId", json!("x".repeat(1025))),
        ("origin", json!({"runId":"foreign"})),
        (
            "command",
            json!({"commandId":"x".repeat(161),"controllerSeq":2,"commandType":"session.open"}),
        ),
        ("processTreeRetired", json!(true)),
    ] {
        let mut corrupt = persisted.clone();
        corrupt["startupAttempt"][field] = invalid;
        fs::write(
            directory.join("codex-provider-state.json"),
            serde_json::to_vec(&corrupt).unwrap(),
        )
        .unwrap();
        let mut reopened = NativeProviderCommandExecutor::with_runner_config(
            &directory,
            &durable_config(&directory),
        );
        assert!(
            reopened.poll_events().is_err(),
            "malformed {field} must deny before launch"
        );
    }
    assert_eq!(call_count(&directory, "initialize"), 1);
    assert_eq!(call_count(&directory, "process-start"), 1);
    assert_eq!(call_count(&directory, "thread/resume"), 1);
    assert_eq!(call_count(&directory, "turn/start"), 0);
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn failed_autonomous_restore_and_rollover_keep_their_exact_startup_origin() {
    for rollover in [false, true] {
        let directory = temporary_directory(if rollover {
            "failed-rollover"
        } else {
            "failed-autonomous-restore"
        });
        let config = provider_config(
            &directory,
            &[
                "--require-existing-resume-state",
                "--record-process-start",
                "--require-startup-spawn-receipt",
            ],
        );
        let runner_config = durable_config(&directory);
        let mut executor = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
        executor
            .execute(&command(
                "prepare",
                1,
                "run.prepare",
                json!({"provider":config}),
            ))
            .unwrap();
        executor
            .execute(&command("open", 2, "session.open", json!({})))
            .unwrap();
        executor.shutdown().unwrap();
        drop(executor);
        let path = directory.join("codex-provider-state.json");
        if rollover {
            let mut state: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
            state["settledProviderTurnIds"] = json!((0..4096)
                .map(|n| format!("settled-{n}"))
                .collect::<Vec<_>>());
            fs::write(&path, serde_json::to_vec(&state).unwrap()).unwrap();
        }
        let mut recovered = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
        if rollover {
            poll_and_ack(&mut recovered).unwrap();
        }
        fs::remove_file(directory.join("fake-state.json")).unwrap();
        let error = if rollover {
            recovered
                .execute(&command(
                    "rollover",
                    3,
                    "turn.start",
                    json!({"text":"Never start after failed replacement initialization."}),
                ))
                .unwrap_err()
        } else {
            recovered.poll_events().unwrap_err()
        };
        assert!(error.to_string().contains("no rollout found"));
        let failed: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        let fact = &failed["startupAttempt"];
        assert_eq!(fact["phase"], "initialization_failed");
        assert_eq!(
            fact["trigger"],
            if rollover { "rollover" } else { "restore" }
        );
        assert_eq!(
            fact["command"],
            if rollover {
                json!({"commandId":"rollover","controllerSeq":3,"commandType":"turn.start"})
            } else {
                Value::Null
            }
        );
        assert_eq!(fact["directChildExitObserved"], true);
        let mut rotated = runner_config.clone();
        rotated.run_id = "different-run".to_owned();
        recovered.rotate_authority(&rotated);
        let events = recovered.retained_events().unwrap();
        let final_fact = events
            .iter()
            .filter_map(|event| event.payload.get("startup"))
            .find(|fact| fact["phase"] == "initialization_failed")
            .unwrap();
        assert_eq!(final_fact["origin"]["runId"], "run-1");
        assert!(recovered.poll_events().is_err());
        assert!(recovered.shutdown().is_err());
        assert_eq!(call_count(&directory, "turn/start"), 0);
        assert_eq!(
            call_count(&directory, "process-start"),
            if rollover { 3 } else { 2 }
        );
        fs::remove_dir_all(directory).unwrap();
    }
}

#[test]
#[ignore = "isolated process checks persisted failed-startup admission"]
fn failed_provider_startup_new_process_subprocess() {
    let directory = std::env::var_os("PAPERCLIP_STARTUP_FENCE_TEST_DIR")
        .map(PathBuf::from)
        .expect("this helper requires its parent fixture");
    let mut executor =
        NativeProviderCommandExecutor::with_runner_config(&directory, &durable_config(&directory));
    assert!(executor.poll_events().is_err());
    assert!(executor
        .execute(&command("snapshot-new", 4, "session.snapshot", json!({})))
        .is_err());
    assert!(executor.shutdown().is_err());
}

fn recorded_tool_responses(directory: &Path) -> Vec<String> {
    fs::read_to_string(directory.join("calls.log"))
        .unwrap_or_default()
        .lines()
        .filter_map(|line| line.strip_prefix("tool-response:").map(str::to_owned))
        .collect()
}

fn poll_and_ack(
    executor: &mut impl CommandExecutor,
) -> Result<Vec<PolledEvent>, DurableRunnerError> {
    let events = executor.poll_events()?;
    executor.acknowledge_events(events.len())?;
    Ok(events)
}

fn retained_and_ack(
    executor: &mut CodexCommandExecutor,
) -> Result<Vec<PolledEvent>, DurableRunnerError> {
    let events = executor.retained_events()?;
    executor.acknowledge_events(events.len())?;
    Ok(events)
}

fn wait_for_notification(provider: &mut CodexProvider, expected_method: &str) -> Value {
    let deadline = event_deadline();
    while std::time::Instant::now() < deadline {
        match provider.poll().expect("poll provider notification") {
            Some(CodexProviderEvent::Notification { method, params }) => {
                if method == expected_method {
                    return params;
                }
            }
            Some(_) => {}
            None => std::thread::sleep(std::time::Duration::from_millis(1)),
        }
    }
    panic!("did not observe Codex {expected_method} notification before the deadline");
}

fn wait_for_provider_error(provider: &mut CodexProvider) -> String {
    let deadline = event_deadline();
    while std::time::Instant::now() < deadline {
        match provider.poll() {
            Err(error) => return error.to_string(),
            Ok(Some(_)) => {}
            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(1)),
        }
    }
    panic!("did not observe the expected Codex provider error before the deadline");
}

fn wait_for_executor_event(
    executor: &mut impl CommandExecutor,
    expected_event_type: &str,
) -> PolledEvent {
    let deadline = event_deadline();
    while std::time::Instant::now() < deadline {
        let events = poll_and_ack(executor).expect("poll Codex executor event");
        if let Some(event) = events
            .into_iter()
            .find(|event| event.event_type == expected_event_type)
        {
            return event;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    panic!("did not observe Codex {expected_event_type} event before the deadline");
}

fn wait_for_provider_exit(provider: &mut CodexProvider) {
    let deadline = event_deadline();
    while std::time::Instant::now() < deadline {
        if matches!(
            provider.poll().expect("poll terminated provider"),
            Some(CodexProviderEvent::Exited { .. })
        ) {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    panic!("the provider accepted a reused turn identity but remained live");
}

fn wait_for_reused_identity_reap(provider: &mut CodexProvider) {
    let deadline = event_deadline();
    while std::time::Instant::now() < deadline {
        match provider.poll() {
            Err(error) => assert!(
                error.to_string().contains("reused a settled"),
                "unexpected error while reaping reused provider identity: {error}"
            ),
            Ok(Some(CodexProviderEvent::Exited {
                completed_turn_authoritative,
                ..
            })) => {
                assert!(
                    !completed_turn_authoritative,
                    "accepted identity reuse must revoke prior completion authority"
                );
                return;
            }
            Ok(Some(_)) => {}
            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(1)),
        }
    }
    panic!("the provider accepted a reused turn identity but was not reaped");
}

fn wait_for_fake_provider_idle(directory: &Path) {
    let state_path = directory.join("fake-state.json");
    let deadline = event_deadline();
    while std::time::Instant::now() < deadline {
        let active_turn_id = fs::read(&state_path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .and_then(|state| state.get("activeTurnId").cloned());
        if active_turn_id == Some(Value::Null) {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    panic!("the fake provider did not persist its idle turn state before the deadline");
}

fn saturate_provider_tool_receipts(directory: &Path) {
    let mut bridge = ProviderToolBridge::default();
    bridge.prepare(task_context_tool_set()).unwrap();
    for index in 0..4_096 {
        let call_id = format!("retained-call-{index}");
        bridge
            .begin_call(call_id.clone(), "get_task_context".into(), json!({}))
            .unwrap();
        bridge
            .apply_result(ToolResult {
                call_id,
                operation_id: "get_task_context".into(),
                result: json!({"ok": true}),
                is_error: false,
            })
            .unwrap();
    }
    let state_path = directory.join("codex-provider-state.json");
    let mut persisted: Value =
        serde_json::from_slice(&fs::read(&state_path).expect("read provider state")).unwrap();
    persisted["toolBridge"] = serde_json::to_value(bridge).unwrap();
    fs::write(&state_path, serde_json::to_vec_pretty(&persisted).unwrap())
        .expect("write saturated provider state");
}

fn read_receipt_limit_state(directory: &Path) -> Value {
    serde_json::from_slice(
        &fs::read(directory.join("codex-provider-state.json")).expect("read receipt-limit state"),
    )
    .expect("parse receipt-limit state")
}

fn seed_pending_receipt_limit_retry(directory: &Path) {
    let original = read_receipt_limit_state(directory);
    assert!(!original["activeProviderTurnId"].is_null());
    assert_eq!(original["receiptLimitDiagnosticEmitted"], false);
    assert_eq!(original["receiptLimitInterruptPending"], false);
    assert_eq!(original["receiptLimitInterruptAccepted"], false);
    assert_eq!(original["receiptLimitInterruptAttempts"], 0);
    assert!(original["receiptLimitInterruptDeadlineUnixMs"].is_null());
    let mut seeded = original.clone();
    seeded["receiptLimitDiagnosticEmitted"] = json!(true);
    seeded["receiptLimitInterruptPending"] = json!(true);
    seeded["receiptLimitInterruptDeadlineUnixMs"] = json!(u64::MAX);
    let mut reverse = seeded.clone();
    for field in [
        "receiptLimitDiagnosticEmitted",
        "receiptLimitInterruptPending",
        "receiptLimitInterruptDeadlineUnixMs",
    ] {
        reverse[field] = original[field].clone();
    }
    assert!(
        reverse == original,
        "only the explicit pending-stop fixture fields may change"
    );
    fs::write(
        directory.join("codex-provider-state.json"),
        serde_json::to_vec_pretty(&seeded).unwrap(),
    )
    .expect("write synthetic pending-stop retry fixture");
}

fn assert_at_capacity_receipts_preserved_by_stop(actual: &Value, saturated: &Value) {
    let completed = saturated["completed"]
        .as_object()
        .expect("fixture completed receipts");
    assert_eq!(completed.len(), 4096);
    assert!(saturated["pending"].as_object().unwrap().is_empty());
    assert!(saturated["settledResults"].as_object().unwrap().is_empty());
    assert!(saturated["settledCallIds"].as_array().unwrap().is_empty());
    let mut expected_ids = completed.keys().cloned().collect::<Vec<_>>();
    expected_ids.sort();
    assert!(actual["completed"].as_object().unwrap().is_empty());
    assert_eq!(actual["settledResults"].as_object().unwrap().len(), 4096);
    assert_eq!(actual["settledCallIds"].as_array().unwrap().len(), 4096);
    assert!(
        actual["settledResults"] == saturated["completed"],
        "all4096 retained receipt IDs, inputs and result bodies must remain exact"
    );
    assert!(
        actual["settledCallIds"] == json!(expected_ids),
        "all4096 exact receipt identities must remain in settlement order"
    );
    assert!(actual["pending"].as_object().unwrap().is_empty());
    for field in ["authorized", "catalogOperations", "catalogDigest"] {
        assert!(
            actual[field] == saturated[field],
            "tool authority must remain exact"
        );
    }
    let mut expected = saturated.clone();
    expected["completed"] = json!({});
    expected["settledResults"] = saturated["completed"].clone();
    expected["settledCallIds"] = json!(expected_ids);
    expected["turnClosed"] = json!(true);
    assert!(
        actual == &expected,
        "the full bridge must match only the documented pre-RPC settlement transition"
    );
}

fn wait_for_executor_event_batch(
    executor: &mut CodexCommandExecutor,
    expected_event_type: &str,
) -> Vec<PolledEvent> {
    let deadline = event_deadline();
    let mut retained = Vec::new();
    while std::time::Instant::now() < deadline {
        retained.extend(poll_and_ack(executor).expect("poll and retain the entire event batch"));
        if retained
            .iter()
            .any(|event| event.event_type == expected_event_type)
        {
            return retained;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    panic!("did not observe Codex {expected_event_type} event before the deadline");
}

#[test]
fn codex_transport_buffers_notifications_while_waiting_for_responses() {
    let directory = temporary_directory("buffering");
    let config = provider_config(&directory, &["--notification-before-response"]);
    let mut provider = CodexProvider::start(&config, None).expect("start fake Codex provider");
    let event = provider
        .poll()
        .expect("poll buffered notification")
        .expect("buffered notification is available");
    let CodexProviderEvent::Notification { method, params } = event else {
        panic!("expected the pre-response warning notification");
    };
    assert_eq!(method, "warning");
    let normalized = normalize_codex_notification(&method, &params);
    assert_eq!(normalized[0].event_type, "provider.notice.recorded");

    provider
        .start_turn("Complete the fake task.", &config.cwd)
        .expect("start provider turn");
    let mut event_types = Vec::new();
    let deadline = event_deadline();
    while std::time::Instant::now() < deadline {
        if let Some(CodexProviderEvent::Notification { method, params }) =
            provider.poll().expect("poll provider event")
        {
            event_types.extend(
                normalize_codex_notification(&method, &params)
                    .into_iter()
                    .map(|event| event.event_type),
            );
        }
        if event_types.iter().any(|event| event == "turn.completed") {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    assert!(event_types.iter().any(|event| event == "turn.started"));
    assert!(event_types.iter().any(|event| event == "item.completed"));
    assert!(event_types.iter().any(|event| event == "usage.reported"));
    assert!(event_types.iter().any(|event| event == "turn.completed"));
    provider.shutdown().expect("stop provider");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn codex_compaction_turn_binds_the_turn_reported_after_its_empty_response() {
    let directory = temporary_directory("compaction-turn");
    let config = provider_config(&directory, &[]);
    let mut provider = CodexProvider::start(&config, None).expect("start fake Codex provider");
    let started = provider
        .start_compaction_turn()
        .expect("start compaction turn");
    assert_eq!(
        started.pointer("/turn/id"),
        Some(&json!("provider-compact-turn-1"))
    );
    assert_eq!(
        provider.active_provider_turn_id(),
        Some("provider-compact-turn-1")
    );
    // A second start while the compaction turn runs is refused.
    assert!(provider.start_compaction_turn().is_err());

    let mut event_types = Vec::new();
    let deadline = event_deadline();
    while std::time::Instant::now() < deadline {
        if let Some(CodexProviderEvent::Notification { method, params }) =
            provider.poll().expect("poll provider event")
        {
            event_types.extend(
                normalize_codex_notification(&method, &params)
                    .into_iter()
                    .map(|event| event.event_type),
            );
        }
        if event_types.iter().any(|event| event == "turn.completed") {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    assert!(event_types.iter().any(|event| event == "turn.started"));
    assert!(event_types.iter().any(|event| event == "context.compacted"));
    assert!(event_types.iter().any(|event| event == "turn.completed"));
    assert_eq!(provider.active_provider_turn_id(), None);
    provider.shutdown().expect("stop provider");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn codex_account_updates_do_not_interrupt_turns_or_publish_account_details() {
    let directory = temporary_directory("account-notifications");
    let config = provider_config(&directory, &["--account-notifications"]);
    let mut provider = CodexProvider::start(&config, None).expect("start fake Codex provider");
    for _ in 0..2 {
        provider
            .start_turn("Are you there?", &config.cwd)
            .expect("start provider turn");
        let mut completed = false;
        let mut account_notices = 0;
        let deadline = event_deadline();
        while std::time::Instant::now() < deadline {
            match provider.poll().expect("poll provider event") {
                Some(CodexProviderEvent::ProtocolFailure { diagnostic }) => {
                    panic!("account notification interrupted the turn: {diagnostic}");
                }
                Some(CodexProviderEvent::Notification { method, params }) => {
                    if params["providerMethod"]
                        .as_str()
                        .is_some_and(|method| method.starts_with("account/"))
                    {
                        account_notices += 1;
                        assert_eq!(method, "warning");
                        assert_eq!(params["classification"], "unrelated_information");
                        assert!(!params.to_string().contains("fixture-login"));
                        assert!(params.get("authMode").is_none());
                        assert!(params.get("planType").is_none());
                        let normalized = normalize_codex_notification(&method, &params);
                        assert_eq!(normalized.len(), 1);
                        assert_eq!(normalized[0].event_type, "harness.diagnostic");
                        assert_eq!(normalized[0].payload["code"], "codex_unrelated_information");
                        assert_eq!(
                            normalized[0].payload["providerMethod"],
                            params["providerMethod"]
                        );
                    }
                    if method == "turn/completed" {
                        completed = true;
                        break;
                    }
                }
                _ => {}
            }
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        assert!(
            completed,
            "the real provider boundary must deliver the terminal"
        );
        assert_eq!(account_notices, 2);
    }
    provider.shutdown().expect("stop provider");
    fs::remove_dir_all(directory).expect("remove account notification test directory");
}

#[test]
fn codex_goal_autostart_binds_the_provider_turn_authority() {
    let directory = temporary_directory("goal-autostart");
    let config = provider_config(&directory, &["--goal-autostart"]);
    let mut provider = CodexProvider::start(&config, None).expect("start fake Codex provider");

    let result = provider
        .set_goal(Some("Complete the fake goal."), Some("active"), None)
        .expect("activate the provider goal");
    assert_eq!(result.pointer("/goal/status"), Some(&json!("active")));

    let started = wait_for_notification(&mut provider, "turn/started");
    assert_eq!(
        started.pointer("/turn/id"),
        Some(&json!("provider-goal-turn-1")),
    );
    assert_eq!(
        provider.active_provider_turn_id(),
        Some("provider-goal-turn-1"),
    );

    provider.shutdown().expect("stop provider");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn codex_objective_only_paused_goal_edit_does_not_arm_turn_reconciliation() {
    let directory = temporary_directory("goal-paused-edit");
    let config = provider_config(&directory, &["--goal-autostart"]);
    let mut provider = CodexProvider::start(&config, None).expect("start fake Codex provider");

    provider
        .set_goal(Some("Initial objective."), Some("paused"), None)
        .expect("create paused provider goal");
    let result = provider
        .set_goal(Some("Edited while paused."), None, None)
        .expect("edit paused provider goal");

    assert_eq!(result.pointer("/goal/status"), Some(&json!("paused")));
    provider
        .start_turn("A normal turn remains safe.", &config.cwd)
        .expect("start normal provider turn after paused edit");

    provider.shutdown().expect("stop provider");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn rejected_codex_goal_activation_restores_turn_reconciliation() {
    let directory = temporary_directory("goal-set-rejected");
    let config = provider_config(&directory, &["--reject-goal-set"]);
    let mut provider = CodexProvider::start(&config, None).expect("start fake Codex provider");

    let error = provider
        .set_goal(Some("Rejected objective."), Some("active"), None)
        .expect_err("reject provider goal activation");

    assert!(error.to_string().contains("goal set rejected"));
    provider
        .start_turn("A normal turn remains safe.", &config.cwd)
        .expect("start normal provider turn after rejected goal");

    provider.shutdown().expect("stop provider");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn helper_tool_requests_do_not_terminate_or_borrow_root_authority() {
    for foreign in [false, true] {
        let directory = temporary_directory("helper-tool-requests");
        let mut flags = vec!["--helper-tool-requests"];
        if foreign {
            flags.push("--foreign-helper-tool");
        }
        let config = provider_config(&directory, &flags);
        let mut provider =
            CodexProvider::start_with_tools(&config, [task_context_tool()], None).unwrap();
        provider
            .start_turn("Hire a persistent teammate.", &config.cwd)
            .unwrap();
        let deadline = event_deadline();
        let mut completed = false;
        let mut root_tool_delivered = false;
        while std::time::Instant::now() < deadline {
            match provider.poll().unwrap() {
                Some(CodexProviderEvent::ProtocolFailure { diagnostic }) => {
                    assert!(foreign, "recognized helper crashed the root: {diagnostic}");
                    assert_eq!(diagnostic["code"], "thread_binding_mismatch");
                    completed = true;
                    break;
                }
                Some(CodexProviderEvent::RuntimeRequest { .. }) => {
                    panic!("helper borrowed root question authority")
                }
                Some(CodexProviderEvent::ToolCall {
                    call_id,
                    operation_id,
                    ..
                }) => {
                    assert!(!foreign);
                    assert_eq!(
                        call_id, "root-after-helper",
                        "helper borrowed root tool authority"
                    );
                    provider
                        .deliver_tool_result(&ToolResult {
                            call_id,
                            operation_id,
                            result: json!({"ok":true,"task":{"id":"task-1"}}),
                            is_error: false,
                        })
                        .unwrap();
                    root_tool_delivered = true;
                }
                Some(CodexProviderEvent::Notification { method, .. })
                    if method == "turn/completed" =>
                {
                    assert!(!foreign);
                    assert!(root_tool_delivered);
                    completed = true;
                    break;
                }
                _ => std::thread::sleep(std::time::Duration::from_millis(1)),
            }
        }
        assert!(completed, "helper requests did not settle");
        assert_eq!(
            call_count(&directory, "helper-request:rejected"),
            if foreign { 0 } else { 3 }
        );
        provider.shutdown().unwrap();
        fs::remove_dir_all(directory).unwrap();
    }
}

#[test]
fn codex_dynamic_tool_round_trips_through_the_provider_boundary() {
    let directory = temporary_directory("dynamic-tool");
    let config = provider_config(&directory, &["--require-dynamic-tool", "--emit-tool-call"]);
    let mut provider = CodexProvider::start_with_tools(&config, [task_context_tool()], None)
        .expect("start Codex with an authorized tool");
    provider
        .start_turn("Inspect the fake task.", &config.cwd)
        .expect("start provider turn");

    let mut delivered = false;
    let mut completed = false;
    let deadline = event_deadline();
    while std::time::Instant::now() < deadline {
        match provider.poll().expect("poll semantic tool event") {
            Some(CodexProviderEvent::ToolCall {
                call_id,
                operation_id,
                input,
            }) => {
                assert_eq!(call_id, "semantic-call-1");
                assert_eq!(operation_id, "get_task_context");
                assert_eq!(input, json!({}));
                assert!(provider
                    .deliver_tool_result(&ToolResult {
                        call_id: call_id.clone(),
                        operation_id: "another_operation".to_owned(),
                        result: json!({"ok": true}),
                        is_error: false,
                    })
                    .is_err());
                assert!(provider
                    .deliver_tool_result(&ToolResult {
                        call_id: call_id.clone(),
                        operation_id: operation_id.clone(),
                        result: json!({"value": "x".repeat(1024 * 1024)}),
                        is_error: false,
                    })
                    .is_err());
                provider
                    .deliver_tool_result(&ToolResult {
                        call_id,
                        operation_id,
                        result: json!({"ok": true, "task": {"id": "task-1"}}),
                        is_error: false,
                    })
                    .expect("deliver correlated semantic result");
                delivered = true;
            }
            Some(CodexProviderEvent::Notification { method, .. }) if method == "turn/completed" => {
                completed = true;
                break;
            }
            _ => {}
        }
    }
    assert!(delivered, "Codex emitted its authorized tool call");
    assert!(completed, "Codex completed after the semantic result");
    provider.shutdown().expect("stop provider");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn codex_rejects_replay_of_a_completed_tool_call_id_in_the_same_turn() {
    let directory = temporary_directory("completed-tool-call-replay");
    let config = provider_config(
        &directory,
        &[
            "--require-dynamic-tool",
            "--emit-tool-call",
            "--replay-completed-tool-call",
        ],
    );
    let mut provider = CodexProvider::start_with_tools(&config, [task_context_tool()], None)
        .expect("start Codex with an authorized tool");
    provider
        .start_turn("Inspect the fake task once.", &config.cwd)
        .expect("start provider turn");

    let first_call_deadline = event_deadline();
    let first_call =
        std::iter::from_fn(|| (std::time::Instant::now() < first_call_deadline).then_some(()))
            .find_map(|_| match provider.poll().expect("poll first tool call") {
                Some(CodexProviderEvent::ToolCall {
                    call_id,
                    operation_id,
                    ..
                }) => Some((call_id, operation_id)),
                _ => {
                    std::thread::sleep(std::time::Duration::from_millis(1));
                    None
                }
            })
            .expect("observe the first semantic tool call");
    provider
        .deliver_tool_result(&ToolResult {
            call_id: first_call.0,
            operation_id: first_call.1,
            result: json!({"ok": true, "task": {"id": "task-1"}}),
            is_error: false,
        })
        .expect("deliver the first semantic result");

    let replay_deadline = event_deadline();
    let replay_error =
        std::iter::from_fn(|| (std::time::Instant::now() < replay_deadline).then_some(()))
            .find_map(|_| {
                let error = provider.poll().err();
                if error.is_none() {
                    std::thread::sleep(std::time::Duration::from_millis(1));
                }
                error
            })
            .expect("same-turn replay of the completed call id is rejected");
    assert!(
        replay_error
            .to_string()
            .contains("reused a completed tool call id"),
        "unexpected replay error: {replay_error}"
    );

    let _ = provider.shutdown();
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn codex_completion_cancels_pending_tool_request_before_releasing_capacity() {
    let directory = temporary_directory("completed-tool-call");
    let config = provider_config(
        &directory,
        &[
            "--require-dynamic-tool",
            "--emit-tool-call",
            "--complete-after-tool-call",
        ],
    );
    let mut provider = CodexProvider::start_with_tools(&config, [task_context_tool()], None)
        .expect("start Codex with an authorized tool");
    provider
        .start_turn("Complete without waiting for the tool result.", &config.cwd)
        .expect("start provider turn");

    let first_call = (0..32)
        .find_map(
            |_| match provider.poll().expect("poll first provider turn") {
                Some(CodexProviderEvent::ToolCall {
                    call_id,
                    operation_id,
                    ..
                }) => Some((call_id, operation_id)),
                _ => None,
            },
        )
        .expect("observe the first semantic tool call");
    let completed = wait_for_notification(&mut provider, "turn/completed");
    assert_eq!(
        completed["turn"]["id"], "provider-turn-1",
        "Codex completed with a tool call still pending"
    );
    for _ in 0..100 {
        if call_count(&directory, "tool-response:failure") == 1 {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    assert_eq!(
        call_count(&directory, "tool-response:failure"),
        1,
        "Paperclip explicitly resolves the provider RPC as cancelled",
    );
    assert!(provider
        .deliver_tool_result(&ToolResult {
            call_id: first_call.0,
            operation_id: first_call.1,
            result: json!({"ok": true}),
            is_error: false,
        })
        .is_err());

    provider
        .start_turn("Reuse the released provider identities.", &config.cwd)
        .expect("start another provider turn");
    let second_call = (0..32).any(|_| {
        matches!(
            provider.poll().expect("poll second provider turn"),
            Some(CodexProviderEvent::ToolCall { call_id, .. })
                if call_id == "semantic-call-1"
        )
    });
    assert!(second_call, "the next turn can reuse the released call id");

    provider.shutdown().expect("stop provider");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn codex_completion_survives_failed_pending_request_cancellation() {
    let directory = temporary_directory("completed-tool-call-provider-exit");
    let config = provider_config(
        &directory,
        &[
            "--require-dynamic-tool",
            "--emit-tool-call",
            "--complete-after-tool-call",
            "--exit-after-tool-call-completion",
        ],
    );
    let mut provider = CodexProvider::start_with_tools(&config, [task_context_tool()], None)
        .expect("start Codex with an authorized tool");
    provider
        .start_turn("Complete and exit with a tool call pending.", &config.cwd)
        .expect("start provider turn");

    let call_deadline = event_deadline();
    let mut call = None;
    while std::time::Instant::now() < call_deadline {
        if let Some(CodexProviderEvent::ToolCall {
            call_id,
            operation_id,
            ..
        }) = provider.poll().expect("poll pending tool call")
        {
            call = Some((call_id, operation_id));
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    let call = call.expect("observe the pending semantic tool call");
    std::thread::sleep(std::time::Duration::from_millis(50));

    let completed_deadline = event_deadline();
    let mut completed = false;
    while std::time::Instant::now() < completed_deadline {
        completed = matches!(
            provider
                .poll()
                .expect("the received completion survives closed provider stdin"),
            Some(CodexProviderEvent::Notification { method, .. })
                if method == "turn/completed"
        );
        if completed {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    assert!(completed, "the terminal notification remains authoritative");
    assert!(provider
        .deliver_tool_result(&ToolResult {
            call_id: call.0,
            operation_id: call.1,
            result: json!({"ok": true}),
            is_error: false,
        })
        .is_err());

    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn clean_idle_provider_exit_preserves_completed_turn_success() {
    let directory = temporary_directory("completion-output-clean-provider-exit");
    let config = provider_config(
        &directory,
        &[
            "--emit-post-completion-warning",
            "--exit-after-turn-completion",
        ],
    );
    let mut provider = CodexProvider::start(&config, None).expect("start Codex provider");
    provider
        .start_turn("Complete, produce idle output, then exit.", &config.cwd)
        .expect("start provider turn");

    let mut completion_seen = false;
    let mut post_completion_output_seen = false;
    let mut clean_exit = None;
    let exit_deadline = event_deadline();
    while std::time::Instant::now() < exit_deadline {
        match provider.poll().expect("poll completion and clean exit") {
            Some(CodexProviderEvent::Notification { method, .. }) => {
                completion_seen |= method == "turn/completed";
                post_completion_output_seen |= completion_seen && method == "warning";
            }
            Some(CodexProviderEvent::Exited {
                success,
                completed_turn_authoritative,
                completion_reconciles_exit,
                ..
            }) => {
                clean_exit = Some((
                    success,
                    completed_turn_authoritative,
                    completion_reconciles_exit,
                ));
                break;
            }
            Some(_) | None => {}
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }

    assert!(completion_seen);
    assert!(post_completion_output_seen);
    assert_eq!(clean_exit, Some((true, true, false)));
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn clean_provider_exit_does_not_refail_a_completed_turn() {
    let directory = temporary_directory("completion-then-clean-exit");
    let config = provider_config(
        &directory,
        &[
            "--emit-post-completion-warning",
            "--exit-after-turn-completion",
            "--exit-after-thread-read",
        ],
    );
    let mut executor = CodexCommandExecutor::new(&directory);
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config}),
        ))
        .expect("prepare Codex provider");
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open Codex session");
    executor
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Complete before exiting cleanly."}),
        ))
        .expect("start provider turn");

    let mut event_types = Vec::new();
    let exit_deadline = event_deadline();
    while std::time::Instant::now() < exit_deadline {
        event_types.extend(
            poll_and_ack(&mut executor)
                .expect("poll completion and clean exit")
                .into_iter()
                .map(|event| event.event_type),
        );
        if event_types.iter().any(|event| event == "turn.completed")
            && event_types
                .iter()
                .any(|event| event == "provider.notice.recorded")
        {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }

    // The warning is ordered after the terminal and before the clean exit, so
    // seeing it proves the completed process entered the idle/output path that
    // previously cleared expected shutdown authority.
    assert!(event_types.iter().any(|event| event == "turn.completed"));
    assert!(event_types
        .iter()
        .any(|event| event == "provider.notice.recorded"));
    for _ in 0..32 {
        event_types.extend(
            poll_and_ack(&mut executor)
                .expect("poll after provider exit")
                .into_iter()
                .map(|event| event.event_type),
        );
    }

    assert!(!event_types.iter().any(|event| event == "session.failed"));
    let persisted: Value = serde_json::from_slice(
        &fs::read(directory.join("codex-provider-state.json"))
            .expect("read provider state after clean exit"),
    )
    .expect("parse provider state after clean exit");
    assert_eq!(persisted["lifecycle"], "session_open");
    assert!(persisted["activeProviderTurnId"].is_null());

    drop(executor);
    let mut recovered = CodexCommandExecutor::new(&directory);
    let recovered_events = poll_and_ack(&mut recovered)
        .expect("poll clean exit from a freshly resumed completed thread");
    assert!(!recovered_events
        .iter()
        .any(|event| event.event_type == "session.failed"));

    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn durable_backend_reaps_before_rotating_full_provider_identity_epochs() {
    let directory = temporary_directory("provider-identity-epoch-rollover");
    let config = provider_config(&directory, &["--require-dynamic-tool", "--emit-tool-call"]);
    let runner_config = durable_config(&directory);
    let mut first = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    first
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({
                "provider": config,
                "authorizedTools": task_context_tool_set(),
            }),
        ))
        .expect("prepare Codex provider");
    first
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open Codex session");
    drop(first);

    let state_path = directory.join("codex-provider-state.json");
    let mut persisted: Value = serde_json::from_slice(
        &fs::read(&state_path).expect("read provider state before epoch rollover"),
    )
    .expect("parse provider state before epoch rollover");
    let prior_generation = persisted["providerProcessGeneration"]
        .as_u64()
        .expect("provider generation is persisted");
    persisted["settledProviderTurnIds"] = Value::Array(
        (0..4_096)
            .map(|index| Value::String(format!("provider-turn-{index}")))
            .collect(),
    );
    persisted["completedTurnAuthoritative"] = Value::Bool(true);
    persisted["completedTurnProcessGeneration"] = json!(prior_generation);
    persisted["completedProviderTurnId"] = json!("provider-turn-4095");
    persisted["toolBridge"]["settledCallIds"] = Value::Array(
        (0..65_536)
            .map(|index| Value::String(format!("semantic-call-{index}")))
            .collect(),
    );
    persisted["toolBridge"]["durableRunReceiptLimitReached"] = Value::Bool(true);
    fs::write(&state_path, serde_json::to_vec_pretty(&persisted).unwrap())
        .expect("write full provider identity epochs");

    let mut recovered = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    recovered
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Start after a verified provider epoch rollover."}),
        ))
        .expect("roll over the idle provider generation and start fresh work");

    let rolled: Value = serde_json::from_slice(
        &fs::read(&state_path).expect("read provider state after epoch rollover"),
    )
    .expect("parse provider state after epoch rollover");
    assert!(rolled["providerProcessGeneration"].as_u64().unwrap() > prior_generation);
    assert_eq!(
        rolled["settledProviderTurnIds"],
        json!(["provider-turn-4095"])
    );
    assert_eq!(rolled["settledProviderTurnFilter"], json!({"words": []}));
    assert_eq!(rolled["toolBridge"]["settledCallIds"], json!([]));
    assert_eq!(
        rolled["toolBridge"]["settledCallFilter"],
        json!({"words": []})
    );
    assert!(rolled["toolBridge"]["durableRunReceiptLimitReached"].is_null());

    let mut event_types = Vec::new();
    let semantic_deadline = event_deadline();
    while std::time::Instant::now() < semantic_deadline {
        event_types.extend(
            poll_and_ack(&mut recovered)
                .expect("poll semantic work in the fresh provider epoch")
                .into_iter()
                .map(|event| event.event_type),
        );
        if event_types
            .iter()
            .any(|event| event == "semantic_tool.input")
        {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    assert!(event_types
        .iter()
        .any(|event| event == "semantic_tool.input"));

    recovered.shutdown().expect("stop rolled provider process");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn durable_backend_closes_when_identity_rollover_resumes_unowned_work() {
    let directory = temporary_directory("provider-identity-rollover-unowned-work");
    let config = provider_config(&directory, &["--resume-unowned-turn-when-marked"]);
    let mut first = CodexCommandExecutor::new(&directory);
    first
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config}),
        ))
        .expect("prepare Codex provider");
    first
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open Codex session");
    drop(first);

    let state_path = directory.join("codex-provider-state.json");
    let mut persisted: Value = serde_json::from_slice(
        &fs::read(&state_path).expect("read provider state before unsafe rollover"),
    )
    .expect("parse provider state before unsafe rollover");
    persisted["settledProviderTurnIds"] = Value::Array(
        (0..4_096)
            .map(|index| Value::String(format!("provider-turn-{index}")))
            .collect(),
    );
    fs::write(&state_path, serde_json::to_vec_pretty(&persisted).unwrap())
        .expect("write full provider identity epoch");

    let mut recovered = CodexCommandExecutor::new(&directory);
    poll_and_ack(&mut recovered).expect("attach an idle provider before rollover");
    wait_for_fake_provider_idle(&directory);
    let attached: Value =
        serde_json::from_slice(&fs::read(&state_path).expect("read attached provider state"))
            .expect("parse attached provider state");
    let attached_generation = attached["providerProcessGeneration"]
        .as_u64()
        .expect("attached provider generation is persisted");

    // Race the provider's idle snapshot with work Paperclip never dispatched.
    // The replacement process observes this turn during thread/resume and must
    // close the durable run instead of leaving a quarantined session open.
    fs::write(directory.join("resume-unowned-turn"), b"armed")
        .expect("arm unowned provider work before rollover");
    let resumes_before_rollover = call_count(&directory, "thread/resume");
    let error = recovered
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Never overlap the unowned provider turn."}),
        ))
        .expect_err("identity rollover fails closed after resuming unowned work");
    assert!(error
        .to_string()
        .contains("identity epoch rollover failed closed after an invalid accepted identity"));
    assert_eq!(
        call_count(&directory, "thread/resume"),
        resumes_before_rollover + 1,
    );

    let closed: Value =
        serde_json::from_slice(&fs::read(&state_path).expect("read fail-closed provider state"))
            .expect("parse fail-closed provider state");
    assert_eq!(closed["lifecycle"], "closed");
    assert!(closed["activeProviderTurnId"].is_null());
    assert_eq!(closed["ambiguousTurnStartPending"], false);
    assert_eq!(closed["completedTurnAuthoritative"], false);
    assert!(closed["providerProcessGeneration"].as_u64().unwrap() > attached_generation);

    assert!(recovered.poll_events().is_err());
    let events = retained_and_ack(&mut recovered)
        .expect("read fail-closed rollover diagnostic without restoring");
    assert!(events.iter().any(|event| {
        event.event_type == "harness.diagnostic"
            && event.payload["code"] == "provider_turn_identity_invalid"
            && event.payload["paperclipAccepted"] == false
            && event.payload["providerAccepted"] == true
    }));

    let resumes_before_retry = call_count(&directory, "thread/resume");
    assert!(recovered
        .execute(&command(
            "turn-retry",
            4,
            "turn.start",
            json!({"text": "Do not resume the quarantined provider."}),
        ))
        .unwrap_err()
        .to_string()
        .contains("provider startup ownership remains unadmitted"));
    assert_eq!(
        call_count(&directory, "thread/resume"),
        resumes_before_retry,
        "closed rollover state must never resume the unowned provider turn",
    );

    assert!(
        recovered.shutdown().is_err(),
        "failed startup must not report a successful cold shutdown"
    );
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn direct_provider_reaps_before_rotating_a_full_turn_identity_epoch() {
    let directory = temporary_directory("direct-turn-identity-epoch-rollover");
    let config = provider_config(
        &directory,
        &[
            "--require-dynamic-tool",
            "--resume-unowned-turn-when-marked",
        ],
    );
    let mut provider = CodexProvider::start_with_tools(&config, [task_context_tool()], None)
        .expect("start Codex provider");
    let initial_process_id = provider.process_id();

    // Keep every identity exact until the process boundary makes it safe to
    // forget them. The next turn must transparently resume in a new process
    // generation instead of permanently rejecting this session.
    for index in 0..4_096 {
        provider
            .start_turn(&format!("Complete provider turn {index}."), &config.cwd)
            .expect("start provider turn before identity rollover");
        wait_for_notification(&mut provider, "turn/completed");
    }

    provider
        .start_turn(
            "Continue after the exact identity epoch fills.",
            &config.cwd,
        )
        .expect("roll over the provider process and start fresh work");
    assert_ne!(provider.process_id(), initial_process_id);
    assert_eq!(call_count(&directory, "thread/resume"), 1);
    wait_for_notification(&mut provider, "turn/completed");
    let rolled_process_id = provider.process_id();

    // Fill the next process epoch and force its resume probe to observe an
    // active turn. Rollover must retain that work instead of dispatching a
    // concurrent replacement after forgetting the old exact identities. The
    // prior generation's authoritative completion remains as one tombstone in
    // this epoch, so 4,094 additional completions fill the remaining slots.
    for index in 1..4_095 {
        provider
            .start_turn(
                &format!("Complete rolled provider turn {index}."),
                &config.cwd,
            )
            .expect("start provider turn in the rolled identity epoch");
        wait_for_notification(&mut provider, "turn/completed");
    }
    assert_eq!(provider.process_id(), rolled_process_id);
    // The terminal notification is flushed before the fake provider persists
    // its idle state. Wait for that write, then arm a one-shot resume race so
    // only the replacement generation reports unowned active work.
    wait_for_fake_provider_idle(&directory);
    fs::write(directory.join("resume-unowned-turn"), b"armed")
        .expect("arm unowned work for the replacement provider resume");
    let error = provider
        .start_turn(
            "Do not overlap the turn recovered during epoch rollover.",
            &config.cwd,
        )
        .expect_err("a resumed active turn is reaped before replacement work");
    assert!(error
        .to_string()
        .contains("resumed unowned active work; the provider was terminated"));
    assert_eq!(provider.active_provider_turn_id(), None);
    assert!(provider
        .start_turn(
            "Never admit replacement work after quarantine.",
            &config.cwd,
        )
        .unwrap_err()
        .to_string()
        .contains("quarantined after unsafe recovered work"));
    wait_for_provider_exit(&mut provider);

    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn post_completion_observation_does_not_hide_same_or_resumed_process_failure() {
    let directory = temporary_directory("completion-then-nonzero-exit");
    let config = provider_config(
        &directory,
        &[
            "--emit-post-completion-warning",
            "--fail-after-turn-completion",
            "--fail-after-turn-completion-delay-ms",
            "250",
            "--fail-after-thread-read",
        ],
    );
    let mut executor = CodexCommandExecutor::new(&directory);
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config}),
        ))
        .expect("prepare Codex provider");
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open Codex session");
    executor
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Complete before exiting with an error."}),
        ))
        .expect("start provider turn");

    let mut event_types = Vec::new();
    let first_exit_deadline = event_deadline();
    while std::time::Instant::now() < first_exit_deadline {
        event_types.extend(
            poll_and_ack(&mut executor)
                .expect("poll completion and nonzero exit")
                .into_iter()
                .map(|event| event.event_type),
        );
        if event_types.iter().any(|event| event == "turn.completed")
            && event_types
                .iter()
                .any(|event| event == "provider.notice.recorded")
            && event_types.iter().any(|event| event == "session.failed")
        {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }

    assert!(event_types.iter().any(|event| event == "turn.completed"));
    assert!(event_types
        .iter()
        .any(|event| event == "provider.notice.recorded"));
    assert!(!event_types
        .iter()
        .any(|event| event == "session.reconciled"));
    assert!(event_types.iter().any(|event| event == "session.failed"));
    assert!(!event_types.iter().any(|event| event == "turn.failed"));
    let persisted: Value = serde_json::from_slice(
        &fs::read(directory.join("codex-provider-state.json"))
            .expect("read provider state after nonzero exit"),
    )
    .expect("parse provider state after nonzero exit");
    assert_eq!(persisted["lifecycle"], "provider_exited");
    assert_eq!(persisted["completedTurnAuthoritative"], true);
    assert_eq!(persisted["providerProcessGeneration"], 1);
    assert_eq!(persisted["completedTurnProcessGeneration"], 1);

    // A fresh process restores the durable completed turn, probes it with
    // thread/read, and then exits nonzero. Recovery preserves the completed
    // run outcome, while the later idle provider failure remains visible.
    let mut recovered = CodexCommandExecutor::new(&directory);
    let mut recovered_events = Vec::new();
    let recovered_exit_deadline = event_deadline();
    while std::time::Instant::now() < recovered_exit_deadline {
        recovered_events
            .extend(poll_and_ack(&mut recovered).expect("poll restored provider after idle crash"));
        if recovered_events
            .iter()
            .any(|event| event.event_type == "session.failed")
        {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    assert!(recovered_events
        .iter()
        .any(|event| event.event_type == "session.failed"));
    let resumed_index = recovered_events
        .iter()
        .position(|event| event.event_type == "session.resumed")
        .expect("recovery identifies the replacement provider process");
    let resumed = &recovered_events[resumed_index];
    assert_eq!(resumed.payload["providerSessionId"], "codex-thread-1");
    assert_eq!(
        resumed.payload["providerAccountSessionId"],
        "codex-account-session"
    );
    assert!(resumed.payload["processId"]
        .as_u64()
        .is_some_and(|pid| pid > 0));
    assert_eq!(
        recovered_events
            .iter()
            .filter(|event| event.event_type == "session.resumed")
            .count(),
        1,
        "recovery identifies the replacement provider process exactly once"
    );
    assert!(!recovered_events
        .iter()
        .any(|event| event.event_type == "turn.failed"));
    let reconciled_index = recovered_events
        .iter()
        .position(|event| event.event_type == "session.reconciled")
        .expect("recovery reconciles the restored provider");
    let failed_index = recovered_events
        .iter()
        .position(|event| event.event_type == "session.failed")
        .expect("the resumed provider exit fails its session");
    assert!(resumed_index < reconciled_index);
    assert!(resumed_index < failed_index);
    assert_eq!(
        recovered_events
            .iter()
            .filter(|event| event.event_type == "session.reconciled")
            .count(),
        1,
        "recovery is reconciled once, but the resumed provider exit fails its session"
    );
    let recovered_persisted: Value = serde_json::from_slice(
        &fs::read(directory.join("codex-provider-state.json"))
            .expect("read provider state after resumed exit"),
    )
    .expect("parse provider state after resumed exit");
    assert_eq!(recovered_persisted["lifecycle"], "provider_exited");
    assert_eq!(
        recovered_persisted["providerSessionId"],
        "codex-account-session"
    );
    assert_eq!(recovered_persisted["providerProcessGeneration"], 2);
    assert_eq!(recovered_persisted["completedTurnProcessGeneration"], 1);
    assert_eq!(call_count(&directory, "thread/read"), 1);

    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn rejected_replacement_turn_start_preserves_result_and_exit_authority() {
    let directory = temporary_directory("completion-then-rejected-turn-start");
    let config = provider_config(&directory, &["--reject-second-turn-start"]);
    let mut provider = CodexProvider::start(&config, None).expect("start Codex provider");
    provider
        .start_turn("Complete the first turn.", &config.cwd)
        .expect("start first provider turn");
    let first_completed = wait_for_notification(&mut provider, "turn/completed");
    assert_eq!(
        first_completed["turn"]["id"], "provider-turn-1",
        "observe the authoritative first completion"
    );

    provider
        .start_turn("Reject replacement work.", &config.cwd)
        .expect_err("the replacement turn/start returns a definite rejection");
    let mut buffered_notification_seen = false;
    let deadline = event_deadline();
    let rejected_start_exit = loop {
        if std::time::Instant::now() >= deadline {
            break None;
        }
        match provider
            .poll()
            .expect("poll exit after rejected replacement start")
        {
            Some(CodexProviderEvent::Notification { method, params })
                if method == "warning"
                    && params.get("message").and_then(Value::as_str)
                        == Some("buffered before replacement rejection") =>
            {
                buffered_notification_seen = true;
            }
            Some(CodexProviderEvent::Exited {
                success,
                completed_turn_authoritative,
                completion_reconciles_exit,
                ..
            }) => {
                break Some((
                    success,
                    completed_turn_authoritative,
                    completion_reconciles_exit,
                ));
            }
            _ => {}
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    };
    assert!(buffered_notification_seen);
    assert_eq!(rejected_start_exit, Some((false, true, false)));

    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn rejected_replacement_turn_start_does_not_hide_contradictory_turn_evidence() {
    let directory = temporary_directory("completion-then-contradictory-rejection");
    let config = provider_config(
        &directory,
        &[
            "--reject-second-turn-start",
            "--emit-turn-before-rejected-second-start",
        ],
    );
    let mut provider = CodexProvider::start(&config, None).expect("start Codex provider");
    provider
        .start_turn("Complete the first turn.", &config.cwd)
        .expect("start first provider turn");
    let first_completed = wait_for_notification(&mut provider, "turn/completed");
    assert_eq!(
        first_completed["turn"]["id"], "provider-turn-1",
        "observe the authoritative first completion"
    );

    provider
        .start_turn(
            "Reject replacement work after contradictory evidence.",
            &config.cwd,
        )
        .expect_err("the replacement turn/start returns a definite rejection");
    let duplicate_error = provider
        .start_turn(
            "Do not duplicate contradictory replacement work.",
            &config.cwd,
        )
        .expect_err("provider-work evidence makes the rejected response ambiguous");
    assert!(
        duplicate_error
            .to_string()
            .contains("unresolved ambiguous provider turn start"),
        "unexpected duplicate-start error: {duplicate_error}"
    );
    let mut contradictory_turn_seen = false;
    let deadline = event_deadline();
    let rejected_start_exit = loop {
        if std::time::Instant::now() >= deadline {
            break None;
        }
        match provider
            .poll()
            .expect("poll exit after contradictory replacement rejection")
        {
            Some(CodexProviderEvent::Notification { method, params })
                if method == "turn/started"
                    && params.pointer("/turn/id").and_then(Value::as_str)
                        == Some("provider-turn-contradiction") =>
            {
                contradictory_turn_seen = true;
            }
            Some(CodexProviderEvent::Exited {
                success,
                completed_turn_authoritative,
                completion_reconciles_exit,
                ..
            }) => {
                break Some((
                    success,
                    completed_turn_authoritative,
                    completion_reconciles_exit,
                ));
            }
            _ => {}
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    };
    assert!(contradictory_turn_seen);
    assert_eq!(
        provider.active_provider_turn_id(),
        Some("provider-turn-contradiction")
    );
    assert_eq!(rejected_start_exit, Some((false, false, false)));

    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn ambiguous_or_dead_replacement_start_preserves_result_not_exit_authority() {
    for (label, switch) in [
        (
            "accepted-before-response",
            "--fail-after-accepting-second-turn-before-response",
        ),
        ("malformed-error", "--malformed-error-second-turn-start"),
    ] {
        let directory = temporary_directory(label);
        let config = provider_config(&directory, &[switch]);
        let mut provider = CodexProvider::start(&config, None).expect("start Codex provider");
        provider
            .start_turn("Complete the first turn.", &config.cwd)
            .expect("start first provider turn");
        let first_completed = wait_for_notification(&mut provider, "turn/completed");
        assert_eq!(
            first_completed["turn"]["id"], "provider-turn-1",
            "observe the authoritative first completion for {label}"
        );

        provider
            .start_turn("Accept replacement work before failing.", &config.cwd)
            .expect_err("the accepted replacement turn has no valid response");
        let deadline = event_deadline();
        let ambiguous_start_exit = (0..)
            .take_while(|_| std::time::Instant::now() < deadline)
            .find_map(|_| {
                match provider
                    .poll()
                    .expect("poll exit after ambiguous replacement start")
                {
                    Some(CodexProviderEvent::Exited {
                        success,
                        completed_turn_authoritative,
                        completion_reconciles_exit,
                        ..
                    }) => Some((
                        success,
                        completed_turn_authoritative,
                        completion_reconciles_exit,
                    )),
                    Some(_) => None,
                    None => {
                        std::thread::sleep(std::time::Duration::from_millis(1));
                        None
                    }
                }
            });
        assert_eq!(
            ambiguous_start_exit,
            Some((false, true, false)),
            "{label} must retain the completed result without hiding the provider failure"
        );

        fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
    }
}

#[test]
fn durable_backend_closes_after_accepted_turn_omits_its_identity() {
    let directory = temporary_directory("accepted-turn-missing-identity");
    let config = provider_config(&directory, &["--missing-id-live-turn-start"]);
    let runner_config = durable_config(&directory);
    let mut executor = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config}),
        ))
        .expect("prepare Codex provider");
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open Codex session");

    let error = executor
        .execute(&command(
            "turn-without-id",
            3,
            "turn.start",
            json!({"text": "Accept work but omit its durable identity."}),
        ))
        .expect_err("accepted work without a turn identity must fail closed");
    assert!(error.to_string().contains("omitted turn.id"));

    let persisted: Value = serde_json::from_slice(
        &fs::read(directory.join("codex-provider-state.json"))
            .expect("read fail-closed provider state"),
    )
    .expect("parse fail-closed provider state");
    assert_eq!(persisted["lifecycle"], "closed");
    assert!(persisted["activeProviderTurnId"].is_null());

    drop(executor);
    let resumes_before_closed_restore = call_count(&directory, "thread/resume");
    let mut closed = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    let events = closed
        .poll_events()
        .expect("closed invalid-identity state remains readable without resuming Codex");
    assert!(events.iter().any(|event| {
        event.event_type == "harness.diagnostic"
            && event.payload["code"] == "provider_turn_identity_invalid"
            && event.payload["providerTurnId"].is_null()
    }));
    assert_eq!(
        call_count(&directory, "thread/resume"),
        resumes_before_closed_restore,
        "recovery must not resume provider work accepted without a durable identity"
    );

    closed.shutdown().expect("close fail-closed executor");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn ambiguous_replacement_turn_adopts_one_later_completion_identity() {
    for (label, switch, omit_started) in [
        (
            "accepted-before-response-with-completion",
            "--fail-after-accepting-second-turn-before-response",
            false,
        ),
        (
            "malformed-error-with-completion",
            "--malformed-error-second-turn-start",
            false,
        ),
        (
            "missing-turn-id-with-completion",
            "--missing-id-second-turn-start",
            true,
        ),
    ] {
        let directory = temporary_directory(label);
        let mut switches = vec![switch, "--complete-ambiguous-second-turn"];
        if omit_started {
            switches.push("--omit-ambiguous-turn-started");
            // A successful reply without a turn ID immediately terminates the
            // provider. Queue the exact completion before that invalid reply
            // so this case tests retained evidence, not a race against teardown.
            switches.push("--complete-ambiguous-second-turn-before-response");
        }
        let config = provider_config(&directory, &switches);
        let mut provider = CodexProvider::start(&config, None).expect("start Codex provider");
        provider
            .start_turn("Complete the first turn.", &config.cwd)
            .expect("start first provider turn");
        let first_completed = wait_for_notification(&mut provider, "turn/completed");
        assert_eq!(
            first_completed["turn"]["id"], "provider-turn-1",
            "observe the authoritative first completion for {label}"
        );

        provider
            .start_turn("Complete accepted replacement work.", &config.cwd)
            .expect_err("the accepted replacement turn has no valid response");
        let unresolved_error = provider
            .start_turn("Do not start duplicate replacement work.", &config.cwd)
            .expect_err("an unresolved ambiguous start bounds replacement work to one turn");
        assert!(
            unresolved_error
                .to_string()
                .contains("unresolved ambiguous provider turn start"),
            "unexpected unresolved-start error for {label}: {unresolved_error}"
        );

        let mut replacement_started = false;
        let mut replacement_completed = false;
        let deadline = event_deadline();
        let replacement_exit = (0..)
            .take_while(|_| std::time::Instant::now() < deadline)
            .find_map(|_| {
                match provider
                    .poll()
                    .expect("poll evidence for accepted replacement turn")
                {
                    Some(CodexProviderEvent::Notification { method, params })
                        if method == "turn/started" =>
                    {
                        assert_eq!(
                            params.pointer("/turn/id").and_then(Value::as_str),
                            Some("provider-turn-2")
                        );
                        replacement_started = true;
                        None
                    }
                    Some(CodexProviderEvent::Notification { method, params })
                        if method == "turn/completed" =>
                    {
                        assert_eq!(
                            params.pointer("/turn/id").and_then(Value::as_str),
                            Some("provider-turn-2")
                        );
                        replacement_completed = true;
                        None
                    }
                    Some(CodexProviderEvent::Exited {
                        success,
                        completed_turn_authoritative,
                        completion_reconciles_exit,
                        ..
                    }) => Some((
                        success,
                        completed_turn_authoritative,
                        completion_reconciles_exit,
                    )),
                    Some(_) => None,
                    None => {
                        std::thread::sleep(std::time::Duration::from_millis(1));
                        None
                    }
                }
            });
        assert!(
            replacement_started,
            "the replacement identity should be established before replaying its output for {label}"
        );
        assert!(
            replacement_completed,
            "observe replacement completion for {label}"
        );
        assert_eq!(
            replacement_exit,
            Some((false, true, true)),
            "the replacement completion, not the old result, reconciles the provider exit for {label}"
        );

        fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
    }
}

#[test]
fn ambiguous_replacement_turn_rejects_conflicting_later_identity() {
    let directory = temporary_directory("conflicting-ambiguous-turn-identities");
    let config = provider_config(
        &directory,
        &[
            "--malformed-error-second-turn-start",
            "--conflicting-ambiguous-second-turn",
        ],
    );
    let mut provider = CodexProvider::start(&config, None).expect("start Codex provider");
    provider
        .start_turn("Complete the first turn.", &config.cwd)
        .expect("start first provider turn");
    wait_for_notification(&mut provider, "turn/completed");

    provider
        .start_turn("Accept replacement work ambiguously.", &config.cwd)
        .expect_err("the replacement response is transport-ambiguous");
    let replacement_started = wait_for_notification(&mut provider, "turn/started");
    assert_eq!(
        replacement_started
            .pointer("/turn/id")
            .and_then(Value::as_str),
        Some("provider-turn-2")
    );
    assert_eq!(provider.active_provider_turn_id(), Some("provider-turn-2"));

    let deadline = event_deadline();
    let diagnostic = loop {
        assert!(
            std::time::Instant::now() < deadline,
            "expected structured integrity failure"
        );
        if let Some(CodexProviderEvent::ProtocolFailure { diagnostic }) =
            provider.poll().expect("poll identity failure")
        {
            break diagnostic;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    };
    assert_eq!(diagnostic["code"], "turn_binding_mismatch");
    assert_eq!(diagnostic["recoverable"], false);
    assert_eq!(diagnostic["expectedTurnId"], "provider-turn-2");
    assert_eq!(provider.active_provider_turn_id(), Some("provider-turn-2"));

    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn ambiguous_replacement_turn_rejects_an_older_settled_identity() {
    let directory = temporary_directory("ambiguous-older-settled-turn-identity");
    let config = provider_config(&directory, &["--ambiguous-older-reused-turn"]);
    let mut provider = CodexProvider::start(&config, None).expect("start Codex provider");
    for message in ["Complete turn one.", "Complete turn two."] {
        provider
            .start_turn(message, &config.cwd)
            .expect("start completed provider turn");
        wait_for_notification(&mut provider, "turn/completed");
    }
    provider
        .start_turn("Ambiguously reuse the first turn identity.", &config.cwd)
        .expect_err("the replacement response is transport-ambiguous");
    let error = wait_for_provider_error(&mut provider);
    assert!(
        error.contains("reused a settled provider turn identity"),
        "unexpected older-identity error: {error}"
    );
    assert_eq!(provider.active_provider_turn_id(), None);
    let deadline = event_deadline();
    let completed_turn_authoritative = (0..)
        .take_while(|_| std::time::Instant::now() < deadline)
        .find_map(|_| {
            match provider
                .poll()
                .expect("poll provider after rejected identity")
            {
                Some(CodexProviderEvent::Exited {
                    completed_turn_authoritative,
                    ..
                }) => Some(completed_turn_authoritative),
                Some(_) => None,
                None => {
                    std::thread::sleep(std::time::Duration::from_millis(1));
                    None
                }
            }
        });
    assert!(
        completed_turn_authoritative == Some(false),
        "accepted work with an older settled identity must terminate the provider and revoke completion authority"
    );

    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn clean_exit_after_ambiguous_replacement_start_fails_the_durable_session() {
    let directory = temporary_directory("durable-clean-exit-after-ambiguous-turn-start");
    let config = provider_config(
        &directory,
        &["--exit-after-accepting-second-turn-before-response"],
    );
    let mut executor = CodexCommandExecutor::new(&directory);
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config}),
        ))
        .expect("prepare Codex provider");
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open Codex session");
    executor
        .execute(&command(
            "first-turn",
            3,
            "turn.start",
            json!({"text": "Complete the first turn."}),
        ))
        .expect("start first provider turn");

    let mut first_events = Vec::new();
    for _ in 0..32 {
        first_events.extend(
            poll_and_ack(&mut executor)
                .expect("poll first turn")
                .into_iter()
                .map(|event| event.event_type),
        );
        if first_events.iter().any(|event| event == "turn.completed") {
            break;
        }
    }
    assert!(first_events.iter().any(|event| event == "turn.completed"));

    executor
        .execute(&command(
            "ambiguous-turn",
            4,
            "turn.start",
            json!({"text": "Accept replacement work before exiting cleanly."}),
        ))
        .expect_err("accepted replacement start loses its response");
    let persisted_after_start: Value = serde_json::from_slice(
        &fs::read(directory.join("codex-provider-state.json"))
            .expect("read provider state after ambiguous start"),
    )
    .expect("parse provider state after ambiguous start");
    assert_eq!(persisted_after_start["completedTurnAuthoritative"], true);
    assert_eq!(persisted_after_start["completedTurnProcessGeneration"], 1);
    assert_eq!(
        persisted_after_start["completedProviderTurnId"],
        "provider-turn-1"
    );

    let mut exit_events = Vec::new();
    for _ in 0..64 {
        exit_events.extend(
            poll_and_ack(&mut executor)
                .expect("poll provider after ambiguous start")
                .into_iter()
                .map(|event| event.event_type),
        );
        if exit_events.iter().any(|event| event == "session.failed") {
            break;
        }
    }
    assert!(exit_events.iter().any(|event| event == "session.failed"));
    assert!(!exit_events
        .iter()
        .any(|event| event == "session.reconciled"));

    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn durable_ambiguous_start_recovers_a_distinct_active_replacement_after_process_loss() {
    let directory = temporary_directory("durable-ambiguous-active-recovery");
    let config = provider_config(
        &directory,
        &[
            "--fail-after-accepting-second-turn-before-response",
            "--retain-ambiguous-second-turn-active",
        ],
    );
    let mut executor = CodexCommandExecutor::new(&directory);
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config}),
        ))
        .expect("prepare Codex provider");
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open Codex session");
    executor
        .execute(&command(
            "first-turn",
            3,
            "turn.start",
            json!({"text": "Complete the first turn."}),
        ))
        .expect("start first provider turn");
    for _ in 0..32 {
        if poll_and_ack(&mut executor)
            .expect("poll first turn")
            .iter()
            .any(|event| event.event_type == "turn.completed")
        {
            break;
        }
    }

    executor
        .execute(&command(
            "ambiguous-turn",
            4,
            "turn.start",
            json!({"text": "Accept replacement work without returning its identity."}),
        ))
        .expect_err("replacement acceptance loses its response");
    let persisted_ambiguous: Value = serde_json::from_slice(
        &fs::read(directory.join("codex-provider-state.json"))
            .expect("read provider state after ambiguous start"),
    )
    .expect("parse provider state after ambiguous start");
    assert_eq!(persisted_ambiguous["ambiguousTurnStartPending"], true);
    assert_eq!(
        persisted_ambiguous["completedProviderTurnId"],
        "provider-turn-1"
    );

    executor.shutdown().expect("stop first provider process");
    drop(executor);

    let mut recovered = CodexCommandExecutor::new(&directory);
    let snapshot = recovered
        .execute(&command("snapshot", 5, "session.snapshot", json!({})))
        .expect("reconcile active replacement turn");
    assert_eq!(snapshot.result["status"], "turn_active");
    assert_eq!(snapshot.result["activeProviderTurnId"], "provider-turn-2");
    assert_eq!(snapshot.result["cwd"], config.cwd);
    let persisted_recovered: Value = serde_json::from_slice(
        &fs::read(directory.join("codex-provider-state.json"))
            .expect("read recovered provider state"),
    )
    .expect("parse recovered provider state");
    assert_eq!(persisted_recovered["ambiguousTurnStartPending"], false);
    assert_eq!(persisted_recovered["completedTurnAuthoritative"], false);
    assert!(persisted_recovered["completedProviderTurnId"].is_null());

    recovered
        .shutdown()
        .expect("stop recovered provider process");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn replacement_item_is_not_persisted_before_ambiguous_turn_identity() {
    let directory = temporary_directory("durable-ambiguous-item-recovery");
    let config = provider_config(
        &directory,
        &[
            "--malformed-error-second-turn-start",
            "--hold-ambiguous-second-turn-after-item",
        ],
    );
    let mut executor = CodexCommandExecutor::new(&directory);
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config}),
        ))
        .expect("prepare Codex provider");
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open Codex session");
    executor
        .execute(&command(
            "first-turn",
            3,
            "turn.start",
            json!({"text": "Complete the first turn."}),
        ))
        .expect("start first provider turn");
    wait_for_executor_event(&mut executor, "turn.completed");

    executor
        .execute(&command(
            "ambiguous-turn",
            4,
            "turn.start",
            json!({"text": "Emit replacement output before terminal authority."}),
        ))
        .expect_err("replacement response is transport-ambiguous");
    assert!(
        poll_and_ack(&mut executor)
            .expect("defer identity-less replacement output")
            .is_empty(),
        "replacement output must not escape before its turn identity"
    );
    let persisted_before_loss: Value = serde_json::from_slice(
        &fs::read(directory.join("codex-provider-state.json"))
            .expect("read provider state before process loss"),
    )
    .expect("parse provider state before process loss");
    assert_eq!(persisted_before_loss["ambiguousTurnStartPending"], true);
    assert_ne!(
        persisted_before_loss["lastAgentMessage"],
        "Replacement output before terminal authority."
    );

    executor.shutdown().expect("stop first provider process");
    drop(executor);

    let mut recovered = CodexCommandExecutor::new(&directory);
    let snapshot = recovered
        .execute(&command("snapshot", 5, "session.snapshot", json!({})))
        .expect("reconcile the still-active replacement turn");
    assert_eq!(snapshot.result["status"], "turn_active");
    assert_eq!(snapshot.result["activeProviderTurnId"], "provider-turn-2");
    let persisted_recovered: Value = serde_json::from_slice(
        &fs::read(directory.join("codex-provider-state.json"))
            .expect("read recovered provider state"),
    )
    .expect("parse recovered provider state");
    assert_eq!(persisted_recovered["ambiguousTurnStartPending"], false);
    assert_ne!(
        persisted_recovered["lastAgentMessage"],
        "Replacement output before terminal authority."
    );

    recovered
        .shutdown()
        .expect("stop recovered provider process");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn completed_ambiguous_replacement_fails_closed_after_process_loss() {
    let directory = temporary_directory("durable-ambiguous-completed-recovery");
    let config = provider_config(
        &directory,
        &[
            "--malformed-error-second-turn-start",
            "--complete-ambiguous-second-turn-before-response",
            "--omit-ambiguous-turn-started",
        ],
    );
    let mut executor = CodexCommandExecutor::new(&directory);
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config}),
        ))
        .expect("prepare Codex provider");
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open Codex session");
    executor
        .execute(&command(
            "first-turn",
            3,
            "turn.start",
            json!({"text": "Complete the first turn."}),
        ))
        .expect("start first provider turn");
    wait_for_executor_event(&mut executor, "turn.completed");

    executor
        .execute(&command(
            "ambiguous-turn",
            4,
            "turn.start",
            json!({"text": "Complete replacement work before returning an invalid response."}),
        ))
        .expect_err("replacement response is transport-ambiguous");
    executor.shutdown().expect("stop first provider process");
    drop(executor);

    let mut recovered = CodexCommandExecutor::new(&directory);
    let recovery_error = recovered
        .execute(&command("snapshot", 5, "session.snapshot", json!({})))
        .expect_err("completed ambiguous work without durable identity must fail closed");
    assert!(
        recovery_error
            .to_string()
            .contains("cannot safely recover an ambiguous Codex turn start"),
        "unexpected ambiguous recovery error: {recovery_error}"
    );
    let repeated_poll_error = recovered
        .poll_events()
        .expect_err("a repeated poll must retain the fail-closed recovery state");
    assert!(
        repeated_poll_error
            .to_string()
            .contains("cannot safely recover an ambiguous Codex turn start"),
        "unexpected repeated ambiguous recovery error: {repeated_poll_error}"
    );
    assert_eq!(call_count(&directory, "turn/start"), 2);
    let persisted: Value = serde_json::from_slice(
        &fs::read(directory.join("codex-provider-state.json"))
            .expect("read fail-closed provider state"),
    )
    .expect("parse fail-closed provider state");
    assert_eq!(persisted["ambiguousTurnStartPending"], true);
    assert_eq!(persisted["completedProviderTurnId"], "provider-turn-1");

    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

/// The durable state a process loss leaves when it lands after the runner
/// journaled a second `turn.start` and marked it ambiguous, but before Codex
/// answered. `created` says whether Codex had already recorded that turn.
fn cut_off_second_turn_start(label: &str, created: bool) -> PathBuf {
    let directory = temporary_directory(label);
    let config = provider_config(&directory, &["--durable-turn-ids"]);
    let mut executor = CodexCommandExecutor::new(&directory);
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config}),
        ))
        .expect("prepare Codex provider");
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open Codex session");
    executor
        .execute(&command(
            "first-turn",
            3,
            "turn.start",
            json!({"text": "Complete the first turn."}),
        ))
        .expect("start first provider turn");
    wait_for_executor_event(&mut executor, "turn.completed");
    executor.shutdown().expect("stop first provider process");
    drop(executor);
    let provider_path = directory.join("codex-provider-state.json");
    let mut provider: Value =
        serde_json::from_slice(&fs::read(&provider_path).expect("read provider state"))
            .expect("parse provider state");
    provider["ambiguousTurnStartPending"] = json!(true);
    fs::write(&provider_path, serde_json::to_vec(&provider).unwrap())
        .expect("write the cut-off provider state");
    if created {
        // Codex recorded the second turn in its thread before it died.
        use std::io::Write as _;
        let mut history = fs::OpenOptions::new()
            .append(true)
            .open(directory.join("fake-state.json.turns"))
            .expect("open fake turn history");
        writeln!(history, "provider-turn-2").expect("record the cut-off turn");
    }
    directory
}

#[test]
fn ambiguous_turn_start_that_never_created_a_turn_recovers_and_starts_once() {
    let directory = cut_off_second_turn_start("durable-ambiguous-not-created", false);
    let mut recovered = CodexCommandExecutor::new(&directory);
    let snapshot = recovered
        .execute(&command("snapshot", 5, "session.snapshot", json!({})))
        .expect("history proves the cut-off start never created a turn");
    assert_eq!(snapshot.result["status"], "session_open");
    assert!(snapshot.result["activeProviderTurnId"].is_null());
    let persisted: Value = serde_json::from_slice(
        &fs::read(directory.join("codex-provider-state.json")).expect("read recovered state"),
    )
    .expect("parse recovered state");
    assert_eq!(persisted["ambiguousTurnStartPending"], false);
    assert_eq!(call_count(&directory, "thread/turns/list"), 1);
    let started = recovered
        .execute(&command(
            "second-turn",
            6,
            "turn.start",
            json!({"text": "Start once."}),
        ))
        .expect("start the turn the cut-off start never created");
    assert_eq!(started.result["providerTurnId"], "provider-turn-2");
    wait_for_executor_event(&mut recovered, "turn.completed");
    assert_eq!(call_count(&directory, "turn/start"), 2);
    recovered
        .shutdown()
        .expect("stop recovered provider process");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn ambiguous_turn_start_that_created_an_unsettled_turn_still_fails_closed() {
    let directory = cut_off_second_turn_start("durable-ambiguous-created", true);
    let mut recovered = CodexCommandExecutor::new(&directory);
    let error = recovered
        .execute(&command("snapshot", 5, "session.snapshot", json!({})))
        .expect_err("a recorded turn Paperclip never settled may have done work");
    assert!(
        error
            .to_string()
            .contains("cannot safely recover an ambiguous Codex turn start"),
        "unexpected ambiguous recovery error: {error}"
    );
    assert_eq!(call_count(&directory, "turn/start"), 1);
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn ambiguous_replacement_completion_replaces_durable_turn_authority() {
    let directory = temporary_directory("durable-ambiguous-turn-completion");
    let config = provider_config(
        &directory,
        &[
            "--malformed-error-second-turn-start",
            "--complete-ambiguous-second-turn",
        ],
    );
    let mut executor = CodexCommandExecutor::new(&directory);
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config}),
        ))
        .expect("prepare Codex provider");
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open Codex session");
    executor
        .execute(&command(
            "first-turn",
            3,
            "turn.start",
            json!({"text": "Complete the first turn."}),
        ))
        .expect("start first provider turn");

    wait_for_executor_event(&mut executor, "turn.completed");

    executor
        .execute(&command(
            "ambiguous-turn",
            4,
            "turn.start",
            json!({"text": "Complete replacement work after the malformed response."}),
        ))
        .expect_err("accepted replacement response is transport-ambiguous");

    let mut replacement_events = Vec::new();
    let deadline = event_deadline();
    while std::time::Instant::now() < deadline {
        replacement_events.extend(
            poll_and_ack(&mut executor)
                .expect("poll accepted replacement evidence")
                .into_iter()
                .map(|event| event.event_type),
        );
        if replacement_events
            .iter()
            .any(|event| event == "session.reconciled")
        {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    assert!(replacement_events
        .iter()
        .any(|event| event == "turn.started"));
    assert!(replacement_events
        .iter()
        .any(|event| event == "turn.completed"));
    assert!(replacement_events
        .iter()
        .any(|event| event == "session.reconciled"));

    let persisted: Value = serde_json::from_slice(
        &fs::read(directory.join("codex-provider-state.json"))
            .expect("read provider state after replacement completion"),
    )
    .expect("parse provider state after replacement completion");
    assert_eq!(persisted["activeProviderTurnId"], Value::Null);
    assert_eq!(persisted["completedTurnAuthoritative"], true);
    assert_eq!(persisted["completedTurnProcessGeneration"], 1);
    assert_eq!(persisted["completedProviderTurnId"], "provider-turn-2");

    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn accepted_replacement_turn_revokes_prior_authority_before_idle_crash() {
    let directory = temporary_directory("completion-then-new-turn-failure");
    let config = provider_config(&directory, &["--fail-after-second-turn-start"]);
    let mut provider = CodexProvider::start(&config, None).expect("start Codex provider");
    provider
        .start_turn("Complete the first turn.", &config.cwd)
        .expect("start first provider turn");
    let first_completed = wait_for_notification(&mut provider, "turn/completed");
    assert_eq!(
        first_completed["turn"]["id"], "provider-turn-1",
        "observe the authoritative first completion"
    );

    provider
        .start_turn("Start genuinely new provider work.", &config.cwd)
        .expect("start second provider turn");
    let deadline = event_deadline();
    let second_exit = loop {
        if std::time::Instant::now() >= deadline {
            break None;
        }
        match provider.poll().expect("poll second turn") {
            Some(CodexProviderEvent::Exited {
                success,
                completed_turn_authoritative,
                completion_reconciles_exit,
                ..
            }) => {
                break Some((
                    success,
                    completed_turn_authoritative,
                    completion_reconciles_exit,
                ));
            }
            _ => std::thread::sleep(std::time::Duration::from_millis(1)),
        }
    };
    assert_eq!(second_exit, Some((false, false, false)));

    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn codex_rejects_a_tool_call_that_was_not_advertised() {
    let directory = temporary_directory("unauthorized-tool");
    let config = provider_config(&directory, &["--emit-tool-call"]);
    let mut provider = CodexProvider::start(&config, None).expect("start Codex without tools");
    provider
        .start_turn("Attempt an unavailable tool.", &config.cwd)
        .expect("start provider turn");

    let deadline = event_deadline();
    let mut saw_warning = false;
    let mut saw_turn_failed = false;
    while std::time::Instant::now() < deadline {
        match provider
            .poll()
            .expect("unauthorized provider tool call must not crash CodexProvider")
        {
            Some(CodexProviderEvent::ToolCall { .. }) => {
                panic!("unauthorized provider tool call must not be dispatched");
            }
            Some(CodexProviderEvent::Notification { method, params }) if method == "warning" => {
                if params["message"]
                    .as_str()
                    .is_some_and(|message| message.contains("unauthorized tool"))
                    && params["operationId"] == "get_task_context"
                {
                    saw_warning = true;
                }
            }
            Some(CodexProviderEvent::Notification { method, params })
                if method == "turn/completed"
                    && params.pointer("/turn/status") == Some(&json!("failed")) =>
            {
                saw_turn_failed = true;
                break;
            }
            _ => std::thread::sleep(std::time::Duration::from_millis(1)),
        }
    }
    assert!(
        saw_warning,
        "expected warning notification for rejected unauthorized tool"
    );
    assert!(
        saw_turn_failed,
        "expected Codex turn to settle after receiving the courtesy tool error"
    );
    let _ = provider.shutdown();
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn codex_rejects_delayed_calls_after_every_terminal_notification() {
    let directory = temporary_directory("delayed-tool-after-failure");
    let config = provider_config(&directory, &["--delayed-tool-after-failed-turn"]);
    let mut provider = CodexProvider::start_with_tools(&config, [task_context_tool()], None)
        .expect("start Codex with an authorized tool");
    provider
        .start_turn("Fail before invoking a tool.", &config.cwd)
        .expect("start provider turn");

    wait_for_notification(&mut provider, "turn/failed");
    assert_eq!(provider.active_provider_turn_id(), None);
    let warning = wait_for_notification(&mut provider, "warning");
    assert!(warning["message"]
        .as_str()
        .is_some_and(|message| message.contains("after the Codex turn terminated")));

    let _ = provider.shutdown();
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn codex_rejects_a_delayed_prior_turn_call_while_the_next_turn_is_active() {
    let directory = temporary_directory("delayed-tool-after-next-turn-start");
    let config = provider_config(&directory, &["--delayed-tool-after-next-turn-start"]);
    let mut provider = CodexProvider::start_with_tools(&config, [task_context_tool()], None)
        .expect("start Codex with an authorized tool");
    provider
        .start_turn("Complete the first turn.", &config.cwd)
        .expect("start first provider turn");
    wait_for_notification(&mut provider, "turn/completed");

    provider
        .start_turn("Keep the second turn active.", &config.cwd)
        .expect("start second provider turn");
    assert_eq!(provider.active_provider_turn_id(), Some("provider-turn-2"));
    let warning = wait_for_notification(&mut provider, "warning");
    assert!(warning["message"]
        .as_str()
        .is_some_and(|message| message.contains("after the Codex turn terminated")));
    assert_eq!(provider.active_provider_turn_id(), Some("provider-turn-2"));

    let _ = provider.shutdown();
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn codex_rejects_a_two_turn_old_call_while_fresh_work_is_active() {
    let directory = temporary_directory("delayed-tool-after-third-turn-start");
    let config = provider_config(&directory, &["--delayed-tool-after-third-turn-start"]);
    let mut provider = CodexProvider::start_with_tools(&config, [task_context_tool()], None)
        .expect("start Codex with an authorized tool");

    for message in ["Complete turn one.", "Complete turn two."] {
        provider
            .start_turn(message, &config.cwd)
            .expect("start completed provider turn");
        wait_for_notification(&mut provider, "turn/completed");
    }
    provider
        .start_turn("Keep turn three active.", &config.cwd)
        .expect("start third provider turn");
    assert_eq!(provider.active_provider_turn_id(), Some("provider-turn-3"));

    let warning = wait_for_notification(&mut provider, "warning");
    assert_eq!(warning["providerMethod"], "item/tool/call");
    assert_eq!(provider.active_provider_turn_id(), Some("provider-turn-3"));

    let _ = provider.shutdown();
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn codex_fails_closed_when_a_provider_reuses_a_settled_turn_id() {
    let directory = temporary_directory("tool-after-reused-turn-start");
    let config = provider_config(&directory, &["--tool-after-reused-turn-start"]);
    let mut provider = CodexProvider::start_with_tools(&config, [task_context_tool()], None)
        .expect("start Codex with an authorized tool");
    provider
        .start_turn("Complete the first turn.", &config.cwd)
        .expect("start first provider turn");
    wait_for_notification(&mut provider, "turn/completed");

    let error = provider
        .start_turn("Reuse the settled provider identity.", &config.cwd)
        .expect_err("reject a provider turn with a reused identity");
    assert!(error.to_string().contains("reused a settled"));
    assert_eq!(provider.active_provider_turn_id(), None);
    wait_for_reused_identity_reap(&mut provider);

    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn codex_fails_closed_when_a_provider_reuses_an_older_settled_turn_id() {
    let directory = temporary_directory("tool-after-older-reused-turn-start");
    let config = provider_config(&directory, &["--tool-after-older-reused-turn-start"]);
    let mut provider = CodexProvider::start_with_tools(&config, [task_context_tool()], None)
        .expect("start Codex with an authorized tool");
    for message in ["Complete turn one.", "Complete turn two."] {
        provider
            .start_turn(message, &config.cwd)
            .expect("start completed provider turn");
        wait_for_notification(&mut provider, "turn/completed");
    }

    let error = provider
        .start_turn("Reuse the older settled provider identity.", &config.cwd)
        .expect_err("reject a provider turn with an older reused identity");
    assert!(error.to_string().contains("reused a settled"));
    assert_eq!(provider.active_provider_turn_id(), None);
    wait_for_reused_identity_reap(&mut provider);

    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn durable_backend_rejects_an_older_provider_turn_id_after_restart() {
    let directory = temporary_directory("durable-older-reused-turn-after-restart");
    let config = provider_config(&directory, &[]);
    let runner_config = durable_config(&directory);
    let mut first = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    first
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config}),
        ))
        .expect("prepare Codex provider");
    first
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open Codex session");

    for (sequence, message) in [(3, "Complete turn one."), (4, "Complete turn two.")] {
        first
            .execute(&command(
                &format!("turn-{sequence}"),
                sequence,
                "turn.start",
                json!({"text": message}),
            ))
            .expect("start completed provider turn");
        let mut completed = false;
        for _ in 0..32 {
            completed |= poll_and_ack(&mut first)
                .expect("poll completed provider turn")
                .iter()
                .any(|event| event.event_type == "turn.completed");
            if completed {
                break;
            }
        }
        assert!(completed);
    }
    first.shutdown().expect("stop first provider process");
    drop(first);

    // The fake provider's process-local counter restarts at provider-turn-1.
    // Durable state must still remember that older identity, not only the most
    // recent provider-turn-2 completion authority.
    let mut recovered = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    let error = recovered
        .execute(&command(
            "turn-reused",
            5,
            "turn.start",
            json!({"text": "Do not accept an older provider turn identity."}),
        ))
        .expect_err("reject a provider turn identity retained before restart");
    assert!(error.to_string().contains("reused a settled"));

    let persisted: Value = serde_json::from_slice(
        &fs::read(directory.join("codex-provider-state.json"))
            .expect("read fail-closed provider state"),
    )
    .expect("parse fail-closed provider state");
    assert_eq!(persisted["lifecycle"], "closed");
    assert!(persisted["activeProviderTurnId"].is_null());

    drop(recovered);
    let resumes_before_closed_restore = call_count(&directory, "thread/resume");
    let mut closed = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    let events = closed
        .poll_events()
        .expect("closed reused-identity state remains readable without resuming Codex");
    assert!(events.iter().any(|event| {
        event.event_type == "harness.diagnostic"
            && event.payload["code"] == "provider_turn_identity_reused"
    }));
    assert_eq!(
        call_count(&directory, "thread/resume"),
        resumes_before_closed_restore,
        "recovery must not resume provider work accepted under a reused identity"
    );

    closed.shutdown().expect("close fail-closed executor");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn durable_recovery_closes_a_provider_that_reopens_a_settled_turn() {
    let directory = temporary_directory("durable-settled-turn-active-on-recovery");
    let config = provider_config(&directory, &[]);
    let runner_config = durable_config(&directory);
    let mut first = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    first
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config}),
        ))
        .expect("prepare Codex provider");
    first
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open Codex session");
    first
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Complete the durable turn."}),
        ))
        .expect("start provider turn");
    let mut completed = false;
    for _ in 0..32 {
        completed |= poll_and_ack(&mut first)
            .expect("poll completed provider turn")
            .iter()
            .any(|event| event.event_type == "turn.completed");
        if completed {
            break;
        }
    }
    assert!(completed);
    first.shutdown().expect("stop first provider process");
    drop(first);

    // Contradict the durable terminal ledger with a resumed provider snapshot
    // that reports the exact settled identity as active again.
    fs::write(
        directory.join("fake-state.json"),
        serde_json::to_vec_pretty(&json!({
            "threadId": "codex-thread-1",
            "activeTurnId": "provider-turn-1",
        }))
        .unwrap(),
    )
    .expect("write contradictory fake provider state");

    let resumes_before_recovery = call_count(&directory, "thread/resume");
    let mut recovered = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    assert!(recovered
        .execute(&command(
            "suspend-rejected",
            99,
            "runner.suspend",
            json!({})
        ))
        .is_err());
    let events = recovered
        .retained_events()
        .expect("fail-closed recovery facts remain observable without launch");
    assert!(events.iter().any(|event| {
        event.event_type == "harness.diagnostic"
            && event.payload["code"] == "provider_turn_identity_reused"
            && event.payload["providerTurnId"] == "provider-turn-1"
    }));
    assert_eq!(
        call_count(&directory, "thread/resume"),
        resumes_before_recovery + 1,
    );
    let persisted: Value = serde_json::from_slice(
        &fs::read(directory.join("codex-provider-state.json"))
            .expect("read fail-closed provider state"),
    )
    .expect("parse fail-closed provider state");
    assert_eq!(persisted["lifecycle"], "closed");
    assert!(persisted["activeProviderTurnId"].is_null());
    assert_eq!(persisted["completedTurnAuthoritative"], false);

    drop(recovered);
    let resumes_before_closed_restore = call_count(&directory, "thread/resume");
    let mut closed = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    assert!(
        closed.poll_events().is_err(),
        "the new executor retains the failed startup fence"
    );
    assert!(!closed.retained_events().unwrap().is_empty());
    assert_eq!(
        call_count(&directory, "thread/resume"),
        resumes_before_closed_restore,
        "closed recovery must not resume the contradictory provider turn again",
    );

    assert!(closed.shutdown().is_err());
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn codex_rejects_a_two_turn_old_call_while_idle() {
    let directory = temporary_directory("delayed-tool-after-second-turn-completion");
    let config = provider_config(&directory, &["--delayed-tool-after-second-turn-completion"]);
    let mut provider = CodexProvider::start_with_tools(&config, [task_context_tool()], None)
        .expect("start Codex with an authorized tool");

    for message in ["Complete turn one.", "Complete turn two."] {
        provider
            .start_turn(message, &config.cwd)
            .expect("start completed provider turn");
        wait_for_notification(&mut provider, "turn/completed");
    }
    assert_eq!(provider.active_provider_turn_id(), None);

    let warning = wait_for_notification(&mut provider, "warning");
    assert_eq!(warning["providerMethod"], "item/tool/call");
    assert_eq!(provider.active_provider_turn_id(), None);

    let _ = provider.shutdown();
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn durable_backend_delivers_a_terminal_before_rejecting_a_delayed_tool_call() {
    let directory = temporary_directory("durable-delayed-tool-after-terminal");
    let config = provider_config(&directory, &["--delayed-tool-after-failed-turn"]);
    let runner_config = durable_config(&directory);
    let mut executor = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({
                "provider": config,
                "authorizedTools": task_context_tool_set(),
                "completionContract": {
                    "revision": "sha256:delayed-tool-contract",
                    "criterionIds": ["criterion_delayed_tool"]
                },
            }),
        ))
        .unwrap();
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .unwrap();
    executor
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Fail before invoking a delayed tool."}),
        ))
        .unwrap();

    let mut observed = Vec::new();
    for _ in 0..32 {
        observed.extend(poll_and_ack(&mut executor).expect("poll durable provider events"));
        if observed
            .iter()
            .any(|event| event.event_type == "provider.notice.recorded")
        {
            break;
        }
    }
    let terminal = observed
        .iter()
        .position(|event| event.event_type == "run.terminal")
        .expect("the durable terminal is delivered");
    let rejection = observed
        .iter()
        .position(|event| event.event_type == "provider.notice.recorded")
        .expect("the delayed request is rejected non-fatally");
    assert!(terminal < rejection);

    executor.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn codex_rejects_a_runtime_response_after_its_turn_terminates() {
    let directory = temporary_directory("delayed-question-response");
    let config = provider_config(&directory, &["--question-before-failed-turn"]);
    let mut provider = CodexProvider::start(&config, None).expect("start Codex provider");
    provider
        .start_turn("Ask and then fail.", &config.cwd)
        .expect("start provider turn");

    let mut request_id = None;
    let mut terminal_seen = false;
    for _ in 0..16 {
        match provider.poll().expect("poll question and terminal") {
            Some(CodexProviderEvent::RuntimeRequest {
                request_id: observed,
                ..
            }) => request_id = Some(observed),
            Some(CodexProviderEvent::Notification { method, .. }) if method == "turn/completed" => {
                terminal_seen = true;
            }
            _ => {}
        }
        if request_id.is_some() && terminal_seen {
            break;
        }
    }
    let request_id = request_id.expect("observe the runtime request before termination");
    assert!(terminal_seen);
    let error = provider
        .resolve_runtime_request(
            &request_id,
            &json!({
                "schema": "paperclip.question_response.v1",
                "answers": {"environment": {"selectedOptionIds": ["option-1"]}}
            }),
        )
        .expect_err("terminal requests must not remain resolvable");
    assert!(error.to_string().contains("no pending Codex request"));

    let _ = provider.shutdown();
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn reused_provider_question_ids_get_unique_controller_identities() {
    let directory = temporary_directory("reused-question-id");
    let config = provider_config(&directory, &["--emit-question", "--reuse-question-id"]);
    let mut provider = CodexProvider::start(&config, None).expect("start Codex provider");
    provider
        .start_turn("Ask twice with one provider request id.", &config.cwd)
        .expect("start provider turn");

    let first_request_id = (0..16)
        .find_map(|_| match provider.poll().expect("poll first question") {
            Some(CodexProviderEvent::RuntimeRequest { request_id, .. }) => Some(request_id),
            _ => None,
        })
        .expect("observe first runtime request");
    let response = json!({
        "schema": "paperclip.question_response.v1",
        "answers": {"environment": {"selectedOptionIds": ["option-1"]}}
    });
    provider
        .resolve_runtime_request(&first_request_id, &response)
        .expect("resolve first runtime request");
    let second_request_id = (0..16)
        .find_map(|_| match provider.poll().expect("poll second question") {
            Some(CodexProviderEvent::RuntimeRequest { request_id, .. }) => Some(request_id),
            _ => None,
        })
        .expect("observe second runtime request");

    assert_ne!(first_request_id, second_request_id);
    let stale = provider
        .resolve_runtime_request(&first_request_id, &response)
        .expect_err("the first controller identity cannot resolve the second question");
    assert!(stale.to_string().contains("no pending Codex request"));
    provider
        .resolve_runtime_request(&second_request_id, &response)
        .expect("resolve second runtime request");

    let _ = provider.shutdown();
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn codex_facade_bridges_opencode_native_questions_instead_of_rejecting_the_method() {
    let directory = temporary_directory("opencode-proxy-runtime-question");
    let config = provider_config(&directory, &["--opencode-proxy-runtime-question"]);
    let mut provider = CodexProvider::start(&config, None).expect("start facade provider");
    provider
        .start_turn("Ask through the OpenCode proxy.", &config.cwd)
        .expect("start provider turn");

    let (request_id, question_set) = (0..16)
        .find_map(
            |_| match provider.poll().expect("poll proxy runtime question") {
                Some(CodexProviderEvent::RuntimeRequest {
                    request_id,
                    question_set,
                }) => Some((request_id, question_set)),
                _ => None,
            },
        )
        .expect("the provider-native paperclip/runtimeRequest reaches runnerd");
    assert_eq!(question_set["schema"], "paperclip.question_set.v1");
    assert_eq!(question_set["questions"][0]["id"], "environment");

    provider
        .resolve_runtime_request(
            &request_id,
            &json!({
                "schema": "paperclip.question_response.v1",
                "answers": {
                    "environment": {"selectedOptionIds": ["staging"]}
                }
            }),
        )
        .expect("return a canonical resolution to the OpenCode proxy");
    wait_for_notification(&mut provider, "turn/completed");
    assert_eq!(
        call_count(&directory, "opencode-runtime-response:submitted"),
        1
    );

    let _ = provider.shutdown();
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn codex_resume_advertises_the_same_authorized_tools() {
    let directory = temporary_directory("dynamic-tool-resume");
    let config = provider_config(&directory, &["--require-dynamic-tool"]);
    let mut provider =
        CodexProvider::start_with_tools(&config, [task_context_tool()], Some("codex-thread-1"))
            .expect("resume Codex with the run-scoped tool set");
    assert_eq!(provider.thread_id(), "codex-thread-1");
    provider.shutdown().expect("stop provider");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn interrupted_tool_accepts_one_authoritative_result_across_restart_and_lost_ack() {
    for restart in [false, true] {
        let directory = temporary_directory(if restart {
            "interrupt-tool-restart"
        } else {
            "interrupt-tool-live"
        });
        let config = provider_config(&directory, &["--require-dynamic-tool", "--emit-tool-call"]);
        let runner_config = durable_config(&directory);
        let mut executor = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
        executor
            .execute(&command(
                "prepare",
                1,
                "run.prepare",
                json!({"provider":config,"authorizedTools":task_context_tool_set()}),
            ))
            .unwrap();
        executor
            .execute(&command("open", 2, "session.open", json!({})))
            .unwrap();
        executor
            .execute(&command(
                "turn",
                3,
                "turn.start",
                json!({"text":"Hold the actual operation until after interruption."}),
            ))
            .unwrap();
        wait_for_executor_event(&mut executor, "semantic_tool.input");
        executor
            .execute(&command(
                "interrupt",
                4,
                "turn.interrupt",
                json!({"reason":"test_result_delivery_barrier"}),
            ))
            .unwrap();
        let saved: Value =
            serde_json::from_slice(&fs::read(directory.join("codex-provider-state.json")).unwrap())
                .unwrap();
        assert_eq!(saved["toolBridge"]["pending"].as_object().unwrap().len(), 1);
        assert!(saved["pendingEvents"]
            .as_array()
            .unwrap()
            .iter()
            .any(|event| event["payload"]["reason"] == "test_result_delivery_barrier"));
        if restart {
            drop(executor);
            executor = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
        }
        let result = json!({"callId":"semantic-call-1", "operationId":"get_task_context", "result":{"ok":true,"savedHash":"exact-write"}, "isError":false});
        let delivered = executor
            .execute(&command(
                "result",
                5,
                "semantic_tool.result",
                result.clone(),
            ))
            .unwrap();
        assert_eq!(delivered.result["status"], "settled_after_turn");
        // Lose the command ACK, restart, then deliver precisely the same result.
        drop(executor);
        executor = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
        let replay = executor
            .execute(&command(
                "retry-result",
                6,
                "semantic_tool.result",
                result.clone(),
            ))
            .unwrap();
        assert_eq!(replay.result["status"], "duplicate");
        assert!(replay
            .events
            .iter()
            .any(|(kind, _, value)| kind == "harness.diagnostic"
                && value["code"] == "semantic_tool_result_duplicate"
                && value["callId"] == "semantic-call-1"));
        let mut conflict = result;
        conflict["result"]["savedHash"] = json!("different-write");
        let error = executor
            .execute(&command("conflict", 7, "semantic_tool.result", conflict))
            .unwrap_err();
        assert!(error.to_string().contains("semantic-call-1"));
        assert!(error.to_string().contains("get_task_context"));
        assert!(error.to_string().contains("conflicting duplicate"));
        assert!(error.to_string().contains("existingDigest=sha256:"));
        assert!(error.to_string().contains("incomingDigest=sha256:"));
        assert!(!error.to_string().contains("different-write"));
        assert_eq!(call_count(&directory, "turn/start"), 1);
        executor.shutdown().unwrap();
        fs::remove_dir_all(directory).unwrap();
    }
}

#[test]
fn codex_tool_burst_admits_waiting_calls_as_results_settle() {
    let directory = temporary_directory("codex-tool-burst");
    let finish_input = directory.join("finish-input.json");
    fs::write(
        &finish_input,
        br#"{"reportedWorkDisposition":"done","summary":"Work completed."}"#,
    )
    .unwrap();
    let config = provider_config(
        &directory,
        &[
            "--tool-burst-count",
            "18",
            "--terminal-result-file",
            finish_input.to_str().unwrap(),
        ],
    );
    let mut authorized = task_context_tool_set();
    authorized.operations.push(AuthorizedTool {
        operation_id: "paperclip_finish".to_owned(),
        version: 1,
        description: "Report completed work.".to_owned(),
        input_schema: json!({"type": "object"}),
        response_schema: json!({"type": "object"}),
    });
    authorized.catalog_digest = authorized_tool_catalog_digest(&authorized.operations).unwrap();
    let mut executor =
        CodexCommandExecutor::with_runner_config(&directory, &durable_config(&directory));
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config, "authorizedTools": authorized}),
        ))
        .unwrap();
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .unwrap();
    executor
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text":"Read task context."}),
        ))
        .unwrap();

    // Ten worst-case results fit in the reserve. Do not settle any call
    // until the last request has crossed the app-server boundary.
    let mut inputs = Vec::new();
    let mut rejected = Vec::new();
    let deadline = event_deadline();
    while std::time::Instant::now() < deadline {
        for event in poll_and_ack(&mut executor).unwrap() {
            if event.event_type == "semantic_tool.input" {
                inputs.push(event.payload["semantic_tool"]["callId"].clone());
            } else if event.payload["code"] == "semantic_tool_denied" {
                rejected.push((
                    event.payload["callId"].clone(),
                    event.payload["operationId"].clone(),
                ));
            }
        }
        if rejected
            .iter()
            .any(|(call_id, _)| call_id == "tool-burst-18")
        {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    assert_eq!(
        inputs,
        (0..10)
            .map(|i| json!(format!("tool-burst-{i}")))
            .collect::<Vec<_>>()
    );
    assert_eq!(
        rejected,
        vec![(json!("tool-burst-18"), json!("paperclip_finish"))]
    );
    let saved: Value =
        serde_json::from_slice(&fs::read(directory.join("codex-provider-state.json")).unwrap())
            .unwrap();
    assert_eq!(
        saved["activeTerminalToolRejected"], true,
        "an explicit finish rejection must still prevent a success fallback"
    );
    assert_eq!(
        saved["activeTerminalToolRejectionRetryable"], true,
        "a retryable reservation rejection must not suppress turn recovery"
    );

    let result_command = |sequence, settled| {
        command(
            &format!("result-{settled}"),
            sequence,
            "semantic_tool.result",
            json!({
                "callId": format!("tool-burst-{settled}"),
                "operationId": "get_task_context",
                "result": {"ok": true, "task": {"id": "task-1"}},
                "isError": false,
            }),
        )
    };
    for (sequence, settled, waiting) in [(4, 0, 10), (5, 1, 11), (6, 10, 12)] {
        let result = executor
            .execute(&result_command(sequence, settled))
            .unwrap();
        assert_eq!(result.result["status"], "delivered");
        let next = wait_for_executor_event(&mut executor, "semantic_tool.input");
        assert_eq!(
            next.payload["semantic_tool"]["callId"],
            format!("tool-burst-{waiting}")
        );
    }
    // Interrupt with a wake armed but before it can dispatch another request.
    executor.execute(&result_command(7, 2)).unwrap();
    let stopped = executor
        .execute(&command("interrupt", 8, "turn.interrupt", json!({})))
        .unwrap();
    assert_eq!(stopped.result["status"], "interrupt_requested");

    let delivered = "tool-burst-10:success=true:retryable=false";
    let overflow = "tool-burst-18:success=false:retryable=true";
    let cancelled = "tool-burst-13:success=false:retryable=false";
    let deadline = event_deadline();
    while std::time::Instant::now() < deadline
        && [delivered, overflow, cancelled]
            .iter()
            .any(|receipt| call_count(&directory, receipt) == 0)
    {
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    for receipt in [delivered, overflow, cancelled] {
        assert_eq!(call_count(&directory, receipt), 1, "{receipt}");
    }
    wait_for_executor_event(&mut executor, "turn.interrupted");
    // The admitted calls still require their authoritative receipts. The
    // deferred calls were never admitted and have nothing to settle.
    for (sequence, settled) in (9..18).zip((3..10).chain([11, 12])) {
        let result = executor
            .execute(&result_command(sequence, settled))
            .unwrap();
        assert_eq!(result.result["status"], "settled_after_turn");
    }
    executor
        .execute(&command(
            "next-turn",
            18,
            "turn.start",
            json!({"text": "Start a new turn."}),
        ))
        .unwrap();
    let deadline = event_deadline();
    loop {
        let events = poll_and_ack(&mut executor).unwrap();
        assert!(events
            .iter()
            .all(|event| event.event_type != "semantic_tool.input"));
        if events
            .iter()
            .any(|event| event.event_type == "turn.completed")
        {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "next turn did not complete"
        );
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    executor.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn durable_backend_routes_a_semantic_tool_result_back_to_codex() {
    let directory = temporary_directory("durable-dynamic-tool");
    let config = provider_config(&directory, &["--require-dynamic-tool", "--emit-tool-call"]);
    let runner_config = durable_config(&directory);
    let mut executor = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({
                "provider": config,
                "authorizedTools": task_context_tool_set(),
            }),
        ))
        .expect("prepare the durable Codex tool set");
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open the Codex session");
    executor
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Inspect the durable fake task."}),
        ))
        .expect("start the Codex turn");

    let semantic_input = wait_for_executor_event(&mut executor, "semantic_tool.input");
    assert_eq!(
        semantic_input.payload["semantic_tool"]["correlation"]["runId"],
        "run-1"
    );
    assert_eq!(
        semantic_input.payload["semantic_tool"]["operationId"],
        "get_task_context"
    );

    let delivered = executor
        .execute(&command(
            "tool-result",
            4,
            "semantic_tool.result",
            json!({
                "callId": "semantic-call-1",
                "operationId": "get_task_context",
                "result": {"ok": true, "task": {"id": "task-1"}},
                "isError": false,
            }),
        ))
        .expect("deliver the durable semantic result");
    assert_eq!(delivered.result["status"], "delivered");

    let mut result_seen = false;
    let mut terminal_seen = false;
    let completion_deadline = event_deadline();
    while std::time::Instant::now() < completion_deadline {
        let events = poll_and_ack(&mut executor).expect("poll result and completion");
        result_seen |= events
            .iter()
            .any(|event| event.event_type == "semantic_tool.result");
        terminal_seen |= events
            .iter()
            .any(|event| event.event_type == "turn.completed");
        if result_seen && terminal_seen {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    assert!(result_seen);
    assert!(terminal_seen);
    executor.shutdown().expect("stop provider");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn durable_backend_replays_completed_results_without_mutating_the_event_queue() {
    let directory = temporary_directory("durable-completed-tool-replay");
    let config = provider_config(
        &directory,
        &[
            "--require-dynamic-tool",
            "--emit-tool-call",
            "--hold-turn",
            "--replay-completed-tool-call-count",
            "4",
        ],
    );
    let runner_config = durable_config(&directory);
    let mut executor = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({
                "provider": config,
                "authorizedTools": task_context_tool_set(),
            }),
        ))
        .expect("prepare the durable Codex tool set");
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open the Codex session");
    executor
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Replay the completed fake tool call."}),
        ))
        .expect("start the Codex turn");

    let mut input_seen = false;
    for _ in 0..32 {
        input_seen |= poll_and_ack(&mut executor)
            .expect("poll semantic input")
            .iter()
            .any(|event| event.event_type == "semantic_tool.input");
        if input_seen {
            break;
        }
    }
    assert!(input_seen, "durable semantic input is emitted");

    executor
        .execute(&command(
            "tool-result",
            4,
            "semantic_tool.result",
            json!({
                "callId": "semantic-call-1",
                "operationId": "get_task_context",
                "result": {"ok": true, "task": {"id": "task-1"}},
                "isError": false,
            }),
        ))
        .expect("deliver the original durable semantic result");
    let result_events = poll_and_ack(&mut executor).expect("acknowledge semantic result");
    assert_eq!(
        result_events
            .iter()
            .filter(|event| event.event_type == "semantic_tool.result")
            .count(),
        1
    );

    let state_path = directory.join("codex-provider-state.json");
    let state_before_replays = fs::read(&state_path).expect("read state before exact replays");
    let expected_response = r#"{"ok":true,"task":{"id":"task-1"}}"#;
    let deadline = event_deadline();
    while recorded_tool_responses(&directory).len() < 5 && std::time::Instant::now() < deadline {
        let events = poll_and_ack(&mut executor).expect("service completed tool replay");
        assert!(
            events.iter().all(|event| {
                event.event_type != "semantic_tool.input"
                    && event.event_type != "semantic_tool.reconciled"
                    && event.event_type != "semantic_tool.result"
            }),
            "an exact completed replay must not add semantic reconciliation events"
        );
        std::thread::sleep(std::time::Duration::from_millis(1));
    }

    let responses = recorded_tool_responses(&directory);
    assert_eq!(
        responses.len(),
        5,
        "the original result and four replays return"
    );
    assert!(responses
        .iter()
        .all(|response| response == expected_response));
    assert_eq!(
        fs::read(&state_path).expect("read state after exact replays"),
        state_before_replays,
        "exact completed replays must not consume durable event capacity"
    );

    executor.shutdown().expect("stop provider");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn durable_backend_replays_pending_tool_calls_without_mutating_the_event_queue() {
    let directory = temporary_directory("durable-tool-recovery");
    let config = provider_config(
        &directory,
        &[
            "--require-dynamic-tool",
            "--emit-tool-call",
            "--emit-tool-call-on-resume",
        ],
    );
    let runner_config = durable_config(&directory);
    let mut first = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    first
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({
                "provider": config,
                "authorizedTools": task_context_tool_set(),
            }),
        ))
        .expect("prepare the recoverable tool bridge");
    first
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open the first provider");
    first
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Hold the tool call across recovery."}),
        ))
        .expect("start the first turn");
    let mut input_seen = false;
    for _ in 0..32 {
        input_seen |= poll_and_ack(&mut first)
            .expect("poll first tool input")
            .iter()
            .any(|event| event.event_type == "semantic_tool.input");
        if input_seen {
            break;
        }
    }
    assert!(input_seen);
    drop(first);

    let state_path = directory.join("codex-provider-state.json");
    let mut recovered = None;
    for replay in 0..4 {
        let before: Value = serde_json::from_slice(
            &fs::read(&state_path).expect("read state before provider recovery"),
        )
        .expect("parse state before provider recovery");
        let resume_count = call_count(&directory, "thread/resume");
        let mut next = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
        let mut session_resumed_events = 0;
        for _ in 0..32 {
            let events = poll_and_ack(&mut next).expect("poll exact pending replay");
            session_resumed_events += events
                .iter()
                .filter(|event| event.event_type == "session.resumed")
                .count();
            assert!(events.iter().all(|event| {
                event.event_type != "semantic_tool.input"
                    && event.event_type != "semantic_tool.reconciled"
                    && event.event_type != "semantic_tool.result"
            }));
            if call_count(&directory, "thread/resume") > resume_count {
                break;
            }
        }
        assert!(
            call_count(&directory, "thread/resume") > resume_count,
            "recovery {replay} resumes the active provider turn"
        );
        for _ in 0..4 {
            let events = poll_and_ack(&mut next).expect("poll exact pending replay");
            session_resumed_events += events
                .iter()
                .filter(|event| event.event_type == "session.resumed")
                .count();
            assert!(events.iter().all(|event| {
                event.event_type != "semantic_tool.input"
                    && event.event_type != "semantic_tool.reconciled"
                    && event.event_type != "semantic_tool.result"
            }));
        }
        let after: Value = serde_json::from_slice(
            &fs::read(&state_path).expect("read state after pending replay"),
        )
        .expect("parse state after pending replay");
        assert_eq!(
            after["pendingEvents"], before["pendingEvents"],
            "exact pending replay {replay} must not append pending events"
        );
        assert_eq!(
            after["queuedEvents"], before["queuedEvents"],
            "exact pending replay {replay} must not append queued events"
        );
        assert_eq!(
            session_resumed_events, 1,
            "recovery {replay} publishes exactly one provider lifecycle event"
        );
        assert_eq!(
            after["nextProviderEventSeq"].as_u64(),
            before["nextProviderEventSeq"].as_u64().map(|sequence| sequence + 3),
            "exact restore adds one session.resumed and two durable startup facts, never duplicate tool inputs, during replay {replay}"
        );
        recovered = Some(next);
        if replay < 3 {
            drop(recovered.take());
        }
    }
    let mut recovered = recovered.expect("retain the final recovered provider");
    recovered
        .execute(&command(
            "tool-result",
            4,
            "semantic_tool.result",
            json!({
                "callId": "semantic-call-1",
                "operationId": "get_task_context",
                "result": {"ok": true, "task": {"id": "task-1"}},
                "isError": false,
            }),
        ))
        .expect("complete the replayed tool call");
    let events = poll_and_ack(&mut recovered).expect("poll the completed pending call");
    assert_eq!(
        events
            .iter()
            .filter(|event| event.event_type == "semantic_tool.result")
            .count(),
        1
    );
    recovered.shutdown().expect("stop recovered provider");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn restart_lost_turn_preserves_rejected_completion_without_changing_ordinary_recovery() {
    for (rejected, retryable) in [(false, false), (true, false), (true, true)] {
        let directory = temporary_directory("restart-lost-turn");
        let config = provider_config(
            &directory,
            &["--durable-turn-ids", "--linger-after-turn-start"],
        );
        let operation = AuthorizedTool {
            operation_id: "paperclip_finish".to_owned(),
            version: 1,
            description: "Report completed work.".to_owned(),
            input_schema: json!({"type": "object"}),
            response_schema: json!({"type": "object"}),
        };
        let authorized = AuthorizedToolSet {
            schema: TOOL_SET_SCHEMA.to_owned(),
            schema_version: 1,
            catalog_digest: authorized_tool_catalog_digest(std::slice::from_ref(&operation))
                .unwrap(),
            operations: vec![operation],
        };
        let mut first = CodexCommandExecutor::new(&directory);
        first.execute(&command("prepare", 1, "run.prepare", json!({"provider": config,
            "authorizedTools": authorized, "completionContract": {"revision": "restore-contract", "criterionIds": ["output"]}}))).unwrap();
        first
            .execute(&command("open", 2, "session.open", json!({})))
            .unwrap();
        first
            .execute(&command(
                "start",
                3,
                "turn.start",
                json!({"text": "Watch the existing check run."}),
            ))
            .unwrap();
        drop(first);
        if rejected {
            let state_path = directory.join("codex-provider-state.json");
            let mut saved: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
            saved["activeTerminalToolRejected"] = json!(true);
            if retryable {
                saved["activeTerminalToolRejectionRetryable"] = json!(true);
            }
            fs::write(state_path, serde_json::to_vec(&saved).unwrap()).unwrap();
        }
        fs::write(
            directory.join("fake-state.json"),
            serde_json::to_vec(&json!({
                "threadId": "codex-thread-1", "activeTurnId": null, "nextTurn": 1,
            }))
            .unwrap(),
        )
        .unwrap();
        let mut restored = CodexCommandExecutor::new(&directory);
        restored
            .execute(&command("snapshot", 4, "session.snapshot", json!({})))
            .unwrap();
        let events = poll_and_ack(&mut restored).unwrap();
        let turn = events
            .iter()
            .position(|event| event.event_type == "turn.failed")
            .unwrap();
        assert_eq!(
            events[turn].payload["error"]["code"],
            "provider_turn_lost_on_restore"
        );
        assert!(!events
            .iter()
            .any(|event| event.event_type == "run.result.proposed"));
        if rejected && !retryable {
            let failure = events
                .iter()
                .position(|event| event.event_type == "session.failed")
                .unwrap();
            assert!(failure < turn);
            assert_eq!(
                events[failure].payload["code"],
                "semantic_completion_rejected"
            );
            assert_eq!(events[failure].payload["recoverable"], false);
            assert_eq!(
                events
                    .iter()
                    .find(|event| event.event_type == "run.terminal")
                    .unwrap()
                    .payload["runTerminalState"],
                "failed"
            );
        } else {
            assert_eq!(events[turn].payload["error"]["recoverable"], true);
            assert!(!events
                .iter()
                .any(|event| event.event_type == "session.failed"
                    || event.event_type == "run.terminal"));
        }
        assert_eq!(call_count(&directory, "turn/start"), 1);
        restored.shutdown().unwrap();
        fs::remove_dir_all(directory).unwrap();
    }
}

/// Starts a turn, loses the runner and its Codex process while the turn is in
/// flight, and restores the conversation in a new Codex process that still
/// reports that turn as active.
fn restore_with_carried_active_turn(
    label: &str,
    switches: &[&str],
) -> (PathBuf, CodexCommandExecutor, Vec<PolledEvent>) {
    restore_with_carried_active_turn_after(label, switches, false)
}

/// Like [`restore_with_carried_active_turn`]; with `interrupt_before_loss`
/// the runner requests the interrupt (accepted without a terminal) before the
/// runner and its Codex process are lost.
fn restore_with_carried_active_turn_after(
    label: &str,
    switches: &[&str],
    interrupt_before_loss: bool,
) -> (PathBuf, CodexCommandExecutor, Vec<PolledEvent>) {
    let directory = temporary_directory(label);
    let mut args = vec!["--durable-turn-ids", "--linger-after-turn-start"];
    args.extend_from_slice(switches);
    let config = provider_config(&directory, &args);
    let mut first = CodexCommandExecutor::new(&directory);
    first
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config,
                "completionContract": {"revision": "restore-contract", "criterionIds": ["output"]}}),
        ))
        .unwrap();
    first
        .execute(&command("open", 2, "session.open", json!({})))
        .unwrap();
    first
        .execute(&command(
            "start",
            3,
            "turn.start",
            json!({"text": "Review the latest pushed commit."}),
        ))
        .unwrap();
    if interrupt_before_loss {
        first
            .execute(&command("interrupt", 4, "turn.interrupt", json!({})))
            .unwrap();
    }
    drop(first);
    let mut restored = CodexCommandExecutor::new(&directory);
    restored
        .execute(&command("snapshot", 4, "session.snapshot", json!({})))
        .unwrap();
    let mut events = Vec::new();
    for _ in 0..50 {
        events.extend(poll_and_ack(&mut restored).unwrap());
        if events.iter().any(|event| {
            matches!(
                event.event_type.as_str(),
                "turn.failed" | "turn.interrupted" | "turn.completed"
            )
        }) {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    (directory, restored, events)
}

#[test]
fn restored_codex_interrupting_the_carried_turn_is_a_continuable_restart_loss() {
    // PAPERCLIP-BACKEND-90: after a runner restart the resumed Codex thread
    // still listed the in-flight turn as active, then the new app-server
    // reported it interrupted. The runner never asked for that interrupt, so
    // the turn was lost to the restart. It must reach the controller as the
    // same continuable restart loss as a turn missing from the resumed
    // history, not as a cancelled run that needs human review.
    let (directory, mut restored, events) = restore_with_carried_active_turn(
        "restored-turn-interrupted",
        &["--interrupt-restored-turn-after-history"],
    );
    assert!(events
        .iter()
        .any(|event| event.event_type == "session.resumed"));
    let lost = events
        .iter()
        .find(|event| event.event_type == "turn.failed")
        .unwrap_or_else(|| {
            panic!(
                "the carried turn settles as a restart loss, got {:?}",
                events
                    .iter()
                    .map(|event| (event.event_type.as_str(), &event.payload))
                    .filter(|(event_type, _)| event_type.starts_with("turn.")
                        || event_type.starts_with("run."))
                    .collect::<Vec<_>>()
            )
        });
    assert_eq!(
        lost.payload["error"]["code"],
        "provider_turn_lost_on_restore"
    );
    assert_eq!(lost.payload["error"]["recoverable"], true);
    assert_eq!(lost.payload["providerTurnId"], "provider-turn-1");
    assert_eq!(lost.payload["providerReportedStatus"], "interrupted");
    assert!(!events.iter().any(|event| matches!(
        event.event_type.as_str(),
        "turn.interrupted" | "run.result.proposed" | "run.terminal" | "session.failed"
    )));
    // The controller may continue the same conversation once.
    let accepted = restored
        .execute(&command(
            "continue",
            5,
            "turn.start",
            json!({"text": "Continue after the restart."}),
        ))
        .unwrap();
    assert_eq!(accepted.result["status"], "accepted");
    assert_eq!(call_count(&directory, "turn/interrupt"), 0);
    restored.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn runner_requested_interrupt_of_a_restored_turn_still_cancels_the_run() {
    let (directory, mut restored, events) =
        restore_with_carried_active_turn("restored-turn-runner-interrupt", &[]);
    assert!(!events.iter().any(|event| matches!(
        event.event_type.as_str(),
        "turn.failed" | "turn.interrupted" | "turn.completed"
    )));
    restored
        .execute(&command("interrupt", 5, "turn.interrupt", json!({})))
        .unwrap();
    let mut events = Vec::new();
    for _ in 0..50 {
        events.extend(poll_and_ack(&mut restored).unwrap());
        if events
            .iter()
            .any(|event| event.event_type == "run.terminal")
        {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    assert!(events
        .iter()
        .any(|event| event.event_type == "turn.interrupted"));
    assert!(!events.iter().any(|event| event.event_type == "turn.failed"
        && event.payload["error"]["code"] == "provider_turn_lost_on_restore"));
    assert_eq!(
        events
            .iter()
            .find(|event| event.event_type == "run.terminal")
            .unwrap()
            .payload["runTerminalState"],
        "cancelled"
    );
    assert_eq!(call_count(&directory, "turn/interrupt"), 1);
    restored.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn runner_requested_interrupt_before_restore_still_cancels_the_restored_turn() {
    // The runner saved a turn.interrupt, then crashed before the provider
    // reported the terminal. The resumed history still lists the turn active
    // and the restored process reports it interrupted: that is the requested
    // stop, not a turn lost to the restart, so the run must not continue.
    let (directory, _restored, events) = restore_with_carried_active_turn_after(
        "restored-turn-interrupt-before-loss",
        &[
            "--accept-interrupt-without-terminal",
            "--interrupt-restored-turn-after-history",
        ],
        true,
    );
    assert!(events
        .iter()
        .any(|event| event.event_type == "session.resumed"));
    assert!(
        events
            .iter()
            .any(|event| event.event_type == "turn.interrupted"),
        "the requested stop settles as an interruption, got {:?}",
        events
            .iter()
            .map(|event| (event.event_type.as_str(), &event.payload))
            .filter(
                |(event_type, _)| event_type.starts_with("turn.") || event_type.starts_with("run.")
            )
            .collect::<Vec<_>>()
    );
    assert!(!events.iter().any(|event| event.event_type == "turn.failed"
        && event.payload["error"]["code"] == "provider_turn_lost_on_restore"));
    drop(_restored);
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn restart_continuation_ignores_late_usage_for_the_turn_lost_on_restore() {
    // RC-20c: a resumed Codex thread reported the cumulative usage of the turn
    // lost to the restart after it accepted the continuation turn. The runner
    // must treat that usage as history of a settled turn, not as a foreign
    // event that fails the continuation with turn_binding_mismatch.
    restart_continuation_ignores_late_events_for_the_lost_turn(
        "restart-continuation-stale-usage",
        "--stale-usage-after-turn-start",
        0,
    );
}

#[test]
fn restart_continuation_ignores_late_items_and_terminal_for_the_turn_lost_on_restore() {
    // Section G: items and a terminal of the turn an earlier generation lost
    // are history too. They must not fail the continuation.
    restart_continuation_ignores_late_events_for_the_lost_turn(
        "restart-continuation-stale-items",
        "--stale-items-after-turn-start",
        4,
    );
}

fn restart_continuation_ignores_late_events_for_the_lost_turn(
    label: &str,
    stale_flag: &str,
    expected_history_notices: usize,
) {
    let directory = temporary_directory(label);
    let config = provider_config(
        &directory,
        &[
            "--durable-turn-ids",
            "--linger-after-turn-start",
            stale_flag,
        ],
    );
    let mut first = CodexCommandExecutor::new(&directory);
    first
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config}),
        ))
        .unwrap();
    first
        .execute(&command("open", 2, "session.open", json!({})))
        .unwrap();
    first
        .execute(&command(
            "start",
            3,
            "turn.start",
            json!({"text": "Run the long benchmark."}),
        ))
        .unwrap();
    drop(first);
    fs::write(
        directory.join("fake-state.json"),
        serde_json::to_vec(&json!({
            "threadId": "codex-thread-1", "activeTurnId": null, "nextTurn": 1,
        }))
        .unwrap(),
    )
    .unwrap();
    let mut restored = CodexCommandExecutor::new(&directory);
    restored
        .execute(&command("snapshot", 4, "session.snapshot", json!({})))
        .unwrap();
    let lost = poll_and_ack(&mut restored).unwrap();
    assert!(lost.iter().any(|event| event.event_type == "turn.failed"
        && event.payload["error"]["code"] == "provider_turn_lost_on_restore"));
    let accepted = restored
        .execute(&command(
            "continue",
            5,
            "turn.start",
            json!({"text": "Continue after the restart."}),
        ))
        .unwrap();
    assert_eq!(accepted.result["providerTurnId"], "provider-turn-2");
    let mut events = Vec::new();
    for _ in 0..50 {
        events.extend(poll_and_ack(&mut restored).unwrap());
        if events
            .iter()
            .any(|event| event.event_type == "turn.started")
        {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    assert!(
        !events
            .iter()
            .any(|event| event.payload["code"] == "turn_binding_mismatch"
                || event.payload["error"]["code"] == "turn_binding_mismatch"),
        "late usage for the lost turn must not fail the continuation: {:?}",
        events
            .iter()
            .map(|event| (&event.event_type, &event.payload))
            .collect::<Vec<_>>()
    );
    assert!(!events
        .iter()
        .any(|event| event.event_type == "run.terminal" || event.event_type == "turn.failed"));
    assert!(events.iter().any(|event| event.event_type == "turn.started"
        && event.payload["providerTurnId"] == "provider-turn-2"));
    // Positive control: the lost turn's late events reached the runner and
    // were recorded as history notices.
    let history_notices = events
        .iter()
        .filter(|event| {
            event.event_type == "provider.notice.recorded"
                && event.payload["summary"] == "ignored a notification for a settled Codex turn"
        })
        .count();
    assert!(
        history_notices >= expected_history_notices,
        "expected {expected_history_notices} history notices, got {history_notices}"
    );
    assert_eq!(call_count(&directory, "turn/start"), 2);
    restored.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn durable_backend_settles_pending_tools_when_recovery_finds_the_turn_ended() {
    let directory = temporary_directory("durable-tool-ended-offline");
    let config = provider_config(&directory, &["--require-dynamic-tool", "--emit-tool-call"]);
    let runner_config = durable_config(&directory);
    let mut first = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    first
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({
                "provider": config,
                "authorizedTools": task_context_tool_set(),
                "completionContract": {
                    "revision": "sha256:offline-recovery-contract",
                    "criterionIds": ["criterion_offline_recovery"]
                },
            }),
        ))
        .expect("prepare the recoverable tool bridge");
    first
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open the first provider");
    first
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "End while the runner is offline."}),
        ))
        .expect("start the first turn");
    let mut input_seen = false;
    for _ in 0..32 {
        input_seen |= poll_and_ack(&mut first)
            .expect("poll first tool input")
            .iter()
            .any(|event| event.event_type == "semantic_tool.input");
        if input_seen {
            break;
        }
    }
    assert!(input_seen);
    drop(first);

    fs::write(
        directory.join("fake-state.json"),
        serde_json::to_vec_pretty(&json!({
            "threadId": "codex-thread-1",
            "activeTurnId": null,
        }))
        .unwrap(),
    )
    .expect("record that the provider turn ended while offline");

    let mut recovered = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    recovered
        .execute(&command("snapshot", 4, "session.snapshot", json!({})))
        .expect("restore the provider session");
    let mut observed = Vec::new();
    for _ in 0..32 {
        observed.extend(
            poll_and_ack(&mut recovered)
                .expect("poll recovered settlement")
                .into_iter()
                .map(|event| event.event_type),
        );
        if observed.iter().any(|event| event == "run.terminal") {
            break;
        }
    }
    assert!(
        !observed.iter().any(|event| event == "semantic_tool.result"),
        "recovery must not invent an effect outcome"
    );
    assert!(observed.iter().any(|event| event == "session.reconciled"));
    let late = recovered.execute(&command("late-result", 5, "semantic_tool.result", json!({
        "callId":"semantic-call-1", "operationId":"get_task_context", "result":{"ok":true}, "isError":false,
    }))).unwrap();
    assert_eq!(late.result["status"], "settled_after_turn");

    recovered.shutdown().expect("stop recovered provider");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

fn drain_completed_turn(executor: &mut CodexCommandExecutor, label: &str) {
    let mut turn_completed = false;
    let deadline = event_deadline();
    while std::time::Instant::now() < deadline {
        let events = poll_and_ack(executor).expect(label);
        turn_completed |= events
            .iter()
            .any(|event| event.event_type == "turn.completed");
        if turn_completed && events.is_empty() {
            return;
        }
        if events.is_empty() {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
    }
    panic!("{label}: the turn did not complete before the deadline");
}

#[test]
fn attach_with_a_pending_tool_call_is_classified_as_a_pending_side_effect() {
    // A provider tool call without a recorded result is an external action in
    // flight. The refusal carries a closed class so the controller never opens
    // a replacement session over it.
    let directory = temporary_directory("pending-side-effect-attach");
    let config = provider_config(&directory, &["--durable-turn-ids", "--emit-tool-call"]);
    let runner_config = durable_config(&directory);
    let mut executor = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config, "authorizedTools": task_context_tool_set()}),
        ))
        .expect("prepare the durable tool catalog");
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open the provider session");
    executor
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Call the tool."}),
        ))
        .expect("start the provider turn");
    let deadline = event_deadline();
    let mut input_seen = false;
    while !input_seen && std::time::Instant::now() < deadline {
        input_seen = poll_and_ack(&mut executor)
            .expect("poll the semantic input")
            .iter()
            .any(|event| event.event_type == "semantic_tool.input");
    }
    assert!(input_seen, "the provider requests its tool");

    let error = executor
        .execute(&command(
            "attach",
            4,
            "run.attach",
            json!({"authorizedTools": task_context_tool_set()}),
        ))
        .expect_err("attachment must wait for the pending tool call");
    assert!(
        error.to_string().contains("durable_pending_tool_calls"),
        "unexpected attach error: {error}"
    );
    assert_eq!(error.classification(), Some("provider_side_effect_pending"));

    executor.shutdown().expect("stop the provider");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn saved_codex_thread_attaches_after_a_release_changes_its_feature_toggles() {
    // A thread saved by an earlier release keeps that release's feature
    // toggles. The next run's controller sends the current policy, which no
    // longer disables image generation. Attachment must adopt the current
    // toggles and restart the provider on the same thread.
    let directory = temporary_directory("feature-policy-attach");
    let mut config = provider_config(
        &directory,
        &["--durable-turn-ids", "--record-process-start"],
    );
    let current_args = config.args.clone();
    config
        .args
        .extend(["--disable".to_owned(), "image_generation".to_owned()]);
    let runner_config = durable_config(&directory);
    let mut executor = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config, "authorizedTools": task_context_tool_set()}),
        ))
        .expect("prepare the thread with the earlier release's toggles");
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open the thread");
    executor
        .execute(&command(
            "first-turn",
            3,
            "turn.start",
            json!({"text": "Work under the earlier release."}),
        ))
        .expect("start the first turn");
    drain_completed_turn(&mut executor, "drain the first turn");

    let mut protected = current_args.clone();
    protected.push("--dangerously-bypass-approvals-and-sandbox".to_owned());
    let error = executor
        .execute(&command(
            "protected-attach",
            4,
            "run.attach",
            json!({
                "authorizedTools": task_context_tool_set(),
                "runtimeLaunchArgs": protected,
            }),
        ))
        .expect_err("a sandbox change stays protected");
    assert!(
        error.to_string().contains("protected launch arguments"),
        "unexpected attach error: {error}"
    );
    // The refusal is a closed class, so the controller stops before opening a
    // replacement session and keeps this saved state for an operator.
    assert_eq!(error.classification(), Some("provider_attach_refused"));

    let attached = executor
        .execute(&command(
            "attach",
            5,
            "run.attach",
            json!({
                "authorizedTools": task_context_tool_set(),
                "runtimeLaunchArgs": current_args,
            }),
        ))
        .expect("the saved thread adopts the current feature toggles");
    assert!(attached
        .events
        .iter()
        .any(|(event_type, _, _)| event_type == "run.attached"));

    executor
        .execute(&command(
            "second-turn",
            6,
            "turn.start",
            json!({"text": "Continue under the current release."}),
        ))
        .expect("start a turn on the same thread after attachment");
    drain_completed_turn(&mut executor, "drain the second turn");

    let calls = fs::read_to_string(directory.join("calls.log")).expect("read the call log");
    assert_eq!(
        calls
            .lines()
            .filter(|line| *line == "process-start")
            .count(),
        2,
        "the provider restarts once to apply the current toggles: {calls}"
    );

    executor.shutdown().expect("stop the provider");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn durable_backend_rotates_tool_authority_for_fresh_run_attach() {
    let directory = temporary_directory("durable-tool-attach-rotation");
    let config = provider_config(&directory, &["--durable-turn-ids", "--emit-tool-call"]);
    let runner_config = durable_config(&directory);
    let mut executor = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({
                "provider": config,
                "authorizedTools": task_context_tool_set(),
            }),
        ))
        .expect("prepare the durable tool catalog");
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open the first provider session");
    executor
        .execute(&command(
            "first-turn",
            3,
            "turn.start",
            json!({"text": "Use the first run's tool authority."}),
        ))
        .expect("start the first provider turn");

    let mut input_seen = false;
    for _ in 0..32 {
        input_seen |= poll_and_ack(&mut executor)
            .expect("poll the first semantic input")
            .iter()
            .any(|event| event.event_type == "semantic_tool.input");
        if input_seen {
            break;
        }
    }
    assert!(
        input_seen,
        "the first run receives its authorized tool call"
    );
    executor
        .execute(&command(
            "first-result",
            4,
            "semantic_tool.result",
            json!({
                "callId": "semantic-call-1",
                "operationId": "get_task_context",
                "result": {"ok": true, "task": {"id": "task-1"}},
                "isError": false,
            }),
        ))
        .expect("settle the first run's semantic tool call");

    let mut turn_completed = false;
    let deadline = event_deadline();
    while std::time::Instant::now() < deadline {
        let events = poll_and_ack(&mut executor).expect("drain the first run");
        turn_completed |= events
            .iter()
            .any(|event| event.event_type == "turn.completed");
        if turn_completed && events.is_empty() {
            break;
        }
        if events.is_empty() {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
    }
    assert!(turn_completed, "the first run settles before attachment");

    let mut changed = task_context_tool_set();
    changed.operations[0].operation_id = "write_document".to_owned();
    changed.operations[0].description = "Write a document during the new run.".to_owned();
    changed.catalog_digest = authorized_tool_catalog_digest(&changed.operations).unwrap();

    let mut invalid_digest = changed.clone();
    invalid_digest.catalog_digest = format!("sha256:{}", "0".repeat(64));
    let digest_error = executor
        .execute(&command(
            "invalid-attach",
            5,
            "run.attach",
            json!({"authorizedTools": invalid_digest}),
        ))
        .expect_err("attach must reject an invalid catalog digest");
    assert!(
        digest_error
            .to_string()
            .contains("catalog digest does not match its operations"),
        "unexpected attach error: {digest_error}"
    );

    let attached = executor
        .execute(&command(
            "attach",
            6,
            "run.attach",
            json!({"authorizedTools": changed}),
        ))
        .expect("a fresh run may bind a different valid catalog");
    assert!(attached
        .events
        .iter()
        .any(|(event_type, _, _)| event_type == "run.attached"));

    let stale_result_error = executor
        .execute(&command(
            "stale-result",
            7,
            "semantic_tool.result",
            json!({
                "callId": "semantic-call-1",
                "operationId": "get_task_context",
                "result": {"ok": true, "task": {"id": "task-1"}},
                "isError": false,
            }),
        ))
        .expect_err("a prior run's result authority must not cross attachment");
    assert!(
        stale_result_error
            .to_string()
            .contains("does not match a pending provider call"),
        "unexpected stale result error: {stale_result_error}"
    );

    executor
        .execute(&command(
            "second-turn",
            8,
            "turn.start",
            json!({"text": "Attempt to replay the old tool call."}),
        ))
        .expect("start the second provider turn");
    let deadline = event_deadline();
    let mut saw_unauthorized_notice = false;
    let mut saw_turn_failed = false;
    while std::time::Instant::now() < deadline {
        let events = executor
            .poll_events()
            .expect("rejected replay of a prior run's tool must not crash runnerd");
        assert!(
            events
                .iter()
                .all(|event| event.event_type != "semantic_tool.input"),
            "the prior run's operation must not be dispatched under new authority"
        );
        for event in &events {
            if event.event_type == "provider.notice.recorded"
                && event.payload["severity"] == "warning"
                && event.payload["summary"]
                    .as_str()
                    .is_some_and(|summary| summary.contains("unauthorized tool"))
            {
                saw_unauthorized_notice = true;
            }
            if event.event_type == "turn.failed" {
                saw_turn_failed = true;
            }
        }
        if !events.is_empty() {
            executor
                .acknowledge_events(events.len())
                .expect("acknowledge events after the rejected replay");
        }
        if saw_unauthorized_notice && saw_turn_failed {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    assert!(
        saw_unauthorized_notice,
        "expected warning notice for rejected prior-run tool replay"
    );
    assert!(
        saw_turn_failed,
        "expected second turn to settle cleanly after the courtesy tool error"
    );

    executor
        .shutdown()
        .expect("stop provider after tool authority rotation");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn durable_backend_drains_completed_turn_usage_and_passive_tail_during_warm_attach() {
    let directory = temporary_directory("durable-warm-attach-tail");
    let config = provider_config(
        &directory,
        &[
            "--durable-turn-ids",
            "--emit-post-completion-warning",
            "--emit-post-completion-passive-statuses",
            "--warm-tail-accounting",
        ],
    );
    let runner_config = durable_config(&directory);
    let mut executor = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({
                "provider": config,
                "authorizedTools": task_context_tool_set(),
            }),
        ))
        .expect("prepare the durable provider");
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open the provider session");
    executor
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Complete before a late provider warning."}),
        ))
        .expect("start the first turn");

    let mut old_usage = Vec::new();
    let deadline = event_deadline();
    loop {
        assert!(
            std::time::Instant::now() < deadline,
            "the first turn must settle before attachment"
        );
        let events = poll_and_ack(&mut executor).expect("poll the first turn terminal");
        old_usage.extend(
            events
                .iter()
                .filter(|event| event.event_type == "usage.reported")
                .cloned(),
        );
        if events
            .iter()
            .any(|event| event.event_type == "turn.completed")
        {
            // Intentionally do not perform the usual final empty poll. The
            // fake provider emitted a warning after its terminal, reproducing
            // the readiness-probe/run.attach race from a real warm sandbox.
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }

    assert_eq!(
        old_usage.last().unwrap().payload["runDelta"]["inputTokens"],
        120
    );
    assert_eq!(old_usage.last().unwrap().payload["runDeltaAvailable"], true);
    let readiness = executor
        .execute(&command(
            "readiness",
            4,
            "session.snapshot",
            json!({"quiesceForWarmAttach": true}),
        ))
        .expect("readiness probe drains only the completed turn tail");
    assert_eq!(readiness.result["warmAttachReady"], true);
    assert_eq!(readiness.result["warmAttachBlockers"], json!([]));

    let attached = executor
        .execute(&command(
            "attach",
            5,
            "run.attach",
            json!({"authorizedTools": task_context_tool_set()}),
        ))
        .expect("warm attachment drains only the completed turn tail");
    assert!(attached
        .events
        .iter()
        .any(|(event_type, _, _)| event_type == "run.attached"));

    executor
        .execute(&command(
            "next-turn",
            6,
            "turn.start",
            json!({"text":"Complete the next paid turn."}),
        ))
        .unwrap();
    let next_events = wait_for_executor_event_batch(&mut executor, "turn.completed");
    let next_usage = next_events
        .iter()
        .filter(|event| event.event_type == "usage.reported")
        .last()
        .unwrap();
    assert_eq!(next_usage.payload["runDelta"]["inputTokens"], 30);
    assert_eq!(next_usage.payload["runDelta"]["outputTokens"], 3);
    assert_eq!(next_usage.payload["runDeltaAvailable"], true);
    executor.shutdown().expect("stop the warm provider");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn durable_backend_rejects_new_work_in_a_completed_turn_tail() {
    let directory = temporary_directory("durable-warm-attach-foreign-turn");
    let notification_gate = directory.join("emit-foreign-turn");
    let config = provider_config(
        &directory,
        &[
            "--durable-turn-ids",
            "--emit-post-completion-foreign-turn",
            "--post-completion-notification-gate",
            notification_gate
                .to_str()
                .expect("notification gate path is UTF-8"),
        ],
    );
    let runner_config = durable_config(&directory);
    let mut executor = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({
                "provider": config,
                "authorizedTools": task_context_tool_set(),
            }),
        ))
        .expect("prepare the durable provider");
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open the provider session");
    executor
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Complete before unowned work appears."}),
        ))
        .expect("start the first turn");

    let deadline = event_deadline();
    loop {
        assert!(
            std::time::Instant::now() < deadline,
            "the first turn must settle before attachment"
        );
        let events = poll_and_ack(&mut executor).expect("poll the first turn terminal");
        if events
            .iter()
            .any(|event| event.event_type == "turn.completed")
        {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    fs::write(&notification_gate, b"release").expect("release the foreign-turn barrier");
    let emitted_gate = notification_gate.with_extension("emitted");
    let emitted_deadline = event_deadline();
    while !emitted_gate.is_file() {
        assert!(
            std::time::Instant::now() < emitted_deadline,
            "the fake provider must acknowledge foreign-turn emission"
        );
        std::thread::sleep(std::time::Duration::from_millis(1));
    }

    executor
        .execute(&command("checkpoint", 4, "session.snapshot", json!({})))
        .expect("ordinary checkpoint snapshots must not consume provider tail frames");

    let error = executor
        .execute(&command(
            "attach",
            5,
            "run.attach",
            json!({"authorizedTools": task_context_tool_set()}),
        ))
        .expect_err("warm attachment must not discard a new provider turn");
    assert!(
        error
            .to_string()
            .contains("unsafe post-terminal provider method turn/started"),
        "unexpected attachment error: {error}"
    );

    executor.shutdown().expect("stop the warm provider");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn durable_backend_attaches_after_a_settled_resume_usage_snapshot() {
    let directory = temporary_directory("durable-snapshot-attach");
    let config = provider_config(
        &directory,
        &[
            "--durable-turn-ids",
            "--resume-usage-snapshot",
            "--cumulative-accounting-usage",
        ],
    );
    let runner_config = durable_config(&directory);
    let mut first = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    first
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({
                "provider": config,
                "authorizedTools": task_context_tool_set(),
                "completionContract": {
                    "revision": "sha256:snapshot-attach-contract",
                    "criterionIds": ["criterion_snapshot_attach"]
                },
            }),
        ))
        .expect("prepare the durable provider");
    first
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open the durable provider session");
    first
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Settle before the session restarts."}),
        ))
        .expect("start the provider turn");

    let mut saw_terminal = false;
    let deadline = event_deadline();
    while std::time::Instant::now() < deadline {
        let events = poll_and_ack(&mut first).expect("drain the settled provider turn");
        saw_terminal |= events
            .iter()
            .any(|event| event.event_type == "run.terminal");
        if saw_terminal && events.is_empty() {
            break;
        }
        if events.is_empty() {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
    }
    assert!(saw_terminal, "the first run must settle before attachment");
    first.shutdown().expect("stop the first provider process");
    drop(first);

    // Codex replays the settled turn's cumulative usage on thread/resume, so
    // the restored process reports it before the new run attaches.
    let mut rotated = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    let attached = rotated
        .execute(&command(
            "attach",
            4,
            "run.attach",
            json!({"provider": config, "authorizedTools": task_context_tool_set()}),
        ))
        .expect("attach with the settled turn's usage replay pending");
    assert!(attached
        .events
        .iter()
        .any(|(event_type, _, _)| event_type == "run.attached"));
    let retained = rotated
        .retained_events()
        .expect("inspect the retained queue");
    assert!(
        retained
            .iter()
            .any(|event| event.payload["code"] == "codex_resume_usage_snapshot"),
        "a pending fact stays in the retained FIFO instead of blocking or vanishing"
    );
    assert!(!retained
        .iter()
        .any(|event| event.event_type == "session.resumed"));
    rotated.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn attachment_names_live_work_that_blocks_it() {
    let directory = temporary_directory("durable-live-attach");
    let config = provider_config(&directory, &["--durable-turn-ids", "--hold-turn"]);
    let runner_config = durable_config(&directory);
    let mut executor = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config, "authorizedTools": task_context_tool_set()}),
        ))
        .unwrap();
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .unwrap();
    executor
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Stay active."}),
        ))
        .unwrap();
    let error = executor
        .execute(&command(
            "attach",
            4,
            "run.attach",
            json!({"provider": config, "authorizedTools": task_context_tool_set()}),
        ))
        .unwrap_err();
    assert!(error
        .to_string()
        .contains("run.attach requires a settled Codex provider session: active_turn"));
    executor.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn attachment_refuses_an_active_goal_on_a_running_provider() {
    let directory = temporary_directory("durable-goal-attach");
    let config = provider_config(&directory, &["--durable-turn-ids"]);
    let runner_config = durable_config(&directory);
    let mut executor = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config, "authorizedTools": task_context_tool_set()}),
        ))
        .unwrap();
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .unwrap();
    executor
        .execute(&command(
            "goal",
            3,
            "session.goal.set",
            json!({"objective": "Keep working.", "status": "active"}),
        ))
        .unwrap();
    for _ in 0..8 {
        poll_and_ack(&mut executor).unwrap();
    }
    let error = executor
        .execute(&command(
            "attach",
            4,
            "run.attach",
            json!({"provider": config, "authorizedTools": task_context_tool_set()}),
        ))
        .unwrap_err();
    assert!(error.to_string().contains("durable_active_goal"), "{error}");
    executor.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn durable_backend_attaches_after_a_settled_restore_notice() {
    let directory = temporary_directory("durable-settled-attach");
    let config = provider_config(&directory, &["--durable-turn-ids"]);
    let runner_config = durable_config(&directory);
    let mut first = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    first
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({
                "provider": config,
                "authorizedTools": task_context_tool_set(),
                "completionContract": {
                    "revision": "sha256:settled-attach-contract",
                    "criterionIds": ["criterion_settled_attach"]
                },
            }),
        ))
        .expect("prepare the durable provider");
    first
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open the durable provider session");
    first
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Settle before rotating run authority."}),
        ))
        .expect("start the provider turn");

    let mut saw_terminal = false;
    let deadline = event_deadline();
    while std::time::Instant::now() < deadline {
        let events = poll_and_ack(&mut first).expect("drain the settled provider turn");
        saw_terminal |= events
            .iter()
            .any(|event| event.event_type == "run.terminal");
        if saw_terminal && events.is_empty() {
            break;
        }
        if events.is_empty() {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
    }
    assert!(saw_terminal, "the first run must settle before attachment");
    first.shutdown().expect("stop the first provider process");
    drop(first);

    let mut rotated = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    let attached = rotated
        .execute(&command(
            "attach",
            4,
            "run.attach",
            json!({
                "provider": config,
                "authorizedTools": task_context_tool_set(),
            }),
        ))
        .expect("discard only the restore notice and attach the settled session");
    assert!(attached
        .events
        .iter()
        .any(|(event_type, _, _)| event_type == "run.attached"));
    let audit = rotated
        .retained_events()
        .expect("inspect the retained queue without starting the next provider epoch");
    assert_eq!(
        audit.len(),
        4,
        "preserve restore and post-attach startup facts, not the prior restore notice"
    );
    assert_eq!(
        audit
            .iter()
            .map(|event| event.payload["startup"]["phase"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["intent", "spawned", "intent", "spawned"]
    );
    assert!(audit
        .iter()
        .all(|event| event.event_type == "harness.diagnostic"
            && event.payload["code"] == "provider_startup_ownership"));
    for (pair, trigger, generation) in [(&audit[..2], "restore", 2), (&audit[2..], "ensure", 3)] {
        assert_eq!(
            pair[0].payload["startup"]["launchId"],
            pair[1].payload["startup"]["launchId"]
        );
        for event in pair {
            let startup = &event.payload["startup"];
            assert_eq!(startup["trigger"], trigger);
            assert_eq!(startup["attemptedProcessGeneration"], generation);
            assert_eq!(startup["command"]["commandId"], "attach");
            assert_eq!(startup["command"]["controllerSeq"], 4);
            assert_eq!(startup["origin"]["runId"], runner_config.run_id);
        }
    }
    assert_ne!(
        audit[0].payload["startup"]["launchId"],
        audit[2].payload["startup"]["launchId"]
    );

    rotated.shutdown().expect("stop the rotated provider");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn durable_backend_settles_tools_before_a_natural_terminal_event() {
    let directory = temporary_directory("durable-tool-terminal");
    let config = provider_config(
        &directory,
        &[
            "--require-dynamic-tool",
            "--emit-tool-call",
            "--finish-turn-with-pending-tool",
        ],
    );
    let runner_config = durable_config(&directory);
    let mut executor = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({
                "provider": config,
                "authorizedTools": task_context_tool_set(),
            }),
        ))
        .unwrap();
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .unwrap();
    executor
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Terminate with a pending tool."}),
        ))
        .unwrap();

    let mut observed = Vec::new();
    for _ in 0..32 {
        let events = poll_and_ack(&mut executor).unwrap();
        observed.extend(events.into_iter().map(|event| event.event_type));
        if observed.iter().any(|event| event == "turn.completed") {
            break;
        }
    }
    assert!(!observed.iter().any(|event| event == "semantic_tool.result"));
    assert!(observed.iter().any(|event| event == "turn.completed"));
    let late = executor.execute(&command("late-result", 4, "semantic_tool.result", json!({
        "callId":"semantic-call-1", "operationId":"get_task_context", "result":{"ok":true}, "isError":false,
    }))).unwrap();
    assert_eq!(late.result["status"], "settled_after_turn");

    executor.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

fn start_turn_with_pending_tool(executor: &mut CodexCommandExecutor, config: CodexProviderConfig) {
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config, "authorizedTools": task_context_tool_set()}),
        ))
        .unwrap();
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .unwrap();
    executor
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Call the tool."}),
        ))
        .unwrap();
}

#[test]
fn a_rejected_recorded_result_still_answers_the_provider_and_frees_the_session() {
    // Chat-eval cohort 13: the controller recorded a REST-shaped result whose
    // `{ ok, operationId }` the bridge reads as a mismatched semantic envelope.
    // The rejected delivery left OpenCode waiting ~290 s and the call pending,
    // so the next run's run.attach failed with durable_pending_tool_calls.
    let directory = temporary_directory("rejected-recorded-result");
    let config = provider_config(&directory, &["--require-dynamic-tool", "--emit-tool-call"]);
    let mut executor =
        CodexCommandExecutor::with_runner_config(&directory, &durable_config(&directory));
    start_turn_with_pending_tool(&mut executor, config);
    let deadline = event_deadline();
    let mut input_seen = false;
    while !input_seen && std::time::Instant::now() < deadline {
        input_seen = poll_and_ack(&mut executor)
            .unwrap()
            .iter()
            .any(|event| event.event_type == "semantic_tool.input");
    }
    assert!(input_seen, "the provider requests its tool");

    let rejected = json!({
        "callId": "semantic-call-1", "operationId": "get_task_context", "isError": false,
        "result": {"ok": true, "status": 200, "operationId": "GET /api/companies/{companyId}/workflows",
            "contentType": "application/json; charset=utf-8", "data": []},
    });
    let delivered = executor
        .execute(&command(
            "result",
            4,
            "semantic_tool.result",
            rejected.clone(),
        ))
        .expect("a recorded result must settle its call even when the bridge rejects it");
    assert_eq!(delivered.result["status"], "delivered");
    let mut observed = Vec::new();
    let deadline = event_deadline();
    while !observed.iter().any(|event: &PolledEvent| {
        event.event_type == "turn.failed" || event.event_type == "turn.completed"
    }) && std::time::Instant::now() < deadline
    {
        observed.extend(poll_and_ack(&mut executor).unwrap());
    }
    let diagnostic = delivered
        .events
        .iter()
        .find(|(_, _, payload)| payload["code"] == "semantic_tool_result_undeliverable")
        .map(|(_, _, payload)| payload)
        .expect("the rejected delivery is named");
    assert_eq!(diagnostic["callId"], "semantic-call-1");
    assert!(diagnostic["reason"]
        .as_str()
        .unwrap()
        .contains("envelope does not match"));
    let settled = observed
        .iter()
        .find(|event| event.event_type == "semantic_tool.result")
        .expect("the call has a recorded settlement");
    assert_eq!(settled.payload["semantic_tool"]["outcome"], "failed");
    let calls = fs::read_to_string(directory.join("calls.log")).unwrap();
    assert!(
        calls.contains("tool-response:failure"),
        "the provider must receive an answer, not wait for its client timeout: {calls}"
    );

    // A crash before the command finished replays the same delivery.
    let replay = executor
        .execute(&command(
            "result-replay",
            5,
            "semantic_tool.result",
            rejected,
        ))
        .expect("an exact replay of the rejected delivery is a duplicate");
    assert_eq!(replay.result["status"], "duplicate");

    executor
        .execute(&command(
            "attach",
            6,
            "run.attach",
            json!({"authorizedTools": task_context_tool_set()}),
        ))
        .expect("the next run attaches to the same session");
    executor.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn run_attach_expires_a_call_left_pending_by_a_closed_turn() {
    // The provider stopped waiting when its turn ended, and the next run's
    // controller never delivers the old run's result. Attachment records the
    // call as expired instead of refusing every later run.
    let directory = temporary_directory("closed-turn-pending-attach");
    let config = provider_config(
        &directory,
        &[
            "--require-dynamic-tool",
            "--emit-tool-call",
            "--finish-turn-with-pending-tool",
        ],
    );
    let runner_config = durable_config(&directory);
    let mut first = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    start_turn_with_pending_tool(&mut first, config);
    let mut observed = Vec::new();
    let deadline = event_deadline();
    while !observed.iter().any(|event| event == "turn.completed")
        && std::time::Instant::now() < deadline
    {
        observed.extend(
            poll_and_ack(&mut first)
                .unwrap()
                .into_iter()
                .map(|event| event.event_type),
        );
    }
    assert!(observed.iter().any(|event| event == "semantic_tool.input"));
    assert!(!observed.iter().any(|event| event == "semantic_tool.result"));
    // A deploy lands here: the next Runner restores this saved state.
    first.shutdown().unwrap();
    drop(first);

    let mut resumed = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    let attached = resumed
        .execute(&command(
            "attach",
            4,
            "run.attach",
            json!({"authorizedTools": task_context_tool_set()}),
        ))
        .expect("a call left by a closed turn must not block the next run");
    let expired = attached
        .events
        .iter()
        .find(|(event_type, _, payload)| {
            event_type == "harness.diagnostic" && payload["code"] == "semantic_tool_result_expired"
        })
        .map(|(_, _, payload)| payload.clone())
        .expect("the expired call is named");
    assert_eq!(
        expired["calls"],
        json!([{"callId": "semantic-call-1", "operationId": "get_task_context"}])
    );
    resumed.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn durable_terminal_delivery_reconciliation_does_not_launch_a_cold_provider() {
    let directory = temporary_directory("cold-terminal-delivery");
    let runner_config = durable_config(&directory);
    let mut first = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    first
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": provider_config(&directory, &["--hold-turn"])}),
        ))
        .unwrap();
    first
        .execute(&command("open", 2, "session.open", json!({})))
        .unwrap();
    first
        .execute(&command(
            "start",
            3,
            "turn.start",
            json!({"text": "Keep only this original turn."}),
        ))
        .unwrap();
    first.shutdown().unwrap();
    drop(first);
    let state_path = directory.join("codex-provider-state.json");
    let original = fs::read(&state_path).unwrap();
    let original_json: Value = serde_json::from_slice(&original).unwrap();
    assert_eq!(original_json["lifecycle"], "turn_active");
    let mut cold = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    assert_eq!(
        cold.reconcile_terminal_delivery().unwrap(),
        TerminalDeliveryReconciliation::ProviderCleanupPending
    );
    assert_eq!(fs::read(&state_path).unwrap(), original);
    assert_eq!(call_count(&directory, "thread/start"), 1);
    assert_eq!(call_count(&directory, "thread/resume"), 0);
    assert_eq!(call_count(&directory, "turn/start"), 1);
    assert_eq!(
        cold.reconcile_terminal_delivery().unwrap(),
        TerminalDeliveryReconciliation::ProviderCleanupPending
    );
    assert_eq!(fs::read(&state_path).unwrap(), original);
    drop(cold);

    // Exercise both native selection wrappers used by the runner binary, not
    // just the provider implementation's direct hook.
    let mut native_cold =
        NativeProviderCommandExecutor::with_runner_config(&directory, &runner_config);
    assert_eq!(
        native_cold.reconcile_terminal_delivery().unwrap(),
        TerminalDeliveryReconciliation::ProviderCleanupPending
    );
    assert_eq!(fs::read(&state_path).unwrap(), original);
    assert_eq!(call_count(&directory, "thread/resume"), 0);
    assert_eq!(call_count(&directory, "turn/start"), 1);
    drop(native_cold);

    let mut stopping = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    let stopped = stopping
        .execute(&command("new-stop", 4, "turn.stop", json!({})))
        .unwrap();
    assert_eq!(stopped.result["providerExitConfirmed"], true);
    let prepared = fs::read(&state_path).unwrap();
    let prepared_json: Value = serde_json::from_slice(&prepared).unwrap();
    assert_eq!(prepared_json["lifecycle"], "prepared");
    assert_eq!(prepared_json["threadId"], original_json["threadId"]);
    assert_eq!(
        prepared_json["providerProcessGeneration"].as_u64().unwrap(),
        original_json["providerProcessGeneration"].as_u64().unwrap() + 1
    );
    drop(stopping);
    let mut prepared_executor =
        CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    assert_eq!(
        prepared_executor.reconcile_terminal_delivery().unwrap(),
        TerminalDeliveryReconciliation::CleanupCompleted
    );
    assert_eq!(fs::read(&state_path).unwrap(), prepared);
    let mut native_prepared =
        NativeProviderCommandExecutor::with_runner_config(&directory, &runner_config);
    assert_eq!(
        native_prepared.reconcile_terminal_delivery().unwrap(),
        TerminalDeliveryReconciliation::CleanupCompleted
    );
    assert_eq!(fs::read(&state_path).unwrap(), prepared);
    assert_eq!(call_count(&directory, "thread/start"), 1);
    assert_eq!(call_count(&directory, "thread/resume"), 1);
    assert_eq!(call_count(&directory, "turn/start"), 1);
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn durable_stop_does_not_reopen_an_unprepared_or_closed_executor() {
    let directory = temporary_directory("stop-no-checkpoint-authority");
    let runner_config = durable_config(&directory);
    let mut executor = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    let unprepared = executor
        .execute(&command("unprepared-stop", 1, "turn.stop", json!({})))
        .expect("unprepared stop remains a no-op");
    assert_eq!(unprepared.result["status"], "already_settled");
    assert!(unprepared.result["providerExitConfirmed"].is_null());
    assert!(!directory.join("codex-provider-state.json").exists());
    executor
        .execute(&command(
            "prepare",
            2,
            "run.prepare",
            json!({"provider": provider_config(&directory, &[])}),
        ))
        .unwrap();
    executor
        .execute(&command("close", 3, "session.close", json!({})))
        .unwrap();
    let closed = fs::read(directory.join("codex-provider-state.json")).unwrap();
    let stopped = executor
        .execute(&command("closed-stop", 4, "turn.stop", json!({})))
        .expect("closed stop cannot create a successor checkpoint");
    assert_eq!(stopped.result["status"], "already_settled");
    assert!(stopped.result["providerExitConfirmed"].is_null());
    assert_eq!(
        fs::read(directory.join("codex-provider-state.json")).unwrap(),
        closed
    );
    assert_eq!(call_count(&directory, "thread/start"), 0);
    assert_eq!(call_count(&directory, "thread/resume"), 0);
    assert_eq!(call_count(&directory, "turn/start"), 0);
    fs::remove_dir_all(directory).expect("remove exact no-authority stop fixture");
}

#[test]
fn durable_stop_settles_pending_semantic_tools_without_a_courtesy_interrupt() {
    let directory = temporary_directory("stop-pending-semantic-tool");
    let config = provider_config(&directory, &["--require-dynamic-tool", "--emit-tool-call"]);
    let runner_config = durable_config(&directory);
    let mut executor = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({
                "provider": config,
                "authorizedTools": task_context_tool_set(),
            }),
        ))
        .unwrap();
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .unwrap();
    executor
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Hold this semantic call."}),
        ))
        .unwrap();
    let input = wait_for_executor_event(&mut executor, "semantic_tool.input");
    let stopped = executor
        .execute(&command("stop", 4, "turn.stop", json!({})))
        .unwrap();
    assert_eq!(stopped.result["providerExitConfirmed"], true);
    assert_eq!(input.payload["semantic_tool"]["callId"], "semantic-call-1");
    assert!(!poll_and_ack(&mut executor)
        .unwrap()
        .iter()
        .any(|event| event.event_type == "semantic_tool.result"));
    let late = executor.execute(&command("late-result", 5, "semantic_tool.result", json!({
        "callId":"semantic-call-1", "operationId":"get_task_context", "result":{"ok":true}, "isError":false,
    }))).unwrap();
    assert_eq!(late.result["status"], "settled_after_turn");
    assert_eq!(call_count(&directory, "turn/interrupt"), 0);
    assert_eq!(call_count(&directory, "thread/start"), 1);
    assert_eq!(call_count(&directory, "turn/start"), 1);
    let state: Value =
        serde_json::from_slice(&fs::read(directory.join("codex-provider-state.json")).unwrap())
            .unwrap();
    assert_eq!(state["lifecycle"], "prepared");
    assert!(state["toolBridge"]["pending"]
        .as_object()
        .unwrap()
        .is_empty());
    executor.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
#[cfg(unix)]
fn durable_stop_does_not_wait_for_a_repeated_interrupt_acknowledgement() {
    let directory = temporary_directory("stop-after-interrupt-acknowledgement");
    let config = provider_config(&directory, &["--hold-turn", "--ignore-repeated-interrupt"]);
    let mut provider = serde_json::to_value(config).unwrap();
    provider["kind"] = json!("codex");
    let runner_config = durable_config(&directory);
    let mut executor =
        NativeProviderCommandExecutor::with_runner_config(&directory, &runner_config);
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": provider}),
        ))
        .unwrap();
    let opened = executor
        .execute(&command("open", 2, "session.open", json!({})))
        .unwrap();
    let provider_pid = opened.result["processId"].as_u64().unwrap();
    executor
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Keep the exact turn until interrupted."}),
        ))
        .unwrap();
    let interrupted = executor
        .execute(&command("interrupt", 4, "turn.interrupt", json!({})))
        .unwrap();
    assert_eq!(interrupted.result["status"], "interrupt_requested");
    // Mirror the actual producer ordering: the first RPC was acknowledged and
    // the provider has aborted, but the runner has not polled its terminal.
    let deadline = event_deadline();
    loop {
        let state: Value =
            serde_json::from_slice(&fs::read(directory.join("fake-state.json")).unwrap()).unwrap();
        if state["activeTurnId"].is_null() {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "first interrupt did not settle provider turn"
        );
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    let state_path = directory.join("codex-provider-state.json");
    let before: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    assert_eq!(before["activeProviderTurnId"], "provider-turn-1");
    assert_eq!(call_count(&directory, "turn/interrupt"), 1);
    let started = std::time::Instant::now();
    let stopped = executor
        .execute(&command("stop", 5, "turn.stop", json!({})))
        .unwrap();
    let elapsed = started.elapsed();
    assert_eq!(stopped.result["status"], "stopped");
    assert_eq!(stopped.result["providerExitConfirmed"], true);
    for id in [provider_pid.to_string(), format!("-{provider_pid}")] {
        assert!(
            !std::process::Command::new("kill")
                .args(["-0", "--", &id])
                .output()
                .unwrap()
                .status
                .success(),
            "exact provider PID and private group must be absent"
        );
    }
    let prepared: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    assert_eq!(prepared["lifecycle"], "prepared");
    assert_eq!(prepared["threadId"], before["threadId"]);
    assert_eq!(
        prepared["providerProcessGeneration"],
        before["providerProcessGeneration"]
    );
    assert_eq!(prepared["pendingEvents"], before["pendingEvents"]);
    assert!(prepared["activeProviderTurnId"].is_null());
    assert_eq!(call_count(&directory, "thread/start"), 1);
    assert_eq!(call_count(&directory, "thread/resume"), 0);
    assert_eq!(call_count(&directory, "turn/start"), 1);
    let interrupt_calls = call_count(&directory, "turn/interrupt");
    executor.shutdown().unwrap();
    drop(executor);
    fs::remove_dir_all(directory).unwrap();
    assert!(
        elapsed < std::time::Duration::from_secs(5),
        "definitive stop waited on a redundant courtesy RPC: {elapsed:?}"
    );
    assert_eq!(
        interrupt_calls, 1,
        "stop must not ask an already interrupted provider again"
    );
}

#[test]
#[cfg(unix)]
fn durable_stop_prepares_a_turn_that_ended_before_provider_resume() {
    assert_durable_stop_prepares_resumed_provider(true);
}

#[test]
#[cfg(unix)]
fn durable_stop_prepares_an_active_resumed_turn() {
    assert_durable_stop_prepares_resumed_provider(false);
}

#[cfg(unix)]
fn assert_durable_stop_prepares_resumed_provider(ended_before_resume: bool) {
    let directory = temporary_directory(if ended_before_resume {
        "stop-ended-resumed-turn"
    } else {
        "stop-active-resumed-turn"
    });
    let config = provider_config(
        &directory,
        if ended_before_resume {
            &[]
        } else {
            &["--hold-turn"]
        },
    );
    let runner_config = durable_config(&directory);
    let mut first = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    first
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config}),
        ))
        .expect("prepare exact provider authority");
    first
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open original provider thread");
    first
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Settle only this turn."}),
        ))
        .expect("start original provider turn");
    if ended_before_resume {
        // The real provider persists completion, but runnerd never polls its
        // terminal notification before losing the process. Do not manufacture
        // or clear the runner's durable active-turn identity in this fixture.
        let deadline = event_deadline();
        loop {
            let state: Value = serde_json::from_slice(
                &fs::read(directory.join("fake-state.json")).expect("read provider-owned state"),
            )
            .expect("parse provider-owned state");
            if state["activeTurnId"].is_null() {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "provider did not settle its turn"
            );
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
    }
    first.shutdown().expect("reap original provider process");
    drop(first);
    let state_path = directory.join("codex-provider-state.json");
    let original: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    assert_eq!(original["lifecycle"], "turn_active");
    assert_eq!(original["activeProviderTurnId"], "provider-turn-1");

    let mut resumed = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    let snapshot = resumed
        .execute(&command("snapshot", 4, "session.snapshot", json!({})))
        .expect("restore only the existing thread");
    assert_eq!(snapshot.result["driverSessionId"], "codex-thread-1");
    assert_eq!(
        snapshot.result["status"],
        if ended_before_resume {
            "session_open"
        } else {
            "turn_active"
        }
    );
    let before_stop: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    let resumed_event = before_stop["pendingEvents"]
        .as_array()
        .unwrap()
        .iter()
        .find(|event| event["eventType"] == "session.resumed")
        .expect("durably record renewed provider ownership");
    let resumed_pid = resumed_event["payload"]["processId"].as_u64().unwrap();
    let process_exists = |group: bool| {
        std::process::Command::new("kill")
            .arg("-0")
            .arg("--")
            .arg(if group {
                format!("-{resumed_pid}")
            } else {
                resumed_pid.to_string()
            })
            .output()
            .expect("check exact test provider process")
            .status
            .success()
    };
    assert!(process_exists(false));

    let stopped = resumed
        .execute(&command("stop", 5, "turn.stop", json!({})))
        .expect("stop and checkpoint exact resumed provider");
    assert_eq!(
        stopped.result["status"],
        if ended_before_resume {
            "already_settled"
        } else {
            "stopped"
        }
    );
    assert_eq!(stopped.result["providerExitConfirmed"], true);
    assert!(
        !process_exists(false),
        "stop must reap the exact resumed provider PID"
    );
    assert!(
        !process_exists(true),
        "stop must reap the exact resumed provider group"
    );
    let prepared: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    assert_eq!(prepared["lifecycle"], "prepared");
    assert_eq!(prepared["threadId"], "codex-thread-1");
    assert!(prepared["activeProviderTurnId"].is_null());
    assert_eq!(prepared["ambiguousTurnStartPending"], false);
    assert_eq!(
        prepared["providerProcessGeneration"],
        before_stop["providerProcessGeneration"]
    );
    assert_eq!(
        prepared["pendingEvents"], before_stop["pendingEvents"],
        "stop preserves the exact retained event suffix"
    );
    assert_eq!(
        call_count(&directory, "turn/interrupt"),
        0,
        "definitive stop must not wait for a courtesy interrupt RPC"
    );
    resumed
        .execute(&command("drain", 6, "runner.drain", json!({})))
        .unwrap();
    resumed
        .execute(&command("suspend", 7, "runner.suspend", json!({})))
        .unwrap();
    resumed
        .shutdown()
        .expect("prepared provider shutdown is a no-op");
    drop(resumed);

    let mut drain_only = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    let retained = drain_only
        .poll_events()
        .expect("replay retained events without launching a provider");
    assert_eq!(
        retained.len(),
        prepared["pendingEvents"].as_array().unwrap().len()
    );
    drain_only.acknowledge_events(retained.len()).unwrap();
    drain_only
        .execute(&command("repeat-stop", 8, "turn.stop", json!({})))
        .unwrap();
    drain_only.shutdown().unwrap();
    assert_eq!(call_count(&directory, "thread/start"), 1);
    assert_eq!(call_count(&directory, "thread/resume"), 1);
    assert_eq!(call_count(&directory, "turn/start"), 1);
    let final_state: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    assert_eq!(final_state["lifecycle"], "prepared");
    assert_eq!(
        final_state["providerProcessGeneration"],
        prepared["providerProcessGeneration"]
    );
    assert!(final_state["pendingEvents"].as_array().unwrap().is_empty());
    fs::remove_dir_all(directory).expect("remove exact provider-stop fixture");
}

#[test]
fn durable_backend_resumes_the_active_thread_without_restarting_the_turn() {
    let directory = temporary_directory("resume");
    // Interrupt acceptance and the durably settled terminal are separate frames.
    let config = provider_config(
        &directory,
        &["--hold-turn", "--interrupt-terminal-delay-ms", "50"],
    );
    let mut first = CodexCommandExecutor::new(&directory);
    first
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config}),
        ))
        .expect("prepare Codex provider");
    first
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open Codex session");
    first
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Hold this turn for recovery."}),
        ))
        .expect("start held provider turn");
    assert_eq!(call_count(&directory, "turn/start"), 1);
    first.shutdown().expect("stop first provider process");
    drop(first);

    let mut recovered = CodexCommandExecutor::new(&directory);
    let snapshot = recovered
        .execute(&command("snapshot", 4, "session.snapshot", json!({})))
        .expect("restore provider session");
    assert_eq!(snapshot.result["status"], "turn_active");
    assert_eq!(snapshot.result["driverSessionId"], "codex-thread-1");
    assert_eq!(snapshot.result["providerSessionId"], "codex-thread-1");
    assert_eq!(snapshot.result["sessionId"], "codex-account-session");
    assert_eq!(
        snapshot.result["providerAccountSessionId"],
        "codex-account-session"
    );
    assert_eq!(snapshot.result["activeProviderTurnId"], "provider-turn-1");
    assert_eq!(call_count(&directory, "turn/start"), 1);
    assert_eq!(call_count(&directory, "thread/resume"), 1);
    assert_eq!(call_count(&directory, "thread/read"), 1);

    recovered
        .execute(&command("interrupt", 5, "turn.interrupt", json!({})))
        .expect("interrupt recovered provider turn");
    let terminal = wait_for_executor_event(&mut recovered, "turn.interrupted");
    assert_eq!(terminal.payload["providerTurnId"], "provider-turn-1");
    recovered
        .shutdown()
        .expect("stop recovered provider process");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn legacy_full_active_epoch_is_closed_on_recovery() {
    let directory = temporary_directory("legacy-full-active-recovery");
    let config = provider_config(&directory, &["--hold-turn"]);
    let mut first = CodexCommandExecutor::new(&directory);
    first
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config}),
        ))
        .expect("prepare Codex provider");
    first
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open Codex session");
    first
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Hold the legacy full-epoch turn."}),
        ))
        .expect("start held provider turn");
    first.shutdown().expect("stop first provider process");
    drop(first);

    let state_path = directory.join("codex-provider-state.json");
    let mut persisted: Value =
        serde_json::from_slice(&fs::read(&state_path).expect("read active provider state"))
            .expect("parse active provider state");
    let prior_generation = persisted["providerProcessGeneration"]
        .as_u64()
        .expect("provider generation is persisted");
    persisted["settledProviderTurnIds"] = Value::Array(
        (0..4_096)
            .map(|index| Value::String(format!("legacy-provider-turn-{index}")))
            .collect(),
    );
    fs::write(&state_path, serde_json::to_vec_pretty(&persisted).unwrap())
        .expect("write legacy full active state");

    let mut recovered = CodexCommandExecutor::new(&directory);
    assert!(recovered
        .execute(&command(
            "suspend-rejected",
            99,
            "runner.suspend",
            json!({})
        ))
        .is_err());
    let events = recovered
        .retained_events()
        .expect("legacy full-epoch facts remain observable without launch");
    assert!(events.iter().any(|event| {
        event.event_type == "harness.diagnostic"
            && event.payload["code"] == "legacy_provider_turn_epoch_ambiguous"
    }));
    let closed: Value =
        serde_json::from_slice(&fs::read(&state_path).expect("read closed legacy full state"))
            .expect("parse closed legacy full state");
    assert_eq!(closed["lifecycle"], "closed");
    assert!(closed["activeProviderTurnId"].is_null());
    assert_eq!(closed["ambiguousTurnStartPending"], false);
    assert_eq!(closed["completedTurnAuthoritative"], false);
    assert!(closed["settledProviderTurnFilter"]["words"]
        .as_array()
        .expect("legacy filter shape remains valid")
        .is_empty());
    assert_eq!(
        closed["settledProviderTurnIds"].as_array().unwrap().len(),
        4_096
    );
    assert!(closed["providerProcessGeneration"].as_u64().unwrap() > prior_generation);
    assert!(recovered
        .execute(&command(
            "replacement-turn",
            4,
            "turn.start",
            json!({"text": "Do not reopen closed legacy work."}),
        ))
        .expect_err("closed legacy full-epoch state rejects replacement work")
        .to_string()
        .contains("provider startup ownership remains unadmitted"));
    assert_eq!(call_count(&directory, "turn/start"), 1);

    assert!(
        recovered.shutdown().is_err(),
        "failed legacy startup remains fenced"
    );
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn legacy_filtered_ambiguous_epoch_is_closed_on_recovery() {
    let directory = temporary_directory("legacy-filtered-ambiguous-recovery");
    let config = provider_config(&directory, &[]);
    let mut first = CodexCommandExecutor::new(&directory);
    first
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config}),
        ))
        .expect("prepare Codex provider");
    first
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open Codex session");
    first.shutdown().expect("stop first provider process");
    drop(first);

    let state_path = directory.join("codex-provider-state.json");
    let mut persisted: Value =
        serde_json::from_slice(&fs::read(&state_path).expect("read idle provider state"))
            .expect("parse idle provider state");
    let mut legacy_words = vec![0_u64; 32_768];
    legacy_words[0] = 1;
    persisted["settledProviderTurnFilter"] = json!({"words": legacy_words});
    persisted["ambiguousTurnStartPending"] = Value::Bool(true);
    fs::write(&state_path, serde_json::to_vec_pretty(&persisted).unwrap())
        .expect("write legacy-filtered ambiguous state");

    let mut recovered = CodexCommandExecutor::new(&directory);
    assert!(recovered
        .execute(&command(
            "suspend-rejected",
            99,
            "runner.suspend",
            json!({})
        ))
        .is_err());
    let events = recovered
        .retained_events()
        .expect("legacy ambiguous facts remain observable without launch");
    let diagnostic = events
        .iter()
        .find(|event| {
            event.event_type == "harness.diagnostic"
                && event.payload["code"] == "legacy_provider_turn_epoch_ambiguous"
        })
        .expect("legacy ambiguous recovery emits a terminal diagnostic");
    assert_eq!(diagnostic.payload["ambiguousStartPending"], true);
    assert_eq!(diagnostic.payload["providerReportedActive"], false);
    let closed: Value =
        serde_json::from_slice(&fs::read(&state_path).expect("read closed legacy ambiguous state"))
            .expect("parse closed legacy ambiguous state");
    assert_eq!(closed["lifecycle"], "closed");
    assert!(closed["activeProviderTurnId"].is_null());
    assert_eq!(closed["ambiguousTurnStartPending"], false);
    assert!(!closed["settledProviderTurnFilter"]["words"]
        .as_array()
        .expect("legacy filter remains durable evidence")
        .is_empty());
    assert_eq!(call_count(&directory, "turn/start"), 0);

    assert!(
        recovered.shutdown().is_err(),
        "failed ambiguous startup remains fenced"
    );
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn legacy_full_ended_epoch_reconciles_before_idle_rollover() {
    let directory = temporary_directory("legacy-full-ended-recovery");
    let config = provider_config(&directory, &["--hold-turn"]);
    let mut first = CodexCommandExecutor::new(&directory);
    first
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config}),
        ))
        .expect("prepare Codex provider");
    first
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open Codex session");
    first
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Let this legacy turn end while runnerd is away."}),
        ))
        .expect("start held provider turn");
    first.shutdown().expect("stop first provider process");
    drop(first);

    let state_path = directory.join("codex-provider-state.json");
    let mut persisted: Value =
        serde_json::from_slice(&fs::read(&state_path).expect("read active provider state"))
            .expect("parse active provider state");
    persisted["settledProviderTurnIds"] = Value::Array(
        (0..4_096)
            .map(|index| Value::String(format!("legacy-provider-turn-{index}")))
            .collect(),
    );
    fs::write(&state_path, serde_json::to_vec_pretty(&persisted).unwrap())
        .expect("write full legacy provider epoch");
    fs::write(
        directory.join("fake-state.json"),
        serde_json::to_vec_pretty(&json!({"threadId": "codex-thread-1"})).unwrap(),
    )
    .expect("mark the provider turn ended while runnerd was away");

    let mut recovered = CodexCommandExecutor::new(&directory);
    let events = recovered
        .poll_events()
        .expect("reconcile an ended turn from a full legacy epoch");
    assert!(events.iter().any(|event| event.event_type == "turn.failed"));
    let reconciled: Value =
        serde_json::from_slice(&fs::read(&state_path).expect("read reconciled legacy state"))
            .expect("parse reconciled legacy state");
    assert_eq!(reconciled["lifecycle"], "session_open");
    assert!(reconciled["activeProviderTurnId"].is_null());
    assert_eq!(
        reconciled["settledProviderTurnIds"]
            .as_array()
            .unwrap()
            .len(),
        4_096
    );

    recovered
        .execute(&command(
            "replacement-turn",
            4,
            "turn.start",
            json!({"text": "Start only after the idle epoch rolls over."}),
        ))
        .expect("roll over the idle full epoch and start replacement work");
    let rolled: Value =
        serde_json::from_slice(&fs::read(&state_path).expect("read rolled legacy state"))
            .expect("parse rolled legacy state");
    assert!(rolled["settledProviderTurnIds"]
        .as_array()
        .expect("rolled exact identities remain an array")
        .is_empty());
    assert!(rolled["settledProviderTurnFilter"]["words"]
        .as_array()
        .expect("rolled filter remains valid")
        .is_empty());
    assert_eq!(call_count(&directory, "turn/start"), 2);

    recovered.shutdown().expect("stop rolled provider process");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn codex_resume_rejects_an_oversized_active_turn_identity() {
    let directory = temporary_directory("resume-oversized-active-turn-id");
    let config = provider_config(&directory, &[]);
    fs::write(
        directory.join("fake-state.json"),
        serde_json::to_vec_pretty(&json!({
            "threadId": "codex-thread-1",
            "activeTurnId": "x".repeat(241),
        }))
        .unwrap(),
    )
    .expect("write fake provider state with an oversized active identity");

    let error = CodexProvider::start(&config, Some("codex-thread-1"))
        .err()
        .expect("reject an oversized recovered provider turn identity");
    assert!(error.to_string().contains("invalid turn.id"));

    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn provider_exit_preserves_and_reconciles_the_active_turn() {
    let directory = temporary_directory("exit-active-turn");
    let config = provider_config(&directory, &["--exit-after-turn-start"]);
    let mut executor = CodexCommandExecutor::new(&directory);
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config}),
        ))
        .expect("prepare Codex provider");
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open Codex session");
    executor
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Keep the native turn active while the provider exits."}),
        ))
        .expect("start provider turn");

    let mut provider_exit_seen = false;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while std::time::Instant::now() < deadline {
        provider_exit_seen |= poll_and_ack(&mut executor)
            .expect("poll provider exit")
            .iter()
            .any(|event| event.event_type == "session.failed");
        if provider_exit_seen {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    assert!(provider_exit_seen);
    let persisted: Value = serde_json::from_slice(
        &fs::read(directory.join("codex-provider-state.json"))
            .expect("read provider state after exit"),
    )
    .expect("parse provider state after exit");
    assert_eq!(persisted["lifecycle"], "provider_exited");
    assert_eq!(persisted["activeProviderTurnId"], "provider-turn-1");

    let interrupted = executor
        .execute(&command("interrupt", 4, "turn.interrupt", json!({})))
        .expect("interrupt reconciled provider turn");
    assert_eq!(interrupted.result["status"], "interrupt_requested");
    assert_eq!(call_count(&directory, "thread/resume"), 1);
    assert_eq!(call_count(&directory, "thread/read"), 1);
    assert_eq!(call_count(&directory, "turn/interrupt"), 1);

    let mut terminal_seen = false;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while std::time::Instant::now() < deadline {
        terminal_seen |= poll_and_ack(&mut executor)
            .expect("poll reconciled interruption")
            .iter()
            .any(|event| event.event_type == "turn.interrupted");
        if terminal_seen {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    assert!(terminal_seen);
    executor.shutdown().expect("stop resumed provider process");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn receipt_limit_retries_at_capacity_pending_stop_through_authoritative_terminal() {
    let _receipt_limit_test = lock_receipt_limit_test();
    let directory = temporary_directory("receipt-limit-interrupt-failure");
    let config = provider_config(
        &directory,
        &[
            "--require-dynamic-tool",
            "--hold-turn",
            "--emit-tool-call-on-resume",
            "--fail-first-interrupt",
            "--accept-interrupt-without-terminal-once",
        ],
    );
    let runner_config = durable_config(&directory);
    let mut first = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    first
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({
                "provider": config,
                "authorizedTools": task_context_tool_set(),
            }),
        ))
        .expect("prepare Codex provider");
    first
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open Codex session");
    first
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Advance an at-capacity pending receipt-limit interruption."}),
        ))
        .expect("start held provider turn");
    drop(first);

    saturate_provider_tool_receipts(&directory);
    let saturated_bridge = read_receipt_limit_state(&directory)["toolBridge"].clone();
    seed_pending_receipt_limit_retry(&directory);

    let mut recovered = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    let mut emitted = wait_for_executor_event_batch(&mut recovered, "session.resumed");
    assert!(emitted.iter().any(|event| {
        event.event_type == "session.resumed" && event.payload["provider"] == "codex"
    }));
    assert_eq!(call_count(&directory, "tool-response:failure"), 1);
    assert_eq!(call_count(&directory, "turn/interrupt"), 1);
    let failed_attempt = read_receipt_limit_state(&directory);
    assert_at_capacity_receipts_preserved_by_stop(&failed_attempt["toolBridge"], &saturated_bridge);
    assert_eq!(failed_attempt["receiptLimitInterruptPending"], true);
    assert_eq!(failed_attempt["receiptLimitInterruptAccepted"], false);
    assert_eq!(failed_attempt["receiptLimitInterruptAttempts"], 1);
    assert_eq!(
        failed_attempt["receiptLimitInterruptDeadlineUnixMs"],
        json!(u64::MAX)
    );
    let process_generation = failed_attempt["providerProcessGeneration"].clone();
    let resumed_calls = call_count(&directory, "thread/resume");

    emitted.extend(poll_and_ack(&mut recovered).expect("retry the first failed interrupt"));
    assert_eq!(call_count(&directory, "turn/interrupt"), 2);
    let accepted_attempt = read_receipt_limit_state(&directory);
    assert_eq!(call_count(&directory, "tool-response:failure"), 1);
    assert_at_capacity_receipts_preserved_by_stop(
        &accepted_attempt["toolBridge"],
        &saturated_bridge,
    );
    assert_eq!(accepted_attempt["receiptLimitInterruptPending"], true);
    assert_eq!(accepted_attempt["receiptLimitInterruptAccepted"], true);
    assert_eq!(accepted_attempt["receiptLimitInterruptAttempts"], 2);
    assert_eq!(
        accepted_attempt["receiptLimitInterruptDeadlineUnixMs"],
        json!(u64::MAX)
    );
    assert_eq!(
        accepted_attempt["providerProcessGeneration"],
        process_generation
    );
    assert!(!emitted.iter().any(|event| {
        event.event_type == "turn.interrupted" || event.event_type == "turn.failed"
    }));

    emitted.extend(wait_for_executor_event_batch(
        &mut recovered,
        "turn.interrupted",
    ));
    let interrupted = emitted
        .iter()
        .find(|event| event.event_type == "turn.interrupted")
        .expect("the third actual RPC must produce its authoritative terminal");
    assert_eq!(interrupted.payload["provider"], "codex");
    assert_ne!(
        interrupted.payload["code"],
        "semantic_tool_turn_receipt_limit_interrupt_deadline"
    );
    assert!(!emitted
        .iter()
        .any(|event| event.event_type == "turn.failed"));
    assert_eq!(call_count(&directory, "turn/interrupt"), 3);
    assert_eq!(call_count(&directory, "tool-response:failure"), 1);
    assert_eq!(call_count(&directory, "thread/resume"), resumed_calls);
    let settled = read_receipt_limit_state(&directory);
    assert_eq!(settled["providerProcessGeneration"], process_generation);
    assert_eq!(settled["lifecycle"], "session_open");
    assert!(settled["activeProviderTurnId"].is_null());
    assert_eq!(settled["receiptLimitInterruptPending"], false);
    assert_eq!(settled["receiptLimitInterruptAccepted"], false);
    assert_eq!(settled["receiptLimitInterruptAttempts"], 0);
    assert!(settled["receiptLimitInterruptDeadlineUnixMs"].is_null());

    recovered.shutdown().expect("stop recovered provider");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn receipt_limit_retry_preserves_a_turn_settled_during_provider_recovery() {
    let _receipt_limit_test = lock_receipt_limit_test();
    let directory = temporary_directory("receipt-limit-recovered-settlement");
    let config = provider_config(
        &directory,
        &[
            "--require-dynamic-tool",
            "--hold-turn",
            "--emit-tool-call-on-resume",
            "--fail-first-interrupt",
        ],
    );
    let runner_config = durable_config(&directory);
    let mut first = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    first
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({
                "provider": config,
                "authorizedTools": task_context_tool_set(),
            }),
        ))
        .expect("prepare Codex provider");
    first
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open Codex session");
    first
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Recover an at-capacity pending stop settled by its provider."}),
        ))
        .expect("start held provider turn");
    drop(first);

    saturate_provider_tool_receipts(&directory);
    let saturated_bridge = read_receipt_limit_state(&directory)["toolBridge"].clone();
    seed_pending_receipt_limit_retry(&directory);

    let mut recovered = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    let mut emitted = wait_for_executor_event_batch(&mut recovered, "session.resumed");
    assert!(emitted.iter().any(|event| {
        event.event_type == "session.resumed" && event.payload["provider"] == "codex"
    }));
    assert_eq!(call_count(&directory, "tool-response:failure"), 1);
    assert_eq!(call_count(&directory, "turn/interrupt"), 1);
    let pending = read_receipt_limit_state(&directory);
    assert_at_capacity_receipts_preserved_by_stop(&pending["toolBridge"], &saturated_bridge);
    assert_eq!(pending["receiptLimitInterruptPending"], true);
    assert_eq!(pending["receiptLimitInterruptAccepted"], false);
    assert_eq!(pending["receiptLimitInterruptAttempts"], 1);
    assert_eq!(
        pending["receiptLimitInterruptDeadlineUnixMs"],
        json!(u64::MAX)
    );

    // Lose the live transport while retaining its durable interruption retry,
    // then model the provider settling the turn before runnerd reconnects.
    recovered
        .shutdown()
        .expect("stop the provider before retry recovery");
    let fake_state_path = directory.join("fake-state.json");
    let mut fake_state: Value =
        serde_json::from_slice(&fs::read(&fake_state_path).expect("read fake provider state"))
            .expect("parse fake provider state");
    fake_state["activeTurnId"] = Value::Null;
    fs::write(
        &fake_state_path,
        serde_json::to_vec_pretty(&fake_state).unwrap(),
    )
    .expect("settle the fake provider turn before recovery");

    emitted.extend(
        poll_and_ack(&mut recovered)
            .expect("an already-settled retry must preserve the recovered terminal state"),
    );
    assert!(emitted.iter().any(|event| {
        event.event_type == "session.reconciled" && event.payload["activeProviderTurnId"].is_null()
    }));
    assert_eq!(
        call_count(&directory, "turn/interrupt"),
        1,
        "an already-settled recovered turn must not receive another interrupt RPC"
    );

    let persisted: Value = serde_json::from_slice(
        &fs::read(directory.join("codex-provider-state.json"))
            .expect("read reconciled provider state"),
    )
    .expect("parse reconciled provider state");
    assert!(persisted["activeProviderTurnId"].is_null());
    assert_eq!(persisted["receiptLimitInterruptPending"], false);
    assert_eq!(persisted["receiptLimitInterruptAccepted"], false);
    assert_eq!(persisted["receiptLimitInterruptAttempts"], 0);
    assert!(persisted["receiptLimitInterruptDeadlineUnixMs"].is_null());

    recovered.shutdown().expect("stop recovered provider");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn receipt_limit_recovers_at_capacity_pending_stop_after_expired_unaccepted_checkpoint() {
    let _receipt_limit_test = lock_receipt_limit_test();
    let directory = temporary_directory("receipt-limit-expired-unaccepted");
    let config = provider_config(
        &directory,
        &[
            "--require-dynamic-tool",
            "--hold-turn",
            "--emit-tool-call-on-resume",
            "--fail-first-interrupt",
        ],
    );
    let runner_config = durable_config(&directory);
    let mut first = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    first
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({
                "provider": config, "authorizedTools": task_context_tool_set(),
            }),
        ))
        .expect("prepare Codex provider");
    first
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open Codex session");
    first
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Recover an at-capacity pending stop, then expire its unaccepted interruption."}),
        ))
        .expect("start held provider turn");
    drop(first);
    saturate_provider_tool_receipts(&directory);
    let saturated_bridge = read_receipt_limit_state(&directory)["toolBridge"].clone();
    seed_pending_receipt_limit_retry(&directory);

    let mut recovered = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    let mut emitted = wait_for_executor_event_batch(&mut recovered, "session.resumed");
    assert_eq!(call_count(&directory, "tool-response:failure"), 1);
    assert_eq!(call_count(&directory, "turn/interrupt"), 1);
    let pending = read_receipt_limit_state(&directory);
    assert_at_capacity_receipts_preserved_by_stop(&pending["toolBridge"], &saturated_bridge);
    assert_eq!(pending["receiptLimitInterruptPending"], true);
    assert_eq!(pending["receiptLimitInterruptAccepted"], false);
    assert_eq!(pending["receiptLimitInterruptAttempts"], 1);
    assert_eq!(
        pending["receiptLimitInterruptDeadlineUnixMs"],
        json!(u64::MAX)
    );
    recovered
        .shutdown()
        .expect("stop the transport before explicitly expiring its deadline");
    drop(recovered);
    let before_edit = read_receipt_limit_state(&directory);
    assert!(
        before_edit == pending,
        "shutdown must preserve the pending checkpoint"
    );
    let mut expired = before_edit.clone();
    expired["receiptLimitInterruptDeadlineUnixMs"] = json!(1);
    let mut reverse = expired.clone();
    reverse["receiptLimitInterruptDeadlineUnixMs"] =
        before_edit["receiptLimitInterruptDeadlineUnixMs"].clone();
    assert!(
        reverse == before_edit,
        "expiry must change only the existing deadline field"
    );
    fs::write(
        directory.join("codex-provider-state.json"),
        serde_json::to_vec_pretty(&expired).unwrap(),
    )
    .expect("write explicitly expired unaccepted checkpoint");

    let mut recovered = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    emitted.extend(wait_for_executor_event_batch(&mut recovered, "turn.failed"));
    let failed = emitted
        .iter()
        .find(|event| event.event_type == "turn.failed")
        .expect("the expired unaccepted stop must fail conservatively");
    assert_eq!(
        failed.payload["code"],
        "semantic_tool_turn_receipt_limit_interrupt_unconfirmed"
    );
    assert_eq!(failed.payload["interruptAccepted"], false);
    assert_eq!(failed.payload["providerTerminalObserved"], false);
    assert!(!emitted
        .iter()
        .any(|event| event.event_type == "turn.interrupted"));
    assert_eq!(call_count(&directory, "turn/interrupt"), 1);
    let settled = read_receipt_limit_state(&directory);
    assert_eq!(settled["lifecycle"], "closed");
    assert!(settled["activeProviderTurnId"].is_null());
    assert_eq!(settled["receiptLimitInterruptPending"], false);
    assert_eq!(settled["receiptLimitInterruptAccepted"], false);
    assert_eq!(settled["receiptLimitInterruptAttempts"], 0);
    assert!(settled["receiptLimitInterruptDeadlineUnixMs"].is_null());
    recovered.shutdown().expect("stop closed provider");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn receipt_limit_accepts_a_terminal_after_the_initial_interrupt_deadline() {
    let _receipt_limit_test = lock_receipt_limit_test();
    let directory = temporary_directory("receipt-limit-delayed-terminal");
    let config = provider_config(
        &directory,
        &[
            "--require-dynamic-tool",
            "--hold-turn",
            "--emit-tool-call-on-resume",
            "--interrupt-terminal-delay-ms",
            "2100",
        ],
    );
    let runner_config = durable_config(&directory);
    let mut first = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    first
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({
                "provider": config,
                "authorizedTools": task_context_tool_set(),
            }),
        ))
        .expect("prepare Codex provider");
    first
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open Codex session");
    first
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Accept a delayed authoritative interruption."}),
        ))
        .expect("start held provider turn");
    drop(first);
    saturate_provider_tool_receipts(&directory);

    let mut recovered = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    let mut emitted = Vec::new();
    for _ in 0..4_096 {
        emitted.extend(
            poll_and_ack(&mut recovered)
                .expect("a delayed accepted interrupt must remain durably pollable"),
        );
        if emitted
            .iter()
            .any(|event| event.event_type == "turn.interrupted")
        {
            break;
        }
    }
    assert!(
        emitted
            .iter()
            .any(|event| event.event_type == "turn.interrupted"),
        "the delayed provider terminal must remain authoritative after two seconds"
    );
    assert!(!emitted.iter().any(|event| {
        event.event_type == "turn.interrupted"
            && event.payload["code"] == "semantic_tool_turn_receipt_limit_interrupt_deadline"
    }));
    assert!(
        !emitted.iter().any(|event| {
            event.event_type == "turn.failed"
                && event.payload["code"] == "semantic_tool_turn_receipt_limit_interrupt_unconfirmed"
        }),
        "fast provider polls must not replace a delayed terminal with fallback failure"
    );

    recovered.shutdown().expect("stop recovered provider");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn receipt_limit_polls_an_authoritative_terminal_with_unacknowledged_events() {
    let _receipt_limit_test = lock_receipt_limit_test();
    let directory = temporary_directory("receipt-limit-terminal-with-unacked-events");
    let config = provider_config(
        &directory,
        &[
            "--require-dynamic-tool",
            "--hold-turn",
            "--emit-tool-call-on-resume",
            "--accept-interrupt-without-terminal-once",
        ],
    );
    let runner_config = durable_config(&directory);
    let mut first = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    first
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({
                "provider": config,
                "authorizedTools": task_context_tool_set(),
            }),
        ))
        .expect("prepare Codex provider");
    first
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open Codex session");
    first
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Retain the receipt-limit diagnostic until terminal polling."}),
        ))
        .expect("start held provider turn");
    drop(first);
    saturate_provider_tool_receipts(&directory);

    let mut recovered = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    let deadline = event_deadline();
    let pending = loop {
        let events = recovered
            .poll_events()
            .expect("begin the durable receipt-limit stop");
        if events.iter().any(|event| {
            event.event_type == "harness.diagnostic"
                && event.payload["code"] == "semantic_tool_turn_receipt_limit"
        }) {
            break events;
        }
        assert!(
            events.is_empty()
                || events
                    .iter()
                    .all(|event| event.event_type == "session.resumed" || (event.event_type == "harness.diagnostic" && event.payload["code"] == "provider_startup_ownership" && matches!(event.payload["startup"]["phase"].as_str(), Some("intent" | "spawned")))),
            "only recovery lifecycle and exact startup facts may precede the receipt-limit diagnostic"
        );
        recovered
            .acknowledge_events(events.len())
            .expect("acknowledge recovery lifecycle events before receipt-limit polling");
        assert!(
            std::time::Instant::now() < deadline,
            "the durable receipt-limit diagnostic must become observable"
        );
        if events.is_empty() {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
    };
    assert!(pending.iter().any(|event| {
        event.event_type == "harness.diagnostic"
            && event.payload["code"] == "semantic_tool_turn_receipt_limit"
    }));
    assert!(!pending
        .iter()
        .any(|event| event.event_type == "turn.interrupted"));

    recovered
        .maintain_backpressured_provider()
        .expect("observe the provider terminal while controller ACK debt gates ordinary polling");
    let persisted: Value =
        serde_json::from_slice(&fs::read(directory.join("codex-provider-state.json")).unwrap())
            .unwrap();
    assert_eq!(persisted["receiptLimitInterruptPending"], false);
    assert_eq!(persisted["lifecycle"], "session_open");
    let terminal = recovered
        .poll_events()
        .expect("retained authoritative terminal remains available after maintenance");
    assert_eq!(&terminal[..pending.len()], pending.as_slice());
    assert!(terminal.iter().any(|event| {
        event.event_type == "turn.interrupted" && event.payload.get("code").is_none()
    }));
    assert!(!terminal.iter().any(|event| {
        event.event_type == "turn.interrupted"
            && event.payload["code"] == "semantic_tool_turn_receipt_limit_interrupt_deadline"
    }));
    recovered
        .acknowledge_events(terminal.len())
        .expect("acknowledge the diagnostic and authoritative terminal together");

    recovered.shutdown().expect("stop recovered provider");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn pending_runtime_request_count_limit_rejects_the_overflowing_request() {
    let directory = temporary_directory("runtime-request-count-limit");
    let config = provider_config(
        &directory,
        &[
            "--hold-turn",
            "--accept-interrupt-without-terminal",
            "--flood-runtime-requests-on-interrupt",
        ],
    );
    let mut provider = CodexProvider::start(&config, None).expect("start Codex provider");
    provider
        .start_turn("Bound pending runtime requests by count.", &config.cwd)
        .expect("start held provider turn");
    provider
        .interrupt_turn()
        .expect("request the runtime-request flood");

    let deadline = event_deadline();
    let mut accepted = 0;
    let mut rejected_at_capacity = false;
    while !rejected_at_capacity && std::time::Instant::now() < deadline {
        match provider
            .poll()
            .expect("the pending runtime-request count remains pollable")
        {
            Some(CodexProviderEvent::RuntimeRequest { .. }) => accepted += 1,
            Some(CodexProviderEvent::Notification { method, params })
                if method == "warning"
                    && params["message"]
                        == "rejected a Codex runtime request at the bounded pending-input limit" =>
            {
                rejected_at_capacity = true;
            }
            None => std::thread::sleep(std::time::Duration::from_millis(1)),
            _ => {}
        }
    }
    assert_eq!(accepted, 128);
    assert!(
        rejected_at_capacity,
        "production rejects the 129th pending runtime request"
    );

    provider.shutdown().expect("stop Codex provider");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn receipt_limit_polling_bounds_and_rejects_runtime_request_floods() {
    let _receipt_limit_test = lock_receipt_limit_test();
    let directory = temporary_directory("receipt-limit-runtime-request-flood");
    let config = provider_config(
        &directory,
        &[
            "--require-dynamic-tool",
            "--hold-turn",
            "--emit-tool-call-on-resume",
            "--accept-interrupt-without-terminal",
            "--flood-large-runtime-requests-on-interrupt",
        ],
    );
    let runner_config = durable_config(&directory);
    let mut first = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    first
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({
                "provider": config,
                "authorizedTools": task_context_tool_set(),
            }),
        ))
        .expect("prepare Codex provider");
    first
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open Codex session");
    first
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Bound runtime requests while stopping this turn."}),
        ))
        .expect("start held provider turn");
    drop(first);
    saturate_provider_tool_receipts(&directory);

    let mut recovered = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    let deadline = event_deadline();
    let mut rejected_at_capacity = false;
    while !rejected_at_capacity && std::time::Instant::now() < deadline {
        let events = recovered
            .poll_events()
            .expect("runtime-request cleanup remains bounded across repeated polls");
        assert!(events.len() <= 128);
        rejected_at_capacity = events.iter().any(|event| {
            event.event_type == "provider.notice.recorded"
                && event.payload["summary"]
                    == "rejected a Codex runtime request at the bounded pending-input limit"
        });
        recovered
            .acknowledge_events(events.len())
            .expect("advance the bounded durable event prefix");
        if events.is_empty() {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
    }
    assert!(
        rejected_at_capacity,
        "production records that requests above the pending count/byte envelope were rejected"
    );

    recovered.shutdown().expect("stop recovered provider");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn receipt_limit_synthesizes_interrupted_after_an_accepted_terminal_deadline() {
    let _receipt_limit_test = lock_receipt_limit_test();
    let directory = temporary_directory("receipt-limit-missing-terminal");
    let config = provider_config(
        &directory,
        &[
            "--require-dynamic-tool",
            "--hold-turn",
            "--emit-tool-call-on-resume",
            "--accept-interrupt-without-terminal",
        ],
    );
    let runner_config = durable_config(&directory);
    let mut first = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    first
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({
                "provider": config,
                "authorizedTools": task_context_tool_set(),
            }),
        ))
        .expect("prepare Codex provider");
    first
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open Codex session");
    first
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Bound a missing interrupt terminal."}),
        ))
        .expect("start held provider turn");
    drop(first);
    saturate_provider_tool_receipts(&directory);

    let mut recovered = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    let mut emitted = Vec::new();
    for _ in 0..8 {
        emitted.extend(
            poll_and_ack(&mut recovered)
                .expect("receipt-limit fallback must remain durably pollable"),
        );
        if call_count(&directory, "turn/interrupt") == 3 {
            break;
        }
    }
    assert!(!emitted
        .iter()
        .any(|event| event.event_type == "turn.failed"));
    recovered
        .shutdown()
        .expect("pause the provider before expiring its durable deadline");
    drop(recovered);

    let state_path = directory.join("codex-provider-state.json");
    let mut persisted: Value =
        serde_json::from_slice(&fs::read(&state_path).expect("read pending receipt-limit state"))
            .expect("parse pending receipt-limit state");
    persisted["receiptLimitInterruptDeadlineUnixMs"] = json!(1);
    fs::write(&state_path, serde_json::to_vec_pretty(&persisted).unwrap())
        .expect("expire the durable receipt-limit deadline");

    let mut recovered = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    for _ in 0..4 {
        emitted.extend(
            poll_and_ack(&mut recovered)
                .expect("expired receipt-limit fallback must remain durably pollable"),
        );
        if emitted
            .iter()
            .any(|event| event.event_type == "turn.interrupted")
        {
            break;
        }
    }
    let interrupted = emitted
        .iter()
        .find(|event| event.event_type == "turn.interrupted")
        .expect("the bounded accepted path must synthesize an interrupted turn");
    assert_eq!(
        interrupted.payload["code"],
        "semantic_tool_turn_receipt_limit_interrupt_deadline"
    );
    assert_eq!(interrupted.payload["interruptAccepted"], true);
    assert_eq!(interrupted.payload["providerTerminalObserved"], false);
    assert!(!emitted
        .iter()
        .any(|event| event.event_type == "turn.failed"));
    assert_eq!(call_count(&directory, "turn/interrupt"), 3);

    let persisted: Value = serde_json::from_slice(
        &fs::read(directory.join("codex-provider-state.json"))
            .expect("read bounded receipt-limit state"),
    )
    .expect("parse bounded receipt-limit state");
    assert_eq!(persisted["lifecycle"], "closed");
    assert!(persisted["activeProviderTurnId"].is_null());
    assert_eq!(persisted["receiptLimitInterruptPending"], false);
    assert_eq!(persisted["receiptLimitInterruptAttempts"], 0);
    assert!(persisted["receiptLimitInterruptDeadlineUnixMs"].is_null());

    let resume_calls = call_count(&directory, "thread/resume");
    poll_and_ack(&mut recovered).expect("closed fallback stays pollable");
    let mut reconnected = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    poll_and_ack(&mut reconnected).expect("closed fallback stays pollable after reconnect");
    assert_eq!(call_count(&directory, "thread/resume"), resume_calls);
    reconnected
        .shutdown()
        .expect("closed reconnect has no provider to stop");

    recovered
        .shutdown()
        .expect("bounded fallback stopped provider");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn unacknowledged_provider_events_survive_executor_restart() {
    let directory = temporary_directory("pending-event-recovery");
    let config = provider_config(&directory, &["--emit-question"]);
    let mut first = CodexCommandExecutor::new(&directory);
    first
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config}),
        ))
        .expect("prepare Codex provider");
    first
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open Codex session");
    first
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Emit a durable question."}),
        ))
        .expect("start provider turn");

    let mut retained = None;
    for _ in 0..32 {
        let events = first.poll_events().expect("poll provider events");
        if events
            .iter()
            .any(|event| event.event_type == "runtime_request.created")
        {
            retained = Some(events);
            break;
        }
        first
            .acknowledge_events(events.len())
            .expect("acknowledge events before the question");
    }
    let retained = retained.expect("observe a durable runtime request");
    first.shutdown().expect("stop first provider process");
    drop(first);

    let mut recovered = CodexCommandExecutor::new(&directory);
    let replayed = recovered
        .poll_events()
        .expect("reload unacknowledged provider events");
    assert_eq!(&replayed[..retained.len()], retained.as_slice());
    recovered
        .acknowledge_events(replayed.len())
        .expect("acknowledge reloaded provider events");
    recovered
        .shutdown()
        .expect("stop recovered provider process");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn durable_backend_rejects_a_runtime_response_after_terminal_settlement() {
    let directory = temporary_directory("durable-delayed-question-response");
    let config = provider_config(&directory, &["--question-before-failed-turn"]);
    let mut executor = CodexCommandExecutor::new(&directory);
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config}),
        ))
        .expect("prepare provider");
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open provider session");
    executor
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Ask and then fail."}),
        ))
        .expect("start provider turn");

    let mut request_id = None;
    let mut terminal_seen = false;
    for _ in 0..16 {
        for event in poll_and_ack(&mut executor).expect("poll question and terminal") {
            if event.event_type == "runtime_request.created" {
                request_id = event
                    .payload
                    .pointer("/request/requestId")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
            }
            terminal_seen |= event.event_type == "turn.failed";
        }
        if request_id.is_some() && terminal_seen {
            break;
        }
    }
    let request_id = request_id.expect("observe the durable runtime request id");
    assert!(terminal_seen);
    let error = executor
        .execute(&command(
            "resolve",
            4,
            "request.resolve",
            json!({
                "requestId": request_id,
                "response": {
                    "schema": "paperclip.question_response.v1",
                    "answers": {"environment": {"selectedOptionIds": ["option-1"]}}
                }
            }),
        ))
        .expect_err("terminal runtime requests must fail closed");
    assert!(error.to_string().contains("outside an active turn"));

    executor.shutdown().expect("stop provider process");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn structured_question_round_trips_through_the_normalized_backend() {
    let directory = temporary_directory("questions");
    let config = provider_config(&directory, &["--emit-question"]);
    let mut executor = CodexCommandExecutor::new(&directory);
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config}),
        ))
        .expect("prepare provider");
    let _opened = executor
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open provider session");
    let started = executor
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Ask for deployment input."}),
        ))
        .expect("start provider turn");
    assert_eq!(started.events.len(), 1);
    assert_eq!(started.events[0].0, "turn.accepted");

    let mut question_set = None;
    let mut request_id = None;
    let mut provider_started_events = 0;
    let question_deadline = event_deadline();
    while std::time::Instant::now() < question_deadline {
        for event in poll_and_ack(&mut executor).expect("poll question") {
            provider_started_events += usize::from(event.event_type == "turn.started");
            if event.event_type == "runtime_request.created" {
                assert_eq!(
                    event.payload["request"]["schema"],
                    "paperclip.runtime_request.v2"
                );
                question_set = event.payload.pointer("/request/input").cloned();
                request_id = event
                    .payload
                    .pointer("/request/requestId")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
            }
        }
        if question_set.is_some() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    let question_set = question_set.expect("normalized question set is emitted");
    let request_id = request_id.expect("normalized request id is emitted");
    assert_eq!(provider_started_events, 1);
    assert_eq!(question_set["schema"], "paperclip.question_set.v1");
    assert_eq!(
        question_set["questions"][0]["options"][0]["label"],
        "Staging"
    );

    #[cfg(unix)]
    struct PausedTestProvider(u64);
    #[cfg(unix)]
    impl Drop for PausedTestProvider {
        fn drop(&mut self) {
            let _ = std::process::Command::new("kill")
                .args(["-CONT", "--", &self.0.to_string()])
                .output();
        }
    }
    // Deterministically put the child behind the consumer's immediate polls.
    // Resuming this exact fixture PID is also guaranteed on assertion unwind.
    #[cfg(unix)]
    let paused_provider = {
        let pid = _opened.result["processId"].as_u64().unwrap();
        assert!(std::process::Command::new("kill")
            .args(["-STOP", "--", &pid.to_string()])
            .output()
            .unwrap()
            .status
            .success());
        PausedTestProvider(pid)
    };

    executor
        .execute(&command(
            "resolve",
            4,
            "request.resolve",
            json!({
                "requestId": request_id,
                "response": {
                    "schema": "paperclip.question_response.v1",
                    "answers": {"environment": {"selectedOptionIds": ["option-1"]}}
                }
            }),
        ))
        .expect("deliver normalized response");
    #[cfg(unix)]
    {
        for _ in 0..16 {
            assert!(!poll_and_ack(&mut executor)
                .expect("poll while the exact provider is paused")
                .iter()
                .any(|event| event.event_type == "turn.completed"));
        }
        drop(paused_provider);
    }
    let completed = wait_for_executor_event(&mut executor, "turn.completed");
    assert_eq!(completed.event_type, "turn.completed");
    executor.shutdown().expect("stop provider process");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn codex_completion_emits_the_bound_result_before_the_terminal_event() {
    let directory = temporary_directory("completion-contract");
    let config = provider_config(&directory, &[]);
    let mut executor = CodexCommandExecutor::new(&directory);
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({
                "provider": config,
                "completionContract": {
                    "revision": "sha256:test-contract",
                    "criterionIds": ["criterion_test_task"]
                }
            }),
        ))
        .expect("prepare provider with completion contract");
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open provider session");
    executor
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Complete the fake native run."}),
        ))
        .expect("start provider turn");

    let mut emitted = Vec::new();
    for _ in 0..32 {
        emitted.extend(poll_and_ack(&mut executor).expect("poll terminal events"));
        if emitted
            .iter()
            .any(|event| event.event_type == "run.terminal")
        {
            break;
        }
    }
    let result_index = emitted
        .iter()
        .position(|event| event.event_type == "run.result.proposed")
        .expect("result proposal is emitted");
    let terminal_index = emitted
        .iter()
        .position(|event| event.event_type == "run.terminal")
        .expect("terminal event is emitted");
    assert!(result_index < terminal_index);
    assert_eq!(
        emitted[result_index].payload["summary"],
        "Codex completed the fake turn."
    );
    assert_eq!(
        emitted[result_index].payload["completionClaim"]["contractRevision"],
        "sha256:test-contract"
    );
    assert_eq!(
        emitted[terminal_index].payload["runTerminalState"],
        "succeeded"
    );

    executor.shutdown().expect("stop provider process");
    fs::remove_dir_all(directory).expect("remove Codex integration-test directory");
}

#[test]
fn rejected_declared_completion_stays_failed_when_the_provider_completes() {
    let schemas = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../protocol/schemas");
    let result_schema: Value =
        serde_json::from_slice(&fs::read(schemas.join("result.schema.json")).unwrap()).unwrap();
    let terminal_schema: Value =
        serde_json::from_slice(&fs::read(schemas.join("terminal.schema.json")).unwrap()).unwrap();
    let stop_reason_schema: Value =
        serde_json::from_slice(&fs::read(schemas.join("stop-reason.schema.json")).unwrap())
            .unwrap();
    let registry = jsonschema::Registry::new()
        .add(
            "https://paperclip.dev/schemas/prp/v1/stop-reason.schema.json",
            stop_reason_schema,
        )
        .unwrap()
        .prepare()
        .unwrap();
    let terminal_validator = jsonschema::options()
        .with_registry(&registry)
        .build(&terminal_schema)
        .unwrap();
    for scenario in ["schema", "summary", "controller", "controller-goal"] {
        let directory = temporary_directory(&format!("rejected-completion-{scenario}"));
        let input = if scenario == "schema" {
            json!({})
        } else {
            json!({
                "schema": "paperclip.run_result.v1",
                "reportedWorkDisposition": "done",
                "summary": if scenario == "summary" { "x".repeat(12_001) } else { "Requested work is ready.".to_owned() },
                "completionClaim": { "contractRevision": "contract-1", "objectiveSatisfied": true,
                    "criteria": [{"criterionId": "output", "status": "satisfied", "evidenceRefs": []}],
                    "remainingWork": [] },
                "evidence": [], "verification": [], "attentionRequests": [], "artifacts": [],
            })
        };
        let input_path = directory.join("finish-input.json");
        fs::write(&input_path, serde_json::to_vec(&input).unwrap()).unwrap();
        let mut config = provider_config(&directory, &["--complete-after-tool-call"]);
        if scenario == "controller-goal" {
            config.args.push("--agent-created-goal-on-open".to_owned());
            config
                .args
                .push("--accounting-tail-after-terminal".to_owned());
        }
        config.args.extend([
            "--terminal-result-file".to_owned(),
            input_path.to_string_lossy().into_owned(),
        ]);
        let operation = AuthorizedTool {
            operation_id: "paperclip_finish".to_owned(),
            version: 1,
            description: "Report completed work.".to_owned(),
            input_schema: result_schema.clone(),
            response_schema: json!({"type": "object"}),
        };
        let authorized = AuthorizedToolSet {
            schema: TOOL_SET_SCHEMA.to_owned(),
            schema_version: 1,
            catalog_digest: authorized_tool_catalog_digest(std::slice::from_ref(&operation))
                .unwrap(),
            operations: vec![operation],
        };
        let mut executor =
            CodexCommandExecutor::with_runner_config(&directory, &durable_config(&directory));
        executor.execute(&command("prepare", 1, "run.prepare", json!({"provider": config,
            "authorizedTools": authorized, "completionContract": {"revision": "contract-1", "criterionIds": ["output"]}}))).unwrap();
        executor
            .execute(&command("open", 2, "session.open", json!({})))
            .unwrap();
        executor
            .execute(&command(
                "turn",
                3,
                "turn.start",
                json!({"text": "Report the local fixture result."}),
            ))
            .unwrap();
        let mut emitted = Vec::new();
        let mut input_calls = 0;
        let deadline = event_deadline();
        while std::time::Instant::now() < deadline {
            let events = poll_and_ack(&mut executor).unwrap();
            for event in &events {
                if event.event_type == "semantic_tool.input" {
                    input_calls += 1;
                    assert!(scenario.starts_with("controller"));
                    executor.execute(&command("reject", 4, "semantic_tool.result", json!({
                        "callId": "terminal-result-call", "operationId": "paperclip_finish", "isError": true,
                        "result": {"error": {"code": "deliverable_missing"}} }))).unwrap();
                }
            }
            emitted.extend(events);
            if emitted
                .iter()
                .any(|event| event.event_type == "run.terminal")
            {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        let emitted_types = emitted
            .iter()
            .map(|event| event.event_type.as_str())
            .collect::<Vec<_>>();
        assert!(
            emitted_types.contains(&"run.terminal"),
            "{scenario}: run did not reach run.terminal; observed {emitted_types:?}"
        );
        let failure = emitted
            .iter()
            .position(|event| event.event_type == "session.failed")
            .unwrap_or_else(|| panic!("{scenario}: no session.failed in {emitted_types:?}"));
        let turn = emitted
            .iter()
            .position(|event| event.event_type == "turn.completed")
            .unwrap();
        let terminal = emitted
            .iter()
            .position(|event| event.event_type == "run.terminal")
            .unwrap();
        assert!(failure < turn && turn < terminal);
        if scenario == "controller-goal" {
            let final_usage = emitted
                .iter()
                .rposition(|event| event.event_type == "usage.reported")
                .unwrap();
            assert!(final_usage < failure && final_usage < turn && final_usage < terminal);
            assert_eq!(emitted[final_usage].payload["runDelta"]["inputTokens"], 120);
            assert_eq!(emitted[final_usage].payload["runDeltaAvailable"], true);
            let settled_goal = emitted
                .iter()
                .rposition(|event| {
                    matches!(
                        event.event_type.as_str(),
                        "session.goal.updated" | "session.goal.snapshot"
                    ) && event.payload["workingNow"] == false
                })
                .unwrap();
            assert!(failure < settled_goal && settled_goal < turn);
        }
        assert_eq!(
            emitted[failure].payload["code"],
            "semantic_completion_rejected"
        );
        assert_eq!(emitted[failure].payload["recoverable"], false);
        assert_eq!(emitted[terminal].payload["runTerminalState"], "failed");
        terminal_validator
            .validate(&emitted[terminal].payload)
            .unwrap();
        assert!(!emitted
            .iter()
            .any(|event| event.event_type == "run.result.proposed"));
        assert_eq!(input_calls, usize::from(scenario.starts_with("controller")));
        assert_eq!(call_count(&directory, "terminal-result:rejected"), 1);
        executor.shutdown().unwrap();
        fs::remove_dir_all(directory).unwrap();
    }
}

#[test]
fn idle_integrity_failure_persists_reconciliation_and_retires_provider() {
    assert_idle_failure_reconciled(false);
}

#[test]
fn idle_resource_limit_persists_reconciliation_and_retires_provider() {
    assert_idle_failure_reconciled(true);
}

fn assert_idle_failure_reconciled(resource_capacity: bool) {
    let directory = temporary_directory(if resource_capacity {
        "idle-capacity"
    } else {
        "idle-integrity"
    });
    let flag = if resource_capacity {
        "--idle-descendant-overflow-on-goal-probe"
    } else {
        "--idle-protocol-failure-on-goal-probe"
    };
    let config = provider_config(&directory, &[flag, "--record-process-start"]);
    let mut prepared = CodexCommandExecutor::new(&directory);
    prepared
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config}),
        ))
        .unwrap();
    drop(prepared);
    let state_path = directory.join("codex-provider-state.json");
    if resource_capacity {
        let mut state: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
        state["descendantThreadIds"] = json!((0..4096)
            .map(|index| format!("descendant-{index}"))
            .collect::<Vec<_>>());
        fs::write(&state_path, serde_json::to_vec(&state).unwrap()).unwrap();
    }
    let mut executor = CodexCommandExecutor::new(&directory);
    let opened = executor
        .execute(&command("open", 2, "session.open", json!({})))
        .unwrap();
    let provider_pid = opened.result["processId"].as_u64().unwrap();
    let before: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    assert!(
        before["activeProviderTurnId"].is_null(),
        "the failure must occur with no dispatched turn"
    );
    let expected_code = if resource_capacity {
        "provider_descendant_capacity_exhausted"
    } else {
        "thread_binding_mismatch"
    };
    let failed = wait_for_executor_event(&mut executor, "turn.failed");
    assert_eq!(failed.payload["code"], expected_code);
    assert_eq!(failed.payload["recoverable"], false);
    let persisted: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    assert_eq!(persisted["lifecycle"], "reconciliation_required");
    assert!(persisted["activeProviderTurnId"].is_null());
    assert_eq!(call_count(&directory, "turn/start"), 0);
    #[cfg(unix)]
    assert!(
        !std::process::Command::new("kill")
            .args(["-0", &provider_pid.to_string()])
            .status()
            .unwrap()
            .success(),
        "provider must be reaped before the failure is returned"
    );
    executor.shutdown().unwrap();
    drop(executor);
    let starts = call_count(&directory, "process-start");
    let mut restored = CodexCommandExecutor::new(&directory);
    for (index, kind) in ["session.open", "turn.start", "run.attach"]
        .iter()
        .enumerate()
    {
        let error = restored
            .execute(&command(
                "denied",
                3 + index as u64,
                kind,
                json!({"text":"Do not retry"}),
            ))
            .expect_err("idle failure must remain fenced after restart");
        assert!(error
            .to_string()
            .contains("requires explicit reconciliation"));
    }
    assert_eq!(call_count(&directory, "process-start"), starts);
    restored.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn durable_integrity_failure_preserves_code_and_stops_provider_authority() {
    let directory = temporary_directory("durable-identity-failure");
    let config = provider_config(
        &directory,
        &[
            "--malformed-error-second-turn-start",
            "--conflicting-ambiguous-second-turn",
        ],
    );
    let mut executor = CodexCommandExecutor::new(&directory);
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config}),
        ))
        .expect("prepare");
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open");
    executor
        .execute(&command(
            "first",
            3,
            "turn.start",
            json!({"text": "Complete the first turn."}),
        ))
        .expect("first turn");
    wait_for_executor_event(&mut executor, "turn.completed");
    executor
        .execute(&command(
            "second",
            4,
            "turn.start",
            json!({"text": "Start replacement work."}),
        ))
        .expect_err("ambiguous response");
    let failed = wait_for_executor_event(&mut executor, "turn.failed");
    assert_eq!(failed.payload["code"], "turn_binding_mismatch");
    assert_eq!(failed.payload["recoverable"], false);
    let persisted: Value =
        serde_json::from_slice(&fs::read(directory.join("codex-provider-state.json")).unwrap())
            .unwrap();
    assert_eq!(persisted["lifecycle"], "reconciliation_required");
    assert_eq!(persisted["completedTurnAuthoritative"], false);
    executor.shutdown().expect("cleanup");
    let mut restored = CodexCommandExecutor::new(&directory);
    let error = restored
        .execute(&command("retry", 5, "turn.start", json!({"text":"Retry"})))
        .expect_err("an integrity failure must also remain fenced after restart");
    assert!(error
        .to_string()
        .contains("requires explicit reconciliation"));
    restored.shutdown().expect("restored cleanup");
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn durable_descendant_lineage_survives_capacity_and_provider_restoration() {
    let directory = temporary_directory("descendant-restoration");
    let config = provider_config(
        &directory,
        &["--descendant-notifications", "--durable-turn-ids"],
    );
    let runner_config = durable_config(&directory);
    let mut first = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    first
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({
                "provider": config, "authorizedTools": task_context_tool_set(),
                "completionContract": {"revision": "lineage-contract", "criterionIds": ["lineage"]}
            }),
        ))
        .unwrap();
    first
        .execute(&command("open", 2, "session.open", json!({})))
        .unwrap();
    first
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Read test context."}),
        ))
        .unwrap();
    let deadline = event_deadline();
    let mut completed = false;
    while std::time::Instant::now() < deadline && !completed {
        for event in poll_and_ack(&mut first).unwrap() {
            assert_ne!(event.event_type, "turn.failed");
            assert_ne!(
                event.payload["classification"], "descendant",
                "expected descendant notifications must not flood harness.diagnostic"
            );
            completed |= event.event_type == "run.terminal";
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    assert!(completed, "descendant run did not complete");
    first.shutdown().unwrap();
    drop(first);

    let state_path = directory.join("codex-provider-state.json");
    let persisted_before_restore: Value =
        serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    let persisted_children = persisted_before_restore["descendantThreadIds"]
        .as_array()
        .expect("persisted descendantThreadIds");
    assert_eq!(persisted_children.len(), 300);

    let mut restored = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    let deadline = event_deadline();
    let mut child_seen = false;
    while std::time::Instant::now() < deadline && !child_seen {
        for event in poll_and_ack(&mut restored).unwrap() {
            assert_ne!(event.event_type, "turn.failed");
            assert_ne!(
                event.event_type, "run.terminal",
                "child completion cannot complete the root"
            );
            assert_ne!(
                event.payload["classification"], "descendant",
                "expected descendant notifications must not flood harness.diagnostic"
            );
            child_seen |= event.event_type == "delegation.completed"
                && event.payload["delegationId"] == "descendant-299"
                && event.payload["children"][0]["result"] == "restored descendant-299 result";
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    assert!(
        child_seen,
        "restoration must recognize an existing child's frames without rediscovery"
    );
    restored.shutdown().unwrap();
    drop(restored);

    // Seed the bounded persisted inventory instead of performing thousands of
    // redundant disk writes, then exercise the real overflow event and fencing.
    let mut persisted: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    persisted["descendantThreadIds"] = json!((0..4096)
        .map(|index| format!("descendant-{index}"))
        .collect::<Vec<_>>());
    persisted["config"]["args"]
        .as_array_mut()
        .unwrap()
        .push(json!("--descendant-overflow"));
    fs::write(&state_path, serde_json::to_vec(&persisted).unwrap()).unwrap();
    let mut bounded = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    bounded
        .execute(&command(
            "bounded-turn",
            4,
            "turn.start",
            json!({"text":"Continue bounded child work."}),
        ))
        .unwrap();
    let deadline = event_deadline();
    let mut capacity_failed = false;
    while std::time::Instant::now() < deadline && !capacity_failed {
        for event in poll_and_ack(&mut bounded).unwrap() {
            if event.event_type == "turn.failed" {
                assert_eq!(
                    event.payload["code"],
                    "provider_descendant_capacity_exhausted"
                );
                assert_eq!(
                    event.payload["error"]["classification"],
                    "resource_capacity"
                );
                capacity_failed = true;
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    assert!(
        capacity_failed,
        "capacity exhaustion must become a specific durable recovery reason"
    );
    let persisted: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    assert_eq!(
        persisted["descendantThreadIds"].as_array().unwrap().len(),
        4096
    );
    assert_eq!(persisted["lifecycle"], "reconciliation_required");
    // Acknowledging all terminal events must not authorize another provider turn.
    while !poll_and_ack(&mut bounded).unwrap().is_empty() {}
    for kind in ["turn.start", "session.open", "run.attach"] {
        let error = bounded
            .execute(&command("blocked", 5, kind, json!({"text":"Retry"})))
            .expect_err("reconciliation cannot be bypassed in the current executor");
        assert!(error
            .to_string()
            .contains("requires explicit reconciliation"));
    }
    bounded.shutdown().unwrap();
    let mut restored = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    for kind in ["turn.start", "session.open", "run.attach"] {
        let error = restored
            .execute(&command(
                "blocked-after-restart",
                6,
                kind,
                json!({"text":"Retry"}),
            ))
            .expect_err("restart must retain the reconciliation fence");
        assert!(error
            .to_string()
            .contains("requires explicit reconciliation"));
    }
    let persisted_after_restart: Value =
        serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    assert_eq!(
        persisted_after_restart["providerProcessGeneration"],
        persisted["providerProcessGeneration"]
    );
    assert_eq!(
        persisted_after_restart["lifecycle"],
        "reconciliation_required"
    );
    restored.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn resume_usage_is_a_historical_diagnostic_not_a_warning_or_charge() {
    let directory = temporary_directory("resume-usage-snapshot");
    let config = provider_config(
        &directory,
        &[
            "--durable-turn-ids",
            "--resume-usage-snapshot",
            "--cumulative-accounting-usage",
        ],
    );
    let runner_config = durable_config(&directory);
    let mut first = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    first
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({
                "provider": config,
                "authorizedTools": task_context_tool_set(),
                "completionContract": {
                    "revision": "sha256:settled-attach-contract",
                    "criterionIds": ["criterion_settled_attach"]
                },
            }),
        ))
        .expect("prepare the durable provider");
    first
        .execute(&command("open", 2, "session.open", json!({})))
        .expect("open the durable provider session");
    first
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text": "Settle before rotating run authority."}),
        ))
        .expect("start the provider turn");

    let mut saw_terminal = false;
    let deadline = event_deadline();
    while std::time::Instant::now() < deadline {
        let events = poll_and_ack(&mut first).expect("drain the settled provider turn");
        saw_terminal |= events
            .iter()
            .any(|event| event.event_type == "run.terminal");
        if saw_terminal && events.is_empty() {
            break;
        }
        if events.is_empty() {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
    }
    assert!(saw_terminal, "the first run must settle before attachment");
    first.shutdown().expect("stop the first provider process");
    drop(first);

    let mut resumed = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    let mut events = Vec::new();
    for _ in 0..50 {
        events.extend(poll_and_ack(&mut resumed).expect("poll resume snapshots"));
        if events
            .iter()
            .filter(|event| event.payload["code"] == "codex_resume_usage_snapshot")
            .count()
            == 2
        {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    let snapshots: Vec<_> = events
        .iter()
        .filter(|event| event.payload["code"] == "codex_resume_usage_snapshot")
        .collect();
    assert_eq!(snapshots.len(), 2);
    assert_eq!(snapshots[0].payload["receivedTurnId"], "provider-turn-1");
    assert_eq!(snapshots[0].payload["cumulative"]["inputTokens"], 200);
    assert!(!events.iter().any(|event| matches!(
        event.event_type.as_str(),
        "provider.notice.recorded" | "usage.reported"
    )));
    resumed.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn lightweight_history_pages_metadata_only_when_state_is_active() {
    let directory = temporary_directory("lightweight-history");
    let config = provider_config(
        &directory,
        &[
            "--hold-turn",
            "--require-lightweight-history",
            "--paginated-history",
        ],
    );
    let mut provider = CodexProvider::start(&config, None).unwrap();
    let thread_id = provider.thread_id().to_owned();
    assert_eq!(
        provider.read_thread().unwrap()["thread"]["turns"],
        json!([])
    );
    assert!(!fs::read_to_string(directory.join("calls.log"))
        .unwrap()
        .contains("thread/turns/list"));
    provider.start_turn("Keep working", &config.cwd).unwrap();
    let active = provider.active_provider_turn_id().unwrap().to_owned();
    let state = provider.read_thread().unwrap();
    assert_eq!(state["thread"]["turns"][0]["id"], active);
    assert_eq!(state["thread"]["turns"][0]["items"], json!([]));
    assert_eq!(
        fs::read_to_string(directory.join("calls.log"))
            .unwrap()
            .matches("thread/turns/list")
            .count(),
        2
    );
    provider.shutdown().unwrap();
    let mut resumed = CodexProvider::start(&config, Some(&thread_id)).unwrap();
    assert_eq!(
        resumed.read_thread().unwrap()["thread"]["turns"][0]["id"],
        active
    );
    resumed.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn lightweight_history_repeated_cursor_is_not_idle_evidence() {
    let directory = temporary_directory("repeated-history-cursor");
    let config = provider_config(
        &directory,
        &[
            "--hold-turn",
            "--require-lightweight-history",
            "--repeat-history-cursor",
        ],
    );
    let mut provider = CodexProvider::start(&config, None).unwrap();
    provider.start_turn("Keep working", &config.cwd).unwrap();
    assert!(provider
        .read_thread()
        .unwrap_err()
        .to_string()
        .contains("repeated turn cursor"));
    assert!(provider.active_provider_turn_id().is_some());
    provider.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

fn skill_wire_requests(directory: &Path) -> Vec<Value> {
    fs::read_to_string(directory.join("requests.ndjson"))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

#[test]
fn runtime_instructions_are_additive_for_codex_on_start_and_resume() {
    let directory = temporary_directory("instruction-channel-wire");
    let log = directory.join("requests.ndjson");
    let config = provider_config(&directory, &["--request-log", log.to_str().unwrap()]);
    let mut provider = CodexProvider::start(&config, None).unwrap();
    let thread_id = provider.thread_id().to_owned();
    provider.shutdown().unwrap();
    let mut resumed = CodexProvider::start(&config, Some(&thread_id)).unwrap();
    resumed.shutdown().unwrap();
    let frames = skill_wire_requests(&directory);
    for method in ["thread/start", "thread/resume"] {
        let frame = frames
            .iter()
            .find(|frame| frame["method"] == method)
            .unwrap();
        assert_eq!(
            frame["params"]["developerInstructions"], config.instructions,
            "{method}"
        );
        assert!(
            frame["params"].get("baseInstructions").is_none(),
            "{method}"
        );
    }
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn skill_instructions_flag_reaches_start_and_resume_and_preserves_absent_config() {
    for flag in [Some(true), Some(false), None] {
        let directory = temporary_directory("skill-config-wire");
        let log = directory.join("requests.ndjson");
        let config = provider_config(&directory, &["--request-log", log.to_str().unwrap()]);
        // Exercise exactly the JSON boundary used by run.prepare (old persisted
        // configurations omit the field entirely).
        let mut value = serde_json::to_value(config).unwrap();
        value
            .as_object_mut()
            .unwrap()
            .remove("includeSkillInstructions");
        if let Some(flag) = flag {
            value["includeSkillInstructions"] = json!(flag);
        }
        let config: CodexProviderConfig = serde_json::from_value(value).unwrap();
        let mut provider = CodexProvider::start(&config, None).unwrap();
        let thread_id = provider.thread_id().to_owned();
        provider.shutdown().unwrap();
        let mut resumed = CodexProvider::start(&config, Some(&thread_id)).unwrap();
        resumed.shutdown().unwrap();
        let frames = skill_wire_requests(&directory);
        for method in ["thread/start", "thread/resume"] {
            let frame = frames.iter().find(|v| v["method"] == method).unwrap();
            assert_eq!(
                frame.pointer("/params/config/skills.include_instructions"),
                flag.as_ref().map(|f| if *f {
                    &Value::Bool(true)
                } else {
                    &Value::Bool(false)
                }),
                "{method}: {flag:?}"
            );
        }
        fs::remove_dir_all(directory).unwrap();
    }
}

#[test]
fn explicit_skill_input_survives_durable_turn_and_cold_restore() {
    let directory = temporary_directory("skill-input-wire");
    let log = directory.join("requests.ndjson");
    let config = provider_config(&directory, &["--request-log", log.to_str().unwrap()]);
    let runner_config = durable_config(&directory);
    let mut executor = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config}),
        ))
        .unwrap();
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .unwrap();
    executor.shutdown().unwrap();
    drop(executor);
    let mut restored = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    let skill_path = if cfg!(windows) {
        r"C:\materialized\skills\first-task\SKILL.md"
    } else {
        "/materialized/skills/first-task/SKILL.md"
    };
    let skill = json!({"type":"skill", "name":"first-task", "path":skill_path});
    restored
        .execute(&command(
            "turn",
            3,
            "turn.start",
            json!({"text":"$first-task Continue after approval", "skills":[skill]}),
        ))
        .unwrap();
    restored.shutdown().unwrap();
    let frames = skill_wire_requests(&directory);
    assert!(frames.iter().any(|f| f["method"] == "thread/resume"));
    let turn = frames.iter().find(|f| f["method"] == "turn/start").unwrap();
    assert_eq!(turn["params"]["input"][1], skill);
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn skill_flag_can_be_added_to_an_old_checkpoint_at_settled_run_attach() {
    let directory = temporary_directory("skill-old-checkpoint");
    let log = directory.join("requests.ndjson");
    let mut config = provider_config(&directory, &["--request-log", log.to_str().unwrap()]);
    let runner_config = durable_config(&directory);
    let mut executor = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider": config}),
        ))
        .unwrap();
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .unwrap();
    for _ in 0..8 {
        poll_and_ack(&mut executor).unwrap();
    }
    config.include_skill_instructions = Some(true);
    executor
        .execute(&command(
            "attach",
            3,
            "run.attach",
            json!({"provider": config}),
        ))
        .unwrap();
    executor
        .execute(&command("turn", 4, "turn.start", json!({"text":"New run"})))
        .unwrap();
    executor.shutdown().unwrap();
    let frames = skill_wire_requests(&directory);
    let resume = frames
        .iter()
        .rfind(|f| f["method"] == "thread/resume")
        .unwrap();
    assert_eq!(
        resume["params"]["config"]["skills.include_instructions"],
        true
    );
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn durable_codex_usage_keeps_run_baselines_through_requests_recovery_and_attachment() {
    let directory = temporary_directory("accounting-run-baseline");
    fs::write(
        directory.join("fake-state.json"),
        serde_json::to_vec(&json!({"threadId":"thread-1","activeTurnId":null,"nextTurn":1}))
            .unwrap(),
    )
    .unwrap();
    let mut config = provider_config(
        &directory,
        &[
            "--durable-turn-ids",
            "--resume-usage-snapshot",
            "--cumulative-accounting-usage",
        ],
    );
    config.provider_session_id = Some("thread-1".to_owned());
    let runner_config = durable_config(&directory);
    let mut executor = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    executor
        .execute(&command(
            "prepare",
            1,
            "run.prepare",
            json!({"provider":config,"authorizedTools":task_context_tool_set()}),
        ))
        .unwrap();
    executor
        .execute(&command("open", 2, "session.open", json!({})))
        .unwrap();
    for _ in 0..20 {
        if poll_and_ack(&mut executor)
            .unwrap()
            .iter()
            .any(|event| event.payload["code"] == "codex_resume_usage_snapshot")
        {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    fn run(
        executor: &mut CodexCommandExecutor,
        sequence: u64,
        expected_input: u64,
        expected_output: u64,
    ) {
        executor
            .execute(&command(
                &format!("turn-{sequence}"),
                sequence,
                "turn.start",
                json!({"text":"Complete the accounting turn."}),
            ))
            .unwrap();
        let events = wait_for_executor_event_batch(executor, "turn.completed");
        let usage = events
            .iter()
            .filter(|event| event.event_type == "usage.reported")
            .last()
            .expect("provider emitted usage");
        assert_eq!(usage.payload["runDeltaBasis"], "run");
        assert_eq!(usage.payload["runDeltaAvailable"], true);
        assert_eq!(usage.payload["runDelta"]["inputTokens"], expected_input);
        assert_eq!(usage.payload["runDelta"]["outputTokens"], expected_output);
        for _ in 0..20 {
            if poll_and_ack(executor).unwrap().is_empty() {
                break;
            }
        }
    }
    run(&mut executor, 3, 100, 10);
    run(&mut executor, 4, 200, 20);
    executor.shutdown().unwrap();
    drop(executor);
    let mut executor = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    run(&mut executor, 5, 300, 30);
    executor
        .execute(&command(
            "attach",
            6,
            "run.attach",
            json!({"authorizedTools":task_context_tool_set()}),
        ))
        .unwrap();
    run(&mut executor, 7, 100, 10);
    executor.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn late_codex_usage_reports_its_owner_without_blocking_the_session() {
    for mode in ["before", "after", "after-paid", "unsafe"] {
        let handoff_first = mode.starts_with("after");
        let directory = temporary_directory("late-accounting-reconciliation");
        let gate = directory.join("release-late-usage");
        let gate_arg = gate.to_string_lossy().into_owned();
        let config = provider_config(
            &directory,
            &[
                "--durable-turn-ids",
                "--warm-tail-accounting",
                "--late-accounting-tail-gate",
                &gate_arg,
                if mode == "after-paid" {
                    "--hold-second-accounting-terminal"
                } else {
                    "--ordinary-terminal"
                },
                if mode == "after-paid" {
                    "--late-accounting-duplicate-burst"
                } else {
                    "--ordinary-tail-count"
                },
                if mode == "unsafe" {
                    "--unsafe-after-late-usage"
                } else {
                    "--ordinary-late-usage"
                },
            ],
        );
        let runner_config = durable_config(&directory);
        let mut executor = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
        executor
            .execute(&command(
                "prepare",
                1,
                "run.prepare",
                json!({"provider":config,"authorizedTools":task_context_tool_set()}),
            ))
            .unwrap();
        executor
            .execute(&command("open", 2, "session.open", json!({})))
            .unwrap();
        executor
            .execute(&command(
                "turn",
                3,
                "turn.start",
                json!({"text":"Finish before the delayed accounting report."}),
            ))
            .unwrap();
        let events = wait_for_executor_event_batch(&mut executor, "turn.completed");
        assert_eq!(
            events
                .iter()
                .filter(|event| event.event_type == "usage.reported")
                .last()
                .unwrap()
                .payload["runDelta"]["inputTokens"],
            100
        );
        if handoff_first {
            executor
                .execute(&command(
                    "attach",
                    4,
                    "run.attach",
                    json!({"authorizedTools":task_context_tool_set()}),
                ))
                .unwrap();
            let mut next = runner_config.clone();
            next.run_id = "run-2".to_owned();
            executor.rotate_authority(&next);
        }
        if mode == "after-paid" {
            executor
                .execute(&command(
                    "successor-turn",
                    5,
                    "turn.start",
                    json!({"text":"Start successor paid work."}),
                ))
                .unwrap();
            let deadline = event_deadline();
            loop {
                assert!(std::time::Instant::now() < deadline);
                let events = poll_and_ack(&mut executor).unwrap();
                assert!(!events
                    .iter()
                    .any(|event| event.event_type == "turn.completed"));
                if let Some(usage) = events
                    .iter()
                    .find(|event| event.event_type == "usage.reported")
                {
                    assert_eq!(usage.payload["runDelta"]["inputTokens"], 50);
                    break;
                }
            }
        }
        fs::write(&gate, "release").unwrap();
        let deadline = event_deadline();
        let retained = loop {
            assert!(std::time::Instant::now() < deadline);
            let events = if mode == "unsafe" {
                match executor.execute(&command(
                    "quiesce",
                    4,
                    "session.snapshot",
                    json!({"quiesceForWarmAttach":true}),
                )) {
                    Ok(_) => {
                        std::thread::sleep(std::time::Duration::from_millis(1));
                        continue;
                    }
                    Err(error) => {
                        assert!(error
                            .to_string()
                            .contains("failed to retain completed Codex accounting"));
                        executor.retained_events().unwrap()
                    }
                }
            } else {
                executor.poll_events().unwrap()
            };
            // In "after-paid" the successor already counted past this total.
            if events.iter().any(|event| {
                event.event_type == "usage.reported"
                    || (mode == "after-paid"
                        && event.payload["code"] == "codex_resume_usage_snapshot")
            }) {
                break events;
            }
            executor.acknowledge_events(events.len()).unwrap();
        };
        assert!(!retained
            .iter()
            .any(|event| event.event_type == "run.terminal"
                || event.payload["code"] == "codex_usage_accounting_integrity"));
        let reported = retained
            .iter()
            .find(|event| event.event_type == "usage.reported");
        if mode == "after-paid" {
            assert!(reported.is_none());
        } else if handoff_first {
            let reported = reported.unwrap();
            assert_eq!(reported.payload["runDeltaAvailable"], false);
            assert_eq!(reported.payload["runDelta"]["inputTokens"], 20);
            assert_eq!(
                reported.payload["reconciliation"]["cumulative"]["inputTokens"],
                120
            );
            assert_eq!(
                reported.payload["reconciliation"]["priorOrigin"]["runId"],
                "run-1"
            );
        } else {
            assert_eq!(reported.unwrap().payload["runDelta"]["inputTokens"], 120);
        }
        let saved: Value =
            serde_json::from_slice(&fs::read(directory.join("codex-provider-state.json")).unwrap())
                .unwrap();
        if mode == "unsafe" {
            // An unexpected tail still fails closed during the drain itself.
            assert_eq!(saved["lifecycle"], "reconciliation_required");
            let error = executor
                .execute(&command(
                    "blocked-attach",
                    5,
                    "run.attach",
                    json!({"authorizedTools":task_context_tool_set()}),
                ))
                .unwrap_err();
            assert!(error
                .to_string()
                .contains("requires explicit reconciliation"));
        } else {
            if mode == "after-paid" {
                assert_eq!(saved["lifecycle"], "turn_active");
                assert!(saved["activeProviderTurnId"].is_string());
            } else {
                assert_eq!(saved["lifecycle"], "session_open");
                executor.acknowledge_events(retained.len()).unwrap();
                for _ in 0..50 {
                    let events = poll_and_ack(&mut executor).unwrap();
                    if events.is_empty() {
                        break;
                    }
                }
                executor
                    .execute(&command(
                        "next-attach",
                        5,
                        "run.attach",
                        json!({"authorizedTools":task_context_tool_set()}),
                    ))
                    .expect("late usage must not block the next run");
            }
        }
        executor.shutdown().unwrap();
        drop(executor);
        fs::remove_dir_all(directory).unwrap();
    }
}

#[test]
fn durable_codex_usage_keeps_completed_turn_through_reconciled_provider_exit() {
    for exit_flag in [
        "--exit-after-turn-completion",
        "--fail-after-turn-completion",
    ] {
        let directory = temporary_directory("accounting-reconciled-exit");
        let config = provider_config(
            &directory,
            &[
                "--durable-turn-ids",
                "--warm-tail-accounting",
                "--emit-post-completion-passive-statuses",
                exit_flag,
            ],
        );
        let mut executor =
            CodexCommandExecutor::with_runner_config(&directory, &durable_config(&directory));
        executor
            .execute(&command(
                "prepare",
                1,
                "run.prepare",
                json!({"provider":config,"authorizedTools":task_context_tool_set()}),
            ))
            .unwrap();
        executor
            .execute(&command("open", 2, "session.open", json!({})))
            .unwrap();
        executor
            .execute(&command(
                "turn",
                3,
                "turn.start",
                json!({"text":"Complete accounting before exiting."}),
            ))
            .unwrap();
        let events = wait_for_executor_event_batch(&mut executor, "turn.completed");
        assert_eq!(
            events
                .iter()
                .filter(|event| event.event_type == "usage.reported")
                .last()
                .unwrap()
                .payload["runDelta"]["inputTokens"],
            120
        );
        assert!(!events.iter().any(|event| event.event_type == "turn.failed"));
        let saved: Value =
            serde_json::from_slice(&fs::read(directory.join("codex-provider-state.json")).unwrap())
                .unwrap();
        assert_ne!(saved["lifecycle"], "reconciliation_required");
        assert_eq!(saved["completedTurnAuthoritative"], true);
        executor.shutdown().unwrap();
        fs::remove_dir_all(directory).unwrap();
    }
}

#[test]
fn same_run_resume_turn_start_expires_calls_left_pending_by_closed_turn() {
    let directory = temporary_directory("same-run-resume-closed-pending-turn");
    let config = provider_config(
        &directory,
        &[
            "--require-dynamic-tool",
            "--emit-tool-call",
            "--finish-turn-with-pending-tool",
            "--durable-turn-ids",
            "--durable-tool-ids",
        ],
    );
    let runner_config = durable_config(&directory);
    let mut first = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    start_turn_with_pending_tool(&mut first, config);
    let mut first_input_call_id = None;
    let mut turn_completed = false;
    let deadline = event_deadline();
    while !turn_completed && std::time::Instant::now() < deadline {
        for event in poll_and_ack(&mut first).unwrap() {
            if event.event_type == "semantic_tool.input" {
                first_input_call_id = event.payload["semantic_tool"]["callId"]
                    .as_str()
                    .map(str::to_owned);
            } else if event.event_type == "turn.completed" {
                turn_completed = true;
            }
        }
    }
    let first_call_id = first_input_call_id.expect("first turn emitted semantic_tool.input");
    assert!(turn_completed);
    first.shutdown().unwrap();
    drop(first);

    let mut resumed = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    let opened = resumed
        .execute(&command("open-resumed", 4, "session.open", json!({})))
        .expect("session.open resumes the checkpointed session");
    assert!(opened
        .events
        .iter()
        .any(|(event_type, _, _)| event_type == "session.resumed"));

    let started = resumed
        .execute(&command(
            "turn-resumed",
            5,
            "turn.start",
            json!({"text": "Continue in the same run after resume."}),
        ))
        .expect("turn.start after session.resumed must expire closed-turn pending calls");
    assert_eq!(started.result["status"], "accepted");
    assert!(started
        .events
        .iter()
        .any(|(event_type, _, _)| event_type == "turn.accepted"));

    let mut resumed_events = Vec::new();
    let mut second_turn_completed = false;
    let deadline = event_deadline();
    while !second_turn_completed && std::time::Instant::now() < deadline {
        let batch = poll_and_ack(&mut resumed).unwrap();
        second_turn_completed |= batch
            .iter()
            .any(|event| event.event_type == "turn.completed");
        resumed_events.extend(batch);
    }
    assert!(second_turn_completed);
    let expired = resumed_events
        .iter()
        .find(|event| {
            event.event_type == "harness.diagnostic"
                && event.payload["code"] == "semantic_tool_result_expired"
        })
        .map(|event| event.payload.clone())
        .expect("expired closed-turn call diagnostic is emitted");
    assert_eq!(
        expired["calls"],
        json!([{"callId": first_call_id, "operationId": "get_task_context"}])
    );
    assert_eq!(call_count(&directory, "turn/start"), 2);

    let late = resumed
        .execute(&command(
            "late-expired-result",
            6,
            "semantic_tool.result",
            json!({
                "callId": first_call_id,
                "operationId": "get_task_context",
                "result": {"ok": true},
                "isError": false,
            }),
        ))
        .unwrap_err();
    assert!(late
        .to_string()
        .contains("semantic tool result was rejected"));

    resumed.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn same_run_resume_turn_start_expires_pending_call_after_offline_turn_loss() {
    let directory = temporary_directory("same-run-offline-loss-pending-turn");
    let config = provider_config(
        &directory,
        &[
            "--require-dynamic-tool",
            "--emit-tool-call",
            "--durable-turn-ids",
            "--durable-tool-ids",
        ],
    );
    let runner_config = durable_config(&directory);
    let mut first = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    start_turn_with_pending_tool(&mut first, config);
    let mut first_call_id = None;
    let deadline = event_deadline();
    while first_call_id.is_none() && std::time::Instant::now() < deadline {
        for event in poll_and_ack(&mut first).unwrap() {
            if event.event_type == "semantic_tool.input" {
                first_call_id = event.payload["semantic_tool"]["callId"]
                    .as_str()
                    .map(str::to_owned);
            }
        }
    }
    let first_call_id = first_call_id.expect("first turn emitted semantic_tool.input");
    drop(first);

    fs::write(
        directory.join("fake-state.json"),
        serde_json::to_vec_pretty(&json!({
            "threadId": "codex-thread-1",
            "activeTurnId": null,
            "nextTurn": 1,
        }))
        .unwrap(),
    )
    .expect("record that the provider turn ended while offline");

    let mut resumed = CodexCommandExecutor::with_runner_config(&directory, &runner_config);
    let opened = resumed
        .execute(&command("open-resumed", 4, "session.open", json!({})))
        .expect("session.open recovers the ended turn");
    assert!(opened
        .events
        .iter()
        .any(|(event_type, _, _)| event_type == "session.resumed"));
    let mut observed = Vec::new();
    for _ in 0..32 {
        let events = poll_and_ack(&mut resumed).unwrap();
        if events.is_empty() {
            break;
        }
        observed.extend(events.into_iter().map(|event| event.event_type));
    }
    assert!(observed.iter().any(|event| event == "session.reconciled"));
    assert!(observed.iter().any(|event| event == "turn.failed"));
    assert!(!observed.iter().any(|event| event == "run.terminal"));

    let started = resumed
        .execute(&command(
            "turn-after-loss",
            5,
            "turn.start",
            json!({"text": "Continue after offline turn loss."}),
        ))
        .expect("turn.start after offline turn loss must expire closed-turn pending calls");
    assert_eq!(started.result["status"], "accepted");

    let mut post_start_events = Vec::new();
    let mut second_call_id = None;
    let deadline = event_deadline();
    while second_call_id.is_none() && std::time::Instant::now() < deadline {
        for event in poll_and_ack(&mut resumed).unwrap() {
            if event.event_type == "semantic_tool.input" {
                second_call_id = event.payload["semantic_tool"]["callId"]
                    .as_str()
                    .map(str::to_owned);
            }
            post_start_events.push(event);
        }
    }
    let expired = post_start_events
        .iter()
        .find(|event| {
            event.event_type == "harness.diagnostic"
                && event.payload["code"] == "semantic_tool_result_expired"
        })
        .map(|event| event.payload.clone())
        .expect("expired closed-turn call diagnostic is emitted");
    assert_eq!(
        expired["calls"],
        json!([{"callId": first_call_id, "operationId": "get_task_context"}])
    );

    let second_call_id = second_call_id.expect("second turn emitted semantic_tool.input");
    assert_ne!(second_call_id, first_call_id);
    resumed
        .execute(&command(
            "second-result",
            6,
            "semantic_tool.result",
            json!({
                "callId": second_call_id,
                "operationId": "get_task_context",
                "result": {"ok": true, "task": {"id": "task-1"}},
                "isError": false,
            }),
        ))
        .unwrap();
    drain_completed_turn(&mut resumed, "recovered continuation turn");
    assert_eq!(call_count(&directory, "turn/start"), 2);
    resumed.shutdown().unwrap();
    fs::remove_dir_all(directory).unwrap();
}
