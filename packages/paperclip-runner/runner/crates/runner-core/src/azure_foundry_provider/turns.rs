use super::*;

pub(super) fn extract_clean_foundry_turn_input(raw_message: &str) -> String {
    let trimmed = raw_message.trim();
    if trimmed.starts_with('{') {
        if let Ok(envelope) = serde_json::from_str::<Value>(trimmed) {
            if let Some(schema) = envelope.get("schema").and_then(Value::as_str) {
                if schema.starts_with("paperclip.native-model-envelope.") {
                    if let Some(task) = envelope.get("task").and_then(Value::as_object) {
                        let prompt = task
                            .get("prompt")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .trim();
                        if let Some(marker_pos) = prompt.rfind("Latest wake comment:") {
                            let after_marker =
                                prompt[marker_pos + "Latest wake comment:".len()..].trim();
                            if let Some(fence_start) = after_marker.find("```") {
                                let after_open = &after_marker[fence_start + 3..];
                                let body_start =
                                    after_open.find('\n').map(|idx| idx + 1).unwrap_or(0);
                                let rest = &after_open[body_start..];
                                if let Some(fence_end) = rest.find("```") {
                                    let clean_comment = rest[..fence_end].trim();
                                    if !clean_comment.is_empty() {
                                        return clean_comment.to_owned();
                                    }
                                }
                            }
                        }
                        let title = task
                            .get("title")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .trim();
                        let description = task
                            .get("description")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .trim();
                        if !description.is_empty() {
                            if !title.is_empty() && !description.starts_with(title) {
                                return format!("{title}\n\n{description}");
                            }
                            return description.to_owned();
                        }
                        if !title.is_empty()
                            && !title.to_ascii_lowercase().starts_with("chat with ")
                        {
                            return title.to_owned();
                        }
                        if !prompt.is_empty() {
                            return prompt.to_owned();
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
    if config.enable_paperclip_mcp {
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
    mcp: Option<&TransientMcpBinding>,
) -> Value {
    let clean_message = extract_clean_foundry_turn_input(message);
    let text = match compose_foundry_instructions(config, mcp) {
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

pub(super) fn create_foundry_conversation(
    client: &Client,
    project_endpoint: &str,
) -> Option<FoundrySessionRef> {
    let base = project_endpoint.trim_end_matches('/');
    let url = format!("{base}/openai/v1/conversations");
    let response = client
        .post(&url)
        .header(CONTENT_TYPE, "application/json")
        .json(&json!({}))
        .send()
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let payload: Value = response.json().ok()?;
    let id = payload
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())?;
    Some(FoundrySessionRef::Conversation(id.to_owned()))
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

pub(super) fn extract_responses_usage(response: &Value) -> (u64, u64, u64) {
    let Some(usage) = response.get("usage") else {
        return (0, 0, 0);
    };
    let input = usage
        .get("input_tokens")
        .or_else(|| usage.get("prompt_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let output = usage
        .get("output_tokens")
        .or_else(|| usage.get("completion_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cached = usage
        .pointer("/input_tokens_details/cached_tokens")
        .or_else(|| usage.get("cache_read_input_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    (input, output, cached)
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

pub(super) fn run_responses_turn(
    client: &Client,
    config: &AzureFoundryProviderConfig,
    session_ref: &FoundrySessionRef,
    message: &str,
    turn_id: &str,
    item_id: &str,
    mcp: Option<&TransientMcpBinding>,
    cancel: &AtomicBool,
    tx: &SyncSender<WorkerEvent>,
) {
    let base = config.project_endpoint.trim_end_matches('/');
    let agent = percent_encode_path_segment(&config.agent_name);
    let url = format!(
        "{base}/agents/{agent}/endpoint/protocols/openai/responses?api-version={RESPONSES_API_VERSION}"
    );
    let body = build_responses_request_body(config, session_ref, message, mcp);
    let response = match client
        .post(&url)
        .header(CONTENT_TYPE, "application/json")
        .header(ACCEPT, "text/event-stream")
        .json(&body)
        .send()
    {
        Ok(resp) => resp,
        Err(error) => {
            let _ = tx.send(WorkerEvent::Failed {
                turn_id: turn_id.to_owned(),
                code: "azure_foundry_transport_error".to_owned(),
                message: format!("Failed to reach Microsoft Foundry agent endpoint: {error}"),
                retryable: true,
            });
            return;
        }
    };

    let status = response.status();
    if !status.is_success() {
        let code_u16 = status.as_u16();
        let (code, retryable) = classify_http_error(code_u16);
        let snippet = response
            .text()
            .unwrap_or_default()
            .chars()
            .take(500)
            .collect::<String>();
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
        let raw = match response.bytes() {
            Ok(bytes) if bytes.len() <= MAX_RESPONSE_BODY_BYTES => bytes,
            Ok(_) => {
                let _ = tx.send(WorkerEvent::Failed {
                    turn_id: turn_id.to_owned(),
                    code: "azure_foundry_response_too_large".to_owned(),
                    message: "Microsoft Foundry response exceeded maximum size limit".to_owned(),
                    retryable: false,
                });
                return;
            }
            Err(error) => {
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
        let text = extract_responses_text(&parsed);
        let (input_tokens, output_tokens, cache_read_tokens) = extract_responses_usage(&parsed);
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
            input_tokens,
            output_tokens,
            cache_read_tokens,
            interrupted: cancel.load(Ordering::Acquire),
        });
        return;
    }

    let mut reader = BufReader::new(response);
    let mut line = String::new();
    let mut event_name = String::new();
    let mut data_lines: Vec<String> = Vec::new();
    let mut accumulated_text = String::new();
    let mut authoritative_text: Option<String> = None;
    let mut new_session_ref: Option<FoundrySessionRef> = None;
    let mut input_tokens = 0_u64;
    let mut output_tokens = 0_u64;
    let mut cache_read_tokens = 0_u64;
    let mut saw_completed = false;

    loop {
        if cancel.load(Ordering::Acquire) {
            let _ = tx.send(WorkerEvent::Completed {
                turn_id: turn_id.to_owned(),
                item_id: item_id.to_owned(),
                text: authoritative_text.unwrap_or(accumulated_text),
                new_session_ref,
                input_tokens,
                output_tokens,
                cache_read_tokens,
                interrupted: true,
            });
            return;
        }
        line.clear();
        let bytes_read = match reader.read_line(&mut line) {
            Ok(n) => n,
            Err(error) => {
                let _ = tx.send(WorkerEvent::Failed {
                    turn_id: turn_id.to_owned(),
                    code: "azure_foundry_stream_read_error".to_owned(),
                    message: format!("Failed reading Microsoft Foundry SSE stream: {error}"),
                    retryable: true,
                });
                return;
            }
        };
        if bytes_read > MAX_SSE_LINE_BYTES {
            let _ = tx.send(WorkerEvent::Failed {
                turn_id: turn_id.to_owned(),
                code: "azure_foundry_response_too_large".to_owned(),
                message: "Microsoft Foundry SSE line exceeded maximum allowed size".to_owned(),
                retryable: false,
            });
            return;
        }
        let is_eof = bytes_read == 0;
        let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
        if !is_eof && !trimmed.is_empty() {
            if let Some(ev) = trimmed.strip_prefix("event:") {
                event_name = ev.trim().to_owned();
            } else if let Some(data) = trimmed.strip_prefix("data:") {
                data_lines.push(data.trim_start().to_owned());
            }
            continue;
        }

        if !data_lines.is_empty() {
            let payload_str = data_lines.join("\n");
            data_lines.clear();
            let current_event = std::mem::take(&mut event_name);
            if payload_str.trim() == "[DONE]" {
                break;
            }
            if let Ok(payload) = serde_json::from_str::<Value>(&payload_str) {
                let event_type = payload
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or(current_event.as_str());
                match event_type {
                    "response.output_text.delta" => {
                        if let Some(delta) = payload.get("delta").and_then(Value::as_str) {
                            if !delta.is_empty() {
                                accumulated_text.push_str(delta);
                                let _ = tx.send(WorkerEvent::Delta {
                                    turn_id: turn_id.to_owned(),
                                    item_id: item_id.to_owned(),
                                    delta: delta.to_owned(),
                                });
                            }
                        }
                    }
                    "response.output_text.done" => {
                        if let Some(text) = payload.get("text").and_then(Value::as_str) {
                            if !text.is_empty() {
                                authoritative_text = Some(text.to_owned());
                            }
                        }
                    }
                    "response.output_item.done" => {
                        if let Some(item) = payload.get("item") {
                            let item_text = extract_responses_text(&json!({ "output": [item] }));
                            if !item_text.is_empty() {
                                authoritative_text = Some(item_text);
                            }
                        }
                    }
                    "response.completed" | "response.incomplete" => {
                        let resp = payload.get("response").unwrap_or(&payload);
                        if let Some(session) = extract_responses_session_ref(resp) {
                            new_session_ref = Some(session);
                        }
                        let (in_tok, out_tok, cache_tok) = extract_responses_usage(resp);
                        input_tokens = in_tok;
                        output_tokens = out_tok;
                        cache_read_tokens = cache_tok;
                        let resp_text = extract_responses_text(resp);
                        if !resp_text.is_empty() {
                            authoritative_text = Some(resp_text);
                        }
                        saw_completed = true;
                        break;
                    }
                    "response.failed" | "error" => {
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
                        return;
                    }
                    _ => {}
                }
            }
        }
        if is_eof {
            break;
        }
    }

    let final_text = authoritative_text
        .filter(|text| !text.is_empty())
        .unwrap_or(accumulated_text);
    if !saw_completed && final_text.is_empty() {
        let _ = tx.send(WorkerEvent::Failed {
            turn_id: turn_id.to_owned(),
            code: "azure_foundry_empty_stream".to_owned(),
            message: "Microsoft Foundry SSE stream closed without a completed response".to_owned(),
            retryable: true,
        });
        return;
    }

    let _ = tx.send(WorkerEvent::Completed {
        turn_id: turn_id.to_owned(),
        item_id: item_id.to_owned(),
        text: final_text,
        new_session_ref,
        input_tokens,
        output_tokens,
        cache_read_tokens,
        interrupted: cancel.load(Ordering::Acquire),
    });
}

pub(super) fn run_a2a_turn(
    client: &Client,
    config: &AzureFoundryProviderConfig,
    session_ref: &FoundrySessionRef,
    message: &str,
    turn_id: &str,
    item_id: &str,
    mcp: Option<&TransientMcpBinding>,
    cancel: &AtomicBool,
    tx: &SyncSender<WorkerEvent>,
) {
    let base = config.project_endpoint.trim_end_matches('/');
    let agent = percent_encode_path_segment(&config.agent_name);
    let url = format!("{base}/agents/{agent}/endpoint/protocols/a2a");
    let body = build_a2a_request_body(config, session_ref, message, turn_id, mcp);
    let response = match client
        .post(&url)
        .header(CONTENT_TYPE, "application/json")
        .header("A2A-Version", A2A_VERSION)
        .header("Foundry-Features", FOUNDRY_A2A_FEATURES)
        .json(&body)
        .send()
    {
        Ok(resp) => resp,
        Err(error) => {
            let _ = tx.send(WorkerEvent::Failed {
                turn_id: turn_id.to_owned(),
                code: "azure_foundry_transport_error".to_owned(),
                message: format!("Failed to reach Microsoft Foundry A2A endpoint: {error}"),
                retryable: true,
            });
            return;
        }
    };

    let status = response.status();
    if !status.is_success() {
        let code_u16 = status.as_u16();
        let (code, retryable) = classify_http_error(code_u16);
        let snippet = response
            .text()
            .unwrap_or_default()
            .chars()
            .take(500)
            .collect::<String>();
        let _ = tx.send(WorkerEvent::Failed {
            turn_id: turn_id.to_owned(),
            code: code.to_owned(),
            message: format!("Microsoft Foundry A2A returned HTTP {code_u16}: {snippet}"),
            retryable,
        });
        return;
    }

    let raw = match response.bytes() {
        Ok(bytes) if bytes.len() <= MAX_RESPONSE_BODY_BYTES => bytes,
        Ok(_) => {
            let _ = tx.send(WorkerEvent::Failed {
                turn_id: turn_id.to_owned(),
                code: "azure_foundry_response_too_large".to_owned(),
                message: "Microsoft Foundry A2A response exceeded maximum size limit".to_owned(),
                retryable: false,
            });
            return;
        }
        Err(error) => {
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

    if let Some(error) = parsed.get("error") {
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

    let (text, context_id) = extract_a2a_text_and_context(&parsed);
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
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        interrupted: cancel.load(Ordering::Acquire),
    });
}
