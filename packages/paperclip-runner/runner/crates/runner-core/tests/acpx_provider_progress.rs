use paperclip_runner_core::acpx_provider_state::{AcpxProviderState, AcpxProviderStateEvent};
use paperclip_runner_core::acpx_sidecar_transport::AcpxSidecarEvent;
use paperclip_runner_core::generated_acpx_sidecar_contract::GeneratedAcpxSidecarEventType;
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

fn activity_item_id(event: &AcpxProviderStateEvent) -> &str {
    match event {
        AcpxProviderStateEvent::Activity(ev) => ev.payload["itemId"].as_str().unwrap(),
        other => panic!("expected Activity event, got {other:?}"),
    }
}

#[test]
fn flushes_mid_turn_progress_agent_messages_at_tool_and_message_boundaries() {
    let mut state = AcpxProviderState::new("run-1").unwrap();
    state.begin_turn("turn-1").unwrap();

    // Initial affirmation paragraph followed by a builtin tool call.
    let delta_1 = state
        .accept_event(&event(
            1,
            GeneratedAcpxSidecarEventType::RuntimeEvent,
            Some("turn-1"),
            json!({"type":"text_delta","text":"I've cloned the repository. "}),
        ))
        .unwrap();
    let delta_2 = state
        .accept_event(&event(
            2,
            GeneratedAcpxSidecarEventType::RuntimeEvent,
            Some("turn-1"),
            json!({"type":"text_delta","text":"Checking the UI dependencies next."}),
        ))
        .unwrap();
    let seg1_item_id = activity_item_id(&delta_1[0]).to_owned();
    assert_eq!(activity_item_id(&delta_2[0]), seg1_item_id);

    let on_builtin_tool = state
        .accept_event(&event(
            3,
            GeneratedAcpxSidecarEventType::RuntimeEvent,
            Some("turn-1"),
            json!({"type":"tool_call","tag":"tool_call","toolCallId":"tc-1","title":"Bash","kind":"execute","status":"in_progress"}),
        ))
        .unwrap();
    assert_eq!(on_builtin_tool.len(), 2);
    assert!(matches!(
        &on_builtin_tool[0],
        AcpxProviderStateEvent::Activity(ev)
            if ev.event_type == "item.completed"
                && ev.payload["itemId"] == seg1_item_id
                && ev.payload["kind"] == "agentMessage"
                && ev.payload["channel"] == "progress"
                && ev.payload["providerPhase"] == "commentary"
                && ev.payload["text"] == "I've cloned the repository. Checking the UI dependencies next."
    ));
    assert!(matches!(
        &on_builtin_tool[1],
        AcpxProviderStateEvent::Activity(ev) if ev.event_type == "tool.execution.started"
    ));

    // Second milestone paragraph gets a distinct itemId so transcript readers
    // never skip it after the first segment's item.completed, and its own
    // completed snapshot reuses that exact itemId.
    let delta_3 = state
        .accept_event(&event(
            4,
            GeneratedAcpxSidecarEventType::RuntimeEvent,
            Some("turn-1"),
            json!({"type":"text_delta","text":"Installing UI dependencies now."}),
        ))
        .unwrap();
    let seg2_item_id = activity_item_id(&delta_3[0]).to_owned();
    assert_ne!(seg2_item_id, seg1_item_id);

    let on_semantic_tool = state
        .accept_event(&event(
            5,
            GeneratedAcpxSidecarEventType::RuntimeToolCalled,
            Some("turn-1"),
            json!({"callId":"call-1","operationId":"get_task_context","input":{}}),
        ))
        .unwrap();
    assert_eq!(on_semantic_tool.len(), 2);
    assert!(matches!(
        &on_semantic_tool[0],
        AcpxProviderStateEvent::Activity(ev)
            if ev.event_type == "item.completed"
                && ev.payload["itemId"] == seg2_item_id
                && ev.payload["kind"] == "agentMessage"
                && ev.payload["channel"] == "progress"
                && ev.payload["text"] == "Installing UI dependencies now."
    ));
    assert!(matches!(
        &on_semantic_tool[1],
        AcpxProviderStateEvent::ToolCall { call_id, .. } if call_id == "call-1"
    ));

    // A subsequent tool call with no intervening text does not emit an empty progress item.
    let no_duplicate = state
        .accept_event(&event(
            6,
            GeneratedAcpxSidecarEventType::RuntimeEvent,
            Some("turn-1"),
            json!({"type":"tool_call","tag":"tool_call","toolCallId":"tc-2","title":"Read","kind":"read","status":"in_progress"}),
        ))
        .unwrap();
    assert_eq!(no_duplicate.len(), 1);
    assert!(matches!(
        &no_duplicate[0],
        AcpxProviderStateEvent::Activity(ev) if ev.event_type == "tool.execution.started"
    ));

    // Switching messageId also flushes the earlier paragraph as completed progress
    // reusing msg-1's itemId.
    let msg1_delta = state
        .accept_event(&event(
            7,
            GeneratedAcpxSidecarEventType::RuntimeEvent,
            Some("turn-1"),
            json!({"type":"text_delta","messageId":"msg-1","text":"Verifying the build."}),
        ))
        .unwrap();
    let msg1_item_id = activity_item_id(&msg1_delta[0]).to_owned();
    let on_new_message = state
        .accept_event(&event(
            8,
            GeneratedAcpxSidecarEventType::RuntimeEvent,
            Some("turn-1"),
            json!({"type":"text_delta","messageId":"msg-2","text":"All checks pass."}),
        ))
        .unwrap();
    assert_eq!(on_new_message.len(), 2);
    assert!(matches!(
        &on_new_message[0],
        AcpxProviderStateEvent::Activity(ev)
            if ev.event_type == "item.completed"
                && ev.payload["itemId"] == msg1_item_id
                && ev.payload["kind"] == "agentMessage"
                && ev.payload["channel"] == "progress"
                && ev.payload["text"] == "Verifying the build."
    ));
    assert!(matches!(
        &on_new_message[1],
        AcpxProviderStateEvent::Activity(ev)
            if ev.event_type == "item.delta" && ev.payload["itemId"] != msg1_item_id
    ));

    // Terminal reply still promotes only the final message.
    let terminal = state
        .accept_event(&event(
            9,
            GeneratedAcpxSidecarEventType::RuntimeTurnTerminal,
            Some("turn-1"),
            json!({"status":"completed"}),
        ))
        .unwrap();
    assert!(matches!(
        &terminal[0],
        AcpxProviderStateEvent::AssistantMessage { text, .. } if text == "All checks pass."
    ));
}
