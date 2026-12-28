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
