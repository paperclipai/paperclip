use std::collections::BTreeMap;

use serde_json::Value;

fn parse_dynamic_backtick_fenced_block_untrimmed_rest(fenced: &str) -> Option<(&str, &str)> {
    let ticks = fenced.chars().take_while(|&c| c == '`').count();
    if ticks < 3 {
        return None;
    }
    let after_ticks = &fenced[ticks..];
    let body_start = after_ticks.find('\n').map(|idx| idx + 1)?;
    let rest = &after_ticks[body_start..];
    let closing_marker = format!("\n{}", "`".repeat(ticks));
    let mut search_from = 0;
    while let Some(rel_idx) = rest[search_from..].find(&closing_marker) {
        let close_idx = search_from + rel_idx;
        let after_fence = &rest[close_idx + closing_marker.len()..];
        if !after_fence.starts_with('`') {
            let next_slice = after_fence
                .strip_prefix("\r\n")
                .or_else(|| after_fence.strip_prefix('\n'))
                .unwrap_or(after_fence);
            return Some((rest[..close_idx].trim(), next_slice));
        }
        search_from = close_idx + closing_marker.len();
    }
    None
}

fn parse_dynamic_backtick_fenced_block(fenced: &str) -> Option<(&str, &str)> {
    let (body, rest) = parse_dynamic_backtick_fenced_block_untrimmed_rest(fenced)?;
    Some((body, rest.trim()))
}

fn extract_wake_payload_comment_messages(prompt: &str) -> Option<String> {
    if !prompt.contains("Latest wake comment: \"")
        && !prompt.contains("Pending wake comments")
        && !prompt.contains("\nLatest request from ")
        && !prompt.contains("\nEarlier request from ")
    {
        return None;
    }
    let ctx_marker = "## Current request and continuation context\n";
    let start = prompt.find(ctx_marker)? + ctx_marker.len();
    let after_ctx = &prompt[start..];

    let mut shown_above_by_id: BTreeMap<&str, &str> = BTreeMap::new();
    let mut ordered_shown_above: Vec<&str> = Vec::new();
    let mut remaining = after_ctx;
    while !remaining.is_empty() {
        let (line, after_line) = match remaining.find('\n') {
            Some(nl) => (&remaining[..nl], &remaining[nl + 1..]),
            None => (remaining, ""),
        };
        let trimmed_line = line.trim_end_matches('\r');
        if (trimmed_line.starts_with("Latest request from ")
            || trimmed_line.starts_with("Earlier request from ")
            || trimmed_line.starts_with("Latest comment from ")
            || trimmed_line.starts_with("Earlier comment from "))
            && trimmed_line.ends_with(':')
        {
            if let Some(msg_idx) = trimmed_line.rfind(", message ") {
                let id = &trimmed_line[msg_idx + ", message ".len()..trimmed_line.len() - 1];
                if !id.is_empty() && after_line.starts_with("```") {
                    if let Some((above_text, rest_after_fence)) =
                        parse_dynamic_backtick_fenced_block_untrimmed_rest(after_line)
                    {
                        if !above_text.is_empty() {
                            shown_above_by_id.insert(id, above_text);
                            ordered_shown_above.push(above_text);
                        }
                        remaining = rest_after_fence;
                        continue;
                    }
                }
            }
        }
        if trimmed_line.starts_with("```") {
            if let Some((block_text, rest_after_fence)) =
                parse_dynamic_backtick_fenced_block_untrimmed_rest(remaining)
            {
                if block_text.starts_with('{') {
                    if let Ok(parsed) = serde_json::from_str::<Value>(block_text) {
                        if let Some(extracted) = extract_messages_from_continuation_json(
                            &parsed,
                            &shown_above_by_id,
                            ordered_shown_above.last().copied(),
                        ) {
                            return Some(extracted);
                        }
                    }
                }
                remaining = rest_after_fence;
                continue;
            }
        }
        if trimmed_line.starts_with("### Untrusted continuation evidence")
            || trimmed_line.starts_with("Paperclip task context:")
        {
            break;
        }
        remaining = after_line;
    }

    if ordered_shown_above.is_empty() {
        None
    } else {
        Some(ordered_shown_above.join("\n\n"))
    }
}

fn append_structured_continuation_events(parsed: &Value, segments: &mut Vec<String>) {
    if let Some(responses) = parsed
        .get("humanResponses")
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty())
    {
        if let Ok(serialized) = serde_json::to_string(responses) {
            segments.push(format!("Human responses:\n{serialized}"));
        }
    }
    if let Some(changes) = parsed
        .get("taskChanges")
        .and_then(Value::as_object)
        .filter(|obj| !obj.is_empty())
    {
        if let Ok(serialized) = serde_json::to_string(changes) {
            segments.push(format!("Task changes:\n{serialized}"));
        }
    }
    if let Some(children) = parsed
        .get("childResults")
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty())
    {
        if let Ok(serialized) = serde_json::to_string(children) {
            let suffix =
                if parsed.get("childResultsTruncated").and_then(Value::as_bool) == Some(true) {
                    " (truncated)"
                } else {
                    ""
                };
            segments.push(format!("Child task results{suffix}:\n{serialized}"));
        }
    }
    if let Some(blockers) = parsed
        .get("unresolvedBlockerIssueIds")
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty())
    {
        let ids: Vec<&str> = blockers.iter().filter_map(Value::as_str).collect();
        if !ids.is_empty() {
            segments.push(format!("Unresolved blocker issue IDs: {}", ids.join(", ")));
        }
    }
    if let Some(reviews) = parsed
        .get("reviewConfigurations")
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty())
    {
        if let Ok(serialized) = serde_json::to_string(reviews) {
            segments.push(format!("Review configurations:\n{serialized}"));
        }
    }
    if let Some(app_ctx) = parsed
        .get("appContext")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        segments.push(format!("App context:\n{app_ctx}"));
    }
    if let Some(read_earlier) = parsed
        .get("readByEarlierTurn")
        .and_then(Value::as_object)
        .filter(|obj| !obj.is_empty())
    {
        if let Ok(serialized) = serde_json::to_string(read_earlier) {
            segments.push(format!("Read by earlier turn:\n{serialized}"));
        }
    }
}

fn extract_messages_from_continuation_json(
    parsed: &Value,
    shown_above_by_id: &BTreeMap<&str, &str>,
    fallback_shown_above: Option<&str>,
) -> Option<String> {
    let resolve_msg_body = |msg: &Value| -> Option<String> {
        if msg.get("deleted").and_then(Value::as_bool) == Some(true) {
            return None;
        }
        if let Some(body) = msg
            .get("body")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(body.to_owned());
        }
        if msg.get("bodyShownAbove").and_then(Value::as_bool) == Some(true) {
            if let Some(id) = msg.get("id").and_then(Value::as_str) {
                if let Some(mapped) = shown_above_by_id.get(id) {
                    return Some((*mapped).to_owned());
                }
            }
            return fallback_shown_above.map(str::to_owned);
        }
        None
    };

    let mut selected: Vec<String> = Vec::new();
    let has_origin_ids_field = parsed.get("originCommentIds").is_some();
    if let Some(messages) = parsed.get("messages").and_then(Value::as_array) {
        if has_origin_ids_field {
            // Bootstrap wake historyContext carries the full historical thread plus
            // `originCommentIds` naming the current wake's comments.
            let origin_ids: Vec<&str> = parsed
                .get("originCommentIds")
                .and_then(Value::as_array)
                .map(|arr| arr.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            if !origin_ids.is_empty() {
                for msg in messages {
                    let id = msg.get("id").and_then(Value::as_str).unwrap_or("");
                    if origin_ids.contains(&id) {
                        if let Some(body) = resolve_msg_body(msg) {
                            selected.push(body);
                        }
                    }
                }
            }
        } else {
            // Compact `buildNativeContinuationPrompt` delta carries ONLY the current
            // turn's new delta messages without `originCommentIds`; preserve every
            // ordered message in full.
            for msg in messages {
                if let Some(body) = resolve_msg_body(msg) {
                    selected.push(body);
                }
            }
        }
    }

    append_structured_continuation_events(parsed, &mut selected);

    if selected.is_empty() {
        if let Some(messages) = parsed.get("messages").and_then(Value::as_array) {
            if let Some(last_body) = messages.iter().rev().find_map(resolve_msg_body) {
                selected.push(last_body);
            }
        }
    }
    if selected.is_empty() {
        None
    } else {
        Some(selected.join("\n\n"))
    }
}

fn format_foundry_task_title(identifier: &str, title: &str, is_chat_title: bool) -> String {
    if !identifier.is_empty() && !is_chat_title && !title.contains(identifier) {
        format!("# {identifier}: {title}")
    } else {
        title.to_owned()
    }
}

fn extract_structural_wake_comment(prompt: &str) -> Option<String> {
    let marker = "\nLatest wake comment:\n`";
    let after_marker_start = if let Some(pos) = prompt.rfind(marker) {
        pos + "\nLatest wake comment:\n".len()
    } else if prompt.starts_with("Latest wake comment:\n`") {
        "Latest wake comment:\n".len()
    } else {
        return None;
    };

    let (clean, after_close) = parse_dynamic_backtick_fenced_block(&prompt[after_marker_start..])?;
    if !after_close.is_empty()
        && !after_close.starts_with("Use this task context")
        && !after_close.starts_with("Before ending this turn")
        && !after_close.starts_with("Attachment ")
    {
        return None;
    }
    if clean.is_empty() {
        None
    } else {
        Some(clean.to_owned())
    }
}

pub(super) fn extract_clean_foundry_turn_input(raw_message: &str) -> String {
    let trimmed = raw_message.trim();
    if trimmed.starts_with('{') {
        if let Ok(envelope) = serde_json::from_str::<Value>(trimmed) {
            if let Some(schema) = envelope.get("schema").and_then(Value::as_str) {
                if schema == "paperclip.native-continuation.v1" {
                    let empty_map = BTreeMap::new();
                    let mut segments: Vec<String> = Vec::new();
                    if let Some(steered) = envelope.get("steeredMessages").and_then(Value::as_array)
                    {
                        for item in steered {
                            if let Some(text) =
                                item.as_str().map(str::trim).filter(|s| !s.is_empty())
                            {
                                segments.push(text.to_owned());
                            }
                        }
                    }
                    if let Some(events) = envelope
                        .get("events")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        if let Some(wake) = extract_structural_wake_comment(events) {
                            segments.push(wake);
                        } else if events.starts_with('{') {
                            if let Ok(parsed_events) = serde_json::from_str::<Value>(events) {
                                if let Some(extracted) = extract_messages_from_continuation_json(
                                    &parsed_events,
                                    &empty_map,
                                    None,
                                ) {
                                    segments.push(extracted);
                                } else {
                                    segments.push(events.to_owned());
                                }
                            } else {
                                segments.push(events.to_owned());
                            }
                        } else {
                            segments.push(events.to_owned());
                        }
                    }
                    if !segments.is_empty() {
                        return segments.join("\n\n");
                    }
                }
                if schema.starts_with("paperclip.native-model-envelope.") {
                    if let Some(task) = envelope.get("task").and_then(Value::as_object) {
                        let raw_prompt = task
                            .get("prompt")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .trim();
                        if let Some(clean_comment) = extract_structural_wake_comment(raw_prompt) {
                            return clean_comment;
                        }
                        if let Some(wake_msg) = extract_wake_payload_comment_messages(raw_prompt) {
                            return wake_msg;
                        }
                        let identifier = task
                            .get("identifier")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .trim();
                        let title = task
                            .get("title")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .trim();
                        let is_chat_title = title.to_ascii_lowercase().starts_with("chat with ");
                        match task.get("description") {
                            Some(Value::String(raw_desc)) => {
                                let description = raw_desc.trim();
                                if !description.is_empty() {
                                    if !title.is_empty()
                                        && !is_chat_title
                                        && !description.starts_with(title)
                                    {
                                        return format!("{title}\n\n{description}");
                                    }
                                    return description.to_owned();
                                }
                                if !title.is_empty() {
                                    return format_foundry_task_title(
                                        identifier,
                                        title,
                                        is_chat_title,
                                    );
                                }
                            }
                            Some(Value::Null) => {
                                if !title.is_empty() {
                                    return format_foundry_task_title(
                                        identifier,
                                        title,
                                        is_chat_title,
                                    );
                                }
                            }
                            _ => {
                                if !raw_prompt.is_empty() {
                                    if !title.is_empty()
                                        && !is_chat_title
                                        && !raw_prompt.contains(title)
                                    {
                                        return format!("{title}\n\n{raw_prompt}");
                                    }
                                    return raw_prompt.to_owned();
                                }
                                if !title.is_empty() {
                                    return format_foundry_task_title(
                                        identifier,
                                        title,
                                        is_chat_title,
                                    );
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    raw_message.to_owned()
}
