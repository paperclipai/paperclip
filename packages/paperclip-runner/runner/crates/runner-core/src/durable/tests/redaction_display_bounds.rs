#[test]
fn redaction_growth_keeps_a_full_tool_output_inside_its_schema_bound() {
    let mut config = config(PathBuf::from("unused"));
    config.max_outbox_bytes = 1024 * 1024;
    config.max_frame_bytes = 256 * 1024;
    for (needle, secret) in [
        ("GITHUB_TOKEN: ***", "***"),
        ("token=abc", "token=abc"),
        ("Authorization: Bearer x", "Bearer x"),
        ("password: hunter2", "hunter2"),
    ] {
        let mut state = DurableState::new(&config);
        let line = format!("{}\n{needle}\n", "x".repeat(70));
        let text: String = line
            .repeat(65_536 / line.len() + 1)
            .chars()
            .take(65_536)
            .collect();
        state
            .enqueue_event(&config, "tool.execution.completed", EventPriority::P1, json!({
                "schema":"paperclip.tool.execution.v1","executionId":"tool-1","transport":"builtin","operation":"execute","status":"completed",
                "output":text,"outputBytes":200_000,"outputTruncated":false,"outputDigest":format!("sha256:{}", "a".repeat(64))
            }))
            .unwrap_or_else(|error| panic!("{needle} was rejected: {error:?}"));
        let stored = state.outbox[0]
            .envelope
            .pointer("/payload/payload")
            .unwrap();
        let output = stored["output"].as_str().unwrap();
        let redacted = redact_sensitive_text_values(&text);
        let expected: String = redacted
            .chars()
            .skip(redacted.chars().count() - 65_536)
            .collect();
        assert_eq!(output, expected, "{needle}");
        assert!(!output.contains(secret), "{needle}");
        assert_eq!(stored["outputTruncated"], true, "{needle}");
        assert!(crate::acpx_event_payload::has_bounded_rich_display_shape(
            "tool.execution.completed",
            stored
        ));
    }
}

#[test]
fn redaction_growth_keeps_a_bounded_notice_summary_inside_its_schema_bound() {
    let config = config(PathBuf::from("unused"));
    let mut state = DurableState::new(&config);
    let summary = format!("token=abc {}", "y".repeat(3_990));
    assert_eq!(summary.chars().count(), 4_000);
    state
        .enqueue_event(&config, "provider.notice.recorded", EventPriority::P1, json!({
            "schema":"paperclip.provider.notice.v1","noticeId":"notice-1","severity":"info","category":"provider.status",
            "scope":"turn","recoverable":true,"userActionable":false,"summary":summary
        }))
        .unwrap();
    let stored = state.outbox[0]
        .envelope
        .pointer("/payload/payload")
        .unwrap();
    let stored_summary = stored["summary"].as_str().unwrap();
    assert_eq!(stored_summary.chars().count(), 4_000);
    assert!(stored_summary.starts_with("token=[REDACTED] y"));
    assert!(stored.get("outputTruncated").is_none());
}

#[test]
fn redaction_within_the_bound_leaves_short_tool_output_whole() {
    let config = config(PathBuf::from("unused"));
    let mut state = DurableState::new(&config);
    state
        .enqueue_event(&config, "tool.execution.completed", EventPriority::P1, json!({
            "schema":"paperclip.tool.execution.v1","executionId":"tool-1","transport":"builtin","operation":"execute","status":"completed",
            "output":"before\ntoken=abc\nafter","outputBytes":22,"outputTruncated":false,"outputDigest":null
        }))
        .unwrap();
    let stored = state.outbox[0]
        .envelope
        .pointer("/payload/payload")
        .unwrap();
    assert_eq!(stored["output"], "before\ntoken=[REDACTED]\nafter");
    assert_eq!(stored["outputTruncated"], false);
}

#[test]
fn context_compacted_null_token_counts_are_not_redacted_while_string_secrets_are() {
    let config = config(PathBuf::from("unused"));
    let mut state = DurableState::new(&config);
    state
        .enqueue_event(
            &config,
            "context.compacted",
            EventPriority::P1,
            json!({
                "schema": "paperclip.context.compacted.v1",
                "compactionId": "msg_compact_user_1",
                "reason": "provider",
                "preTokens": null,
                "postTokens": null,
                "sameSession": true
            }),
        )
        .unwrap_or_else(|error| panic!("context.compacted with null token counts was rejected: {error:?}"));
    let stored = state.outbox[0]
        .envelope
        .pointer("/payload/payload")
        .unwrap();
    assert_eq!(stored["preTokens"], Value::Null);
    assert_eq!(stored["postTokens"], Value::Null);
    assert!(crate::acpx_event_payload::has_bounded_rich_display_shape(
        "context.compacted",
        stored
    ));

    // Positive numeric counts also pass through untouched.
    state
        .enqueue_event(
            &config,
            "context.compacted",
            EventPriority::P1,
            json!({
                "schema": "paperclip.context.compacted.v1",
                "compactionId": "msg_compact_user_2",
                "reason": "context_window",
                "preTokens": 98_304,
                "postTokens": 17_062,
                "sameSession": true
            }),
        )
        .unwrap();
    let numeric = state.outbox[1]
        .envelope
        .pointer("/payload/payload")
        .unwrap();
    assert_eq!(numeric["preTokens"], 98_304);
    assert_eq!(numeric["postTokens"], 17_062);

    // String credentials smuggled under token-counter keys remain redacted.
    let smuggled = sanitize_value(&json!({
        "preTokens": "sk-secret-pre",
        "postTokens": "sk-secret-post",
        "inputTokens": "sk-secret-input"
    }));
    assert_eq!(smuggled["preTokens"], "[REDACTED]");
    assert_eq!(smuggled["postTokens"], "[REDACTED]");
    assert_eq!(smuggled["inputTokens"], "[REDACTED]");
}

#[test]
fn completed_claude_compaction_notice_survives_the_durable_writer() {
    let config = config(PathBuf::from("unused"));
    let mut state = DurableState::new(&config);
    for phase in ["running", "completed"] {
        for event in crate::provider_events::normalize_acpx_runtime_event(
            crate::acpx_event_payload::AcpxRuntimeEventKind::ProviderNotice,
            &json!({
                "type": "provider_notice", "severity": "info", "category": "context_compaction",
                "summary": "Compacting context", "noticeKey": "compaction-1",
                "details": [{"name": "Phase", "value": phase}]
            }),
            None, "event-7", "turn-1", 0,
        ) {
            let event_type = event.event_type.clone();
            state
                .enqueue_event(&config, event.event_type, event.priority, event.payload)
                .unwrap_or_else(|error| panic!("{event_type} was rejected: {error:?}"));
        }
    }
    assert_eq!(state.outbox[2].event_type, "context.compacted");
}

#[test]
fn token_counters_redact_every_value_that_is_not_a_count() {
    for key in ["preTokens", "postTokens"] {
        for value in [
            json!("credential-tail"),
            json!({"nested": "credential-tail"}),
            json!(["credential-tail"]),
            json!(true),
        ] {
            let payload = json!({key: value});
            assert_eq!(sanitize_value(&payload)[key], "[REDACTED]", "{key}");
            assert_eq!(
                sanitize_bounded_display_value(&payload)[key],
                "[REDACTED]",
                "{key}"
            );
        }
    }
}

#[test]
fn informational_display_that_cannot_be_stored_redacted_becomes_a_diagnostic() {
    let mut config = config(PathBuf::from("unused"));
    config.max_outbox_bytes = 1024 * 1024;
    config.max_frame_bytes = 512 * 1024;
    let secret = "sk-fixture-redaction-identity";
    let steps: Vec<Value> = (0..100)
        .map(|index| {
            json!({"stepId": format!("step-{index}"), "body": "token=x ".repeat(200), "status": "pending"})
        })
        .collect();
    for (event_type, payload) in [
        (
            "context.compacted",
            json!({
                "schema": "paperclip.context.compacted.v1", "compactionId": secret,
                "reason": "provider", "preTokens": null, "postTokens": null, "sameSession": true
            }),
        ),
        (
            "provider.notice.recorded",
            json!({
                "schema": "paperclip.provider.notice.v1", "noticeId": "notice-1", "severity": "info",
                "category": "provider.status", "scope": "turn", "recoverable": true,
                "userActionable": false, "summary": "status", "provenance": {
                    "method": "status", "eventType": "status", "sessionId": secret, "turnId": "turn-1"
                }
            }),
        ),
        (
            "plan.updated",
            json!({
                "schema": "paperclip.plan.updated.v1", "planId": "plan-1", "revision": 1,
                "steps": steps, "complete": false, "syncStatus": "not_applicable"
            }),
        ),
    ] {
        assert!(
            crate::acpx_event_payload::has_bounded_rich_display_shape(event_type, &payload),
            "{event_type}"
        );
        let mut state = DurableState::new(&config);
        state
            .enqueue_executor_event(
                &config,
                "executor-1".to_owned(),
                event_type.to_owned(),
                EventPriority::P1,
                payload.clone(),
            )
            .unwrap_or_else(|error| panic!("{event_type} was rejected: {error:?}"));
        assert!(state
            .has_executor_event_receipt("executor-1", event_type, EventPriority::P1, &payload)
            .unwrap());
        let serialized = serde_json::to_string(&state).unwrap();
        assert!(!serialized.contains(secret), "{event_type}");
        assert!(!serialized.contains("token=x"), "{event_type}");
        let reloaded: DurableState = serde_json::from_str(&serialized).unwrap();
        assert_eq!(reloaded.outbox[0].event_type, "harness.diagnostic");
        let stored = &reloaded.outbox[0].envelope["payload"];
        assert_eq!(stored["eventType"], "harness.diagnostic");
        assert_eq!(
            stored["payload"]["code"],
            "display_activity_redaction_dropped"
        );
        assert!(stored["payload"]["message"]
            .as_str()
            .unwrap()
            .contains(event_type));
        state
            .enqueue_event(
                &config,
                "turn.completed",
                EventPriority::P0,
                json!({"status": "completed"}),
            )
            .unwrap();
    }
}

#[test]
fn file_change_evidence_that_outgrows_its_byte_bound_keeps_its_event_without_patches() {
    let mut config = config(PathBuf::from("unused"));
    config.max_outbox_bytes = 1024 * 1024;
    config.max_frame_bytes = 512 * 1024;
    let changes: Vec<Value> = (0..10)
        .map(|index| {
            json!({
                "path": format!("src/file-{index}.txt"), "operation": "modify", "previousPath": null,
                "additions": 1, "deletions": 1, "diff": "token=x ".repeat(3_000), "diffTruncated": false
            })
        })
        .collect();
    let files: Vec<Value> = changes
        .iter()
        .map(|change| {
            let mut file = change.clone();
            file["binary"] = json!(false);
            file
        })
        .collect();
    for (event_type, list, payload) in [
        (
            "tool.execution.completed",
            "fileChanges",
            json!({
                "schema": "paperclip.tool.execution.v1", "executionId": "tool-1", "transport": "builtin",
                "operation": "edit", "status": "completed", "output": "done", "outputBytes": 4,
                "outputTruncated": false, "outputDigest": null, "fileChanges": changes
            }),
        ),
        (
            "workspace.change.updated",
            "files",
            json!({
                "schema": "paperclip.workspace.diff.v1", "changeSetId": "changes-1", "revision": 1,
                "source": "harness_reported", "complete": false, "files": files,
                "totals": {"files": 10, "additions": 10, "deletions": 10}, "patchArtifactRef": null
            }),
        ),
    ] {
        let mut state = DurableState::new(&config);
        state
            .enqueue_event(&config, event_type, EventPriority::P1, payload)
            .unwrap_or_else(|error| panic!("{event_type} was rejected: {error:?}"));
        assert_eq!(state.outbox[0].event_type, event_type);
        let stored = &state.outbox[0].envelope["payload"]["payload"];
        assert!(crate::acpx_event_payload::has_bounded_rich_display_shape(
            event_type, stored
        ));
        for (index, change) in stored[list].as_array().unwrap().iter().enumerate() {
            assert_eq!(change["path"], format!("src/file-{index}.txt"));
            assert_eq!(change["diff"], Value::Null);
            assert_eq!(change["diffTruncated"], true);
        }
    }
}

#[test]
fn execution_evidence_with_a_credential_shaped_identity_is_still_refused() {
    let config = config(PathBuf::from("unused"));
    let mut state = DurableState::new(&config);
    state
        .enqueue_event(&config, "tool.execution.started", EventPriority::P1, json!({
            "schema": "paperclip.tool.execution.v1", "executionId": "sk-fixture-redaction-identity",
            "transport": "builtin", "operation": "execute", "status": "running", "output": null,
            "outputBytes": 0, "outputTruncated": false, "outputDigest": null
        }))
        .expect_err("evidence identities must not be rewritten or hidden");
    assert!(state.outbox.is_empty());
}
