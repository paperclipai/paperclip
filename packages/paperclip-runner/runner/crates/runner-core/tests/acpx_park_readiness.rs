#![cfg(unix)]

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use paperclip_runner_core::durable::{
    AcpxLaunchProfile, Command, CommandExecutor, DurableRunnerConfig, QualifiedLaunchArtifact,
};
use paperclip_runner_core::native_provider_backend::NativeProviderCommandExecutor;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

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

fn fixture(
    agent: &str,
) -> (
    Fixture,
    DurableRunnerConfig,
    NativeProviderCommandExecutor,
    Value,
) {
    let catalog: Value =
        serde_json::from_str(include_str!("../../../../acpx-profiles.json")).unwrap();
    let profile = &catalog["profiles"][agent];
    let digest = profile["commandDigest"].as_str().unwrap();
    let fixture = Fixture(std::env::temp_dir().join(format!("acpx-warm-{}", uuid::Uuid::new_v4())));
    fs::create_dir_all(&fixture.0).unwrap();
    fs::set_permissions(&fixture.0, fs::Permissions::from_mode(0o700)).unwrap();
    let sidecar = fixture.0.join("sidecar");
    fs::copy(env!("CARGO_BIN_EXE_fake-acpx-sidecar"), &sidecar).unwrap();
    fs::set_permissions(&sidecar, fs::Permissions::from_mode(0o700)).unwrap();
    let native = fixture.0.join("native-sidecar");
    fs::rename(&sidecar, &native).unwrap();
    fs::write(&sidecar, format!("#!/bin/sh\nexec '{}' --mode source-reconcile --journal '{}' --source-fault '{}' \"$@\"\n", native.display(), fixture.0.join("sidecar.jsonl").display(), fixture.0.join("fault").display())).unwrap();
    fs::set_permissions(&sidecar, fs::Permissions::from_mode(0o700)).unwrap();
    let args = vec!["--profile-digest".to_owned(), digest.to_owned()];
    let config = DurableRunnerConfig {
        connect_url: "ws://127.0.0.1/runner".to_owned(),
        ca_bundle_path: None,
        state_dir: fixture.0.clone(),
        runner_instance_id: "runner-1".to_owned(),
        environment_lease_id: "lease-1".to_owned(),
        run_id: "run-1".to_owned(),
        normalized_session_id: "session-1".to_owned(),
        turn_id: "turn-1".to_owned(),
        item_id: "item-1".to_owned(),
        runner_version: "0.0.0".to_owned(),
        runner_digest: format!("sha256:{}", "a".repeat(64)),
        acpx_launch_profile: Some(AcpxLaunchProfile {
            candidate_admission: None,
            authority_digest: format!("sha256:{}", "d".repeat(64)),
            command: sidecar.clone(),
            args: args.clone(),
            artifacts: vec![QualifiedLaunchArtifact {
                path: sidecar.clone(),
                sha256: format!("sha256:{:x}", Sha256::digest(fs::read(&sidecar).unwrap())),
            }],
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
    let mut descriptor = json!({
        "kind": "acpx", "provider": "acpx", "driver": "acpx_runtime",
        "providerVersion": "0.22.0", "agent": agent, "model": "explicit-model",
        "acpxVersion": "0.22.0", "agentServerPackage": profile["agentServerPackage"],
        "agentServerVersion": profile["agentServerVersion"], "agentRuntimePackage": profile["agentRuntimePackage"],
        "agentRuntimeVersion": profile["agentRuntimeVersion"], "commandDigest": digest,
        "sidecarCommand": sidecar, "sidecarArgs": args, "runtimeDirectory": fixture.0,
        "normalizedSessionId": "session-1", "runId": "run-1", "cwd": fixture.0,
        "instructions": "Complete the supplied work.",
        "permissionMode": "approve-all", "permissionModePinned": true,
    });
    if profile["requiresProviderPolicy"].as_bool() == Some(true) {
        descriptor["providerPolicy"] = json!({"readOnly": false});
    }
    let mut executor = NativeProviderCommandExecutor::with_runner_config(&fixture.0, &config);
    executor
        .execute(&command(1, "run.prepare", json!({"provider": descriptor})))
        .unwrap();
    let opened = executor
        .execute(&command(2, "session.open", json!({})))
        .unwrap();
    (fixture, config, executor, opened.result)
}

fn settle(executor: &mut NativeProviderCommandExecutor) -> Vec<serde_json::Value> {
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut seen = Vec::new();
    let mut completed = false;
    loop {
        let events = executor.poll_events().unwrap();
        if events.is_empty() && completed {
            return seen;
        }
        for event in &events {
            completed |= event.event_type == "turn.completed";
            seen.push(json!({"type":event.event_type,"payload":event.payload}));
        }
        executor.acknowledge_events(events.len()).unwrap();
        assert!(Instant::now() < deadline, "no completed provider turn");
    }
}

#[test]
fn hosted_park_slow_acpx_observation_preserves_the_provider_and_next_turn() {
    for agent in ["codex", "claude"] {
        let (fixture, _config, mut executor, opened) = fixture(agent);
        assert!(
            !executor.host_park_ready().unwrap(),
            "opening is not completed work"
        );
        executor
            .execute(&command(
                3,
                "turn.start",
                json!({"turnId":"first", "text":"Complete first work."}),
            ))
            .unwrap();
        settle(&mut executor);
        assert!(
            executor.host_park_ready().unwrap(),
            "completed surviving ACPX must become eligible"
        );
        fs::write(fixture.0.join("fault"), "slow-snapshot").unwrap();
        let start = Instant::now();
        assert!(!executor.host_park_ready().unwrap());
        assert!(
            start.elapsed() < Duration::from_millis(500),
            "park probe blocked ordinary work"
        );
        assert!(
            !executor.host_park_ready().unwrap(),
            "an unfinished observation cannot prove readiness"
        );
        assert!(std::process::Command::new("kill")
            .args(["-0", &opened["processId"].to_string()])
            .status()
            .unwrap()
            .success());
        fs::write(fixture.0.join("fault"), "").unwrap();
        let second = executor
            .execute(&command(
                5,
                "turn.start",
                json!({"turnId":"second", "text":"Continue on the healthy session."}),
            ))
            .unwrap();
        let events = settle(&mut executor);
        assert_eq!(
            events
                .iter()
                .filter(|event| event["payload"]["code"] == "slow_park_observation")
                .count(),
            1
        );
        assert!(events
            .iter()
            .any(|event| event["payload"]["message"] == "Retained after a slow read."));
        let snapshot = executor
            .execute(&command(6, "session.snapshot", json!({})))
            .unwrap();
        assert_eq!(
            snapshot.result["providerSessionId"],
            opened["providerSessionId"]
        );
        // Existing MCP receipt epoch isolation replaces the sidecar on the next turn.
        assert!(second.result["status"] == "accepted");
        assert!(executor.host_park_ready().unwrap());
        let journal = fs::read_to_string(fixture.0.join("sidecar.jsonl")).unwrap();
        assert_eq!(
            journal
                .lines()
                .filter(|line| line.contains("processStart"))
                .count(),
            2
        );
        assert_eq!(
            journal
                .lines()
                .filter(|line| line.contains("\"command\":\"turn.start\""))
                .count(),
            2
        );
        executor.shutdown().unwrap();
    }
}

#[test]
fn hosted_park_acpx_preserves_late_goals_and_rejects_foreign_or_busy_observations() {
    for agent in ["codex", "claude"] {
        let (fixture, _config, mut executor, _) = fixture(agent);
        executor
            .execute(&command(
                3,
                "turn.start",
                json!({"turnId":"first", "text":"Complete."}),
            ))
            .unwrap();
        settle(&mut executor);
        for fault in [
            "active",
            "tool",
            "goal",
            "foreign-snapshot",
            "reject-goal",
            "reject-snapshot",
        ] {
            fs::write(fixture.0.join("fault"), fault).unwrap();
            assert!(
                !executor.host_park_ready().unwrap(),
                "{agent} admitted {fault}"
            );
        }
        fs::write(fixture.0.join("fault"), "").unwrap();
        assert!(
            executor.host_park_ready().unwrap(),
            "a refused optional read must leave the provider healthy"
        );
        fs::write(fixture.0.join("fault"), "goal-during-snapshot").unwrap();
        assert!(!executor.host_park_ready().unwrap());
        let retained = executor.retained_events().unwrap();
        assert!(retained.iter().any(|event| event
            .payload
            .pointer("/goal/status")
            .and_then(Value::as_str)
            == Some("active")));
        assert_eq!(executor.retained_events().unwrap(), retained);
        assert!(!executor.host_park_ready().unwrap());
        executor.shutdown().unwrap();
    }
}

#[test]
fn hosted_park_acpx_requires_completion_in_this_lifetime_and_exact_authority() {
    let (fixture, mut config, mut executor, _) = fixture("claude");
    executor
        .execute(&command(
            3,
            "turn.start",
            json!({"turnId":"first", "text":"Complete."}),
        ))
        .unwrap();
    settle(&mut executor);
    executor.prepare_next_turn().unwrap();
    assert!(
        executor.host_park_ready().unwrap(),
        "a generation restarted at the turn boundary is park-ready"
    );
    assert!(!executor
        .prepare_for_park(Instant::now() + Duration::from_secs(20))
        .unwrap());
    assert!(
        executor.host_park_ready().unwrap(),
        "a prepared dormant generation inherits its park proof"
    );
    config.run_id = "other-run".to_owned();
    executor.rotate_authority(&config);
    assert!(!executor.host_park_ready().unwrap());
    config.run_id = "run-1".to_owned();
    drop(executor);
    let before = fs::read_to_string(fixture.0.join("sidecar.jsonl")).unwrap();
    let mut recovered = NativeProviderCommandExecutor::with_runner_config(&fixture.0, &config);
    assert!(!recovered.host_park_ready().unwrap());
    assert_eq!(
        fs::read_to_string(fixture.0.join("sidecar.jsonl")).unwrap(),
        before
    );
    recovered
        .execute(&command(4, "session.snapshot", json!({})))
        .unwrap();
    assert!(
        !recovered.host_park_ready().unwrap(),
        "restored identity is not a completed current-generation turn"
    );
    recovered.shutdown().unwrap();
}

#[test]
fn ordinary_acpx_read_tail_survives_immediate_next_turn_without_a_park_probe() {
    let (fixture, _config, mut executor, _) = fixture("claude");
    executor
        .execute(&command(
            3,
            "turn.start",
            json!({"turnId":"first", "text":"Complete."}),
        ))
        .unwrap();
    settle(&mut executor);
    fs::write(fixture.0.join("fault"), "read-diagnostic").unwrap();
    executor
        .execute(&command(4, "session.goal.get", json!({})))
        .unwrap();
    fs::write(fixture.0.join("fault"), "").unwrap();
    executor
        .execute(&command(
            5,
            "turn.start",
            json!({"turnId":"second", "text":"Continue without a park probe."}),
        ))
        .unwrap();
    let events = settle(&mut executor);
    assert_eq!(
        events
            .iter()
            .filter(|event| event["payload"]["code"] == "ordinary_read_tail")
            .count(),
        1
    );
    executor.shutdown().unwrap();
}

#[test]
fn ordinary_acpx_replacement_retains_a_multi_batch_tail_behind_existing_ack_debt() {
    for attach in [false, true] {
        let (fixture, config, mut executor, opened) = fixture("claude");
        executor
            .execute(&command(
                3,
                "turn.start",
                json!({"turnId":"first", "text":"Complete."}),
            ))
            .unwrap();
        settle(&mut executor);
        fs::write(fixture.0.join("fault"), "read-diagnostic").unwrap();
        executor
            .execute(&command(4, "session.goal.get", json!({})))
            .unwrap();
        assert_eq!(executor.poll_events().unwrap().len(), 1); // deliberately do not ACK
        fs::write(fixture.0.join("fault"), "read-burst").unwrap();
        executor
            .execute(&command(5, "session.goal.get", json!({})))
            .unwrap();
        fs::write(fixture.0.join("fault"), "").unwrap();
        let events = if attach {
            let state: Value = serde_json::from_slice(
                &fs::read(fixture.0.join("acpx-provider-state.json")).unwrap(),
            )
            .unwrap();
            let mut descriptor = state["descriptor"].clone();
            descriptor["runId"] = json!("run-2");
            let error = executor.execute(&command(6, "run.attach", json!({"provider":descriptor,
                "paperclipNextAuthority":{"identity":{"runId":"run-2","normalizedSessionId":config.normalized_session_id}}}))).unwrap_err();
            assert!(error.to_string().contains("settled ACPX"));
            let readiness = executor
                .execute(&command(
                    7,
                    "session.snapshot",
                    json!({"quiesceForWarmAttach":true}),
                ))
                .unwrap();
            assert_eq!(readiness.result["warmAttachReady"], false);
            assert!(std::process::Command::new("kill")
                .args(["-0", &opened["processId"].to_string()])
                .status()
                .unwrap()
                .success());
            let mut retained = Vec::new();
            loop {
                let batch = executor.retained_events().unwrap();
                if batch.is_empty() {
                    break;
                }
                retained.extend(
                    batch
                        .iter()
                        .map(|event| json!({"type":event.event_type,"payload":event.payload})),
                );
                executor.acknowledge_events(batch.len()).unwrap();
            }
            let readiness = executor
                .execute(&command(
                    8,
                    "session.snapshot",
                    json!({"quiesceForWarmAttach":true}),
                ))
                .unwrap();
            assert_eq!(readiness.result["warmAttachReady"], true);
            let attached = executor.execute(&command(9, "run.attach", json!({"provider":descriptor,
                "paperclipNextAuthority":{"identity":{"runId":"run-2","normalizedSessionId":config.normalized_session_id}}}))).unwrap();
            assert_eq!(
                attached.result["providerSessionId"],
                opened["providerSessionId"]
            );
            retained
        } else {
            executor
                .execute(&command(
                    6,
                    "turn.start",
                    json!({"turnId":"second","text":"Continue without waiting for old ACKs."}),
                ))
                .unwrap();
            settle(&mut executor)
        };
        assert_eq!(
            events
                .iter()
                .filter(|event| event["payload"]["code"] == "ordinary_read_tail")
                .count(),
            201
        );
        executor.shutdown().unwrap();
    }
}

#[test]
fn rejected_read_tail_returns_a_command_error_without_starting_another_turn() {
    let (fixture, _config, mut executor, _) = fixture("claude");
    executor
        .execute(&command(
            3,
            "turn.start",
            json!({"turnId":"first","text":"Complete."}),
        ))
        .unwrap();
    settle(&mut executor);
    fs::write(fixture.0.join("fault"), "read-invalid-tail").unwrap();
    executor
        .execute(&command(4, "session.goal.get", json!({})))
        .unwrap();
    fs::write(fixture.0.join("fault"), "").unwrap();
    let error = executor
        .execute(&command(
            5,
            "turn.start",
            json!({"turnId":"second","text":"Must fail without a panic."}),
        ))
        .unwrap_err();
    assert!(error.to_string().contains("session is not open"));
    let journal = fs::read_to_string(fixture.0.join("sidecar.jsonl")).unwrap();
    assert_eq!(
        journal
            .lines()
            .filter(|line| line.contains("\"command\":\"turn.start\""))
            .count(),
        1
    );
    let state: Value =
        serde_json::from_slice(&fs::read(fixture.0.join("acpx-provider-state.json")).unwrap())
            .unwrap();
    assert_eq!(state["lifecycle"], "closed");
    assert_eq!(state["activeTurnId"], Value::Null);
}

#[test]
fn hosted_park_acpx_does_not_enable_an_unqualified_park_provider() {
    let (_fixture, _config, mut executor, _) = fixture("copilot");
    executor
        .execute(&command(
            3,
            "turn.start",
            json!({"turnId":"first", "text":"Complete on an otherwise qualified release."}),
        ))
        .unwrap();
    settle(&mut executor);
    assert!(!executor.host_park_ready().unwrap());
    assert!(!executor
        .prepare_for_park(Instant::now() + Duration::from_secs(20))
        .unwrap());
    executor.shutdown().unwrap();
}

#[test]
fn hosted_park_acpx_enables_qualified_grok_host_parking_and_generation_rebind() {
    let (fixture, _config, mut executor, opened) = fixture("grok");
    let first_pid = opened["processId"].clone();
    executor
        .execute(&command(
            3,
            "turn.start",
            json!({"turnId":"first", "text":"Complete on a parkable Grok release."}),
        ))
        .unwrap();
    settle(&mut executor);
    assert!(executor.host_park_ready().unwrap());
    assert!(
        executor
            .prepare_for_park(Instant::now() + Duration::from_secs(20))
            .unwrap(),
        "qualified Grok should pre-boot a dormant generation when parking"
    );
    assert!(executor.host_park_ready().unwrap());
    assert!(
        !executor
            .prepare_for_park(Instant::now() + Duration::from_secs(20))
            .unwrap(),
        "an already-prepared dormant Grok generation must not restart twice"
    );
    let prepared_pid = fs::read_to_string(fixture.0.join("sidecar.jsonl"))
        .unwrap()
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter_map(|entry| entry.get("processStart").cloned())
        .last()
        .expect("prepared Grok sidecar processStart");
    assert_ne!(prepared_pid, first_pid);
    executor.shutdown().unwrap();
}

#[test]
fn a_turn_end_restart_waits_until_an_abandoned_park_observation_tail_is_delivered() {
    let (fixture, _config, mut executor, opened) = fixture("claude");
    executor
        .execute(&command(
            3,
            "turn.start",
            json!({"turnId":"first", "text":"Complete first work."}),
        ))
        .unwrap();
    settle(&mut executor);
    fs::write(fixture.0.join("fault"), "slow-snapshot").unwrap();
    assert!(!executor.host_park_ready().unwrap());
    fs::write(fixture.0.join("fault"), "").unwrap();
    let starts = || {
        fs::read_to_string(fixture.0.join("sidecar.jsonl"))
            .unwrap()
            .lines()
            .filter(|line| line.contains("processStart"))
            .count()
    };
    executor.prepare_next_turn().unwrap();
    assert_eq!(
        starts(),
        1,
        "the old generation's tail is not yet delivered"
    );
    assert!(std::process::Command::new("kill")
        .args(["-0", &opened["processId"].to_string()])
        .status()
        .unwrap()
        .success());
    let events = executor.poll_events().unwrap();
    assert!(events
        .iter()
        .any(|event| event.payload["code"] == "slow_park_observation"));
    executor.acknowledge_events(events.len()).unwrap();
    executor.prepare_next_turn().unwrap();
    assert_eq!(starts(), 2);
    executor.shutdown().unwrap();
}

#[test]
fn a_live_request_snapshot_follows_a_turn_that_ended_before_the_runner_read_its_end() {
    let (_fixture, _config, mut executor, opened) = fixture("claude");
    executor
        .execute(&command(
            3,
            "turn.start",
            json!({"turnId":"first", "text":"Complete."}),
        ))
        .unwrap();
    let snapshot = executor
        .execute(&command(
            4,
            "session.snapshot",
            json!({"includePendingRuntimeRequests":true}),
        ))
        .unwrap();
    assert_eq!(snapshot.result["activeProviderTurnId"], Value::Null);
    assert_eq!(snapshot.result["runtimeRequestsLive"], true);
    assert_eq!(snapshot.result["pendingRuntimeRequests"], json!([]));
    assert_eq!(
        snapshot.result["providerSessionId"],
        opened["providerSessionId"]
    );
    let events = settle(&mut executor);
    assert_eq!(
        events
            .iter()
            .filter(|event| event["type"] == "turn.completed")
            .count(),
        1
    );
    executor.shutdown().unwrap();
}

#[test]
fn a_live_request_snapshot_still_rejects_another_session_or_turn() {
    for fault in ["active", "foreign-snapshot"] {
        for end_already_read in [true, false] {
            let (fixture, _config, mut executor, _opened) = fixture("claude");
            executor
                .execute(&command(
                    3,
                    "turn.start",
                    json!({"turnId":"first", "text":"Complete."}),
                ))
                .unwrap();
            if end_already_read {
                settle(&mut executor);
            }
            fs::write(fixture.0.join("fault"), fault).unwrap();
            let error = executor
                .execute(&command(
                    4,
                    "session.snapshot",
                    json!({"includePendingRuntimeRequests":true}),
                ))
                .unwrap_err();
            assert!(
                error.to_string().contains("changed session or turn"),
                "{fault}, end already read: {end_already_read}: {error}"
            );
            if !end_already_read {
                assert!(settle(&mut executor)
                    .iter()
                    .any(|event| event["type"] == "turn.completed"));
            }
            executor.shutdown().unwrap();
        }
    }
}

#[test]
fn a_live_request_snapshot_follows_more_than_three_turn_changes_within_a_time_limit() {
    for (changes, accepted) in [(6, true), (u64::MAX, false)] {
        let (fixture, _config, mut executor, _opened) = fixture("claude");
        executor
            .execute(&command(
                3,
                "turn.start",
                json!({"turnId":"first", "text":"Complete."}),
            ))
            .unwrap();
        settle(&mut executor);
        fs::write(fixture.0.join("fault"), format!("turn-changes={changes}")).unwrap();
        let started = Instant::now();
        let snapshot = executor.execute(&command(
            4,
            "session.snapshot",
            json!({"includePendingRuntimeRequests":true}),
        ));
        assert!(started.elapsed() < Duration::from_secs(10));
        if accepted {
            let snapshot = snapshot.unwrap();
            assert_eq!(snapshot.result["activeProviderTurnId"], Value::Null);
            assert_eq!(snapshot.result["runtimeRequestsLive"], true);
        } else {
            let error = snapshot.unwrap_err().to_string();
            assert!(error.contains("changed session or turn"), "{error}");
        }
        executor.shutdown().unwrap();
    }
}

#[test]
fn a_live_request_snapshot_is_read_once_while_the_session_waits_for_the_next_turn() {
    let (fixture, _config, mut executor, _opened) = fixture("claude");
    executor
        .execute(&command(
            3,
            "turn.start",
            json!({"turnId":"first", "text":"Complete."}),
        ))
        .unwrap();
    settle(&mut executor);
    executor.prepare_next_turn().unwrap();
    let reads = || {
        fs::read_to_string(fixture.0.join("sidecar.jsonl"))
            .unwrap()
            .matches(r#""command":"session.snapshot""#)
            .count()
    };
    let snapshot = |executor: &mut NativeProviderCommandExecutor, sequence| {
        executor.execute(&command(
            sequence,
            "session.snapshot",
            json!({"includePendingRuntimeRequests":true}),
        ))
    };
    fs::write(
        fixture.0.join("fault"),
        format!("turn-changes={}", u64::MAX),
    )
    .unwrap();
    let before = reads();
    let error = snapshot(&mut executor, 4).unwrap_err().to_string();
    assert!(error.contains("changed session or turn"), "{error}");
    assert_eq!(reads() - before, 1);
    fs::write(fixture.0.join("fault"), "").unwrap();
    let recovered = snapshot(&mut executor, 5).unwrap();
    assert_eq!(recovered.result["activeProviderTurnId"], Value::Null);
    executor
        .execute(&command(
            6,
            "turn.start",
            json!({"turnId":"second", "text":"Continue."}),
        ))
        .unwrap();
    assert!(settle(&mut executor)
        .iter()
        .any(|event| event["type"] == "turn.completed"));
    executor.shutdown().unwrap();
}

#[test]
fn a_live_request_snapshot_times_out_within_its_deadline_when_sidecar_stalls() {
    let (fixture, _config, mut executor, _opened) = fixture("claude");
    executor
        .execute(&command(
            3,
            "turn.start",
            json!({"turnId":"first", "text":"Complete."}),
        ))
        .unwrap();
    settle(&mut executor);
    fs::write(fixture.0.join("fault"), "slow-snapshot=1").unwrap();
    let within_limit = executor
        .execute(&command(
            4,
            "session.snapshot",
            json!({"includePendingRuntimeRequests":true}),
        ))
        .unwrap();
    assert_eq!(within_limit.result["runtimeRequestsLive"], true);
    fs::write(fixture.0.join("fault"), "slow-snapshot=10").unwrap();
    let started = Instant::now();
    let error = executor
        .execute(&command(
            5,
            "session.snapshot",
            json!({"includePendingRuntimeRequests":true}),
        ))
        .unwrap_err();
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(8),
        "live request snapshot waited past its 5s limit: {elapsed:?}"
    );
    assert!(
        error.to_string().contains("timed out"),
        "expected timeout error, got: {error}"
    );
    executor.shutdown().unwrap();
}

#[test]
fn a_live_request_snapshot_bounds_goal_reconciliation_after_a_turn_ends() {
    let (fixture, _config, mut executor, _opened) = fixture("claude");
    executor
        .execute(&command(
            3,
            "turn.start",
            json!({"turnId":"first", "text":"Complete."}),
        ))
        .unwrap();
    fs::write(fixture.0.join("fault"), "slow-goal=10").unwrap();
    let started = Instant::now();
    let error = executor
        .execute(&command(
            4,
            "session.snapshot",
            json!({"includePendingRuntimeRequests":true}),
        ))
        .unwrap_err();
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(8),
        "live request snapshot goal reconciliation waited past its 5s limit: {elapsed:?}"
    );
    assert!(
        error.to_string().contains("changed session or turn"),
        "expected bounded turn-change error, got: {error}"
    );
    executor.shutdown().unwrap();
}
