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

#[test]
fn projects_progress_completion_with_matching_assistant_item_id_and_preserves_long_text() {
    let mut state = AcpxProviderState::new("run-1").unwrap();
    state.begin_turn("turn-1").unwrap();
    let chunk_1 = format!("Intro: {}", "a".repeat(2_500));
    let chunk_2 = "b".repeat(2_500);
    let long_segment = format!("{chunk_1}{chunk_2}");
    let delta_events = state
        .accept_event(&event(
            1,
            GeneratedAcpxSidecarEventType::RuntimeEvent,
            Some("turn-1"),
            json!({"type":"text_delta","messageId":"msg-1","text":chunk_1}),
        ))
        .unwrap();
    let _delta_events_2 = state
        .accept_event(&event(
            2,
            GeneratedAcpxSidecarEventType::RuntimeEvent,
            Some("turn-1"),
            json!({"type":"text_delta","messageId":"msg-1","text":chunk_2}),
        ))
        .unwrap();
    let tool_events = state
        .accept_event(&event(
            3,
            GeneratedAcpxSidecarEventType::RuntimeEvent,
            Some("turn-1"),
            json!({"type":"tool_call","tag":"tool_call","toolCallId":"tc-1","title":"Bash","kind":"execute","status":"in_progress"}),
        ))
        .unwrap();
    let final_delta_events = state
        .accept_event(&event(
            4,
            GeneratedAcpxSidecarEventType::RuntimeEvent,
            Some("turn-1"),
            json!({"type":"text_delta","messageId":"msg-2","text":"Final answer."}),
        ))
        .unwrap();
    let terminal_events = state
        .accept_event(&event(
            5,
            GeneratedAcpxSidecarEventType::RuntimeTurnTerminal,
            Some("turn-1"),
            json!({"status":"completed"}),
        ))
        .unwrap();

    let context = AcpxEventProjectionContext {
        run_id: "run-1".to_owned(),
        normalized_session_id: "session-1".to_owned(),
        turn_id: "turn-1".to_owned(),
        provider_turn_id: Some("turn-1".to_owned()),
        item_id: "item-1".to_owned(),
    };
    let projected_delta = project_acpx_state_event(&context, &delta_events[0]).unwrap();
    let projected_progress = project_acpx_state_event(&context, &tool_events[0]).unwrap();
    let projected_final_delta = project_acpx_state_event(&context, &final_delta_events[0]).unwrap();
    let projected_final = project_acpx_state_event(&context, &terminal_events[0]).unwrap();

    let progress_id = projected_progress[0].payload["itemId"].as_str().unwrap();
    let final_id = projected_final[0].payload["itemId"].as_str().unwrap();
    assert!(progress_id.starts_with("acpx-assistant-"));
    assert!(final_id.starts_with("acpx-assistant-"));
    // Each segment's deltas share an itemId with that segment's completion,
    // while later segments get a distinct itemId so live streaming deltas are
    // not suppressed by an earlier milestone's completion.
    assert_eq!(projected_delta[0].payload["itemId"], progress_id);
    assert_eq!(projected_final_delta[0].payload["itemId"], final_id);
    assert_ne!(progress_id, final_id);
    assert!(projected_delta[0].payload.get("progressSegment").is_none());
    assert!(projected_progress[0]
        .payload
        .get("progressSegment")
        .is_none());
    assert!(projected_final_delta[0]
        .payload
        .get("progressSegment")
        .is_none());
    assert_eq!(
        projected_progress[0].payload["providerItemId"],
        projected_delta[0].payload["providerItemId"]
    );
    assert_eq!(projected_progress[0].event_type, "item.completed");
    assert_eq!(projected_progress[0].payload["channel"], "progress");
    assert_eq!(projected_progress[0].payload["text"], long_segment);
}

#[test]
fn projects_tool_only_turn_final_with_same_segment_item_id_as_flushed_progress() {
    let mut state = AcpxProviderState::new("run-1").unwrap();
    state.begin_turn("turn-1").unwrap();

    let delta_events = state
        .accept_event(&event(
            1,
            GeneratedAcpxSidecarEventType::RuntimeEvent,
            Some("turn-1"),
            json!({"type":"text_delta","text":"Checking the config."}),
        ))
        .unwrap();
    let tool_events = state
        .accept_event(&event(
            2,
            GeneratedAcpxSidecarEventType::RuntimeEvent,
            Some("turn-1"),
            json!({"type":"tool_call","tag":"tool_call","toolCallId":"tc-1","title":"Read","kind":"read","status":"in_progress"}),
        ))
        .unwrap();
    let terminal_events = state
        .accept_event(&event(
            3,
            GeneratedAcpxSidecarEventType::RuntimeTurnTerminal,
            Some("turn-1"),
            json!({"status":"completed"}),
        ))
        .unwrap();

    let context = AcpxEventProjectionContext {
        run_id: "run-1".to_owned(),
        normalized_session_id: "session-1".to_owned(),
        turn_id: "turn-1".to_owned(),
        provider_turn_id: Some("turn-1".to_owned()),
        item_id: "item-1".to_owned(),
    };
    let projected_delta = project_acpx_state_event(&context, &delta_events[0]).unwrap();
    let projected_progress = project_acpx_state_event(&context, &tool_events[0]).unwrap();
    let projected_final = project_acpx_state_event(&context, &terminal_events[0]).unwrap();

    let delta_id = projected_delta[0].payload["itemId"].as_str().unwrap();
    let progress_id = projected_progress[0].payload["itemId"].as_str().unwrap();
    let final_id = projected_final[0].payload["itemId"].as_str().unwrap();
    assert_eq!(delta_id, progress_id);
    assert_eq!(final_id, progress_id);
    assert_eq!(projected_final[0].payload["text"], "Checking the config.");
}

#[test]
fn omits_truncated_progress_snapshot_past_32k_chars_and_128k_bytes_while_advancing_segments() {
    let mut state = AcpxProviderState::new("run-1").unwrap();
    state.begin_turn("turn-1").unwrap();
    let mut seq = 1u64;
    let mut next_seq = || {
        let current = seq;
        seq += 1;
        current
    };

    // Segment 0: exactly 32,000 chars across 4,000-char deltas fits completely
    // in the progress snapshot without truncation.
    let mut seg0_item_id = String::new();
    for index in 0..8 {
        let ch = if index < 4 { "a" } else { "b" };
        let delta = state
            .accept_event(&event(
                next_seq(),
                GeneratedAcpxSidecarEventType::RuntimeEvent,
                Some("turn-1"),
                json!({"type":"text_delta","messageId":"msg-1","text":ch.repeat(4_000)}),
            ))
            .unwrap();
        if index == 0 {
            seg0_item_id = activity_item_id(&delta[0]).to_owned();
        }
    }
    let on_tool_1 = state
        .accept_event(&event(
            next_seq(),
            GeneratedAcpxSidecarEventType::RuntimeEvent,
            Some("turn-1"),
            json!({"type":"tool_call","tag":"tool_call","toolCallId":"tc-1","title":"Read","kind":"read","status":"in_progress"}),
        ))
        .unwrap();
    assert_eq!(on_tool_1.len(), 2);
    let AcpxProviderStateEvent::Activity(ev) = &on_tool_1[0] else {
        panic!("expected Activity event, got {:?}", on_tool_1[0]);
    };
    assert_eq!(ev.event_type, "item.completed");
    assert_eq!(ev.payload["itemId"], seg0_item_id);
    assert_eq!(ev.payload["channel"], "progress");
    let seg0_text = ev.payload["text"].as_str().expect("progress text string");
    assert_eq!(seg0_text.len(), 32_000);
    assert!(!seg0_text.ends_with("…[truncated]"));

    // Segment 1: 32,001 chars (between 32k snapshot cap and 128 KiB buffer)
    // must NOT emit a truncated progress snapshot that would cause saved
    // transcript deduplication to drop the remaining deltas.
    let mut seg1_item_id = String::new();
    for index in 0..8 {
        let delta = state
            .accept_event(&event(
                next_seq(),
                GeneratedAcpxSidecarEventType::RuntimeEvent,
                Some("turn-1"),
                json!({"type":"text_delta","messageId":"msg-2","text":"c".repeat(4_000)}),
            ))
            .unwrap();
        if index == 0 {
            seg1_item_id = activity_item_id(&delta[0]).to_owned();
        }
    }
    let _seg1_tail = state
        .accept_event(&event(
            next_seq(),
            GeneratedAcpxSidecarEventType::RuntimeEvent,
            Some("turn-1"),
            json!({"type":"text_delta","messageId":"msg-2","text":"d"}),
        ))
        .unwrap();
    assert_ne!(seg1_item_id, seg0_item_id);
    let on_tool_2 = state
        .accept_event(&event(
            next_seq(),
            GeneratedAcpxSidecarEventType::RuntimeEvent,
            Some("turn-1"),
            json!({"type":"tool_call","tag":"tool_call","toolCallId":"tc-2","title":"Read","kind":"read","status":"in_progress"}),
        ))
        .unwrap();
    assert_eq!(
        on_tool_2.len(),
        1,
        "truncated >32k progress segment must not emit a lossy item.completed snapshot"
    );
    assert!(matches!(
        &on_tool_2[0],
        AcpxProviderStateEvent::Activity(ev) if ev.event_type == "tool.execution.started"
    ));

    // Segment 2: >128 KiB (33 * 4,000 = 132,000 bytes, exceeding
    // MAX_PROGRESS_TEXT_BYTES) must also omit the truncated snapshot and still
    // advance segment identity.
    let mut seg2_item_id = String::new();
    for index in 0..33 {
        let delta = state
            .accept_event(&event(
                next_seq(),
                GeneratedAcpxSidecarEventType::RuntimeEvent,
                Some("turn-1"),
                json!({"type":"text_delta","text":"e".repeat(4_000)}),
            ))
            .unwrap();
        if index == 0 {
            seg2_item_id = activity_item_id(&delta[0]).to_owned();
        }
    }
    assert_ne!(seg2_item_id, seg1_item_id);
    let on_tool_3 = state
        .accept_event(&event(
            next_seq(),
            GeneratedAcpxSidecarEventType::RuntimeEvent,
            Some("turn-1"),
            json!({"type":"tool_call","tag":"tool_call","toolCallId":"tc-3","title":"Read","kind":"read","status":"in_progress"}),
        ))
        .unwrap();
    assert_eq!(
        on_tool_3.len(),
        1,
        "truncated >128 KiB progress segment must not emit a lossy item.completed snapshot"
    );

    // Segment 3: short follow-up paragraph still gets a fresh segment itemId
    // and emits its normal progress completion.
    let seg3_delta = state
        .accept_event(&event(
            next_seq(),
            GeneratedAcpxSidecarEventType::RuntimeEvent,
            Some("turn-1"),
            json!({"type":"text_delta","text":"Short follow-up milestone."}),
        ))
        .unwrap();
    let seg3_item_id = activity_item_id(&seg3_delta[0]).to_owned();
    assert_ne!(seg3_item_id, seg2_item_id);
    let on_tool_4 = state
        .accept_event(&event(
            next_seq(),
            GeneratedAcpxSidecarEventType::RuntimeEvent,
            Some("turn-1"),
            json!({"type":"tool_call","tag":"tool_call","toolCallId":"tc-4","title":"Read","kind":"read","status":"in_progress"}),
        ))
        .unwrap();
    assert_eq!(on_tool_4.len(), 2);
    assert!(matches!(
        &on_tool_4[0],
        AcpxProviderStateEvent::Activity(ev)
            if ev.event_type == "item.completed"
                && ev.payload["itemId"] == seg3_item_id
                && ev.payload["channel"] == "progress"
                && ev.payload["text"] == "Short follow-up milestone."
    ));
}

#[test]
fn starts_a_new_agent_message_for_the_answer_to_each_live_message() {
    let mut state = AcpxProviderState::new("run-1").unwrap();
    state.begin_turn("turn-1").unwrap();
    let read = json!({"type":"status","tag":"session_info_update","text":"","userInputRead":true});
    let say = |text: &str| json!({"type":"text_delta","text":text,"messageId":"message-1"});
    let mut events = Vec::new();
    for (index, payload) in [
        read.clone(),
        say("Waiting."),
        read.clone(),
        say("Got "),
        say("it."),
        read.clone(),
        say("Understood."),
        read,
    ]
    .into_iter()
    .enumerate()
    {
        events.extend(
            state
                .accept_event(&event(
                    index as u64 + 1,
                    GeneratedAcpxSidecarEventType::RuntimeEvent,
                    Some("turn-1"),
                    payload,
                ))
                .unwrap(),
        );
    }
    let completed: Vec<_> = events
        .iter()
        .filter_map(|event| match event {
            AcpxProviderStateEvent::Activity(ev) if ev.event_type == "item.completed" => Some((
                ev.payload["itemId"].as_str().unwrap().to_owned(),
                ev.payload["text"].as_str().unwrap().to_owned(),
            )),
            _ => None,
        })
        .collect();
    assert_eq!(completed.len(), 2);
    assert_eq!(completed[0].1, "Waiting.");
    assert_eq!(completed[1].1, "Got it.");
    assert_ne!(completed[0].0, completed[1].0);

    let terminal = state
        .accept_event(&event(
            9,
            GeneratedAcpxSidecarEventType::RuntimeTurnTerminal,
            Some("turn-1"),
            json!({"status":"completed"}),
        ))
        .unwrap();
    assert!(terminal.iter().any(|event| matches!(
        event,
        AcpxProviderStateEvent::AssistantMessage { text, segment: 2, .. } if text == "Waiting.\n\nGot it.\n\nUnderstood."
    )));
}
