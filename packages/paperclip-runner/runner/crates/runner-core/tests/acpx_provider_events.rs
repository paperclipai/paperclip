use paperclip_runner_core::acpx_event_payload::{
    decode_acpx_event, AcpxEventPayload, AcpxRuntimeEventKind,
};
use paperclip_runner_core::acpx_event_scope::AcpxEventScope;
use paperclip_runner_core::acpx_sidecar_transport::AcpxSidecarEvent;
use paperclip_runner_core::durable::EventPriority;
use paperclip_runner_core::generated_acpx_sidecar_contract::{
    classify_generated_acpx_tool_operation, GeneratedAcpxSidecarEventType,
};
use paperclip_runner_core::provider_events::normalize_acpx_runtime_event;
use serde_json::json;

fn normalize(
    kind: AcpxRuntimeEventKind,
    payload: serde_json::Value,
) -> Vec<paperclip_runner_core::provider_events::NormalizedProviderEvent> {
    let operation = (kind == AcpxRuntimeEventKind::ToolCall).then(|| {
        classify_generated_acpx_tool_operation(
            payload
                .get("kind")
                .and_then(serde_json::Value::as_str)
                .unwrap_or(""),
            payload
                .get("title")
                .and_then(serde_json::Value::as_str)
                .unwrap_or(""),
        )
    });
    normalize_acpx_runtime_event(kind, &payload, operation, "event-7", "turn-1", 3)
}

#[test]
fn generated_tool_classification_uses_ascii_case_mapping_for_kind_and_title() {
    assert_eq!(
        classify_generated_acpx_tool_operation("ſearch", ""),
        "execute"
    );
    assert_eq!(
        classify_generated_acpx_tool_operation("", "ſearch"),
        "execute"
    );
    assert_eq!(
        classify_generated_acpx_tool_operation("SEARCH", ""),
        "search"
    );
    assert_eq!(classify_generated_acpx_tool_operation("", "WRITE"), "edit");
    assert_eq!(
        classify_generated_acpx_tool_operation(&format!("{}WRITE", "x".repeat(240)), ""),
        "edit"
    );
}

#[test]
fn preserves_tool_operation_authority_across_payload_sanitization() {
    for payload in [
        json!({
            "type":"tool_call",
            "toolCallId":"tool-long-kind",
            "kind":format!("{}write", "x".repeat(4_097)),
            "title":"Long kind",
            "status":"pending",
            "locations":[{
                "path":"src:new.rs",
                "pathBoundary":"paperclip.workspace_relative_display.v2",
                "pathAttestation":"paperclip.workspace_create_target.v1"
            }]
        }),
        json!({
            "type":"tool_call",
            "toolCallId":"tool-multibyte-title",
            "kind":"",
            "title":format!("{}write", "é".repeat(2_049)),
            "status":"pending",
            "locations":[{
                "path":"src:new.rs",
                "pathBoundary":"paperclip.workspace_relative_display.v2",
                "pathAttestation":"paperclip.workspace_create_target.v1"
            }]
        }),
    ] {
        let mut scope = AcpxEventScope::new("run-1").unwrap();
        scope.bind_turn("turn-1").unwrap();
        let decoded = decode_acpx_event(
            &scope,
            &AcpxSidecarEvent {
                sequence: 1,
                event_type: GeneratedAcpxSidecarEventType::RuntimeEvent,
                run_id: Some("run-1".to_owned()),
                turn_id: Some("turn-1".to_owned()),
                payload,
            },
        )
        .unwrap();
        let AcpxEventPayload::Runtime {
            kind,
            tool_operation,
            payload,
            ..
        } = decoded
        else {
            panic!("runtime event must decode as runtime payload");
        };
        let events =
            normalize_acpx_runtime_event(kind, &payload, tool_operation, "event-7", "turn-1", 3);
        assert_eq!(events[0].payload["operation"], "edit");
        assert_eq!(events[0].payload["target"], "src:new.rs");
        assert!(events[0].payload["name"].as_str().unwrap().chars().count() <= 240);
    }
}

#[test]
fn maps_text_and_visible_reasoning_summaries_on_stable_stream_identities() {
    let text = normalize(
        AcpxRuntimeEventKind::TextDelta,
        json!({"type":"text_delta","messageId":"message-1","text":"Working"}),
    );
    assert_eq!(text[0].event_type, "item.delta");
    assert_eq!(text[0].payload["itemId"], "message-1");
    assert_eq!(text[0].payload["text"], "Working");
    assert_eq!(text[0].priority, EventPriority::P2);

    let thinking = normalize(
        AcpxRuntimeEventKind::Thinking,
        json!({"type":"thinking","messageId":"reasoning-1","text":"Inspecting the implementation."}),
    );
    assert_eq!(thinking[0].event_type, "item.delta");
    assert_eq!(thinking[0].payload["itemId"], "reasoning-1");
    assert_eq!(thinking[0].payload["kind"], "reasoning");
    assert_eq!(thinking[0].payload["channel"], "summary");
    assert_eq!(
        thinking[0].payload["text"],
        "Inspecting the implementation."
    );

    let output_without_provider_id = normalize(
        AcpxRuntimeEventKind::TextDelta,
        json!({"type":"text_delta","text":"first"}),
    );
    let next_output_without_provider_id = normalize(
        AcpxRuntimeEventKind::TextDelta,
        json!({"type":"text_delta","text":"second"}),
    );
    assert_eq!(
        output_without_provider_id[0].payload["itemId"],
        next_output_without_provider_id[0].payload["itemId"]
    );
    assert_ne!(
        output_without_provider_id[0].payload["itemId"],
        normalize(
            AcpxRuntimeEventKind::Thinking,
            json!({"type":"thinking","text":"summary"}),
        )[0]
        .payload["itemId"]
    );
}

#[test]
fn hashes_opaque_acpx_tool_identities_without_losing_lifecycle_correlation() {
    let opaque_id = format!("tool / {}", "é".repeat(100));
    let started = normalize(
        AcpxRuntimeEventKind::ToolCall,
        json!({
            "type":"tool_call",
            "tag":"tool_call",
            "toolCallId":opaque_id.clone(),
            "kind":"read",
            "status":"pending"
        }),
    );
    let completed = normalize(
        AcpxRuntimeEventKind::ToolCall,
        json!({
            "type":"tool_call",
            "tag":"tool_call_update",
            "toolCallId":opaque_id,
            "kind":"read",
            "status":"completed"
        }),
    );
    let execution_id = started[0].payload["executionId"].as_str().unwrap();
    assert!(execution_id.starts_with("acpx-tool-"));
    assert_eq!(completed[0].payload["executionId"], execution_id);
}

#[test]
fn maps_bounded_plan_and_completion_state() {
    let events = normalize(
        AcpxRuntimeEventKind::Plan,
        json!({
            "type":"plan",
            "entries":[
                {"content":"Inspect", "status":"in_progress"},
                {"content":"Ship", "status":"completed"}
            ]
        }),
    );
    assert_eq!(events[0].event_type, "plan.updated");
    assert_eq!(events[0].payload["planId"], "turn-1");
    assert_eq!(events[0].payload["steps"][0]["status"], "in_progress");
    assert_eq!(events[0].payload["complete"], false);
    assert_eq!(events[0].priority, EventPriority::P1);
}

#[test]
fn preserves_usage_counters_across_sidecar_payload_redaction() {
    let mut scope = AcpxEventScope::new("run-1").unwrap();
    scope.bind_turn("turn-1").unwrap();
    let decoded = decode_acpx_event(
        &scope,
        &AcpxSidecarEvent {
            sequence: 1,
            event_type: GeneratedAcpxSidecarEventType::RuntimeEvent,
            run_id: Some("run-1".to_owned()),
            turn_id: Some("turn-1".to_owned()),
            payload: json!({
                "type":"status", "tag":"usage_update",
                "breakdown":{
                    "inputTokens":12, "outputTokens":7, "thoughtTokens":0,
                    "cachedReadTokens":2, "cachedWriteTokens":0, "totalTokens":21
                },
                "accessToken":"provider-secret",
                "cost":{"amount":0.25,"currency":"USD"}
            }),
        },
    )
    .unwrap();
    let AcpxEventPayload::Runtime {
        kind,
        tool_operation,
        payload,
        ..
    } = decoded
    else {
        panic!("runtime usage must decode as a runtime payload");
    };
    assert_eq!(payload["accessToken"], "[REDACTED]");
    assert_eq!(payload["breakdown"]["totalTokens"], 21);
    let events =
        normalize_acpx_runtime_event(kind, &payload, tool_operation, "event-7", "turn-1", 3);
    assert_eq!(events[0].payload["runDeltaAvailable"], true);
    assert_eq!(events[0].payload["runDelta"]["inputTokens"], 12);
    assert_eq!(events[0].payload["runDelta"]["outputTokens"], 7);
    assert_eq!(events[0].payload["runDelta"]["cacheReadTokens"], 2);
    assert_eq!(events[0].payload["runDelta"]["cacheWriteTokens"], 0);
}

#[test]
fn maps_usage_and_review_status_but_ignores_inventory_updates() {
    let usage = normalize(
        AcpxRuntimeEventKind::Status,
        json!({
            "type":"status",
            "tag":"usage_update",
            "breakdown":{
                "inputTokens":12,
                "outputTokens":4,
                "thoughtTokens":3,
                "cachedReadTokens":2,
                "cachedWriteTokens":0
            },
            "cost":{"amount":0.25}
        }),
    );
    assert_eq!(usage[0].event_type, "usage.reported");
    assert_eq!(usage[0].payload["cumulative"]["inputTokens"], 0);
    assert_eq!(usage[0].payload["cumulative"]["requests"], 3);
    assert_eq!(usage[0].payload["cumulative"]["providerCostUsd"], 0.25);
    assert_eq!(usage[0].payload["runDeltaAvailable"], true);
    assert_eq!(usage[0].payload["runDelta"]["inputTokens"], 12);
    assert_eq!(usage[0].payload["runDelta"]["outputTokens"], 7);
    assert_eq!(usage[0].payload["runDelta"]["cacheReadTokens"], 2);
    assert_eq!(usage[0].payload["runDelta"]["requests"], 1);
    assert_eq!(usage[0].payload["runDelta"]["providerCostUsd"], 0.0);
    assert_eq!(usage[0].priority, EventPriority::P0);

    let review = normalize(
        AcpxRuntimeEventKind::Status,
        json!({"type":"status","tag":"current_mode_update","text":"review mode"}),
    );
    assert_eq!(review[0].event_type, "review.mode.changed");
    assert_eq!(review[0].payload["state"], "entered");

    assert!(normalize(
        AcpxRuntimeEventKind::Status,
        json!({"type":"status","tag":"available_commands_update"}),
    )
    .is_empty());
}

#[test]
fn does_not_claim_missing_or_partial_usage_breakdowns_are_exact() {
    for payload in [
        json!({
            "type":"status",
            "tag":"usage_update",
            "cost":{"amount":0.25,"currency":"USD"}
        }),
        json!({
            "type":"status",
            "tag":"usage_update",
            "breakdown":null,
            "cost":{"amount":0.25,"currency":"USD"}
        }),
        json!({
            "type":"status",
            "tag":"usage_update",
            "breakdown":{"inputTokens":12},
            "cost":{"amount":0.25,"currency":"USD"}
        }),
    ] {
        let usage = normalize(AcpxRuntimeEventKind::Status, payload);
        assert_eq!(usage[0].payload["runDeltaAvailable"], false);
        assert_eq!(usage[0].payload["cumulative"]["providerCostUsd"], 0.25);
    }
}

#[test]
fn does_not_label_non_usd_acpx_cost_as_usd() {
    let usage = normalize(
        AcpxRuntimeEventKind::Status,
        json!({
            "type":"status",
            "tag":"usage_update",
            "breakdown":{
                "inputTokens":12,
                "outputTokens":4,
                "thoughtTokens":3,
                "cachedReadTokens":2,
                "cachedWriteTokens":0
            },
            "cost":{"amount":0.25,"currency":"EUR"}
        }),
    );

    assert_eq!(usage[0].payload["runDeltaAvailable"], true);
    assert_eq!(usage[0].payload["cumulative"]["providerCostUsd"], 0.0);
}

#[test]
fn matches_typescript_mcp_display_identity_across_tool_lifecycle() {
    for (title, namespace, name) in [
        (
            "mcp__paperclip__write_document",
            "paperclip",
            "write_document",
        ),
        (
            "mcp.paperclip.write_document",
            "paperclip",
            "write_document",
        ),
        (
            "  MCP__Paperclip__write_document  ",
            "Paperclip",
            "write_document",
        ),
        ("McP.other.read_document", "other", "read_document"),
        ("mcp__paperclip__nested__tool", "paperclip", "nested__tool"),
        ("mcp.paperclip.nested.tool", "paperclip", "nested.tool"),
        ("mcp_____write_document", "_", "write_document"),
        ("mcp__é__write_document", "é", "write_document"),
    ] {
        for (tag, status, event_type) in [
            ("tool_call", "pending", "tool.execution.started"),
            (
                "tool_call_update",
                "in_progress",
                "tool.execution.progressed",
            ),
            ("tool_call_update", "completed", "tool.execution.completed"),
        ] {
            let events = normalize_acpx_runtime_event(
                AcpxRuntimeEventKind::ToolCall,
                &json!({
                    "type": "tool_call", "tag": tag, "status": status,
                    "toolCallId": "write-plan", "title": title,
                    "rawInput": {"private": "not-for-the-log"},
                    "operationId": "finish_task", "semantic_tool": {"phase": "result"}
                }),
                Some("execute"),
                "event-7",
                "turn-1",
                3,
            );
            assert_eq!(events.len(), 1);
            assert_eq!(events[0].event_type, event_type);
            let payload = &events[0].payload;
            assert_eq!(payload["executionId"], "write-plan");
            assert_eq!(payload["transport"], "mcp");
            assert_eq!(payload["namespace"], namespace);
            assert_eq!(payload["name"], name);
            // Parsing the display title never changes preclassified operation authority.
            assert_eq!(payload["operation"], "execute");
            assert_eq!(payload["readOnly"], false);
            for dropped in ["rawInput", "operationId", "semantic_tool"] {
                assert!(payload.get(dropped).is_none());
            }
            assert!(!payload.to_string().contains("not-for-the-log"));
        }
    }
}

#[test]
fn bounds_mcp_namespace_and_name_independently_after_parsing() {
    let namespace = "é".repeat(300);
    let events = normalize(
        AcpxRuntimeEventKind::ToolCall,
        json!({"type": "tool_call", "title": format!("mcp__{namespace}__write_document")}),
    );
    assert_eq!(events[0].payload["transport"], "mcp");
    assert_eq!(events[0].payload["name"], "write_document");
    assert_eq!(
        events[0].payload["namespace"]
            .as_str()
            .unwrap()
            .chars()
            .count(),
        240
    );
    let events = normalize(
        AcpxRuntimeEventKind::ToolCall,
        json!({"type": "tool_call", "title": format!("mcp.paperclip.{}", "雪".repeat(300))}),
    );
    assert_eq!(events[0].payload["namespace"], "paperclip");
    assert_eq!(
        events[0].payload["name"].as_str().unwrap().chars().count(),
        240
    );
    for title in [
        "mcp__Authorization: Bearer namespace-secret__write_document",
        "mcp.paperclip.Authorization: Bearer tool-secret",
    ] {
        let events = normalize(
            AcpxRuntimeEventKind::ToolCall,
            json!({"type": "tool_call", "title": title}),
        );
        assert!(!events[0].payload.to_string().contains("namespace-secret"));
        assert!(!events[0].payload.to_string().contains("tool-secret"));
    }
}

#[test]
fn leaves_builtin_and_malformed_mcp_titles_as_display_only_builtin_names() {
    for title in [
        "Read file",
        "write_document",
        "paperclip__write_document",
        "mcp____write_document",
        "mcp__paperclip__",
        "mcp..write_document",
        "mcp.paperclip.",
        "mcp__paperclip__write\ndocument",
    ] {
        let events = normalize(
            AcpxRuntimeEventKind::ToolCall,
            json!({"type": "tool_call", "title": title}),
        );
        assert_eq!(events[0].payload["transport"], "builtin");
        assert!(events[0].payload["namespace"].is_null());
        assert_eq!(events[0].payload["name"], title);
    }
}

#[test]
fn distinguishes_missing_tool_output_from_literal_null_text() {
    for (payload, expected) in [
        (json!({"output": null, "outputBytes": 0}), ""),
        (json!({"rawOutput": null}), ""),
        (json!({"rawOutput": null, "output": "fallback"}), "fallback"),
        (json!({"output": "null"}), "null"),
        (json!({"rawOutput": false}), "false"),
    ] {
        let events = normalize(AcpxRuntimeEventKind::ToolCall, payload);
        assert_eq!(events[0].payload["output"], expected);
        assert_eq!(events[0].payload["outputBytes"], expected.len());
    }
}

#[test]
fn maps_tool_lifecycle_and_preserves_safe_display_paths() {
    let started = normalize(
        AcpxRuntimeEventKind::ToolCall,
        json!({
            "type":"tool_call",
            "tag":"tool_call",
            "toolCallId":"tool-1",
            "kind":"read",
            "title":"Read file",
            "status":"pending",
            "locations":[{
                "path":"src/main.rs",
                "pathBoundary":"paperclip.workspace_relative_display.v2"
            }],
            "text":"Opening"
        }),
    );
    assert_eq!(started[0].event_type, "tool.execution.started");
    assert_eq!(started[0].payload["operation"], "read");
    assert_eq!(started[0].payload["target"], "src/main.rs");
    assert_eq!(started[0].payload["readOnly"], true);

    let completed = normalize(
        AcpxRuntimeEventKind::ToolCall,
        json!({
            "type":"tool_call",
            "tag":"tool_call_update",
            "toolCallId":"tool-1",
            "kind":"read",
            "status":"completed",
            "locations":[{"path":"../../secret"}],
            "rawOutput":"Authorization: Bearer top-secret"
        }),
    );
    assert_eq!(completed[0].event_type, "tool.execution.completed");
    assert_eq!(completed[0].payload["target"], serde_json::Value::Null);
    assert_eq!(completed[0].payload["outputTruncated"], true);
    assert!(!completed[0].payload.to_string().contains("top-secret"));

    for display_path in [
        "src:main.rs",
        "foo:bar/baz",
        "src:/main.rs",
        "a:/foo",
        "A:b/file.txt",
        r"\notes.md",
        r"folder\literal",
        r"foo\..\bar",
        "reports/100%/summary.txt",
    ] {
        let display = normalize(
            AcpxRuntimeEventKind::ToolCall,
            json!({
                "type":"tool_call",
                "tag":"tool_call_update",
                "toolCallId":"tool-display",
                "kind":"read",
                "status":"completed",
                "locations":[{
                    "path":display_path,
                    "pathBoundary":"paperclip.workspace_relative_display.v2",
                    "pathAttestation":"paperclip.workspace_entry.v1"
                }]
            }),
        );
        assert_eq!(display[0].payload["target"], display_path);
    }

    for unsafe_path in [
        r"\server\share",
        r"C:\secret",
        r"https:\host\secret",
        "https://example.test/private",
        "https:example.test/private",
        "file:secret.txt",
        "custom:payload",
        "urn:isbn:9780131103627",
        "tel:+15555550100",
        r"C:Users\alice\secret.txt",
        "D:relative.txt",
    ] {
        let rejected = normalize(
            AcpxRuntimeEventKind::ToolCall,
            json!({
                "type":"tool_call",
                "tag":"tool_call_update",
                "toolCallId":"tool-unsafe-display",
                "kind":"read",
                "status":"completed",
                "locations":[{
                    "path":unsafe_path,
                    "pathBoundary":"paperclip.workspace_relative_display.v2"
                }]
            }),
        );
        assert_eq!(rejected[0].payload["target"], serde_json::Value::Null);
    }

    let create_target = normalize(
        AcpxRuntimeEventKind::ToolCall,
        json!({
            "type":"tool_call",
            "tag":"tool_call",
            "toolCallId":"tool-create-display",
            "kind":"edit",
            "status":"pending",
            "locations":[{
                "path":"src:new.rs",
                "pathBoundary":"paperclip.workspace_relative_display.v2",
                "pathAttestation":"paperclip.workspace_create_target.v1"
            }]
        }),
    );
    assert_eq!(create_target[0].payload["target"], "src:new.rs");

    for compound_kind in ["read_write", "search_write"] {
        let compound_create_target = normalize(
            AcpxRuntimeEventKind::ToolCall,
            json!({
                "type":"tool_call",
                "tag":"tool_call",
                "toolCallId":format!("tool-{compound_kind}-display"),
                "kind":compound_kind,
                "status":"pending",
                "locations":[{
                    "path":"src:new.rs",
                    "pathBoundary":"paperclip.workspace_relative_display.v2",
                    "pathAttestation":"paperclip.workspace_create_target.v1"
                }]
            }),
        );
        assert_eq!(compound_create_target[0].payload["operation"], "edit");
        assert_eq!(compound_create_target[0].payload["readOnly"], false);
        assert_eq!(compound_create_target[0].payload["target"], "src:new.rs");
    }

    let long_edit_kind = format!("{}write", "x".repeat(240));
    let long_kind_create_target = normalize(
        AcpxRuntimeEventKind::ToolCall,
        json!({
            "type":"tool_call",
            "tag":"tool_call",
            "toolCallId":"tool-long-edit-display",
            "kind":long_edit_kind,
            "status":"pending",
            "locations":[{
                "path":"src:new.rs",
                "pathBoundary":"paperclip.workspace_relative_display.v2",
                "pathAttestation":"paperclip.workspace_create_target.v1"
            }]
        }),
    );
    assert_eq!(long_kind_create_target[0].payload["operation"], "edit");
    assert_eq!(long_kind_create_target[0].payload["readOnly"], false);
    assert_eq!(long_kind_create_target[0].payload["target"], "src:new.rs");

    let long_edit_title = format!("{}write", "x".repeat(240));
    let long_title_create_target = normalize(
        AcpxRuntimeEventKind::ToolCall,
        json!({
            "type":"tool_call",
            "tag":"tool_call",
            "toolCallId":"tool-long-title-edit-display",
            "kind":"",
            "title":long_edit_title,
            "status":"pending",
            "locations":[{
                "path":"src:new.rs",
                "pathBoundary":"paperclip.workspace_relative_display.v2",
                "pathAttestation":"paperclip.workspace_create_target.v1"
            }]
        }),
    );
    assert_eq!(long_title_create_target[0].payload["operation"], "edit");
    assert_eq!(long_title_create_target[0].payload["readOnly"], false);
    assert_eq!(long_title_create_target[0].payload["target"], "src:new.rs");

    // The sidecar classifies and emits the same 4,000-character title. A
    // mutation token outside that transport boundary cannot authorize a create
    // target that runner-core would see only as an execute operation.
    let bounded_non_edit_title = "x".repeat(4_000);
    let overlong_title_create_target = normalize(
        AcpxRuntimeEventKind::ToolCall,
        json!({
            "type":"tool_call",
            "tag":"tool_call",
            "toolCallId":"tool-overlong-title-display",
            "kind":"",
            "title":bounded_non_edit_title,
            "status":"pending",
            "locations":[{
                "path":"src:new.rs",
                "pathBoundary":"paperclip.workspace_relative_display.v2",
                "pathAttestation":"paperclip.workspace_create_target.v1"
            }]
        }),
    );
    assert_eq!(
        overlong_title_create_target[0].payload["operation"],
        "execute"
    );
    assert_eq!(overlong_title_create_target[0].payload["readOnly"], false);
    assert_eq!(
        overlong_title_create_target[0].payload["target"],
        serde_json::Value::Null
    );

    let create_attestation_on_read = normalize(
        AcpxRuntimeEventKind::ToolCall,
        json!({
            "type":"tool_call",
            "tag":"tool_call",
            "toolCallId":"tool-read-create-display",
            "kind":"read",
            "status":"pending",
            "locations":[{
                "path":"src:new.rs",
                "pathBoundary":"paperclip.workspace_relative_display.v2",
                "pathAttestation":"paperclip.workspace_create_target.v1"
            }]
        }),
    );
    assert_eq!(
        create_attestation_on_read[0].payload["target"],
        serde_json::Value::Null
    );

    let uri_only = normalize(
        AcpxRuntimeEventKind::ToolCall,
        json!({
            "type":"tool_call",
            "tag":"tool_call_update",
            "toolCallId":"tool-uri",
            "kind":"read",
            "status":"completed",
            "locations":[{"uri":"https://example.test/private"}]
        }),
    );
    assert_eq!(uri_only[0].payload["target"], serde_json::Value::Null);
}

#[test]
fn maps_provider_notices_and_errors_with_stable_fields() {
    let notice = normalize(
        AcpxRuntimeEventKind::ProviderNotice,
        json!({
            "type":"provider_notice",
            "severity":"warning",
            "category":"rate limit",
            "summary":"Retrying"
        }),
    );
    assert_eq!(notice[0].event_type, "provider.notice.recorded");
    assert_eq!(notice[0].payload["severity"], "warning");
    assert_eq!(notice[0].payload["category"], "rate-limit");

    let error = normalize(
        AcpxRuntimeEventKind::Error,
        json!({"type":"error","code":"provider/failure","message":"Stopped"}),
    );
    assert_eq!(error[0].payload["severity"], "error");
    assert_eq!(error[0].payload["userActionable"], true);
    assert_eq!(error[0].priority, EventPriority::P0);
}

#[test]
fn leaves_operational_semantic_and_terminal_events_to_the_adapter() {
    assert!(normalize(
        AcpxRuntimeEventKind::SemanticResult,
        json!({"type":"semantic_result","callId":"call-1","result":{}}),
    )
    .is_empty());
    assert!(normalize(AcpxRuntimeEventKind::Done, json!({"type":"done"})).is_empty());
}

#[test]
fn claude_rate_limit_on_usage_update_becomes_an_account_notice() {
    let mut scope = AcpxEventScope::new("run-1").unwrap();
    scope.bind_turn("turn-1").unwrap();
    let decoded = decode_acpx_event(
        &scope,
        &AcpxSidecarEvent {
            sequence: 1,
            event_type: GeneratedAcpxSidecarEventType::RuntimeEvent,
            run_id: Some("run-1".to_owned()),
            turn_id: Some("turn-1".to_owned()),
            payload: json!({
                "type":"status", "tag":"usage_update",
                "rateLimit":{
                    "status":"allowed_warning", "rateLimitType":"five_hour",
                    "utilization":0.86, "resetsAt":1_793_893_200
                }
            }),
        },
    )
    .unwrap();
    let AcpxEventPayload::Runtime {
        kind,
        tool_operation,
        payload,
        ..
    } = decoded
    else {
        panic!("runtime usage must decode as a runtime payload");
    };
    let events =
        normalize_acpx_runtime_event(kind, &payload, tool_operation, "event-7", "turn-1", 3);
    assert_eq!(events.len(), 2);
    assert_eq!(events[0].event_type, "usage.reported");
    let notice = &events[1];
    assert_eq!(notice.event_type, "provider.notice.recorded");
    assert_eq!(notice.payload["category"], "provider.rate_limits");
    assert_eq!(notice.payload["scope"], "account");
    assert_eq!(notice.payload["noticeId"], "event-7:rate-limits");
    let snapshot: serde_json::Value =
        serde_json::from_str(notice.payload["details"][0]["value"].as_str().unwrap()).unwrap();
    assert_eq!(snapshot["provider"], "anthropic");
    assert_eq!(snapshot["windows"][0]["id"], "claude.five_hour");
    assert_eq!(snapshot["windows"][0]["usedPercent"], 86.0);
    assert_eq!(snapshot["windows"][0]["resetsAt"], "2026-11-05T15:40:00Z");

    let plain = normalize(
        AcpxRuntimeEventKind::Status,
        json!({"type":"status", "tag":"usage_update"}),
    );
    assert_eq!(
        plain.len(),
        1,
        "usage without rate-limit data stays a single event"
    );
}

#[test]
fn claude_input_read_becomes_a_user_message_item() {
    let read = normalize(
        AcpxRuntimeEventKind::Status,
        json!({"type":"status", "tag":"session_info_update", "userInputRead":true}),
    );
    assert_eq!(read.len(), 1);
    assert_eq!(read[0].event_type, "item.started");
    assert_eq!(read[0].payload["kind"], "userMessage");
    assert!(normalize(
        AcpxRuntimeEventKind::Status,
        json!({"type":"status", "tag":"session_info_update", "text":"title"}),
    )
    .is_empty());
}

#[test]
fn claude_status_notices_pair_by_key_and_keep_details() {
    let notice = |phase: &str| {
        normalize(
            AcpxRuntimeEventKind::ProviderNotice,
            json!({
                "type": "provider_notice", "severity": "info", "category": "context_compaction",
                "summary": "Compacting context", "noticeKey": "compaction-1",
                "details": [{"name": "Phase", "value": phase}]
            }),
        )
    };
    let started = notice("running");
    let completed = notice("completed");
    assert_eq!(
        started[0].payload["noticeId"],
        completed[0].payload["noticeId"]
    );
    assert_eq!(started[0].payload["category"], "context_compaction");
    assert_eq!(
        completed[0].payload["details"],
        json!([{"name": "Phase", "value": "completed"}])
    );
    let plain = normalize(
        AcpxRuntimeEventKind::ProviderNotice,
        json!({"type": "provider_notice", "category": "acpx_x", "summary": "x"}),
    );
    assert!(plain[0].payload.get("details").is_none());
}
