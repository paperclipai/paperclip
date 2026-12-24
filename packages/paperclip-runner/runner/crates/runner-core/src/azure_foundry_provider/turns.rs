use std::future::{poll_fn, Future};
use std::pin::pin;
use std::task::Poll;

use super::*;

enum WaitOutcome<T> {
    Ready(T),
    Cancelled,
    TimedOut,
}

async fn await_with_cancel_and_timeout<F: Future>(
    fut: F,
    timeout_duration: Duration,
    cancel_rx: &mut watch::Receiver<bool>,
) -> WaitOutcome<F::Output> {
    let mut fut = pin!(fut);
    let mut deadline = pin!(tokio::time::sleep(timeout_duration));
    loop {
        if *cancel_rx.borrow() {
            return WaitOutcome::Cancelled;
        }
        let step = {
            let mut changed = pin!(cancel_rx.changed());
            poll_fn(|cx| {
                if let Poll::Ready(output) = fut.as_mut().poll(cx) {
                    return Poll::Ready(Some(Ok(output)));
                }
                if let Poll::Ready(res) = changed.as_mut().poll(cx) {
                    return Poll::Ready(if res.is_ok() { None } else { Some(Err(false)) });
                }
                if deadline.as_mut().poll(cx).is_ready() {
                    return Poll::Ready(Some(Err(true)));
                }
                Poll::Pending
            })
            .await
        };
        match step {
            Some(Ok(output)) => return WaitOutcome::Ready(output),
            None => continue,
            Some(Err(true)) => return WaitOutcome::TimedOut,
            Some(Err(false)) => {
                return match tokio::time::timeout_at(deadline.deadline(), fut).await {
                    Ok(output) => WaitOutcome::Ready(output),
                    Err(_) => WaitOutcome::TimedOut,
                };
            }
        }
    }
}

fn strip_fresh_session_handoff_prefix(prompt: &str) -> &str {
    if !prompt.starts_with("## Fresh session handoff\n") {
        return prompt;
    }
    let Some(boundary) = prompt.find("\n\n") else {
        return prompt;
    };
    let header_section = &prompt[..boundary];
    let Some(last_nl) = header_section.rfind('\n') else {
        return prompt;
    };
    if let Ok(packet) = serde_json::from_str::<Value>(&header_section[last_nl + 1..]) {
        if packet.get("schema").and_then(Value::as_str)
            == Some("paperclip.native-session-handoff.v1")
            && packet.get("entries").and_then(Value::as_array).is_some()
        {
            return prompt[boundary + 2..].trim();
        }
    }
    prompt
}

fn strip_native_runner_prompt_scaffolding(prompt: &str) -> &str {
    const FAST_RESPONSE_PREFIX: &str =
        "Paperclip may post a short platform-generated fast-response receipt in your voice before you reply.";
    const FAST_RESPONSE_SUFFIXES: [&str; 2] = [
        "instead of repeating a generic acknowledgement.",
        "instead of repeating a receipt.",
    ];
    const REQUEST_HUMAN_INPUT_PREFIX: &str =
        "Use Paperclip's request_human_input for durable task questions.";
    const REQUEST_HUMAN_INPUT_SUFFIX: &str = "a blocker description alone does not ask the user.";
    const GITHUB_RECOVERY_HEADER: &str = "## GitHub attachment recovery navigation\n";

    let mut rest = prompt.trim();
    loop {
        let before = rest;
        rest = strip_fresh_session_handoff_prefix(rest).trim();
        if let Some(pos) = rest.find(FAST_RESPONSE_PREFIX) {
            if rest[..pos].trim().is_empty() {
                for suffix in FAST_RESPONSE_SUFFIXES {
                    if let Some(rel_end) = rest[pos..].find(suffix) {
                        rest = rest[pos + rel_end + suffix.len()..].trim();
                        break;
                    }
                }
            }
        }
        if rest.starts_with(REQUEST_HUMAN_INPUT_PREFIX) {
            if let Some(end_idx) = rest.find(REQUEST_HUMAN_INPUT_SUFFIX) {
                rest = rest[end_idx + REQUEST_HUMAN_INPUT_SUFFIX.len()..].trim();
            }
        }
        if rest.starts_with(GITHUB_RECOVERY_HEADER) {
            if let Some(split_idx) = rest.find("\n\n#") {
                rest = rest[split_idx + 2..].trim();
            }
        }
        if rest.len() == before.len() {
            break;
        }
    }
    rest
}

fn parse_dynamic_backtick_fenced_block(fenced: &str) -> Option<(&str, &str)> {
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
            return Some((rest[..close_idx].trim(), after_fence.trim()));
        }
        search_from = close_idx + closing_marker.len();
    }
    None
}

fn extract_structural_issue_description(prompt: &str) -> Option<String> {
    let marker = "\nIssue description:\n`";
    let fenced_start = if let Some(pos) = prompt.rfind(marker) {
        pos + "\nIssue description:\n".len()
    } else if prompt.starts_with("Issue description:\n`") {
        "Issue description:\n".len()
    } else {
        return None;
    };
    let (clean_desc, _after) = parse_dynamic_backtick_fenced_block(&prompt[fenced_start..])?;
    if clean_desc.is_empty() {
        None
    } else {
        Some(clean_desc.to_owned())
    }
}

fn extract_wake_payload_comment_messages(prompt: &str) -> Option<String> {
    if !prompt.contains("Latest wake comment: \"")
        && !prompt.contains("Pending wake comments")
        && !prompt.contains("\nLatest request from ")
    {
        return None;
    }
    let ctx_marker = "## Current request and continuation context\n";
    let start = prompt.find(ctx_marker)? + ctx_marker.len();
    let after_ctx = &prompt[start..];

    let mut shown_above_body: Option<&str> = None;
    let mut json_search_slice = after_ctx;
    if let Some(req_pos) = after_ctx.find("Latest request from ") {
        let after_req_header = &after_ctx[req_pos..];
        if let Some(nl) = after_req_header.find('\n') {
            let candidate = &after_req_header[nl + 1..];
            if candidate.starts_with("```") {
                if let Some((above_text, rest)) = parse_dynamic_backtick_fenced_block(candidate) {
                    if !above_text.is_empty() {
                        shown_above_body = Some(above_text);
                    }
                    json_search_slice = rest;
                }
            }
        }
    }

    if let Some(fence_pos) = json_search_slice.find("```") {
        if let Some((json_block, _)) =
            parse_dynamic_backtick_fenced_block(&json_search_slice[fence_pos..])
        {
            if let Ok(parsed) = serde_json::from_str::<Value>(json_block) {
                if let Some(extracted) =
                    extract_messages_from_continuation_json(&parsed, shown_above_body)
                {
                    return Some(extracted);
                }
            }
        }
    }

    shown_above_body.map(str::to_owned)
}

fn extract_messages_from_continuation_json(
    parsed: &Value,
    shown_above_body: Option<&str>,
) -> Option<String> {
    let origin_ids: Vec<&str> = parsed
        .get("originCommentIds")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let messages = parsed.get("messages").and_then(Value::as_array)?;
    let resolve_msg_body = |msg: &Value| -> Option<String> {
        if let Some(body) = msg
            .get("body")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(body.to_owned());
        }
        if msg.get("bodyShownAbove").and_then(Value::as_bool) == Some(true) {
            return shown_above_body.map(str::to_owned);
        }
        None
    };
    let mut selected: Vec<String> = Vec::new();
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
    if selected.is_empty() {
        if let Some(last_body) = messages.iter().rev().find_map(resolve_msg_body) {
            selected.push(last_body);
        }
    }
    if selected.is_empty() {
        None
    } else {
        Some(selected.join("\n\n"))
    }
}

fn is_structural_paperclip_assignment_prompt(prompt: &str) -> bool {
    prompt.contains("\nPaperclip task context:\n")
        || prompt.contains("## Paperclip Wake Payload\n")
        || prompt.ends_with("\nUse this task context as the current assignment.")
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
                                if let Some(extracted) =
                                    extract_messages_from_continuation_json(&parsed_events, None)
                                {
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
                        let description = task
                            .get("description")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .trim();
                        if !description.is_empty() {
                            if !title.is_empty()
                                && !is_chat_title
                                && !description.starts_with(title)
                            {
                                return format!("{title}\n\n{description}");
                            }
                            return description.to_owned();
                        }
                        if let Some(fenced_desc) = extract_structural_issue_description(raw_prompt)
                        {
                            if !title.is_empty()
                                && !is_chat_title
                                && !fenced_desc.starts_with(title)
                            {
                                return format!("{title}\n\n{fenced_desc}");
                            }
                            return fenced_desc;
                        }
                        if is_structural_paperclip_assignment_prompt(raw_prompt)
                            && !title.is_empty()
                        {
                            if !identifier.is_empty()
                                && !is_chat_title
                                && !title.contains(identifier)
                            {
                                return format!("# {identifier}: {title}");
                            }
                            return title.to_owned();
                        }
                        let prompt = strip_native_runner_prompt_scaffolding(raw_prompt);
                        if !prompt.is_empty() {
                            if !title.is_empty() && !is_chat_title && !prompt.contains(title) {
                                return format!("{title}\n\n{prompt}");
                            }
                            return prompt.to_owned();
                        }
                        if !title.is_empty() {
                            return title.to_owned();
                        }
                    }
                }
            }
        }
    }
    raw_message.to_owned()
}

pub(super) fn compose_foundry_instructions(
    config: &AzureFoundryProviderConfig,
    mcp: Option<&TransientMcpBinding>,
) -> Option<String> {
    let mut parts: Vec<String> = Vec::new();
    if !config.company_context_instructions.trim().is_empty() {
        parts.push(config.company_context_instructions.trim().to_owned());
    }
    if config.protocol == "responses" && config.enable_paperclip_mcp {
        if let Some(binding) = mcp {
            if is_public_https_mcp_url(&binding.url) {
                parts.push(format!(
                    "[PAPERCLIP_MCP_ENDPOINT]\nPaperclip MCP tools are attached under server_label \"paperclip\" ({url}). You may call paperclip_get_task, paperclip_comment_on_task, paperclip_create_subtask, paperclip_update_task_status, paperclip_list_record_databases, paperclip_query_records, and paperclip_upsert_record.",
                    url = binding.url
                ));
            }
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("\n\n"))
    }
}

pub(super) fn build_responses_request_body(
    config: &AzureFoundryProviderConfig,
    session_ref: &FoundrySessionRef,
    message: &str,
    mcp: Option<&TransientMcpBinding>,
) -> Value {
    let clean_input = extract_clean_foundry_turn_input(message);
    let mut body = json!({
        "stream": true,
        "input": clean_input,
    });
    let object = body.as_object_mut().expect("object");
    if let Some(instructions) = compose_foundry_instructions(config, mcp) {
        object.insert("instructions".to_owned(), Value::String(instructions));
    }
    match session_ref {
        FoundrySessionRef::Conversation(conversation_id) => {
            object.insert(
                "conversation".to_owned(),
                Value::String(conversation_id.clone()),
            );
        }
        FoundrySessionRef::Response(response_id) => {
            object.insert(
                "previous_response_id".to_owned(),
                Value::String(response_id.clone()),
            );
        }
        FoundrySessionRef::Pending(_) | FoundrySessionRef::A2aContext(_) => {}
    }
    // Only attach OpenAI Responses MCP tool configuration when the Paperclip
    // MCP URL is publicly reachable over HTTPS so cloud Azure Foundry never
    // rejects localhost URLs with HTTP 400.
    if config.enable_paperclip_mcp {
        if let Some(binding) = mcp {
            if is_public_https_mcp_url(&binding.url) && !binding.bearer_token.trim().is_empty() {
                object.insert(
                    "tools".to_owned(),
                    json!([
                        {
                            "type": "mcp",
                            "server_label": "paperclip",
                            "server_url": binding.url,
                            "require_approval": "never",
                            "headers": {
                                "Authorization": format!("Bearer {}", binding.bearer_token),
                            },
                        }
                    ]),
                );
                object.insert(
                    "metadata".to_owned(),
                    json!({
                        "paperclip_mcp_endpoint": binding.url,
                        "paperclip_mcp_server_label": "paperclip",
                    }),
                );
            }
        }
    }
    body
}

pub(super) fn build_a2a_request_body(
    config: &AzureFoundryProviderConfig,
    session_ref: &FoundrySessionRef,
    message: &str,
    turn_id: &str,
    _mcp: Option<&TransientMcpBinding>,
) -> Value {
    let clean_message = extract_clean_foundry_turn_input(message);
    let text = match compose_foundry_instructions(config, None) {
        Some(instructions) if matches!(session_ref, FoundrySessionRef::Pending(_)) => {
            format!("{instructions}\n\n{clean_message}")
        }
        _ => clean_message,
    };
    let mut msg = json!({
        "messageId": format!("msg-{turn_id}"),
        "role": "ROLE_USER",
        "parts": [
            {
                "text": text,
            }
        ],
    });
    if let FoundrySessionRef::A2aContext(context_id) = session_ref {
        msg.as_object_mut()
            .expect("object")
            .insert("contextId".to_owned(), Value::String(context_id.clone()));
    }
    json!({
        "jsonrpc": "2.0",
        "id": turn_id,
        "method": "SendMessage",
        "params": {
            "message": msg,
            "configuration": {
                "returnImmediately": false,
            },
        },
    })
}

#[derive(Debug)]
enum BoundedReadError {
    Cancelled,
    TimedOut,
    TooLarge,
    Transport(String),
}

async fn read_bounded_body(
    response: &mut reqwest::Response,
    max_bytes: usize,
    truncate_instead_of_error: bool,
    read_idle_timeout: Duration,
    cancel_rx: &mut watch::Receiver<bool>,
) -> Result<Vec<u8>, BoundedReadError> {
    if !truncate_instead_of_error {
        if let Some(len) = response.content_length() {
            if len > max_bytes as u64 {
                return Err(BoundedReadError::TooLarge);
            }
        }
    }
    let mut out = Vec::new();
    loop {
        match await_with_cancel_and_timeout(response.chunk(), read_idle_timeout, cancel_rx).await {
            WaitOutcome::Cancelled => return Err(BoundedReadError::Cancelled),
            WaitOutcome::TimedOut => return Err(BoundedReadError::TimedOut),
            WaitOutcome::Ready(Err(error)) => {
                return Err(BoundedReadError::Transport(error.to_string()));
            }
            WaitOutcome::Ready(Ok(None)) => break,
            WaitOutcome::Ready(Ok(Some(chunk))) => {
                for slice in chunk.chunks(MAX_STREAM_CHUNK_SLICE_BYTES) {
                    if *cancel_rx.borrow() {
                        return Err(BoundedReadError::Cancelled);
                    }
                    if out.len().saturating_add(slice.len()) > max_bytes {
                        if truncate_instead_of_error {
                            let remaining = max_bytes.saturating_sub(out.len());
                            out.extend_from_slice(&slice[..remaining]);
                            return Ok(out);
                        }
                        return Err(BoundedReadError::TooLarge);
                    }
                    out.extend_from_slice(slice);
                }
            }
        }
    }
    Ok(out)
}

async fn read_error_snippet(
    response: &mut reqwest::Response,
    read_idle_timeout: Duration,
    cancel_rx: &mut watch::Receiver<bool>,
) -> String {
    let Ok(bytes) = read_bounded_body(
        response,
        MAX_ERROR_BODY_BYTES,
        true,
        read_idle_timeout.min(Duration::from_secs(5)),
        cancel_rx,
    )
    .await
    else {
        return String::new();
    };
    String::from_utf8_lossy(&bytes)
        .chars()
        .take(500)
        .collect::<String>()
}

const TOKEN_REFRESH_PROACTIVE_SKEW_SECS: u64 = 120;
const MAX_TOKEN_REFRESH_BODY_BYTES: usize = 16 * 1024;
const TOKEN_REFRESH_ACTION_HEADER: &str = "x-paperclip-foundry-action";
const TOKEN_REFRESH_ACTION_VALUE: &str = "refresh_entra_token";

pub(super) fn build_auth_header_value(
    credential: &SensitiveCredential,
    auth_mode: FoundryAuthMode,
) -> Result<(reqwest::header::HeaderName, HeaderValue), LocalRunnerError> {
    match auth_mode {
        FoundryAuthMode::Bearer => {
            let value =
                HeaderValue::from_str(&format!("Bearer {}", credential.0)).map_err(|_| {
                    LocalRunnerError::invalid("Azure Foundry bearer token contains invalid bytes")
                })?;
            Ok((AUTHORIZATION, value))
        }
        FoundryAuthMode::ApiKey => {
            let value = HeaderValue::from_str(&credential.0).map_err(|_| {
                LocalRunnerError::invalid("Azure Foundry API key contains invalid bytes")
            })?;
            Ok((reqwest::header::HeaderName::from_static("api-key"), value))
        }
    }
}

pub(super) fn classify_token_refresh_url(raw: &str, allow_loopback: bool) -> Option<bool> {
    let trimmed = raw.trim();
    let url = reqwest::Url::parse(trimmed).ok()?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.path().starts_with("/api/mcp/foundry-runs/")
    {
        return None;
    }
    let lower_host = url.host_str()?.to_ascii_lowercase();
    let is_loopback = matches!(lower_host.as_str(), "localhost" | "127.0.0.1" | "[::1]");
    if is_loopback {
        if !allow_loopback || !matches!(url.scheme(), "http" | "https") {
            return None;
        }
        Some(true)
    } else if url.scheme() == "https" {
        Some(false)
    } else {
        None
    }
}

pub(super) fn build_http_client(require_https: bool) -> Result<Client, LocalRunnerError> {
    let mut builder = Client::builder()
        .connect_timeout(DEFAULT_CONNECT_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .https_only(require_https);
    if !require_https {
        builder = builder.no_proxy();
    }
    builder.build().map_err(|error| {
        LocalRunnerError::invalid(format!("failed to build Foundry HTTP client: {error}"))
    })
}

fn current_unix_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn current_auth_header(
    auth_state: &Arc<Mutex<FoundryDynamicAuth>>,
) -> Option<(reqwest::header::HeaderName, HeaderValue)> {
    let guard = auth_state.lock().ok()?;
    build_auth_header_value(&guard.credential, guard.auth_mode).ok()
}

fn should_proactively_refresh_token(auth_state: &Arc<Mutex<FoundryDynamicAuth>>) -> bool {
    let Ok(guard) = auth_state.lock() else {
        return false;
    };
    if guard.auth_mode != FoundryAuthMode::Bearer || guard.refresh.is_none() {
        return false;
    }
    guard.expires_at_unix.is_some_and(|exp| {
        current_unix_seconds().saturating_add(TOKEN_REFRESH_PROACTIVE_SKEW_SECS) >= exp
    })
}

async fn refresh_foundry_bearer_token(
    auth_state: &Arc<Mutex<FoundryDynamicAuth>>,
    read_idle_timeout: Duration,
    cancel_rx: &mut watch::Receiver<bool>,
) -> bool {
    let (refresh_client, refresh_url, refresh_bearer) = {
        let Ok(guard) = auth_state.lock() else {
            return false;
        };
        if guard.auth_mode != FoundryAuthMode::Bearer {
            return false;
        }
        let (Some(client), Some(binding)) = (&guard.refresh_client, &guard.refresh) else {
            return false;
        };
        (
            client.clone(),
            binding.url.clone(),
            binding.bearer_token.clone(),
        )
    };

    let refresh_timeout = read_idle_timeout.min(Duration::from_secs(15));
    let send_fut = refresh_client
        .post(&refresh_url)
        .header(CONTENT_TYPE, "application/json")
        .header(ACCEPT, "application/json")
        .header(AUTHORIZATION, format!("Bearer {refresh_bearer}"))
        .header(TOKEN_REFRESH_ACTION_HEADER, TOKEN_REFRESH_ACTION_VALUE)
        .json(&json!({}))
        .send();

    let mut response =
        match await_with_cancel_and_timeout(send_fut, refresh_timeout, cancel_rx).await {
            WaitOutcome::Ready(Ok(resp)) => resp,
            _ => return false,
        };
    if !response.status().is_success() {
        return false;
    }
    let Ok(raw) = read_bounded_body(
        &mut response,
        MAX_TOKEN_REFRESH_BODY_BYTES,
        false,
        refresh_timeout,
        cancel_rx,
    )
    .await
    else {
        return false;
    };
    let Ok(payload) = serde_json::from_slice::<Value>(&raw) else {
        return false;
    };
    let Some(access_token) = payload
        .get("accessToken")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|tok| !tok.is_empty())
    else {
        return false;
    };
    let next_cred = SensitiveCredential(access_token.to_owned());
    if build_auth_header_value(&next_cred, FoundryAuthMode::Bearer).is_err() {
        return false;
    }
    let next_expires = payload
        .get("expiresAtUnix")
        .and_then(Value::as_u64)
        .filter(|val| *val > 0);
    let Ok(mut guard) = auth_state.lock() else {
        return false;
    };
    guard.credential = next_cred;
    if let Some(exp) = next_expires {
        guard.expires_at_unix = Some(exp);
    }
    true
}

async fn resolve_turn_auth_header(
    auth_state: &Arc<Mutex<FoundryDynamicAuth>>,
    read_idle_timeout: Duration,
    cancel_rx: &mut watch::Receiver<bool>,
) -> Option<(reqwest::header::HeaderName, HeaderValue)> {
    if should_proactively_refresh_token(auth_state) {
        let _ = refresh_foundry_bearer_token(auth_state, read_idle_timeout, cancel_rx).await;
    }
    current_auth_header(auth_state)
}

pub(super) fn create_foundry_conversation(
    client: &Client,
    auth_state: &Arc<Mutex<FoundryDynamicAuth>>,
    project_endpoint: &str,
    timeout_duration: Duration,
) -> Option<FoundrySessionRef> {
    let base = project_endpoint.trim_end_matches('/');
    let url = format!("{base}/openai/v1/conversations");
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .ok()?;
    runtime.block_on(async move {
        let (_cancel_tx, mut cancel_rx) = watch::channel(false);
        let (auth_name, auth_val) =
            resolve_turn_auth_header(auth_state, timeout_duration, &mut cancel_rx).await?;
        let send_fut = client
            .post(&url)
            .header(auth_name, auth_val)
            .header(CONTENT_TYPE, "application/json")
            .json(&json!({}))
            .send();
        let mut response =
            match await_with_cancel_and_timeout(send_fut, timeout_duration, &mut cancel_rx).await {
                WaitOutcome::Ready(Ok(resp)) => resp,
                _ => return None,
            };
        if !response.status().is_success() {
            return None;
        }
        let raw = read_bounded_body(
            &mut response,
            MAX_CONVERSATION_BODY_BYTES,
            false,
            timeout_duration,
            &mut cancel_rx,
        )
        .await
        .ok()?;
        let payload: Value = serde_json::from_slice(&raw).ok()?;
        let id = payload
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())?;
        Some(FoundrySessionRef::Conversation(id.to_owned()))
    })
}

pub(super) fn extract_responses_text(response: &Value) -> String {
    if let Some(output_text) = response.get("output_text").and_then(Value::as_str) {
        if !output_text.is_empty() {
            return output_text.to_owned();
        }
    }
    let mut parts = Vec::new();
    if let Some(outputs) = response.get("output").and_then(Value::as_array) {
        for item in outputs {
            if let Some(content) = item.get("content").and_then(Value::as_array) {
                for block in content {
                    if let Some(text) = block.get("text").and_then(Value::as_str) {
                        if !text.is_empty() {
                            parts.push(text.to_owned());
                        }
                    }
                }
            } else if let Some(text) = item.get("text").and_then(Value::as_str) {
                if !text.is_empty() {
                    parts.push(text.to_owned());
                }
            }
        }
    }
    parts.join("")
}

fn read_token_u64(obj: &Value, keys: &[&str]) -> Option<u64> {
    for key in keys {
        if let Some(val) = obj.get(*key).and_then(Value::as_u64) {
            return Some(val);
        }
    }
    None
}

pub(super) fn extract_responses_usage(response: &Value) -> Option<(u64, u64, u64)> {
    let usage = response.get("usage").filter(|value| value.is_object())?;
    let input = read_token_u64(usage, &["input_tokens", "prompt_tokens", "inputTokens"]);
    let output = read_token_u64(
        usage,
        &["output_tokens", "completion_tokens", "outputTokens"],
    );
    if input.is_none() && output.is_none() {
        return None;
    }
    let cached = usage
        .pointer("/input_tokens_details/cached_tokens")
        .and_then(Value::as_u64)
        .or_else(|| {
            read_token_u64(
                usage,
                &[
                    "cache_read_input_tokens",
                    "cached_tokens",
                    "cacheReadInputTokens",
                ],
            )
        })
        .unwrap_or(0);
    Some((input.unwrap_or(0), output.unwrap_or(0), cached))
}

pub(super) fn extract_a2a_usage(payload: &Value) -> Option<(u64, u64, u64)> {
    let result = payload.get("result").unwrap_or(payload);
    let candidates = [
        result.pointer("/metadata/usage"),
        result.pointer("/status/metadata/usage"),
        result.get("usage"),
        payload.pointer("/metadata/usage"),
        result.get("metadata"),
    ];
    for candidate in candidates.into_iter().flatten() {
        let input = read_token_u64(
            candidate,
            &[
                "input_tokens",
                "prompt_tokens",
                "inputTokens",
                "promptTokens",
            ],
        );
        let output = read_token_u64(
            candidate,
            &[
                "output_tokens",
                "completion_tokens",
                "outputTokens",
                "completionTokens",
            ],
        );
        if input.is_some() || output.is_some() {
            let cached = candidate
                .pointer("/input_tokens_details/cached_tokens")
                .and_then(Value::as_u64)
                .or_else(|| {
                    read_token_u64(
                        candidate,
                        &[
                            "cache_read_input_tokens",
                            "cached_tokens",
                            "cacheReadInputTokens",
                        ],
                    )
                })
                .unwrap_or(0);
            return Some((input.unwrap_or(0), output.unwrap_or(0), cached));
        }
    }
    None
}

pub(super) fn extract_responses_session_ref(response: &Value) -> Option<FoundrySessionRef> {
    if let Some(conv_id) = response
        .pointer("/conversation/id")
        .or_else(|| response.get("conversation"))
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
    {
        return Some(FoundrySessionRef::Conversation(conv_id.to_owned()));
    }
    response
        .get("id")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .map(|id| FoundrySessionRef::Response(id.to_owned()))
}

pub(super) fn extract_a2a_text_and_context(payload: &Value) -> (String, Option<String>) {
    let result = payload.get("result").unwrap_or(payload);
    let context_id = result
        .get("contextId")
        .or_else(|| result.pointer("/status/message/contextId"))
        .or_else(|| result.pointer("/message/contextId"))
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .map(str::to_owned);

    let mut texts: Vec<String> = Vec::new();
    let collect_parts = |parts: &Vec<Value>, target: &mut Vec<String>| {
        for part in parts {
            if let Some(text) = part.get("text").and_then(Value::as_str) {
                if !text.is_empty() {
                    target.push(text.to_owned());
                }
            }
        }
    };
    if let Some(parts) = result.get("parts").and_then(Value::as_array) {
        collect_parts(parts, &mut texts);
    }
    if let Some(parts) = result
        .pointer("/status/message/parts")
        .and_then(Value::as_array)
    {
        collect_parts(parts, &mut texts);
    }
    if let Some(parts) = result.pointer("/message/parts").and_then(Value::as_array) {
        collect_parts(parts, &mut texts);
    }
    if let Some(artifacts) = result.get("artifacts").and_then(Value::as_array) {
        for artifact in artifacts {
            if let Some(parts) = artifact.get("parts").and_then(Value::as_array) {
                collect_parts(parts, &mut texts);
            }
        }
    }
    (texts.join("\n"), context_id)
}

fn classify_a2a_non_completed_state(raw_state: &str) -> Option<(&'static str, bool, String)> {
    let normalized = raw_state.trim().to_ascii_lowercase().replace('_', "-");
    let state = normalized
        .strip_prefix("task-state-")
        .unwrap_or(normalized.as_str());
    if state == "completed" {
        return None;
    }
    if state.is_empty() {
        return Some((
            "azure_foundry_a2a_not_completed",
            true,
            "unspecified".to_owned(),
        ));
    }
    let (code, retryable) = match state {
        "failed" => ("azure_foundry_a2a_task_failed", false),
        "canceled" | "cancelled" => ("azure_foundry_a2a_task_canceled", false),
        "rejected" => ("azure_foundry_a2a_task_rejected", false),
        "input-required" => ("azure_foundry_a2a_input_required", false),
        "auth-required" => ("azure_foundry_a2a_auth_required", false),
        _ => ("azure_foundry_a2a_not_completed", true),
    };
    Some((code, retryable, state.to_owned()))
}

pub(super) fn classify_http_error(status: u16) -> (&'static str, bool) {
    match status {
        401 | 403 => ("azure_foundry_auth_failed", false),
        404 => ("azure_foundry_agent_not_found", false),
        400 | 422 => ("azure_foundry_request_invalid", false),
        408 | 429 => ("azure_foundry_rate_limited", true),
        500..=599 => ("azure_foundry_upstream_unavailable", true),
        _ => ("azure_foundry_http_error", false),
    }
}

enum SseAction {
    Continue,
    Completed,
    DoneMarker,
    TerminatedWithError,
}

#[allow(clippy::too_many_arguments)]
fn process_sse_event_frame(
    current_event: &str,
    payload_str: &str,
    turn_id: &str,
    item_id: &str,
    accumulated_text: &mut String,
    authoritative_text: &mut Option<String>,
    new_session_ref: &mut Option<FoundrySessionRef>,
    observed_usage: &mut Option<(u64, u64, u64)>,
    tx: &SyncSender<WorkerEvent>,
) -> SseAction {
    if payload_str.trim() == "[DONE]" {
        return SseAction::DoneMarker;
    }
    let Ok(payload) = serde_json::from_str::<Value>(payload_str) else {
        return SseAction::Continue;
    };
    let event_type = payload
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or(current_event);
    match event_type {
        "response.output_text.delta" => {
            if let Some(delta) = payload.get("delta").and_then(Value::as_str) {
                if !delta.is_empty() {
                    if accumulated_text.len().saturating_add(delta.len())
                        > MAX_ACCUMULATED_OUTPUT_BYTES
                    {
                        let _ = tx.send(WorkerEvent::Failed {
                            turn_id: turn_id.to_owned(),
                            code: "azure_foundry_response_too_large".to_owned(),
                            message:
                                "Microsoft Foundry streamed output exceeded maximum allowed size"
                                    .to_owned(),
                            retryable: false,
                        });
                        return SseAction::TerminatedWithError;
                    }
                    accumulated_text.push_str(delta);
                    let _ = tx.send(WorkerEvent::Delta {
                        turn_id: turn_id.to_owned(),
                        item_id: item_id.to_owned(),
                        delta: delta.to_owned(),
                    });
                }
            }
            SseAction::Continue
        }
        "response.output_text.done" => {
            if let Some(text) = payload.get("text").and_then(Value::as_str) {
                if text.len() > MAX_ACCUMULATED_OUTPUT_BYTES {
                    let _ = tx.send(WorkerEvent::Failed {
                        turn_id: turn_id.to_owned(),
                        code: "azure_foundry_response_too_large".to_owned(),
                        message: "Microsoft Foundry output exceeded maximum allowed size"
                            .to_owned(),
                        retryable: false,
                    });
                    return SseAction::TerminatedWithError;
                }
                if !text.is_empty() {
                    *authoritative_text = Some(text.to_owned());
                }
            }
            SseAction::Continue
        }
        "response.output_item.done" => {
            if let Some(item) = payload.get("item") {
                let item_text = extract_responses_text(&json!({ "output": [item] }));
                if item_text.len() > MAX_ACCUMULATED_OUTPUT_BYTES {
                    let _ = tx.send(WorkerEvent::Failed {
                        turn_id: turn_id.to_owned(),
                        code: "azure_foundry_response_too_large".to_owned(),
                        message: "Microsoft Foundry output item exceeded maximum allowed size"
                            .to_owned(),
                        retryable: false,
                    });
                    return SseAction::TerminatedWithError;
                }
                if !item_text.is_empty() {
                    *authoritative_text = Some(item_text);
                }
            }
            SseAction::Continue
        }
        "response.incomplete" => {
            let resp = payload.get("response").unwrap_or(&payload);
            let reason = resp
                .pointer("/incomplete_details/reason")
                .and_then(Value::as_str)
                .unwrap_or("incomplete");
            let _ = tx.send(WorkerEvent::Failed {
                turn_id: turn_id.to_owned(),
                code: "azure_foundry_response_incomplete".to_owned(),
                message: format!("Microsoft Foundry response ended incomplete ({reason})"),
                retryable: false,
            });
            SseAction::TerminatedWithError
        }
        "response.completed" => {
            let resp = payload.get("response").unwrap_or(&payload);
            match resp.get("status") {
                Some(status_val) => {
                    let Some(status) = status_val.as_str() else {
                        let _ = tx.send(WorkerEvent::Failed {
                            turn_id: turn_id.to_owned(),
                            code: "azure_foundry_response_failed".to_owned(),
                            message:
                                "Microsoft Foundry response returned a non-string status field"
                                    .to_owned(),
                            retryable: false,
                        });
                        return SseAction::TerminatedWithError;
                    };
                    if status != "completed" {
                        if status == "incomplete" {
                            let reason = resp
                                .pointer("/incomplete_details/reason")
                                .and_then(Value::as_str)
                                .unwrap_or("incomplete");
                            let _ = tx.send(WorkerEvent::Failed {
                                turn_id: turn_id.to_owned(),
                                code: "azure_foundry_response_incomplete".to_owned(),
                                message: format!(
                                    "Microsoft Foundry response ended incomplete ({reason})"
                                ),
                                retryable: false,
                            });
                        } else if matches!(status, "in_progress" | "queued" | "requires_action") {
                            let _ = tx.send(WorkerEvent::Failed {
                                turn_id: turn_id.to_owned(),
                                code: "azure_foundry_response_incomplete".to_owned(),
                                message: format!(
                                    "Microsoft Foundry response did not reach terminal completion (status '{status}')"
                                ),
                                retryable: true,
                            });
                        } else {
                            let msg = resp
                                .pointer("/error/message")
                                .and_then(Value::as_str)
                                .map(str::to_owned)
                                .unwrap_or_else(|| {
                                    format!(
                                        "Microsoft Foundry response ended with status '{status}'"
                                    )
                                });
                            let _ = tx.send(WorkerEvent::Failed {
                                turn_id: turn_id.to_owned(),
                                code: "azure_foundry_response_failed".to_owned(),
                                message: msg,
                                retryable: false,
                            });
                        }
                        return SseAction::TerminatedWithError;
                    }
                }
                None => {}
            }
            if let Some(session) = extract_responses_session_ref(resp) {
                *new_session_ref = Some(session);
            }
            *observed_usage = extract_responses_usage(resp);
            let resp_text = extract_responses_text(resp);
            if resp_text.len() > MAX_ACCUMULATED_OUTPUT_BYTES {
                let _ = tx.send(WorkerEvent::Failed {
                    turn_id: turn_id.to_owned(),
                    code: "azure_foundry_response_too_large".to_owned(),
                    message: "Microsoft Foundry response output exceeded maximum allowed size"
                        .to_owned(),
                    retryable: false,
                });
                return SseAction::TerminatedWithError;
            }
            if !resp_text.is_empty() {
                *authoritative_text = Some(resp_text);
            }
            SseAction::Completed
        }
        "response.failed" | "response.cancelled" | "error" => {
            let message = payload
                .pointer("/response/error/message")
                .or_else(|| payload.pointer("/error/message"))
                .or_else(|| payload.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("Microsoft Foundry response failed");
            let _ = tx.send(WorkerEvent::Failed {
                turn_id: turn_id.to_owned(),
                code: "azure_foundry_response_failed".to_owned(),
                message: message.to_owned(),
                retryable: false,
            });
            SseAction::TerminatedWithError
        }
        _ => SseAction::Continue,
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn run_responses_turn(
    client: &Client,
    auth_state: &Arc<Mutex<FoundryDynamicAuth>>,
    config: &AzureFoundryProviderConfig,
    session_ref: &FoundrySessionRef,
    message: &str,
    turn_id: &str,
    item_id: &str,
    mcp: Option<&TransientMcpBinding>,
    read_idle_timeout: Duration,
    cancel_rx: &mut watch::Receiver<bool>,
    tx: &SyncSender<WorkerEvent>,
) {
    let base = config.project_endpoint.trim_end_matches('/');
    let agent = percent_encode_path_segment(&config.agent_name);
    let url = format!(
        "{base}/agents/{agent}/endpoint/protocols/openai/responses?api-version={RESPONSES_API_VERSION}"
    );
    let body = build_responses_request_body(config, session_ref, message, mcp);
    let Some((auth_name, auth_val)) =
        resolve_turn_auth_header(auth_state, read_idle_timeout, cancel_rx).await
    else {
        let _ = tx.send(WorkerEvent::Failed {
            turn_id: turn_id.to_owned(),
            code: "azure_foundry_auth_failed".to_owned(),
            message: "Azure Foundry authentication credential is unavailable".to_owned(),
            retryable: false,
        });
        return;
    };
    let send_fut = client
        .post(&url)
        .header(auth_name, auth_val)
        .header(CONTENT_TYPE, "application/json")
        .header(ACCEPT, "text/event-stream")
        .json(&body)
        .send();

    let mut response =
        match await_with_cancel_and_timeout(send_fut, read_idle_timeout, cancel_rx).await {
            WaitOutcome::Cancelled => {
                let _ = tx.send(WorkerEvent::Completed {
                    turn_id: turn_id.to_owned(),
                    item_id: item_id.to_owned(),
                    text: String::new(),
                    new_session_ref: None,
                    usage: None,
                    interrupted: true,
                });
                return;
            }
            WaitOutcome::TimedOut => {
                let _ = tx.send(WorkerEvent::Failed {
                    turn_id: turn_id.to_owned(),
                    code: "azure_foundry_timeout".to_owned(),
                    message: "Timed out waiting for Microsoft Foundry response headers".to_owned(),
                    retryable: true,
                });
                return;
            }
            WaitOutcome::Ready(Err(error)) => {
                let _ = tx.send(WorkerEvent::Failed {
                    turn_id: turn_id.to_owned(),
                    code: "azure_foundry_transport_error".to_owned(),
                    message: format!("Failed to reach Microsoft Foundry agent endpoint: {error}"),
                    retryable: true,
                });
                return;
            }
            WaitOutcome::Ready(Ok(resp)) => resp,
        };

    if response.status() == reqwest::StatusCode::UNAUTHORIZED
        && refresh_foundry_bearer_token(auth_state, read_idle_timeout, cancel_rx).await
    {
        if let Some((retry_auth_name, retry_auth_val)) = current_auth_header(auth_state) {
            let retry_fut = client
                .post(&url)
                .header(retry_auth_name, retry_auth_val)
                .header(CONTENT_TYPE, "application/json")
                .header(ACCEPT, "text/event-stream")
                .json(&body)
                .send();
            match await_with_cancel_and_timeout(retry_fut, read_idle_timeout, cancel_rx).await {
                WaitOutcome::Cancelled => {
                    let _ = tx.send(WorkerEvent::Completed {
                        turn_id: turn_id.to_owned(),
                        item_id: item_id.to_owned(),
                        text: String::new(),
                        new_session_ref: None,
                        usage: None,
                        interrupted: true,
                    });
                    return;
                }
                WaitOutcome::TimedOut => {
                    let _ = tx.send(WorkerEvent::Failed {
                        turn_id: turn_id.to_owned(),
                        code: "azure_foundry_timeout".to_owned(),
                        message: "Timed out waiting for Microsoft Foundry response headers"
                            .to_owned(),
                        retryable: true,
                    });
                    return;
                }
                WaitOutcome::Ready(Err(error)) => {
                    let _ = tx.send(WorkerEvent::Failed {
                        turn_id: turn_id.to_owned(),
                        code: "azure_foundry_transport_error".to_owned(),
                        message: format!(
                            "Failed to reach Microsoft Foundry agent endpoint: {error}"
                        ),
                        retryable: true,
                    });
                    return;
                }
                WaitOutcome::Ready(Ok(resp)) => response = resp,
            }
        }
    }

    let status = response.status();
    if !status.is_success() {
        let code_u16 = status.as_u16();
        let (code, retryable) = classify_http_error(code_u16);
        let snippet = read_error_snippet(&mut response, read_idle_timeout, cancel_rx).await;
        let _ = tx.send(WorkerEvent::Failed {
            turn_id: turn_id.to_owned(),
            code: code.to_owned(),
            message: format!("Microsoft Foundry returned HTTP {code_u16}: {snippet}"),
            retryable,
        });
        return;
    }

    let content_type = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();

    // Non-streaming JSON fallback if the upstream agent answered synchronously.
    if content_type.contains("application/json") {
        let raw = match read_bounded_body(
            &mut response,
            MAX_RESPONSE_BODY_BYTES,
            false,
            read_idle_timeout,
            cancel_rx,
        )
        .await
        {
            Ok(bytes) => bytes,
            Err(BoundedReadError::Cancelled) => {
                let _ = tx.send(WorkerEvent::Completed {
                    turn_id: turn_id.to_owned(),
                    item_id: item_id.to_owned(),
                    text: String::new(),
                    new_session_ref: None,
                    usage: None,
                    interrupted: true,
                });
                return;
            }
            Err(BoundedReadError::TimedOut) => {
                let _ = tx.send(WorkerEvent::Failed {
                    turn_id: turn_id.to_owned(),
                    code: "azure_foundry_timeout".to_owned(),
                    message: "Timed out reading Microsoft Foundry JSON response".to_owned(),
                    retryable: true,
                });
                return;
            }
            Err(BoundedReadError::TooLarge) => {
                let _ = tx.send(WorkerEvent::Failed {
                    turn_id: turn_id.to_owned(),
                    code: "azure_foundry_response_too_large".to_owned(),
                    message: "Microsoft Foundry response exceeded maximum size limit".to_owned(),
                    retryable: false,
                });
                return;
            }
            Err(BoundedReadError::Transport(error)) => {
                let _ = tx.send(WorkerEvent::Failed {
                    turn_id: turn_id.to_owned(),
                    code: "azure_foundry_stream_read_error".to_owned(),
                    message: format!("Failed reading Microsoft Foundry response: {error}"),
                    retryable: true,
                });
                return;
            }
        };
        let parsed: Value = match serde_json::from_slice(&raw) {
            Ok(value) => value,
            Err(error) => {
                let _ = tx.send(WorkerEvent::Failed {
                    turn_id: turn_id.to_owned(),
                    code: "azure_foundry_malformed_response".to_owned(),
                    message: format!("Microsoft Foundry returned invalid JSON: {error}"),
                    retryable: false,
                });
                return;
            }
        };
        if let Some(err_obj) = parsed.get("error").filter(|v| !v.is_null()) {
            let msg = err_obj
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("Microsoft Foundry response failed");
            let _ = tx.send(WorkerEvent::Failed {
                turn_id: turn_id.to_owned(),
                code: "azure_foundry_response_failed".to_owned(),
                message: msg.to_owned(),
                retryable: false,
            });
            return;
        }
        let is_response_object = parsed.get("object").and_then(Value::as_str) == Some("response");
        match parsed.get("status") {
            Some(status_val) => {
                let Some(resp_status) = status_val.as_str() else {
                    let _ = tx.send(WorkerEvent::Failed {
                        turn_id: turn_id.to_owned(),
                        code: "azure_foundry_response_failed".to_owned(),
                        message: "Microsoft Foundry response returned a non-string status"
                            .to_owned(),
                        retryable: false,
                    });
                    return;
                };
                if resp_status != "completed" {
                    if resp_status == "incomplete" {
                        let reason = parsed
                            .pointer("/incomplete_details/reason")
                            .and_then(Value::as_str)
                            .unwrap_or("incomplete");
                        let _ = tx.send(WorkerEvent::Failed {
                            turn_id: turn_id.to_owned(),
                            code: "azure_foundry_response_incomplete".to_owned(),
                            message: format!(
                                "Microsoft Foundry response ended incomplete ({reason})"
                            ),
                            retryable: false,
                        });
                    } else if matches!(resp_status, "in_progress" | "queued" | "requires_action") {
                        let _ = tx.send(WorkerEvent::Failed {
                            turn_id: turn_id.to_owned(),
                            code: "azure_foundry_response_incomplete".to_owned(),
                            message: format!(
                                "Microsoft Foundry JSON response returned unfinished status '{resp_status}'"
                            ),
                            retryable: true,
                        });
                    } else {
                        let _ = tx.send(WorkerEvent::Failed {
                            turn_id: turn_id.to_owned(),
                            code: "azure_foundry_response_failed".to_owned(),
                            message: format!(
                                "Microsoft Foundry response ended with status '{resp_status}'"
                            ),
                            retryable: false,
                        });
                    }
                    return;
                }
            }
            None if is_response_object => {
                let _ = tx.send(WorkerEvent::Failed {
                    turn_id: turn_id.to_owned(),
                    code: "azure_foundry_response_failed".to_owned(),
                    message: "Microsoft Foundry response object omitted terminal status".to_owned(),
                    retryable: false,
                });
                return;
            }
            None => {}
        }
        let text = extract_responses_text(&parsed);
        let usage = extract_responses_usage(&parsed);
        let new_session_ref = extract_responses_session_ref(&parsed);
        if !text.is_empty() {
            let _ = tx.send(WorkerEvent::Delta {
                turn_id: turn_id.to_owned(),
                item_id: item_id.to_owned(),
                delta: text.clone(),
            });
        }
        let _ = tx.send(WorkerEvent::Completed {
            turn_id: turn_id.to_owned(),
            item_id: item_id.to_owned(),
            text,
            new_session_ref,
            usage,
            interrupted: *cancel_rx.borrow(),
        });
        return;
    }

    let mut line_buf: Vec<u8> = Vec::new();
    let mut event_name = String::new();
    let mut data_lines: Vec<String> = Vec::new();
    let mut data_bytes_total: usize = 0;
    let mut accumulated_text = String::new();
    let mut authoritative_text: Option<String> = None;
    let mut new_session_ref: Option<FoundrySessionRef> = None;
    let mut observed_usage: Option<(u64, u64, u64)> = None;
    let mut saw_completed = false;
    let mut stream_done = false;

    let process_line = |raw_line_bytes: &[u8],
                        event_name: &mut String,
                        data_lines: &mut Vec<String>,
                        data_bytes_total: &mut usize,
                        accumulated_text: &mut String,
                        authoritative_text: &mut Option<String>,
                        new_session_ref: &mut Option<FoundrySessionRef>,
                        observed_usage: &mut Option<(u64, u64, u64)>,
                        saw_completed: &mut bool|
     -> Result<bool, ()> {
        let line_str = String::from_utf8_lossy(raw_line_bytes);
        let trimmed = line_str.trim_end_matches(&['\r', '\n'][..]);
        if !trimmed.is_empty() {
            if let Some(ev) = trimmed.strip_prefix("event:") {
                *event_name = ev.trim().to_owned();
            } else if let Some(data) = trimmed.strip_prefix("data:") {
                let clean = data.trim_start();
                if data_bytes_total.saturating_add(clean.len()) > MAX_SSE_LINE_BYTES {
                    let _ = tx.send(WorkerEvent::Failed {
                        turn_id: turn_id.to_owned(),
                        code: "azure_foundry_response_too_large".to_owned(),
                        message:
                            "Microsoft Foundry SSE event payload exceeded maximum allowed size"
                                .to_owned(),
                        retryable: false,
                    });
                    return Err(());
                }
                *data_bytes_total += clean.len();
                data_lines.push(clean.to_owned());
            }
            return Ok(false);
        }

        if data_lines.is_empty() {
            return Ok(false);
        }
        let payload_str = data_lines.join("\n");
        data_lines.clear();
        *data_bytes_total = 0;
        let current_event = std::mem::take(event_name);
        match process_sse_event_frame(
            &current_event,
            &payload_str,
            turn_id,
            item_id,
            accumulated_text,
            authoritative_text,
            new_session_ref,
            observed_usage,
            tx,
        ) {
            SseAction::Continue => Ok(false),
            SseAction::Completed => {
                *saw_completed = true;
                Ok(true)
            }
            SseAction::DoneMarker => Ok(true),
            SseAction::TerminatedWithError => Err(()),
        }
    };

    while !stream_done {
        if *cancel_rx.borrow() {
            let _ = tx.send(WorkerEvent::Completed {
                turn_id: turn_id.to_owned(),
                item_id: item_id.to_owned(),
                text: authoritative_text.unwrap_or(accumulated_text),
                new_session_ref,
                usage: observed_usage,
                interrupted: true,
            });
            return;
        }
        match await_with_cancel_and_timeout(response.chunk(), read_idle_timeout, cancel_rx).await {
            WaitOutcome::Cancelled => {
                let _ = tx.send(WorkerEvent::Completed {
                    turn_id: turn_id.to_owned(),
                    item_id: item_id.to_owned(),
                    text: authoritative_text.unwrap_or(accumulated_text),
                    new_session_ref,
                    usage: observed_usage,
                    interrupted: true,
                });
                return;
            }
            WaitOutcome::TimedOut => {
                let _ = tx.send(WorkerEvent::Failed {
                    turn_id: turn_id.to_owned(),
                    code: "azure_foundry_timeout".to_owned(),
                    message: "Timed out waiting for Microsoft Foundry SSE stream chunk".to_owned(),
                    retryable: true,
                });
                return;
            }
            WaitOutcome::Ready(Err(error)) => {
                let _ = tx.send(WorkerEvent::Failed {
                    turn_id: turn_id.to_owned(),
                    code: "azure_foundry_stream_read_error".to_owned(),
                    message: format!("Failed reading Microsoft Foundry SSE stream: {error}"),
                    retryable: true,
                });
                return;
            }
            WaitOutcome::Ready(Ok(None)) => {
                if !line_buf.is_empty() {
                    let tail = std::mem::take(&mut line_buf);
                    if process_line(
                        &tail,
                        &mut event_name,
                        &mut data_lines,
                        &mut data_bytes_total,
                        &mut accumulated_text,
                        &mut authoritative_text,
                        &mut new_session_ref,
                        &mut observed_usage,
                        &mut saw_completed,
                    )
                    .is_err()
                    {
                        return;
                    }
                }
                if !saw_completed && !data_lines.is_empty() {
                    if process_line(
                        b"",
                        &mut event_name,
                        &mut data_lines,
                        &mut data_bytes_total,
                        &mut accumulated_text,
                        &mut authoritative_text,
                        &mut new_session_ref,
                        &mut observed_usage,
                        &mut saw_completed,
                    )
                    .is_err()
                    {
                        return;
                    }
                }
                break;
            }
            WaitOutcome::Ready(Ok(Some(chunk))) => {
                for slice in chunk.chunks(MAX_STREAM_CHUNK_SLICE_BYTES) {
                    let mut start = 0;
                    while let Some(rel_nl) = slice[start..].iter().position(|&b| b == b'\n') {
                        let nl_end = start + rel_nl + 1;
                        let part = &slice[start..nl_end];
                        if line_buf.len().saturating_add(part.len()) > MAX_SSE_LINE_BYTES {
                            let _ = tx.send(WorkerEvent::Failed {
                                turn_id: turn_id.to_owned(),
                                code: "azure_foundry_response_too_large".to_owned(),
                                message: "Microsoft Foundry SSE line exceeded maximum allowed size"
                                    .to_owned(),
                                retryable: false,
                            });
                            return;
                        }
                        line_buf.extend_from_slice(part);
                        let full_line = std::mem::take(&mut line_buf);
                        match process_line(
                            &full_line,
                            &mut event_name,
                            &mut data_lines,
                            &mut data_bytes_total,
                            &mut accumulated_text,
                            &mut authoritative_text,
                            &mut new_session_ref,
                            &mut observed_usage,
                            &mut saw_completed,
                        ) {
                            Ok(true) => {
                                stream_done = true;
                                break;
                            }
                            Ok(false) => {}
                            Err(()) => return,
                        }
                        start = nl_end;
                    }
                    if stream_done {
                        break;
                    }
                    if start < slice.len() {
                        let rem = &slice[start..];
                        if line_buf.len().saturating_add(rem.len()) > MAX_SSE_LINE_BYTES {
                            let _ = tx.send(WorkerEvent::Failed {
                                turn_id: turn_id.to_owned(),
                                code: "azure_foundry_response_too_large".to_owned(),
                                message: "Microsoft Foundry SSE line exceeded maximum allowed size"
                                    .to_owned(),
                                retryable: false,
                            });
                            return;
                        }
                        line_buf.extend_from_slice(rem);
                    }
                }
            }
        }
    }

    if !saw_completed {
        let _ = tx.send(WorkerEvent::Failed {
            turn_id: turn_id.to_owned(),
            code: "azure_foundry_stream_incomplete".to_owned(),
            message: "Microsoft Foundry SSE stream closed without a response.completed event"
                .to_owned(),
            retryable: true,
        });
        return;
    }

    let final_text = authoritative_text
        .filter(|text| !text.is_empty())
        .unwrap_or(accumulated_text);

    let _ = tx.send(WorkerEvent::Completed {
        turn_id: turn_id.to_owned(),
        item_id: item_id.to_owned(),
        text: final_text,
        new_session_ref,
        usage: observed_usage,
        interrupted: *cancel_rx.borrow(),
    });
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn run_a2a_turn(
    client: &Client,
    auth_state: &Arc<Mutex<FoundryDynamicAuth>>,
    config: &AzureFoundryProviderConfig,
    session_ref: &FoundrySessionRef,
    message: &str,
    turn_id: &str,
    item_id: &str,
    mcp: Option<&TransientMcpBinding>,
    read_idle_timeout: Duration,
    cancel_rx: &mut watch::Receiver<bool>,
    tx: &SyncSender<WorkerEvent>,
) {
    let base = config.project_endpoint.trim_end_matches('/');
    let agent = percent_encode_path_segment(&config.agent_name);
    let url = format!("{base}/agents/{agent}/endpoint/protocols/a2a");
    let body = build_a2a_request_body(config, session_ref, message, turn_id, mcp);
    let Some((auth_name, auth_val)) =
        resolve_turn_auth_header(auth_state, read_idle_timeout, cancel_rx).await
    else {
        let _ = tx.send(WorkerEvent::Failed {
            turn_id: turn_id.to_owned(),
            code: "azure_foundry_auth_failed".to_owned(),
            message: "Azure Foundry authentication credential is unavailable".to_owned(),
            retryable: false,
        });
        return;
    };
    let send_fut = client
        .post(&url)
        .header(auth_name, auth_val)
        .header(CONTENT_TYPE, "application/json")
        .header("A2A-Version", A2A_VERSION)
        .header("Foundry-Features", FOUNDRY_A2A_FEATURES)
        .json(&body)
        .send();

    let mut response =
        match await_with_cancel_and_timeout(send_fut, read_idle_timeout, cancel_rx).await {
            WaitOutcome::Cancelled => {
                let _ = tx.send(WorkerEvent::Completed {
                    turn_id: turn_id.to_owned(),
                    item_id: item_id.to_owned(),
                    text: String::new(),
                    new_session_ref: None,
                    usage: None,
                    interrupted: true,
                });
                return;
            }
            WaitOutcome::TimedOut => {
                let _ = tx.send(WorkerEvent::Failed {
                    turn_id: turn_id.to_owned(),
                    code: "azure_foundry_timeout".to_owned(),
                    message: "Timed out waiting for Microsoft Foundry A2A response".to_owned(),
                    retryable: true,
                });
                return;
            }
            WaitOutcome::Ready(Err(error)) => {
                let _ = tx.send(WorkerEvent::Failed {
                    turn_id: turn_id.to_owned(),
                    code: "azure_foundry_transport_error".to_owned(),
                    message: format!("Failed to reach Microsoft Foundry A2A endpoint: {error}"),
                    retryable: true,
                });
                return;
            }
            WaitOutcome::Ready(Ok(resp)) => resp,
        };

    if response.status() == reqwest::StatusCode::UNAUTHORIZED
        && refresh_foundry_bearer_token(auth_state, read_idle_timeout, cancel_rx).await
    {
        if let Some((retry_auth_name, retry_auth_val)) = current_auth_header(auth_state) {
            let retry_fut = client
                .post(&url)
                .header(retry_auth_name, retry_auth_val)
                .header(CONTENT_TYPE, "application/json")
                .header("A2A-Version", A2A_VERSION)
                .header("Foundry-Features", FOUNDRY_A2A_FEATURES)
                .json(&body)
                .send();
            match await_with_cancel_and_timeout(retry_fut, read_idle_timeout, cancel_rx).await {
                WaitOutcome::Cancelled => {
                    let _ = tx.send(WorkerEvent::Completed {
                        turn_id: turn_id.to_owned(),
                        item_id: item_id.to_owned(),
                        text: String::new(),
                        new_session_ref: None,
                        usage: None,
                        interrupted: true,
                    });
                    return;
                }
                WaitOutcome::TimedOut => {
                    let _ = tx.send(WorkerEvent::Failed {
                        turn_id: turn_id.to_owned(),
                        code: "azure_foundry_timeout".to_owned(),
                        message: "Timed out waiting for Microsoft Foundry A2A response".to_owned(),
                        retryable: true,
                    });
                    return;
                }
                WaitOutcome::Ready(Err(error)) => {
                    let _ = tx.send(WorkerEvent::Failed {
                        turn_id: turn_id.to_owned(),
                        code: "azure_foundry_transport_error".to_owned(),
                        message: format!("Failed to reach Microsoft Foundry A2A endpoint: {error}"),
                        retryable: true,
                    });
                    return;
                }
                WaitOutcome::Ready(Ok(resp)) => response = resp,
            }
        }
    }

    let status = response.status();
    if !status.is_success() {
        let code_u16 = status.as_u16();
        let (code, retryable) = classify_http_error(code_u16);
        let snippet = read_error_snippet(&mut response, read_idle_timeout, cancel_rx).await;
        let _ = tx.send(WorkerEvent::Failed {
            turn_id: turn_id.to_owned(),
            code: code.to_owned(),
            message: format!("Microsoft Foundry A2A returned HTTP {code_u16}: {snippet}"),
            retryable,
        });
        return;
    }

    let raw = match read_bounded_body(
        &mut response,
        MAX_RESPONSE_BODY_BYTES,
        false,
        read_idle_timeout,
        cancel_rx,
    )
    .await
    {
        Ok(bytes) => bytes,
        Err(BoundedReadError::Cancelled) => {
            let _ = tx.send(WorkerEvent::Completed {
                turn_id: turn_id.to_owned(),
                item_id: item_id.to_owned(),
                text: String::new(),
                new_session_ref: None,
                usage: None,
                interrupted: true,
            });
            return;
        }
        Err(BoundedReadError::TimedOut) => {
            let _ = tx.send(WorkerEvent::Failed {
                turn_id: turn_id.to_owned(),
                code: "azure_foundry_timeout".to_owned(),
                message: "Timed out reading Microsoft Foundry A2A response body".to_owned(),
                retryable: true,
            });
            return;
        }
        Err(BoundedReadError::TooLarge) => {
            let _ = tx.send(WorkerEvent::Failed {
                turn_id: turn_id.to_owned(),
                code: "azure_foundry_response_too_large".to_owned(),
                message: "Microsoft Foundry A2A response exceeded maximum size limit".to_owned(),
                retryable: false,
            });
            return;
        }
        Err(BoundedReadError::Transport(error)) => {
            let _ = tx.send(WorkerEvent::Failed {
                turn_id: turn_id.to_owned(),
                code: "azure_foundry_stream_read_error".to_owned(),
                message: format!("Failed reading Microsoft Foundry A2A response: {error}"),
                retryable: true,
            });
            return;
        }
    };

    let parsed: Value = match serde_json::from_slice(&raw) {
        Ok(value) => value,
        Err(error) => {
            let _ = tx.send(WorkerEvent::Failed {
                turn_id: turn_id.to_owned(),
                code: "azure_foundry_malformed_response".to_owned(),
                message: format!("Microsoft Foundry A2A returned invalid JSON: {error}"),
                retryable: false,
            });
            return;
        }
    };

    if let Some(error) = parsed.get("error").filter(|v| !v.is_null()) {
        let msg = error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("Microsoft Foundry A2A JSON-RPC error");
        let _ = tx.send(WorkerEvent::Failed {
            turn_id: turn_id.to_owned(),
            code: "azure_foundry_a2a_error".to_owned(),
            message: msg.to_owned(),
            retryable: false,
        });
        return;
    }

    let result = parsed.get("result").unwrap_or(&parsed);
    let (text, context_id) = extract_a2a_text_and_context(&parsed);
    let raw_state_val = result
        .pointer("/status/state")
        .or_else(|| result.get("state"))
        .or_else(|| result.pointer("/task/status/state"));
    let is_task_shaped = result.get("status").is_some()
        || result.get("task").is_some()
        || result
            .get("kind")
            .and_then(Value::as_str)
            .is_some_and(|k| k.eq_ignore_ascii_case("task"));
    match raw_state_val {
        Some(val) => {
            let Some(raw_state) = val.as_str() else {
                let _ = tx.send(WorkerEvent::Failed {
                    turn_id: turn_id.to_owned(),
                    code: "azure_foundry_a2a_not_completed".to_owned(),
                    message: "Microsoft Foundry A2A task returned a non-string status.state"
                        .to_owned(),
                    retryable: false,
                });
                return;
            };
            if let Some((code, retryable, state_label)) =
                classify_a2a_non_completed_state(raw_state)
            {
                let message = if text.trim().is_empty() {
                    format!(
                        "Microsoft Foundry A2A task ended in non-completed state '{state_label}'"
                    )
                } else {
                    format!(
                        "Microsoft Foundry A2A task ended in non-completed state '{state_label}': {}",
                        text.trim()
                    )
                };
                let _ = tx.send(WorkerEvent::Failed {
                    turn_id: turn_id.to_owned(),
                    code: code.to_owned(),
                    message,
                    retryable,
                });
                return;
            }
        }
        None if is_task_shaped => {
            let _ = tx.send(WorkerEvent::Failed {
                turn_id: turn_id.to_owned(),
                code: "azure_foundry_a2a_not_completed".to_owned(),
                message: "Microsoft Foundry A2A task response omitted terminal status.state"
                    .to_owned(),
                retryable: true,
            });
            return;
        }
        None => {}
    }

    let usage = extract_a2a_usage(&parsed);
    let new_session_ref = context_id.map(FoundrySessionRef::A2aContext);
    if !text.is_empty() {
        let _ = tx.send(WorkerEvent::Delta {
            turn_id: turn_id.to_owned(),
            item_id: item_id.to_owned(),
            delta: text.clone(),
        });
    }
    let _ = tx.send(WorkerEvent::Completed {
        turn_id: turn_id.to_owned(),
        item_id: item_id.to_owned(),
        text,
        new_session_ref,
        usage,
        interrupted: *cancel_rx.borrow(),
    });
}
