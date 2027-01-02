use std::path::PathBuf;
use std::time::{Duration, Instant};

use paperclip_runner_core::acpx_sidecar_transport::{
    AcpxSidecarTransport, AcpxSidecarTransportConfig,
};
#[cfg(unix)]
use paperclip_runner_core::generated_acpx_sidecar_contract::GENERATED_ACPX_SIDECAR_PROTOCOL_VERSION;
use paperclip_runner_core::generated_acpx_sidecar_contract::{
    GeneratedAcpxSidecarCommand, GeneratedAcpxSidecarEventType,
};
use serde_json::json;

fn transport(mode: &str, timeout: Duration) -> AcpxSidecarTransport {
    AcpxSidecarTransport::start(&AcpxSidecarTransportConfig {
        command: PathBuf::from(env!("CARGO_BIN_EXE_fake-acpx-sidecar")),
        args: vec!["--mode".to_owned(), mode.to_owned()],
        verified_launch: None,
        request_timeout: timeout,
        shutdown_grace: Duration::from_millis(50),
    })
    .expect("fake ACPX sidecar should start")
}

#[test]
fn buffers_events_that_arrive_before_a_response() {
    let mut transport = transport("happy", Duration::from_secs(1));
    let result = transport
        .request(
            GeneratedAcpxSidecarCommand::Initialize,
            json!({ "agent": "codex", "model": "gpt-5.6-sol" }),
        )
        .expect("fake initialize should respond");
    assert_eq!(result["command"], "initialize");
    let event = transport
        .poll_event(Duration::ZERO)
        .expect("buffered event should parse")
        .expect("buffered event should exist");
    assert_eq!(event.sequence, 1);
    assert_eq!(
        event.event_type,
        GeneratedAcpxSidecarEventType::RuntimeDiagnostic
    );
    assert_eq!(event.run_id, None);
    transport.shutdown().expect("fake sidecar should stop");
}

#[test]
fn rejects_event_gaps_and_poisoned_transport_reuse() {
    let mut transport = transport("gap", Duration::from_secs(1));
    let error = transport
        .request(GeneratedAcpxSidecarCommand::Initialize, json!({}))
        .expect_err("event gap must fail");
    assert!(error.to_string().contains("has a gap"));
    let reuse = transport
        .request(GeneratedAcpxSidecarCommand::SessionRead, json!({}))
        .expect_err("poisoned transport must fail closed");
    assert!(reuse.to_string().contains("unavailable"));
}

#[test]
fn rejects_event_replay() {
    let mut transport = transport("replay", Duration::from_secs(1));
    let error = transport
        .request(GeneratedAcpxSidecarCommand::Initialize, json!({}))
        .expect_err("event replay must fail");
    assert!(error.to_string().contains("replayed"));
}

#[test]
fn rejects_response_identity_mismatch() {
    let mut transport = transport("wrong-id", Duration::from_secs(1));
    let error = transport
        .request(GeneratedAcpxSidecarCommand::Initialize, json!({}))
        .expect_err("wrong response id must fail");
    assert!(error.to_string().contains("response id mismatch"));
}

#[test]
fn a_poisoned_transport_discards_events_buffered_before_failure() {
    let mut transport = transport("event-wrong-id", Duration::from_secs(1));
    let error = transport
        .request(GeneratedAcpxSidecarCommand::Initialize, json!({}))
        .expect_err("wrong response id must fail after the event is buffered");
    assert!(error.to_string().contains("response id mismatch"));
    let poll_error = transport
        .poll_event(Duration::ZERO)
        .expect_err("a poisoned transport must not expose retained events");
    assert!(poll_error.to_string().contains("unavailable"));
}

#[test]
fn bounds_events_while_waiting_for_a_response() {
    let mut transport = transport("flood", Duration::from_secs(10));
    let error = transport
        .request(GeneratedAcpxSidecarCommand::Initialize, json!({}))
        .expect_err("event flood must fail");
    assert!(error.to_string().contains("buffered event limit"));
}

#[test]
fn bounds_tiny_events_by_count_while_waiting_for_a_response() {
    let mut transport = transport("count-flood", Duration::from_secs(20));
    let error = transport
        .request(GeneratedAcpxSidecarCommand::Initialize, json!({}))
        .expect_err("a flood of tiny events must fail");
    assert!(error.to_string().contains("buffered event limit"));
}

#[test]
fn buffers_a_backlog_of_small_events_before_a_response() {
    let mut transport = transport("backlog", Duration::from_secs(10));
    transport
        .request(GeneratedAcpxSidecarCommand::Initialize, json!({}))
        .expect("a backlog within the byte budget should not fail the request");
    for expected in 1..=2_048 {
        let event = transport
            .poll_event(Duration::ZERO)
            .expect("buffered event should parse")
            .expect("buffered event should exist");
        assert_eq!(event.sequence, expected);
    }
    assert!(transport
        .poll_event(Duration::ZERO)
        .expect("drained buffer should not fail")
        .is_none());
    transport.shutdown().expect("fake sidecar should stop");
}

#[test]
fn frees_the_byte_budget_as_buffered_events_drain() {
    let mut transport = transport("large-backlog", Duration::from_secs(10));
    let mut expected = 1;
    for _ in 0..2 {
        transport
            .request(GeneratedAcpxSidecarCommand::SessionRead, json!({}))
            .expect("a drained buffer should admit the next backlog");
        for _ in 0..192 {
            let event = transport
                .poll_event(Duration::ZERO)
                .expect("buffered event should parse")
                .expect("buffered event should exist");
            assert_eq!(event.sequence, expected);
            expected += 1;
        }
    }
    transport.shutdown().expect("fake sidecar should stop");
}

#[test]
fn rejects_an_oversized_stdout_frame() {
    let mut transport = transport("oversized", Duration::from_secs(1));
    let error = transport
        .request(GeneratedAcpxSidecarCommand::Initialize, json!({}))
        .expect_err("oversized frame must fail");
    assert!(error.to_string().contains("exceeded 1048576 bytes"));
}

#[test]
fn times_out_and_terminates_a_silent_sidecar() {
    let mut transport = transport("silent", Duration::from_millis(30));
    let started = Instant::now();
    let error = transport
        .request(GeneratedAcpxSidecarCommand::Initialize, json!({}))
        .expect_err("silent sidecar must time out");
    assert!(error.to_string().contains("timed out"));
    assert!(started.elapsed() < Duration::from_secs(1));
}

#[test]
fn an_empty_event_poll_does_not_poison_the_transport() {
    let mut transport = transport("silent", Duration::from_secs(1));
    assert_eq!(
        transport
            .poll_event(Duration::from_millis(20))
            .expect("an empty poll is not a protocol failure"),
        None
    );
    assert_eq!(
        transport
            .poll_event(Duration::from_millis(20))
            .expect("the transport remains available after an empty poll"),
        None
    );
    transport.shutdown().expect("fake sidecar should stop");
}

#[cfg(unix)]
#[test]
fn pi_shutdown_allows_owned_snapshot_cleanup_after_the_ordinary_two_second_grace() {
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let marker =
        std::env::temp_dir().join(format!("pi-sidecar-cleanup-{}-{nonce}", std::process::id()));
    let ready = marker.with_extension("ready");
    std::fs::write(&marker, b"owned snapshot cleanup pending").unwrap();
    // TERM is delivered to the same owned process group as in suspension.
    // Cleanup deliberately takes longer than the ordinary two-second grace.
    let script =
        "trap 'sleep 3; rm -- \"$1\"; exit 0' TERM; echo ready > \"$2\"; while :; do sleep 1; done";
    let config = AcpxSidecarTransportConfig {
        command: PathBuf::from("/bin/sh"),
        args: vec![
            "-c".into(),
            script.into(),
            "pi-cleanup-fixture".into(),
            marker.to_string_lossy().into_owned(),
            ready.to_string_lossy().into_owned(),
        ],
        verified_launch: None,
        request_timeout: Duration::from_secs(30),
        shutdown_grace: Duration::from_secs(2),
    };
    let mut transport = AcpxSidecarTransport::start_for_agent(&config, "pi").unwrap();
    let startup = Instant::now();
    while !ready.exists() && startup.elapsed() < Duration::from_secs(2) {
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(
        ready.exists(),
        "fixture did not install its TERM cleanup handler"
    );
    let started = Instant::now();
    transport.shutdown().unwrap();
    let removed = !marker.exists();
    let _ = std::fs::remove_file(&marker);
    let _ = std::fs::remove_file(&ready);
    assert!(
        removed,
        "Pi sidecar was killed before owned snapshot cleanup completed"
    );
    assert!(started.elapsed() < Duration::from_secs(10));
}

#[test]
fn rejects_an_unbounded_event_poll_without_poisoning_the_transport() {
    let mut transport = transport("silent", Duration::from_secs(1));
    let error = transport
        .poll_event(Duration::MAX)
        .expect_err("an unbounded event poll must be rejected");
    assert!(error.to_string().contains("must not exceed 120 s"));
    assert_eq!(
        transport
            .poll_event(Duration::ZERO)
            .expect("a caller timeout error must not poison the transport"),
        None
    );
    transport.shutdown().expect("fake sidecar should stop");
}

#[test]
fn keeps_valid_command_rejections_separate_from_protocol_failures() {
    let mut transport = transport("remote-error", Duration::from_secs(1));
    for command in [
        GeneratedAcpxSidecarCommand::Initialize,
        GeneratedAcpxSidecarCommand::SessionRead,
    ] {
        let error = transport
            .request(command, json!({}))
            .expect_err("fake command should be rejected");
        let message = error.to_string();
        assert!(message.contains("was rejected"));
        assert!(message.contains("classification=unclassified"));
        assert!(!message.contains("Q7Z9"));
        assert!(!message.contains("violet-circuit-4821"));
        assert!(!message.contains("unavailable"));
    }
    transport.shutdown().expect("fake sidecar should stop");
}

#[test]
fn preserves_closed_admission_categories_over_the_sidecar_pipe() {
    let mut transport = transport("remote-error", Duration::from_secs(1));
    for (code, category) in [
        ("ACPX_ADMISSION_INSTALLATION", "admission_installation"),
        ("ACPX_ADMISSION_CREDENTIAL", "admission_credential"),
        (
            "GROK_EFFORT_ACKNOWLEDGEMENT_MISSING",
            "grok_effort_acknowledgement_missing",
        ),
        ("GROK_MODEL_MISMATCH", "grok_model_mismatch"),
        ("ACPX_ADMISSION_CREDENTIAL_SECRET", "unclassified"),
        ("GROK_MODEL_MISMATCH_SECRET", "unclassified"),
    ] {
        let error = transport
            .request(
                GeneratedAcpxSidecarCommand::SessionOpen,
                json!({"errorCode":code}),
            )
            .unwrap_err();
        let message = error.to_string();
        assert!(message.contains(&format!("classification={category}")));
        assert!(!message.contains("violet-circuit-4821"));
        assert!(!message.contains("SECRET"));
    }
    transport.shutdown().unwrap();
}

// Live /swarm runs failed with only "classification=unclassified": the sidecar's
// own reason ("mode is supported only for Cursor") was dropped at this pipe.
#[test]
fn session_open_rejection_keeps_the_sidecar_code_and_reason_outside_the_error_text() {
    let mut sidecar = transport("remote-error", Duration::from_secs(1));
    for (code, classification) in [
        ("ACPX_SIDECAR_REQUEST_INVALID", "sidecar_request_invalid"),
        (
            "ANTIGRAVITY_SWARM_UNAVAILABLE",
            "antigravity_swarm_unavailable",
        ),
        (
            "ANTIGRAVITY_SWARM_SIGN_IN_REQUIRED",
            "antigravity_swarm_sign_in_required",
        ),
        (
            "ANTIGRAVITY_SWARM_RECEIPT_MISMATCH",
            "antigravity_swarm_receipt_mismatch",
        ),
        (
            "ANTIGRAVITY_SWARM_WORKSPACE_ESCAPE",
            "antigravity_swarm_workspace_escape",
        ),
        (
            "ANTIGRAVITY_SWARM_HELPERS_TIMEOUT",
            "antigravity_swarm_helpers_timeout",
        ),
        (
            "ACPX_CANDIDATE_ADMISSION_INVALID",
            "candidate_admission_invalid",
        ),
        ("acpx_sidecar_command_failed", "unclassified"),
    ] {
        let error = sidecar
            .request(
                GeneratedAcpxSidecarCommand::SessionOpen,
                json!({ "errorCode": code }),
            )
            .unwrap_err();
        let message = error.to_string();
        assert!(message.ends_with(&format!(
            "retryable=false, classification={classification})"
        )));
        assert!(!message.contains("violet-circuit-4821"));
        assert_eq!(
            error.sidecar_rejection(),
            Some(
                json!({ "command": "session.open", "code": code, "message": "violet-circuit-4821" })
            )
        );
    }
    // A provider cause has its own channel: its message is not copied.
    let cause = json!({ "schema": "paperclip.provider-failure.v1", "provider": "antigravity", "phase": "startup",
        "category": "unknown", "message": "Swarm is not available.", "providerCode": "ANTIGRAVITY_SWARM_UNAVAILABLE",
        "retryability": "unknown" });
    let error = sidecar
        .request(
            GeneratedAcpxSidecarCommand::SessionOpen,
            json!({ "errorCode": "ANTIGRAVITY_SWARM_UNAVAILABLE", "providerFailure": cause,
                "errorMessage": "Swarm is not available." }),
        )
        .unwrap_err();
    assert_eq!(error.provider_failure(), Some(cause.clone()));
    assert_eq!(
        error.sidecar_rejection(),
        Some(json!({ "command": "session.open", "code": "ANTIGRAVITY_SWARM_UNAVAILABLE" }))
    );
    // Operator detail beside the cause (what the provider offered) is kept for diagnostics.
    let error = sidecar
        .request(
            GeneratedAcpxSidecarCommand::SessionOpen,
            json!({ "errorCode": "ANTIGRAVITY_SWARM_UNAVAILABLE", "providerFailure": cause,
                "errorMessage": "The Antigravity CLI offered 2 models: gemini-4-argon-low, gemini-3.8-flash-low" }),
        )
        .unwrap_err();
    assert_eq!(error.provider_failure(), Some(cause));
    assert_eq!(
        error.sidecar_rejection(),
        Some(
            json!({ "command": "session.open", "code": "ANTIGRAVITY_SWARM_UNAVAILABLE",
            "message": "The Antigravity CLI offered 2 models: gemini-4-argon-low, gemini-3.8-flash-low" })
        )
    );
    sidecar.shutdown().unwrap();
    // A code outside the closed identifier shape fails the frame contract and is never echoed.
    let mut invalid = transport("remote-error", Duration::from_secs(1));
    let error = invalid
        .request(
            GeneratedAcpxSidecarCommand::SessionOpen,
            json!({ "errorCode": "token=amber secret" }),
        )
        .unwrap_err();
    assert!(error.sidecar_rejection().is_none());
    assert!(!error.to_string().contains("amber"));
    invalid.shutdown().unwrap();
}

#[test]
fn session_ensure_rejection_carries_its_provider_cause_outside_the_error_text() {
    let mut transport = transport("remote-error", Duration::from_secs(1));
    let cause = |category: &str| {
        json!({ "schema": "paperclip.provider-failure.v1", "provider": "anthropic", "phase": "startup",
            "category": category, "message": "You've hit your limit [REDACTED] amber-cause-5512",
            "retryability": "requires_action" })
    };
    for (category, classification) in [
        ("quota_exhausted", "provider_quota_exhausted"),
        ("unknown", "session_ensure_failed"),
    ] {
        let error = transport
            .request(
                GeneratedAcpxSidecarCommand::SessionOpen,
                json!({ "errorCode": "ACPX_SESSION_ENSURE_FAILED", "providerFailure": cause(category) }),
            )
            .unwrap_err();
        let message = error.to_string();
        assert!(message.contains(&format!(
            "retryable=false, classification={classification})"
        )));
        assert!(!message.contains("amber-cause-5512"));
        assert!(!message.contains("violet-circuit-4821"));
        assert_eq!(error.provider_failure(), Some(cause(category)));
    }
    transport.shutdown().unwrap();
}

#[test]
fn redacts_sidecar_stderr_when_the_process_exits() {
    let mut transport = transport("exit-secret", Duration::from_secs(1));
    let error = transport
        .request(GeneratedAcpxSidecarCommand::Initialize, json!({}))
        .expect_err("exited sidecar must fail");
    let message = error.to_string();
    assert!(message.contains("[REDACTED]"));
    assert!(!message.contains("amber-signal-7305"));
}

#[cfg(unix)]
#[test]
fn preserves_only_allowlisted_stderr_categories_when_the_process_exits() {
    let mut transport = AcpxSidecarTransport::start(&AcpxSidecarTransportConfig {
        command: PathBuf::from("/bin/sh"),
        args: vec![
            "-c".to_owned(),
            "printf '%s\n' 'TypeError [ERR_INVALID_ARG_TYPE]: token=amber-signal-7305' '    at /private/secret-project/session-123.js:42' 'triggerUncaughtException(err, true /* fromPromise */);' 'Error: ACPX provider spawned after ownership admission was sealed' 'code: EPIPE' 'UnknownProviderError: private-value' 'prefixECONNRESETsuffix' >&2; exit 1".to_owned(),
        ],
        verified_launch: None,
        request_timeout: Duration::from_secs(1),
        shutdown_grace: Duration::from_millis(50),
    })
    .expect("diagnostic fixture should start");
    let error = transport
        .poll_event(Duration::from_secs(1))
        .expect_err("exited sidecar must fail");
    let message = error.to_string();
    assert!(message.contains("stderrCategories=broken_pipe,invalid_argument_type,javascript_type_error,provider_spawn_after_ownership_seal,unhandled_rejection"));
    assert!(message.contains("stderrTail="));
    assert!(message.contains("[REDACTED]"));
    for sensitive in [
        "amber-signal-7305",
        "secret-project",
        "session-123",
        "private-value",
        "UnknownProviderError",
        "connection_reset",
        "TypeError",
    ] {
        assert!(!message.contains(sensitive));
    }
}

#[test]
fn previous_release_gateway_binding_and_unrelated_secrets_never_reach_the_sidecar() {
    const CHILD: &str = "PAPERCLIP_TEST_MCP_ENV_CHILD";
    if std::env::var_os(CHILD).is_none() {
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "previous_release_gateway_binding_and_unrelated_secrets_never_reach_the_sidecar",
                "--nocapture",
            ])
            .env(CHILD, "1")
            .env("PAPERCLIP_NATIVE_MCP_NAME", "paperclip-assigned")
            .env("PAPERCLIP_NATIVE_MCP_URL", "http://127.0.0.1:3100/mcp")
            .env(
                "PAPERCLIP_NATIVE_MCP_TOKEN",
                "fixture-token-never-returned-in-test-output",
            )
            .env("UNRELATED_EVAL_SECRET", "must-not-cross-boundary")
            .env(
                "PAPERCLIP_ACPX_CREDENTIAL_BINDING",
                r#"{"schema":"paperclip.acpx_credential_binding.v1","agent":"pi","sessionId":"session-1","names":["OPENROUTER_API_KEY","GEMINI_API_KEY","MY_PI_SERVICE_KEY","LD_API_KEY","DYLD_API_KEY","PAPERCLIP_PI_PROVIDERS"]}"#,
            )
            .envs(
                [
                    "ANTHROPIC_API_KEY",
                    "CLAUDE_CODE_OAUTH_TOKEN",
                    "OPENAI_API_KEY",
                    "CODEX_API_KEY",
                    "OPENROUTER_API_KEY",
                    "GEMINI_API_KEY",
                    "MY_PI_SERVICE_KEY",
                    "LD_API_KEY",
                    "DYLD_API_KEY",
                    "PAPERCLIP_PI_PROVIDERS",
                    "CURSOR_API_KEY",
                    "CURSOR_AUTH_TOKEN",
                    "COPILOT_GITHUB_TOKEN",
                    "GITHUB_TOKEN",
                    "GH_TOKEN",
                ]
                .into_iter()
                .map(|key| (key, "fixture-credential")),
            )
            .status()
            .unwrap();
        assert!(status.success(), "isolated gateway environment test failed");
        return;
    }
    for agent in ["claude", "codex", "pi", "cursor", "copilot"] {
        let mut sidecar = AcpxSidecarTransport::start_for_agent(
            &AcpxSidecarTransportConfig {
                command: PathBuf::from(env!("CARGO_BIN_EXE_fake-acpx-sidecar")),
                args: vec!["--mode".into(), "mcp-environment".into()],
                verified_launch: None,
                request_timeout: Duration::from_secs(2),
                shutdown_grace: Duration::from_millis(50),
            },
            agent,
        )
        .unwrap();
        let response = sidecar
            .request(GeneratedAcpxSidecarCommand::Initialize, json!({}))
            .unwrap();
        assert_eq!(response["name"], serde_json::Value::Null);
        assert_eq!(response["url"], serde_json::Value::Null);
        assert_eq!(
            response["hasToken"], false,
            "previous-release gateway credential reached the sidecar"
        );
        assert_eq!(response["hasUnrelatedSecret"], false);
        let expected = match agent {
            "claude" => vec!["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
            "codex" => vec!["OPENAI_API_KEY", "CODEX_API_KEY"],
            "pi" => vec![
                "OPENROUTER_API_KEY",
                "GEMINI_API_KEY",
                "MY_PI_SERVICE_KEY",
                "LD_API_KEY",
                "DYLD_API_KEY",
                "PAPERCLIP_PI_PROVIDERS",
            ],
            "cursor" => vec!["CURSOR_API_KEY", "CURSOR_AUTH_TOKEN"],
            "copilot" => vec!["COPILOT_GITHUB_TOKEN"],
            _ => unreachable!(),
        };
        assert_eq!(response["credentialKeys"], json!(expected));
        assert_eq!(
            response["credentialBinding"],
            if matches!(agent, "pi" | "cursor" | "copilot") {
                json!(
                    r#"{"schema":"paperclip.acpx_credential_binding.v1","agent":"pi","sessionId":"session-1","names":["OPENROUTER_API_KEY","GEMINI_API_KEY","MY_PI_SERVICE_KEY","LD_API_KEY","DYLD_API_KEY","PAPERCLIP_PI_PROVIDERS"]}"#
                )
            } else {
                serde_json::Value::Null
            }
        );
        sidecar.shutdown().unwrap();
    }
}

#[test]
fn antigravity_candidate_forwards_only_selected_credentials_and_binding() {
    const CHILD: &str = "PAPERCLIP_TEST_ANTIGRAVITY_ENV_CHILD";
    let selected = match std::env::var(CHILD) {
        Ok(selected) => selected,
        Err(_) => {
            for selected in [
                "GEMINI_API_KEY",
                "PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET",
            ] {
                let status = std::process::Command::new(std::env::current_exe().unwrap())
                    .args([
                        "--exact",
                        "antigravity_candidate_forwards_only_selected_credentials_and_binding",
                        "--nocapture",
                    ])
                    .env_clear()
                    .env("PATH", std::env::var_os("PATH").unwrap_or_default())
                    .env(CHILD, selected)
                    .env(selected, "fixture-selected-credential")
                    .env(
                        "PAPERCLIP_ACPX_CREDENTIAL_BINDING",
                        "fixture-controller-binding",
                    )
                    .envs(
                        [
                            "ANTHROPIC_API_KEY",
                            "OPENAI_API_KEY",
                            "COPILOT_GITHUB_TOKEN",
                            "UNRELATED_EVAL_SECRET",
                            "GEMINI_HOME",
                            "GOOGLE_APPLICATION_CREDENTIALS",
                            "GOOGLE_API_KEY",
                            "GOOGLE_CLOUD_PROJECT",
                            "AGY_ACP_FORCE_FILE_STORAGE",
                            "PYTHONPATH",
                            "PYTHONHOME",
                        ]
                        .into_iter()
                        .map(|key| (key, "fixture-ambient-must-not-cross")),
                    )
                    .status()
                    .unwrap();
                assert!(
                    status.success(),
                    "isolated Antigravity environment test failed"
                );
            }
            return;
        }
    };
    let mut sidecar = AcpxSidecarTransport::start_for_agent(
        &AcpxSidecarTransportConfig {
            command: PathBuf::from(env!("CARGO_BIN_EXE_fake-acpx-sidecar")),
            args: vec!["--mode".into(), "mcp-environment".into()],
            verified_launch: None,
            request_timeout: Duration::from_secs(2),
            shutdown_grace: Duration::from_millis(50),
        },
        "antigravity",
    )
    .unwrap();
    let response = sidecar
        .request(GeneratedAcpxSidecarCommand::Initialize, json!({}))
        .unwrap();
    assert_eq!(response["credentialKeys"], json!([selected]));
    assert_eq!(response["credentialBinding"], "fixture-controller-binding");
    assert_eq!(response["hasUnrelatedSecret"], false);
    assert_eq!(response["ambientAntigravityKeys"], json!([]));
    sidecar.shutdown().unwrap();
}

#[test]
fn pi_ordinary_request_timeout_still_retires_the_sidecar() {
    let mut sidecar = AcpxSidecarTransport::start_for_agent(
        &AcpxSidecarTransportConfig {
            command: PathBuf::from(env!("CARGO_BIN_EXE_fake-acpx-sidecar")),
            args: vec!["--mode".to_owned(), "silent".to_owned()],
            verified_launch: None,
            request_timeout: Duration::from_millis(30),
            shutdown_grace: Duration::from_millis(50),
        },
        "pi",
    )
    .unwrap();
    let started = Instant::now();
    let error = sidecar
        .request(GeneratedAcpxSidecarCommand::Initialize, json!({}))
        .unwrap_err();
    assert!(error.to_string().contains("timed out"));
    assert!(started.elapsed() < Duration::from_secs(1));
    assert!(sidecar
        .request(GeneratedAcpxSidecarCommand::SessionOpen, json!({}))
        .unwrap_err()
        .to_string()
        .contains("unavailable"));
    sidecar
        .shutdown()
        .expect("timeout cleanup remains idempotent");
}

#[test]
#[cfg(unix)]
fn managed_claude_broker_transport_reaches_the_sidecar_without_host_credentials() {
    const CHILD: &str = "PAPERCLIP_TEST_MANAGED_BROKER_CHILD";
    if std::env::var_os(CHILD).is_none() {
        for (agent, launcher) in [
            ("claude", "/managed"),
            ("claude", ""),
            ("claude", "  "),
            ("codex", "/managed"),
            ("cursor", "/managed"),
        ] {
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "managed_claude_broker_transport_reaches_the_sidecar_without_host_credentials",
                ])
                .env_clear()
                .env(CHILD, agent)
                .env("PATH", "/usr/bin:/bin")
                .env("BASH_ENV", "/managed/.bashrc")
                .env("ZDOTDIR", "/managed")
                .env("GH_CONFIG_DIR", "/managed")
                .env("PAPERCLIP_GITHUB_LAUNCHER_DIR", launcher)
                .env("PAPERCLIP_GITHUB_BROKER_URL", "http://127.0.0.1:3210")
                .env("PAPERCLIP_GITHUB_BROKER_TOKEN", "session-capability")
                .env("PAPERCLIP_GITHUB_BRIDGE_TOKEN", "bridge-capability")
                .env("GH_TOKEN", "unbound-secret")
                .env("GITHUB_TOKEN", "unbound-secret")
                .env("UNRELATED_SECRET", "unbound-secret")
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "agent={agent}, launcher={launcher:?}: {} {}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr),
            );
        }
        return;
    }
    let agent = std::env::var(CHILD).unwrap();
    let names = [
        "BASH_ENV",
        "ZDOTDIR",
        "GH_CONFIG_DIR",
        "PAPERCLIP_GITHUB_LAUNCHER_DIR",
        "PAPERCLIP_GITHUB_BROKER_URL",
        "PAPERCLIP_GITHUB_BROKER_TOKEN",
        "PAPERCLIP_GITHUB_BRIDGE_TOKEN",
        "GH_TOKEN",
        "GITHUB_TOKEN",
        "UNRELATED_SECRET",
    ];
    let arguments = names.map(|name| format!("\"${name}\"")).join(" ");
    let response = json!({
        "protocolVersion": GENERATED_ACPX_SIDECAR_PROTOCOL_VERSION,
        "id": 1, "ok": true, "result": { "environment": vec!["%s"; names.len()] },
    });
    let config = AcpxSidecarTransportConfig {
        command: PathBuf::from("/bin/sh"),
        args: vec![
            "-c".into(),
            format!("IFS= read -r request; printf '{response}\\n' {arguments}; IFS= read -r next"),
        ],
        verified_launch: None,
        request_timeout: Duration::from_secs(1),
        shutdown_grace: Duration::from_millis(100),
    };
    let mut transport = AcpxSidecarTransport::start_for_agent(&config, &agent).unwrap();
    let managed = agent == "claude"
        && !std::env::var("PAPERCLIP_GITHUB_LAUNCHER_DIR")
            .unwrap()
            .trim()
            .is_empty();
    let response = transport
        .request(GeneratedAcpxSidecarCommand::Initialize, json!({}))
        .expect("sidecar should report its launch environment");
    for (index, name) in names.iter().enumerate() {
        let value = response["environment"][index].as_str().unwrap();
        let expected = if (index < 4 && agent == "claude") || ((4..7).contains(&index) && managed) {
            std::env::var(name).unwrap()
        } else {
            String::new()
        };
        assert_eq!(value, expected, "sidecar environment: {name}");
    }
    transport.shutdown().unwrap();
}

#[test]
#[cfg(unix)]
fn host_credential_file_reaches_only_file_credential_sidecars() {
    const CHILD: &str = "PAPERCLIP_TEST_CREDENTIAL_FILE_CHILD";
    const CONFLICT: &str = "PAPERCLIP_TEST_CREDENTIAL_FILE_CONFLICT";
    if std::env::var_os(CHILD).is_none() {
        for (agent, conflict) in [
            ("codex", None),
            ("grok", None),
            ("claude", None),
            ("codex", Some("PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET")),
            ("grok", Some("XAI_API_KEY")),
        ] {
            let mut command = std::process::Command::new(std::env::current_exe().unwrap());
            command
                .args([
                    "--exact",
                    "host_credential_file_reaches_only_file_credential_sidecars",
                ])
                .env_clear()
                .env(CHILD, agent)
                .env("PATH", "/usr/bin:/bin")
                .env(
                    "PAPERCLIP_ACPX_AUTH_JSON_FILE",
                    "/host/credentials/auth.json",
                );
            if let Some(name) = conflict {
                command.env(CONFLICT, name).env(name, "conflicting-canary");
            }
            let output = command.output().unwrap();
            assert!(
                output.status.success(),
                "agent={agent}, conflict={conflict:?}: {} {}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr),
            );
        }
        return;
    }
    let agent = std::env::var(CHILD).unwrap();
    let response = json!({
        "protocolVersion": GENERATED_ACPX_SIDECAR_PROTOCOL_VERSION,
        "id": 1, "ok": true, "result": { "environment": "%s" },
    });
    let config = AcpxSidecarTransportConfig {
        command: PathBuf::from("/bin/sh"),
        args: vec![
            "-c".into(),
            format!(
                "IFS= read -r request; printf '{response}\\n' \"$PAPERCLIP_ACPX_AUTH_JSON_FILE\"; IFS= read -r next"
            ),
        ],
        verified_launch: None,
        request_timeout: Duration::from_secs(1),
        shutdown_grace: Duration::from_millis(100),
    };
    let started = AcpxSidecarTransport::start_for_agent(&config, &agent);
    if std::env::var_os(CONFLICT).is_some() {
        let error = started
            .err()
            .expect("a second credential source fails closed");
        assert!(error.to_string().contains("ambiguous"), "{error}");
        return;
    }
    if !matches!(agent.as_str(), "codex" | "grok") {
        let error = started.err().expect("other agents fail closed");
        assert!(error.to_string().contains("supported ACPX"), "{error}");
        return;
    }
    let mut transport = started.unwrap();
    let response = transport
        .request(GeneratedAcpxSidecarCommand::Initialize, json!({}))
        .expect("sidecar should report its launch environment");
    assert_eq!(response["environment"], "/host/credentials/auth.json");
    transport.shutdown().unwrap();
}

#[test]
#[cfg(unix)]
fn preconfigured_and_prepared_homes_forward_user_identity_without_synthesizing_claude_config_dir_or_leaking_to_isolated_runs(
) {
    const CHILD: &str = "PAPERCLIP_TEST_PRECONFIGURED_USER_ENV_CHILD";
    const MODE: &str = "PAPERCLIP_TEST_PRECONFIGURED_USER_ENV_MODE";
    const EXPLICIT_CLAUDE_DIR: &str = "PAPERCLIP_TEST_PRECONFIGURED_EXPLICIT_CLAUDE_DIR";
    if std::env::var_os(CHILD).is_none() {
        for (agent, mode, explicit_claude_dir) in [
            ("claude", "preconfigured", false),
            ("claude", "preconfigured", true),
            ("claude", "prepared", false),
            ("claude", "isolated", false),
            ("codex", "isolated", false),
        ] {
            let mut command = std::process::Command::new(std::env::current_exe().unwrap());
            command
                .args([
                    "--exact",
                    "preconfigured_and_prepared_homes_forward_user_identity_without_synthesizing_claude_config_dir_or_leaking_to_isolated_runs",
                ])
                .env_clear()
                .env(CHILD, agent)
                .env(MODE, mode)
                .env("PATH", "/usr/bin:/bin")
                .env("HOME", "/Users/operator")
                .env("USER", "operator")
                .env("LOGNAME", "operator-login");
            if mode == "preconfigured" {
                command.env("PAPERCLIP_RUNNER_HOME_MODE", "preconfigured");
                if explicit_claude_dir {
                    command
                        .env(EXPLICIT_CLAUDE_DIR, "1")
                        .env("CLAUDE_CONFIG_DIR", "/Users/operator/.claude-custom");
                }
            } else if mode == "prepared" {
                command.env(
                    "PAPERCLIP_RUNNER_PREPARED_HARNESS_HOME",
                    "/Users/operator/.claude-prepared",
                );
            } else {
                command.env("CLAUDE_CONFIG_DIR", "/Users/operator/.claude-ambient");
            }
            let output = command.output().unwrap();
            assert!(
                output.status.success(),
                "agent={agent}, mode={mode}, explicit_claude_dir={explicit_claude_dir}: {} {}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr),
            );
        }
        return;
    }

    let agent = std::env::var(CHILD).unwrap();
    let mode = std::env::var(MODE).unwrap();
    let explicit_claude_dir = std::env::var_os(EXPLICIT_CLAUDE_DIR).is_some();
    let probes = [
        ("HOME", "\"$HOME\""),
        ("USER", "\"$USER\""),
        ("USER_SET", "\"${USER+set}\""),
        ("LOGNAME", "\"$LOGNAME\""),
        ("LOGNAME_SET", "\"${LOGNAME+set}\""),
        ("CLAUDE_CONFIG_DIR", "\"$CLAUDE_CONFIG_DIR\""),
        ("CLAUDE_CONFIG_DIR_SET", "\"${CLAUDE_CONFIG_DIR+set}\""),
        (
            "PAPERCLIP_RUNNER_HOME_MODE",
            "\"$PAPERCLIP_RUNNER_HOME_MODE\"",
        ),
        (
            "PAPERCLIP_RUNNER_PREPARED_HARNESS_HOME",
            "\"$PAPERCLIP_RUNNER_PREPARED_HARNESS_HOME\"",
        ),
    ];
    let arguments = probes.map(|(_, expr)| expr).join(" ");
    let response = json!({
        "protocolVersion": GENERATED_ACPX_SIDECAR_PROTOCOL_VERSION,
        "id": 1,
        "ok": true,
        "result": { "environment": vec!["%s"; probes.len()] },
    });
    let config = AcpxSidecarTransportConfig {
        command: PathBuf::from("/bin/sh"),
        args: vec![
            "-c".into(),
            format!("IFS= read -r request; printf '{response}\\n' {arguments}; IFS= read -r next"),
        ],
        verified_launch: None,
        request_timeout: Duration::from_secs(1),
        shutdown_grace: Duration::from_millis(100),
    };
    let mut transport = AcpxSidecarTransport::start_for_agent(&config, &agent).unwrap();
    let observed = transport
        .request(GeneratedAcpxSidecarCommand::Initialize, json!({}))
        .expect("sidecar should report its launch environment");
    let get = |key: &str| -> &str {
        let index = probes.iter().position(|(name, _)| *name == key).unwrap();
        observed["environment"][index].as_str().unwrap()
    };
    assert_eq!(get("HOME"), "/Users/operator");
    match mode.as_str() {
        "preconfigured" => {
            assert_eq!(get("USER"), "operator");
            assert_eq!(get("USER_SET"), "set");
            assert_eq!(get("LOGNAME"), "operator-login");
            assert_eq!(get("LOGNAME_SET"), "set");
            assert_eq!(get("PAPERCLIP_RUNNER_HOME_MODE"), "preconfigured");
            if explicit_claude_dir {
                assert_eq!(get("CLAUDE_CONFIG_DIR"), "/Users/operator/.claude-custom");
                assert_eq!(get("CLAUDE_CONFIG_DIR_SET"), "set");
            } else {
                assert_eq!(get("CLAUDE_CONFIG_DIR"), "");
                assert_eq!(get("CLAUDE_CONFIG_DIR_SET"), "");
            }
        }
        "prepared" => {
            assert_eq!(get("USER"), "operator");
            assert_eq!(get("USER_SET"), "set");
            assert_eq!(get("LOGNAME"), "operator-login");
            assert_eq!(get("LOGNAME_SET"), "set");
            assert_eq!(
                get("PAPERCLIP_RUNNER_PREPARED_HARNESS_HOME"),
                "/Users/operator/.claude-prepared"
            );
            assert_eq!(get("CLAUDE_CONFIG_DIR_SET"), "");
        }
        "isolated" => {
            assert_eq!(get("USER"), "");
            assert_eq!(get("USER_SET"), "");
            assert_eq!(get("LOGNAME"), "");
            assert_eq!(get("LOGNAME_SET"), "");
            assert_eq!(get("CLAUDE_CONFIG_DIR"), "");
            assert_eq!(get("CLAUDE_CONFIG_DIR_SET"), "");
            assert_eq!(get("PAPERCLIP_RUNNER_HOME_MODE"), "");
            assert_eq!(get("PAPERCLIP_RUNNER_PREPARED_HARNESS_HOME"), "");
        }
        _ => unreachable!(),
    }
    transport.shutdown().unwrap();
}

#[test]
fn whitespace_only_credential_placeholders_do_not_cross_sidecar_boundary() {
    const CHILD: &str = "PAPERCLIP_TEST_WHITESPACE_CREDENTIAL_CHILD";
    if std::env::var_os(CHILD).is_none() {
        for agent in ["grok", "antigravity", "claude"] {
            let mut command = std::process::Command::new(std::env::current_exe().unwrap());
            command
                .args([
                    "--exact",
                    "whitespace_only_credential_placeholders_do_not_cross_sidecar_boundary",
                ])
                .env_clear()
                .env(CHILD, agent)
                .env("PATH", "/usr/bin:/bin")
                .env("PAPERCLIP_ACPX_AUTH_JSON_FILE", "   ")
                .env("PAPERCLIP_ACPX_GROK_AUTH_JSON_SECRET", " \t\n ")
                .env("PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET", "   ")
                .env("XAI_API_KEY", "fixture-xai-key")
                .env("GEMINI_API_KEY", "fixture-gemini-key")
                .env("ANTHROPIC_API_KEY", "fixture-anthropic-key");
            let output = command.output().unwrap();
            assert!(
                output.status.success(),
                "agent={agent}: {} {}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr),
            );
        }
        return;
    }
    let agent = std::env::var(CHILD).unwrap();
    let response = json!({
        "protocolVersion": GENERATED_ACPX_SIDECAR_PROTOCOL_VERSION,
        "id": 1,
        "ok": true,
        "result": { "environment": ["%s", "%s", "%s", "%s", "%s"] },
    });
    let config = AcpxSidecarTransportConfig {
        command: PathBuf::from("/bin/sh"),
        args: vec![
            "-c".into(),
            format!(
                "IFS= read -r request; printf '{response}\\n' \
                 \"${{PAPERCLIP_ACPX_AUTH_JSON_FILE+set}}\" \
                 \"${{PAPERCLIP_ACPX_GROK_AUTH_JSON_SECRET+set}}\" \
                 \"${{PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET+set}}\" \
                 \"$XAI_API_KEY\" \
                 \"$GEMINI_API_KEY\"; IFS= read -r next"
            ),
        ],
        verified_launch: None,
        request_timeout: Duration::from_secs(1),
        shutdown_grace: Duration::from_millis(100),
    };
    let mut transport = AcpxSidecarTransport::start_for_agent(&config, &agent)
        .expect("whitespace-only placeholders must not fail sidecar launch");
    let observed = transport
        .request(GeneratedAcpxSidecarCommand::Initialize, json!({}))
        .expect("sidecar should report launch env");
    let env_values = observed["environment"].as_array().unwrap();
    assert_eq!(env_values[0], "");
    assert_eq!(env_values[1], "");
    assert_eq!(env_values[2], "");
    if agent == "grok" {
        assert_eq!(env_values[3], "fixture-xai-key");
    }
    if agent == "antigravity" {
        assert_eq!(env_values[4], "fixture-gemini-key");
    }
    transport.shutdown().unwrap();
}
