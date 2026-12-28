use paperclip_runner_core::acpx_event_payload::AcpxTurnStatus;
use paperclip_runner_core::acpx_provider_state::{AcpxProviderState, AcpxProviderStateEvent};
use paperclip_runner_core::acpx_sidecar_transport::AcpxSidecarEvent;
use paperclip_runner_core::generated_acpx_sidecar_contract::GeneratedAcpxSidecarEventType;
use paperclip_runner_core::provider_events::{
    project_acpx_state_event, AcpxEventProjectionContext,
};
use serde_json::{json, Value};

fn event(
    sequence: u64,
    event_type: GeneratedAcpxSidecarEventType,
    turn_id: Option<&str>,
    payload: Value,
) -> AcpxSidecarEvent {
    AcpxSidecarEvent {
        sequence,
        event_type,
        run_id: Some("run-1".to_owned()),
        turn_id: turn_id.map(str::to_owned),
        payload,
    }
}

fn question_set() -> Value {
    json!({
        "schema":"paperclip.question_set.v1",
        "title":"Choose",
        "questions":[{
            "id":"question-1",
            "prompt":"Which option?",
            "required":true,
            "answerMode":"single_select",
            "options":[{"id":"option-1","label":"First"}]
        }]
    })
}

#[test]
fn accumulates_assistant_text_preserves_reasoning_and_flushes_before_terminal() {
    let mut state = AcpxProviderState::new("run-1").unwrap();
    state.begin_turn("turn-1").unwrap();

    let thinking = event(
        1,
        GeneratedAcpxSidecarEventType::RuntimeEvent,
        Some("turn-1"),
        json!({"type":"thinking","messageId":"reasoning-1","text":"Inspecting."}),
    );
    let first_summary = state.accept_event(&thinking).unwrap();
    assert!(matches!(
        &first_summary[0],
        AcpxProviderStateEvent::Activity(event)
            if event.event_type == "item.delta"
                && event.payload["channel"] == "summary"
                && event.payload["text"] == "Inspecting."
    ));
    let repeated = event(
        2,
        GeneratedAcpxSidecarEventType::RuntimeEvent,
        Some("turn-1"),
        json!({"type":"thinking","messageId":"reasoning-1","text":"Checking the result."}),
    );
    let next_summary = state.accept_event(&repeated).unwrap();
    assert!(matches!(
        &next_summary[0],
        AcpxProviderStateEvent::Activity(event)
            if event.event_type == "item.delta"
                && event.payload["itemId"] == "reasoning-1"
                && event.payload["text"] == "Checking the result."
    ));

    for (sequence, text) in [(3, "Hello "), (4, "world")] {
        state
            .accept_event(&event(
                sequence,
                GeneratedAcpxSidecarEventType::RuntimeEvent,
                Some("turn-1"),
                json!({"type":"text_delta","text":text}),
            ))
            .unwrap();
    }
    let terminal = state
        .accept_event(&event(
            5,
            GeneratedAcpxSidecarEventType::RuntimeTurnTerminal,
            Some("turn-1"),
            json!({"status":"completed"}),
        ))
        .unwrap();
    assert!(matches!(
        &terminal[0],
        AcpxProviderStateEvent::AssistantMessage { turn_id, text, .. }
            if turn_id == "turn-1" && text == "Hello world"
    ));
    assert!(matches!(
        &terminal[1],
        AcpxProviderStateEvent::TurnTerminal {
            turn_id,
            status: AcpxTurnStatus::Completed,
            error: None,
        } if turn_id == "turn-1"
    ));
    assert_eq!(state.active_turn_id(), None);
}

#[test]
fn assigns_monotonic_revisions_to_plan_snapshots_within_a_turn() {
    let mut state = AcpxProviderState::new("run-1").unwrap();
    state.begin_turn("turn-1").unwrap();

    for (sequence, expected_revision, content) in
        [(1, 1, "Inspect"), (2, 2, "Implement"), (3, 3, "Verify")]
    {
        let events = state
            .accept_event(&event(
                sequence,
                GeneratedAcpxSidecarEventType::RuntimeEvent,
                Some("turn-1"),
                json!({
                    "type":"plan",
                    "entries":[{"content":content,"status":"in_progress"}]
                }),
            ))
            .unwrap();
        assert!(matches!(
            &events[0],
            AcpxProviderStateEvent::Activity(event)
                if event.event_type == "plan.updated"
                    && event.payload["planId"] == "turn-1"
                    && event.payload["revision"] == expected_revision
        ));
    }
}

#[test]
fn promotes_only_the_latest_provider_message_as_the_terminal_reply() {
    let mut state = AcpxProviderState::new("run-1").unwrap();
    state.begin_turn("turn-1").unwrap();
    let mut progress = Vec::new();

    for (sequence, message_id, text) in [
        (1, "message-1", "First paragraph."),
        (2, "message-2", "Second paragraph."),
        (3, "message-2", "\n\nStill final."),
    ] {
        let emitted = state
            .accept_event(&event(
                sequence,
                GeneratedAcpxSidecarEventType::RuntimeEvent,
                Some("turn-1"),
                json!({"type":"text_delta","messageId":message_id,"text":text}),
            ))
            .unwrap();
        assert!(matches!(
            &emitted[0],
            AcpxProviderStateEvent::Activity(event)
                if event.payload["channel"] == "progress"
        ));
        progress.push(emitted[0].clone());
    }
    assert_eq!(progress.len(), 3);
    let terminal = state
        .accept_event(&event(
            4,
            GeneratedAcpxSidecarEventType::RuntimeTurnTerminal,
            Some("turn-1"),
            json!({"status":"completed"}),
        ))
        .unwrap();
    assert!(matches!(
        &terminal[0],
        AcpxProviderStateEvent::AssistantMessage { text, .. }
            if text == "Second paragraph.\n\nStill final."
    ));
}

#[test]
fn native_boundaries_keep_progress_but_never_promote_tool_narration_or_history() {
    for (boundary_field, history_field) in [
        ("piMessageBoundary", "piMessageHistory"),
        ("assistantMessageBoundary", "assistantMessageHistory"),
    ] {
        for final_reason in ["stop", "length", "toolUse", "error", "aborted", "empty"] {
            let mut state = AcpxProviderState::new("run-1").unwrap();
            state.begin_turn("turn-1").unwrap();
            let mut messages = vec![
                json!({"type":"text_delta","messageId":"history","text":"Earlier session answer",(history_field):true}),
                json!({"type":"text_delta","messageId":"first","text":"",(boundary_field):{"phase":"start"}}),
                json!({"type":"text_delta","messageId":"first","text":"Calling finish."}),
                json!({"type":"text_delta","messageId":"first","text":"",(boundary_field):{"phase":"end","stopReason":"toolUse"}}),
                json!({"type":"text_delta","messageId":"last","text":"",(boundary_field):{"phase":"start"}}),
            ];
            if final_reason != "empty" {
                messages
                    .push(json!({"type":"text_delta","messageId":"last","text":"EXACT_MARKER"}));
            }
            messages.push(json!({"type":"text_delta","messageId":"last","text":"",(boundary_field):{"phase":"end","stopReason":if final_reason == "empty" { "stop" } else { final_reason }}}));
            let count = messages.len() as u64;
            for (index, payload) in messages.into_iter().enumerate() {
                state
                    .accept_event(&event(
                        index as u64 + 1,
                        GeneratedAcpxSidecarEventType::RuntimeEvent,
                        Some("turn-1"),
                        payload,
                    ))
                    .unwrap();
            }
            let terminal = state
                .accept_event(&event(
                    count + 1,
                    GeneratedAcpxSidecarEventType::RuntimeTurnTerminal,
                    Some("turn-1"),
                    json!({"status":"completed"}),
                ))
                .unwrap();
            let replies: Vec<_> = terminal
                .iter()
                .filter_map(|entry| {
                    if let AcpxProviderStateEvent::AssistantMessage { text, .. } = entry {
                        Some(text.as_str())
                    } else {
                        None
                    }
                })
                .collect();
            assert_eq!(
                replies,
                if matches!(final_reason, "stop" | "length") {
                    vec!["EXACT_MARKER"]
                } else {
                    vec![]
                }
            );
        }
    }
}

#[test]
fn native_boundary_order_and_terminal_completeness_fail_closed() {
    for (boundary_field, _history_field) in [
        ("piMessageBoundary", "piMessageHistory"),
        ("assistantMessageBoundary", "assistantMessageHistory"),
    ] {
        for malformed in [
            json!({"type":"text_delta","messageId":"first","text":"",(boundary_field):{"phase":"start"}}),
            json!({"type":"text_delta","messageId":"other","text":"",(boundary_field):{"phase":"end","stopReason":"stop"}}),
            json!({"type":"text_delta","messageId":"first","text":"",(boundary_field):{"phase":"end","stopReason":"invented"}}),
            json!({"type":"text_delta","messageId":"other","text":"Out of order"}),
        ] {
            let mut state = AcpxProviderState::new("run-1").unwrap();
            state.begin_turn("turn-1").unwrap();
            state.accept_event(&event(1, GeneratedAcpxSidecarEventType::RuntimeEvent, Some("turn-1"), json!({"type":"text_delta","messageId":"first","text":"",(boundary_field):{"phase":"start"}}))).unwrap();
            assert!(state
                .accept_event(&event(
                    2,
                    GeneratedAcpxSidecarEventType::RuntimeEvent,
                    Some("turn-1"),
                    malformed
                ))
                .is_err());
        }
        let mut state = AcpxProviderState::new("run-1").unwrap();
        state.begin_turn("turn-1").unwrap();
        state.accept_event(&event(1, GeneratedAcpxSidecarEventType::RuntimeEvent, Some("turn-1"), json!({"type":"text_delta","messageId":"first","text":"",(boundary_field):{"phase":"start"}}))).unwrap();
        assert!(state
            .accept_event(&event(
                2,
                GeneratedAcpxSidecarEventType::RuntimeTurnTerminal,
                Some("turn-1"),
                json!({"status":"completed"})
            ))
            .is_err());
    }
}

#[test]
fn preserves_an_idless_prefix_when_the_provider_begins_identifying_deltas() {
    let mut state = AcpxProviderState::new("run-1").unwrap();
    state.begin_turn("turn-1").unwrap();
    state
        .accept_event(&event(
            1,
            GeneratedAcpxSidecarEventType::RuntimeEvent,
            Some("turn-1"),
            json!({"type":"text_delta","text":"Preface.\n\n"}),
        ))
        .unwrap();
    state
        .accept_event(&event(
            2,
            GeneratedAcpxSidecarEventType::RuntimeEvent,
            Some("turn-1"),
            json!({"type":"text_delta","messageId":"message-1","text":"Final response."}),
        ))
        .unwrap();
    let terminal = state
        .accept_event(&event(
            3,
            GeneratedAcpxSidecarEventType::RuntimeTurnTerminal,
            Some("turn-1"),
            json!({"status":"completed"}),
        ))
        .unwrap();
    assert!(matches!(
        &terminal[0],
        AcpxProviderStateEvent::AssistantMessage { text, .. }
            if text == "Preface.\n\nFinal response."
    ));
}

#[test]
fn does_not_promote_partial_text_to_a_final_reply_after_failure_or_cancellation() {
    for status in ["failed", "cancelled", "interrupted"] {
        let mut state = AcpxProviderState::new("run-1").unwrap();
        state.begin_turn("turn-1").unwrap();
        state
            .accept_event(&event(
                1,
                GeneratedAcpxSidecarEventType::RuntimeEvent,
                Some("turn-1"),
                json!({"type":"text_delta","messageId":"message-1","text":"Partial"}),
            ))
            .unwrap();
        let terminal = state
            .accept_event(&event(
                2,
                GeneratedAcpxSidecarEventType::RuntimeTurnTerminal,
                Some("turn-1"),
                json!({"status":status,"error": {"message":"stopped"}}),
            ))
            .unwrap();
        assert_eq!(terminal.len(), 1);
        assert!(matches!(
            &terminal[0],
            AcpxProviderStateEvent::TurnTerminal { .. }
        ));
    }
}

#[test]
fn correlates_semantic_tool_calls_until_the_sidecar_resolution_commits() {
    let mut state = AcpxProviderState::new("run-1").unwrap();
    state.begin_turn("turn-1").unwrap();
    let called = event(
        1,
        GeneratedAcpxSidecarEventType::RuntimeToolCalled,
        Some("turn-1"),
        json!({"callId":"call-1","operationId":"issues.read","input":{"id":"issue-1"}}),
    );
    let emitted = state.accept_event(&called).unwrap();
    assert!(matches!(
        &emitted[0],
        AcpxProviderStateEvent::ToolCall { call_id, operation_id, .. }
            if call_id == "call-1" && operation_id == "issues.read"
    ));
    assert_eq!(
        state.pending_tool("call-1").unwrap().operation_id,
        "issues.read"
    );
    assert!(state.complete_tool("call-1", "issues.write").is_err());
    assert!(state.pending_tool("call-1").is_some());
    state.complete_tool("call-1", "issues.read").unwrap();
    assert!(state.pending_tool("call-1").is_none());

    assert!(state.accept_event(&called).is_ok());
    assert!(state.accept_event(&called).is_err());
}

#[test]
fn tracks_structured_input_and_permission_requests_without_cross_kind_reuse() {
    let mut state = AcpxProviderState::new("run-1").unwrap();
    state.begin_turn("turn-1").unwrap();
    let input = event(
        1,
        GeneratedAcpxSidecarEventType::RuntimeInputRequested,
        Some("turn-1"),
        json!({"requestId":"request-1","questionSet":question_set()}),
    );
    assert!(matches!(
        &state.accept_event(&input).unwrap()[0],
        AcpxProviderStateEvent::InputRequest { request_id, .. }
            if request_id == "request-1"
    ));
    let permission_with_reused_id = event(
        2,
        GeneratedAcpxSidecarEventType::RuntimePermissionRequested,
        Some("turn-1"),
        json!({"requestId":"request-1","kind":"execute","title":"Run?"}),
    );
    assert!(state.accept_event(&permission_with_reused_id).is_err());
    state.complete_input("request-1").unwrap();
    assert!(state.complete_input("request-1").is_err());

    let permission = event(
        3,
        GeneratedAcpxSidecarEventType::RuntimePermissionRequested,
        Some("turn-1"),
        json!({"requestId":"permission-1","kind":"execute","title":"Run?"}),
    );
    assert!(matches!(
        &state.accept_event(&permission).unwrap()[0],
        AcpxProviderStateEvent::PermissionRequest { request_id, .. }
            if request_id == "permission-1"
    ));
    state.complete_permission("permission-1").unwrap();
}

#[test]
fn correlates_projected_runtime_requests_to_the_upstream_input_id() {
    let mut state = AcpxProviderState::new("run-1").unwrap();
    state.begin_turn("turn-1").unwrap();
    let upstream_request_id = format!("input / {}", "é".repeat(200));
    let emitted = state
        .accept_event(&event(
            1,
            GeneratedAcpxSidecarEventType::RuntimeInputRequested,
            Some("turn-1"),
            json!({"requestId":upstream_request_id,"questionSet":question_set()}),
        ))
        .unwrap();
    let projected = project_acpx_state_event(
        &AcpxEventProjectionContext {
            run_id: "run-1".to_owned(),
            normalized_session_id: "session-1".to_owned(),
            turn_id: "turn-1".to_owned(),
            provider_turn_id: None,
            item_id: "item-1".to_owned(),
        },
        &emitted[0],
    )
    .unwrap();
    let runtime_request_id = projected[0].payload["request"]["requestId"]
        .as_str()
        .unwrap();
    assert!(runtime_request_id.starts_with("acpx-request-"));
    assert!(state.pending_question_set(runtime_request_id).is_some());
    state.complete_input(runtime_request_id).unwrap();
    assert!(state.pending_question_set(runtime_request_id).is_none());
}

#[test]
fn accepts_an_identical_semantic_result_once_and_rejects_a_conflict() {
    let mut state = AcpxProviderState::new("run-1").unwrap();
    state.begin_turn("turn-1").unwrap();
    let result = event(
        1,
        GeneratedAcpxSidecarEventType::RuntimeEvent,
        Some("turn-1"),
        json!({
            "type":"semantic_result",
            "callId":"finish-1",
            "operationId":"paperclip_finish",
            "ok":true,
            "result":{"reportedWorkDisposition":"done"}
        }),
    );
    assert!(matches!(
        &state.accept_event(&result).unwrap()[0],
        AcpxProviderStateEvent::SemanticResult(result)
            if result.call_id == "finish-1"
    ));
    assert!(state.accept_event(&result).unwrap().is_empty());
    assert_eq!(
        state.semantic_result().unwrap().result["reportedWorkDisposition"],
        "done"
    );

    let conflict = event(
        2,
        GeneratedAcpxSidecarEventType::RuntimeEvent,
        Some("turn-1"),
        json!({
            "type":"semantic_result",
            "callId":"finish-2",
            "operationId":"paperclip_finish",
            "ok":true,
            "result":{"reportedWorkDisposition":"done"}
        }),
    );
    assert!(state.accept_event(&conflict).is_err());
    assert_eq!(state.semantic_result().unwrap().call_id, "finish-1");
}

#[test]
fn keeps_dynamic_results_independent_from_terminal_result_authority() {
    let mut state = AcpxProviderState::new("run-1").unwrap();
    state.begin_turn("turn-1").unwrap();
    for index in 1..=2 {
        let result = event(
            index,
            GeneratedAcpxSidecarEventType::RuntimeEvent,
            Some("turn-1"),
            json!({
                "type":"semantic_result",
                "callId":format!("call-{index}"),
                "operationId":"issues.read",
                "ok":true,
                "result":{"id":format!("issue-{index}")}
            }),
        );
        assert!(matches!(
            &state.accept_event(&result).unwrap()[0],
            AcpxProviderStateEvent::SemanticResult(result)
                if result.call_id == format!("call-{index}")
        ));
    }
    assert!(state.semantic_result().is_none());
}

#[test]
fn validates_scope_before_mutating_pending_state() {
    let mut state = AcpxProviderState::new("run-1").unwrap();
    state.begin_turn("turn-1").unwrap();
    let mut wrong_run = event(
        1,
        GeneratedAcpxSidecarEventType::RuntimeToolCalled,
        Some("turn-1"),
        json!({"callId":"call-1","operationId":"issues.read","input":{}}),
    );
    wrong_run.run_id = Some("run-2".to_owned());
    assert!(state.accept_event(&wrong_run).is_err());
    assert!(state.pending_tool("call-1").is_none());

    let wrong_turn = event(
        2,
        GeneratedAcpxSidecarEventType::RuntimeEvent,
        Some("turn-2"),
        json!({"type":"text_delta","text":"wrong"}),
    );
    assert!(state.accept_event(&wrong_turn).is_err());
}

#[test]
fn accepts_global_process_and_diagnostic_events_without_an_active_turn() {
    let mut state = AcpxProviderState::new("run-1").unwrap();
    let mut process = event(
        1,
        GeneratedAcpxSidecarEventType::RuntimeProcess,
        None,
        json!({"pid":17,"accessToken":"secret"}),
    );
    process.run_id = None;
    let process = state.accept_event(&process).unwrap();
    assert!(matches!(
        &process[0],
        AcpxProviderStateEvent::Process(details)
            if details["accessToken"] == "[REDACTED]"
    ));

    let mut diagnostic = event(
        2,
        GeneratedAcpxSidecarEventType::RuntimeDiagnostic,
        None,
        json!({"code":"provider_notice","message":"token=super-secret"}),
    );
    diagnostic.run_id = None;
    let diagnostic = state.accept_event(&diagnostic).unwrap();
    assert!(matches!(
        &diagnostic[0],
        AcpxProviderStateEvent::Diagnostic { message, .. }
            if message.contains("REDACTED") && !message.contains("super-secret")
    ));
}

#[test]
fn terminal_events_retain_dispatched_tools_and_reject_late_turn_events() {
    let mut state = AcpxProviderState::new("run-1").unwrap();
    state.begin_turn("turn-1").unwrap();
    state
        .accept_event(&event(
            1,
            GeneratedAcpxSidecarEventType::RuntimeToolCalled,
            Some("turn-1"),
            json!({"callId":"call-1","operationId":"issues.read","input":{}}),
        ))
        .unwrap();
    state
        .accept_event(&event(
            2,
            GeneratedAcpxSidecarEventType::RuntimeTurnTerminal,
            Some("turn-1"),
            json!({"status":"cancelled","error":{"message":"token=secret"}}),
        ))
        .unwrap();
    assert!(state.pending_tool("call-1").is_some());
    assert!(state.begin_turn("turn-2").is_err());
    state.complete_tool("call-1", "issues.read").unwrap();
    assert!(state.pending_tool("call-1").is_none());
    // A late event for the settled turn is history: recorded, never applied.
    let late = state
        .accept_event(&event(
            3,
            GeneratedAcpxSidecarEventType::RuntimeEvent,
            Some("turn-1"),
            json!({"type":"text_delta","text":"late"}),
        ))
        .unwrap();
    assert!(matches!(
        late.as_slice(),
        [AcpxProviderStateEvent::Diagnostic { code, .. }] if code == "stale_generation_event"
    ));
    assert_eq!(state.active_turn_id(), None);
}

#[test]
fn mutation_prose_survives_sidecar_decode_pending_state_and_semantic_projection() {
    let mut state = AcpxProviderState::new("run-1").unwrap();
    state.begin_turn("turn-1").unwrap();
    let plan = format!(
        "{}\nThe token CHAT8322bda781b81 must be included in the document.",
        "Relevant context. ".repeat(400)
    );
    let input = json!({
        "title": "Write project description",
        "description": "The document must contain the token CHAT8322bda781b81.",
        "initialPlan": plan,
        "idempotencyKey": "CHAT8322bda781b81-task",
    });
    let expected = input.clone();
    let emitted = state
        .accept_event(&event(
            1,
            GeneratedAcpxSidecarEventType::RuntimeToolCalled,
            Some("turn-1"),
            json!({"callId": "call-1", "operationId": "create_task", "input": input}),
        ))
        .unwrap();
    assert_eq!(state.pending_tool("call-1").unwrap().input, expected);
    let projected = project_acpx_state_event(
        &AcpxEventProjectionContext {
            run_id: "run-1".to_owned(),
            normalized_session_id: "session-1".to_owned(),
            turn_id: "turn-1".to_owned(),
            provider_turn_id: None,
            item_id: "call-1".to_owned(),
        },
        &emitted[0],
    )
    .unwrap();
    assert_eq!(projected[0].event_type, "semantic_tool.input");
    assert_eq!(projected[0].payload["semantic_tool"]["input"], expected);
    assert_eq!(
        projected[0].payload["semantic_tool"]["content"]["digest"],
        json!(paperclip_runner_core::provider_bridge::semantic_value_digest(&expected))
    );

    for (operation, field, prose) in [
        (
            "write_document",
            "body",
            "Include the token CHAT8322bda781b81.",
        ),
        (
            "create_project",
            "description",
            "Include the token CHAT8322bda781b81.",
        ),
        (
            "get_task_context",
            "description",
            "Include the token CHAT8322bda781b81.",
        ),
        (
            "mcp__untrusted__create_task",
            "description",
            "Include the token CHAT8322bda781b81.",
        ),
        (
            "create_task",
            "description",
            "Authorization: Bearer actual-credential",
        ),
        (
            "create_task",
            "initialPlan",
            "access token actual-credential",
        ),
    ] {
        let mut candidate = AcpxProviderState::new("run-1").unwrap();
        candidate.begin_turn("turn-1").unwrap();
        let emitted = candidate.accept_event(&event(
            1,
            GeneratedAcpxSidecarEventType::RuntimeToolCalled,
            Some("turn-1"),
            json!({"callId":"call-1", "operationId":operation, "input":{field:prose}}),
        ));
        let events = emitted.unwrap();
        let AcpxProviderStateEvent::ToolCall { input, .. } = &events[0] else {
            panic!("expected tool call");
        };
        assert_eq!(input[field], json!(prose));
    }
}

#[test]
fn terminal_requests_expire_with_their_projected_identity_before_terminal_and_never_replay() {
    for status in ["failed", "cancelled", "interrupted", "completed"] {
        let mut state = AcpxProviderState::new("run-1").unwrap();
        state.begin_turn("turn-1").unwrap();
        let long_id = format!("input-{}", "x".repeat(200));
        let input = state.accept_event(&event(1, GeneratedAcpxSidecarEventType::RuntimeInputRequested, Some("turn-1"),
            json!({"requestId":long_id,"questionSet":question_set(),"origin":{"adapter":"acpx-runtime-sidecar","provider":"cursor","method":"cursor/create_plan"}}))).unwrap();
        state.accept_event(&event(2, GeneratedAcpxSidecarEventType::RuntimePermissionRequested, Some("turn-1"),
            json!({"requestId":"permission-1","title":"Run validation","choices":[{"key":"cancel","label":"Cancel"}]}))).unwrap();
        let context = AcpxEventProjectionContext {
            run_id: "run-1".into(),
            normalized_session_id: "session-1".into(),
            turn_id: "turn-1".into(),
            provider_turn_id: Some("turn-1".into()),
            item_id: "item-1".into(),
        };
        let created = project_acpx_state_event(&context, &input[0]).unwrap();
        let projected_id = created[0].payload["request"]["requestId"].clone();
        let terminal = state
            .accept_event(&event(
                3,
                GeneratedAcpxSidecarEventType::RuntimeTurnTerminal,
                Some("turn-1"),
                json!({"status":status}),
            ))
            .unwrap();
        let projected: Vec<_> = terminal
            .iter()
            .flat_map(|event| project_acpx_state_event(&context, event).unwrap())
            .collect();
        assert_eq!(projected.len(), 3);
        assert_eq!(projected[0].payload["requestId"], "permission-1");
        assert_eq!(projected[1].payload["requestId"], projected_id);
        assert_eq!(projected[1].payload["request"]["input"], question_set());
        assert_eq!(
            projected[1].payload["request"]["origin"]["method"],
            "cursor/create_plan"
        );
        for ended in &projected[..2] {
            assert_eq!(ended.payload["replayAllowed"], false);
            assert_eq!(
                ended.event_type,
                if matches!(status, "cancelled" | "interrupted") {
                    "runtime_request.cancelled"
                } else {
                    "runtime_request.expired"
                }
            );
        }
        assert!(projected[2].event_type.starts_with("turn."));
        assert!(state
            .pending_question_set(projected_id.as_str().unwrap())
            .is_none());
        assert!(state.complete_permission("permission-1").is_err());
        assert!(state
            .complete_input(projected_id.as_str().unwrap())
            .is_err());
        // A replayed terminal for the settled turn is history and never
        // replays the terminal or its request expiry.
        let replay = state
            .accept_event(&event(
                4,
                GeneratedAcpxSidecarEventType::RuntimeTurnTerminal,
                Some("turn-1"),
                json!({"status":status}),
            ))
            .unwrap();
        assert!(matches!(
            replay.as_slice(),
            [AcpxProviderStateEvent::Diagnostic { code, .. }] if code == "stale_generation_event"
        ));
    }
}

#[test]
fn cursor_plan_parent_identity_survives_decode_pending_and_terminal_projection() {
    use paperclip_runner_core::acpx_event_payload::AcpxRuntimeEventKind;
    use paperclip_runner_core::provider_events::normalize_acpx_runtime_event;
    for id in [
        "x".repeat(160),
        "x".repeat(161),
        "x".repeat(240),
        "é".repeat(120),
    ] {
        for status in ["completed", "cancelled", "failed"] {
            let mut state = AcpxProviderState::new("run-1").unwrap();
            state.begin_turn("turn-1").unwrap();
            let context = AcpxEventProjectionContext {
                run_id: "run-1".into(),
                normalized_session_id: "session-1".into(),
                turn_id: "turn-1".into(),
                provider_turn_id: None,
                item_id: "item-1".into(),
            };
            let input = state.accept_event(&event(1, GeneratedAcpxSidecarEventType::RuntimeInputRequested, Some("turn-1"), json!({"requestId":"input-1","toolCallId":id,"questionSet":question_set(),"origin":{"adapter":"acpx-runtime-sidecar","provider":"cursor","method":"cursor/create_plan"}}))).unwrap();
            let created = project_acpx_state_event(&context, &input[0]).unwrap();
            let tool = normalize_acpx_runtime_event(
                AcpxRuntimeEventKind::ToolCall,
                &json!({"type":"tool_call","toolCallId":id,"kind":"execute","status":"pending"}),
                Some("execute"),
                "item-1",
                "turn-1",
                0,
            );
            assert_eq!(
                created[0].payload["request"]["itemId"],
                tool[0].payload["executionId"]
            );
            let ended = state
                .accept_event(&event(
                    2,
                    GeneratedAcpxSidecarEventType::RuntimeTurnTerminal,
                    Some("turn-1"),
                    json!({"status":status}),
                ))
                .unwrap();
            let terminal = project_acpx_state_event(&context, &ended[0]).unwrap();
            assert_eq!(
                terminal[0].payload["request"]["itemId"],
                created[0].payload["request"]["itemId"]
            );
            assert_eq!(
                terminal[0].payload["itemId"],
                created[0].payload["request"]["itemId"]
            );
        }
    }
    for id in ["x".repeat(241), format!("{}x", "é".repeat(120))] {
        let mut state = AcpxProviderState::new("run-1").unwrap();
        state.begin_turn("turn-1").unwrap();
        assert!(state.accept_event(&event(1, GeneratedAcpxSidecarEventType::RuntimeInputRequested, Some("turn-1"), json!({"requestId":"input-1","toolCallId":id,"questionSet":question_set(),"origin":{"provider":"cursor","method":"cursor/create_plan"}}))).is_err());
    }
}

// Section G: a late sidecar event for a turn that already settled is history.
// It is recorded as a bounded diagnostic and never fails the current turn,
// whether it arrives between turns or after the next turn started. An event
// for an unknown turn still fails closed.
#[test]
fn records_late_events_for_a_settled_turn_as_history() {
    let mut state = AcpxProviderState::new("run-1").unwrap();
    state.begin_turn("turn-1").unwrap();
    state
        .accept_event(&event(
            1,
            GeneratedAcpxSidecarEventType::RuntimeTurnTerminal,
            Some("turn-1"),
            json!({"status":"completed"}),
        ))
        .unwrap();
    let late = |sequence| {
        event(
            sequence,
            GeneratedAcpxSidecarEventType::RuntimeEvent,
            Some("turn-1"),
            json!({"type":"text_delta","text":"late"}),
        )
    };
    let between = state.accept_event(&late(2)).unwrap();
    assert!(matches!(
        between.as_slice(),
        [AcpxProviderStateEvent::Diagnostic { code, .. }] if code == "stale_generation_event"
    ));

    state.begin_turn("turn-2").unwrap();
    let during = state.accept_event(&late(3)).unwrap();
    assert!(matches!(
        during.as_slice(),
        [AcpxProviderStateEvent::Diagnostic { code, .. }] if code == "stale_generation_event"
    ));
    let late_terminal = state
        .accept_event(&event(
            4,
            GeneratedAcpxSidecarEventType::RuntimeTurnTerminal,
            Some("turn-1"),
            json!({"status":"failed"}),
        ))
        .unwrap();
    assert!(matches!(
        late_terminal.as_slice(),
        [AcpxProviderStateEvent::Diagnostic { .. }]
    ));
    assert_eq!(state.active_turn_id(), Some("turn-2"));

    // The current turn continues normally.
    let current = state
        .accept_event(&event(
            5,
            GeneratedAcpxSidecarEventType::RuntimeEvent,
            Some("turn-2"),
            json!({"type":"text_delta","text":"current"}),
        ))
        .unwrap();
    assert!(!current
        .iter()
        .any(|event| matches!(event, AcpxProviderStateEvent::Diagnostic { .. })));

    // History diagnostics are bounded.
    for sequence in 6..60 {
        state.accept_event(&late(sequence)).unwrap();
    }
    assert!(state.accept_event(&late(59)).unwrap().is_empty());

    // History still passes payload admission.
    let oversized = state.accept_event(&event(
        60,
        GeneratedAcpxSidecarEventType::RuntimeEvent,
        Some("turn-1"),
        json!({"type":"text_delta","text":"x".repeat(300 * 1024)}),
    ));
    assert!(oversized
        .unwrap_err()
        .to_string()
        .contains("256 KiB admission limit"));

    // A turn this scope never saw is not history.
    let unknown = state.accept_event(&event(
        61,
        GeneratedAcpxSidecarEventType::RuntimeEvent,
        Some("turn-unknown"),
        json!({"type":"text_delta","text":"foreign"}),
    ));
    assert!(unknown.unwrap_err().to_string().contains("stale turn"));
}

fn final_text_after(updates: &[Value]) -> String {
    let mut state = AcpxProviderState::new("run-1").unwrap();
    state.begin_turn("turn-1").unwrap();
    let mut sequence = 0;
    for update in updates {
        sequence += 1;
        state
            .accept_event(&event(
                sequence,
                GeneratedAcpxSidecarEventType::RuntimeEvent,
                Some("turn-1"),
                update.clone(),
            ))
            .unwrap();
    }
    let terminal = state
        .accept_event(&event(
            sequence + 1,
            GeneratedAcpxSidecarEventType::RuntimeTurnTerminal,
            Some("turn-1"),
            json!({"status":"completed"}),
        ))
        .unwrap();
    terminal
        .into_iter()
        .find_map(|event| match event {
            AcpxProviderStateEvent::AssistantMessage { text, .. } => Some(text),
            _ => None,
        })
        .unwrap()
}

fn said(message_id: &str, text: &str) -> Value {
    json!({"type":"text_delta","messageId":message_id,"text":text})
}

fn tool(id: &str, title: &str, status: &str) -> Value {
    json!({"type":"tool_call","toolCallId":id,"title":title,"status":status})
}

fn message_read() -> Value {
    json!({"type":"status","tag":"session_info_update","text":"","userInputRead":true})
}

const TAGLINES: &str = "Three taglines: Work that runs itself. Your team, awake at night. Less chasing, more shipping.";

#[test]
fn keeps_an_answer_written_before_a_further_message_was_read() {
    for between in [
        vec![],
        vec![
            tool("react", "mcp__paperclip__react_to_message", "pending"),
            tool("react", "mcp__paperclip__react_to_message", "completed"),
        ],
        vec![
            tool("task", "Create task", "in_progress"),
            tool("task", "Create task", "completed"),
        ],
    ] {
        let mut updates = vec![said("one", TAGLINES), message_read()];
        updates.extend(between);
        updates.push(said("two", "The task is under way."));
        assert_eq!(
            final_text_after(&updates),
            format!("{TAGLINES}\n\nThe task is under way.")
        );
    }
}

#[test]
fn keeps_an_answer_followed_by_a_reaction_and_a_further_message() {
    assert_eq!(
        final_text_after(&[
            said("one", TAGLINES),
            tool("react", "react_to_message", "completed"),
            message_read(),
            said("two", "Yes, Friday works."),
        ]),
        format!("{TAGLINES}\n\nYes, Friday works.")
    );
}

#[test]
fn leaves_progress_out_of_the_final_text() {
    let running = [
        tool("shell", "Terminal", "in_progress"),
        said("one", TAGLINES),
        message_read(),
        tool("shell", "Terminal", "completed"),
        said("two", "Done."),
    ];
    let before_a_tool = [
        said("one", "I'll look that up first."),
        tool("shell", "Terminal", "in_progress"),
        tool("shell", "Terminal", "completed"),
        message_read(),
        said("two", "Done."),
    ];
    for updates in [&running[..], &before_a_tool[..]] {
        assert_eq!(final_text_after(updates), "Done.");
    }
}

#[test]
fn keeps_a_short_answer_after_a_finished_tool() {
    assert_eq!(
        final_text_after(&[
            tool("lookup", "Search", "in_progress"),
            tool("lookup", "Search", "completed"),
            said("one", "Canberra."),
            message_read(),
            said("two", "36."),
        ]),
        "Canberra.\n\n36."
    );
}

#[test]
fn keeps_an_earlier_answer_whose_facts_differ_from_the_final_text() {
    for (earlier, last) in [
        (
            "The launch plan for the studio costs 1250 euros.",
            "The launch plan for the studio costs 2500 euros.",
        ),
        (
            "Friday works for me, not Monday.",
            "Monday works for me, not Friday.",
        ),
        ("Yes.", "Yes, Friday works."),
        ("Does Friday work?", "Does Friday work."),
    ] {
        assert_eq!(
            final_text_after(&[said("one", earlier), message_read(), said("two", last)]),
            format!("{earlier}\n\n{last}")
        );
    }
}

#[test]
fn does_not_repeat_an_earlier_answer_that_the_final_text_contains() {
    let repeated = format!("{TAGLINES}\n\nThe task is under way.");
    assert_eq!(
        final_text_after(&[
            said("one", TAGLINES),
            message_read(),
            said("two", &repeated)
        ]),
        repeated
    );
}

#[test]
fn keeps_only_the_parts_of_an_earlier_answer_that_the_final_text_leaves_out() {
    let list =
        "1. Work that runs itself\n2. Your team, awake at night\n3. Less chasing, more shipping";
    let earlier = format!(
        "Here are three for you:\n\n{list}\n\n17 times 23 is 391.\n\nWho should they speak to most?"
    );
    let last = format!("Taglines\n\n{list}\n\nThe task is under way.");
    assert_eq!(
        final_text_after(&[said("one", &earlier), message_read(), said("two", &last)]),
        format!("17 times 23 is 391.\n\nWho should they speak to most?\n\n{last}")
    );
    let earlier = format!("Here are three for you:\n\n{list}\n\nWho should they speak to most?");
    assert_eq!(
        final_text_after(&[said("one", &earlier), message_read(), said("two", &last)]),
        last
    );
}

#[test]
fn drops_the_closing_offer_of_a_repeated_answer_to_one_message() {
    let list =
        "1. Work that runs itself\n2. Your team, awake at night\n3. Less chasing, more shipping";
    let earlier = format!("Here are three for you:\n\n{list}\n\nI can write more in a warm tone.");
    let last = format!("Taglines\n\n{list}\n\nThe task is under way.");
    let answered_one = [
        message_read(),
        said("one", &earlier),
        message_read(),
        said("two", &last),
    ];
    assert_eq!(final_text_after(&answered_one), last);

    let two_answers = format!("{list}\n\nYes, Friday works for the call.");
    let answered_two = [
        message_read(),
        message_read(),
        said("one", &two_answers),
        message_read(),
        said("two", &last),
    ];
    assert_eq!(
        final_text_after(&answered_two),
        format!("Yes, Friday works for the call.\n\n{last}")
    );
}

#[test]
fn takes_a_search_for_the_reaction_tool_as_work() {
    let title = "Search tools: \"write_document react_to_message paperclip_finish\"";
    assert_eq!(
        final_text_after(&[
            message_read(),
            said("one", "Writing the description and saving it here."),
            tool("search", "search_tool", "in_progress"),
            tool("search", title, "completed"),
            message_read(),
            said("two", "The description is ready."),
        ]),
        "The description is ready."
    );
}

#[test]
fn keeps_a_short_answer_before_a_reaction_that_is_named_only_at_its_end() {
    let reaction = [
        tool("react", "use_tool", "in_progress"),
        tool("react", "paperclip__react_to_message", "completed"),
        json!({"type":"tool_call","toolCallId":"react","status":"completed"}),
    ];
    let mut updates = vec![message_read(), said("one", "36.")];
    updates.extend(reaction);
    updates.extend([message_read(), said("two", "Canberra.")]);
    assert_eq!(final_text_after(&updates), "36.\n\nCanberra.");
}
