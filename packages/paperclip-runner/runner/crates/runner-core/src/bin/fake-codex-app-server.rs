use std::fs::{self, OpenOptions};
use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const TEST_GATE_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct FakeState {
    thread_id: String,
    active_turn_id: Option<String>,
    #[serde(default)]
    next_turn: u64,
    #[serde(default)]
    goal: Option<Value>,
}

/// Every turn this thread accepted, oldest first, one per line, like the turn
/// history a real Codex thread keeps across process loss. It sits beside the
/// state file so existing state files and their shape stay unchanged.
fn turn_history_path(state_path: &Path) -> PathBuf {
    let mut name = state_path.as_os_str().to_owned();
    name.push(".turns");
    PathBuf::from(name)
}

fn load_turn_history(state_path: &Path) -> Vec<String> {
    fs::read_to_string(turn_history_path(state_path))
        .map(|text| {
            text.lines()
                .filter(|line| !line.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn record_turn(state_path: &Path, turn_id: &str) -> io::Result<()> {
    if load_turn_history(state_path)
        .iter()
        .any(|known| known == turn_id)
    {
        return Ok(());
    }
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(turn_history_path(state_path))?;
    writeln!(file, "{turn_id}")?;
    file.sync_all()
}

fn argument(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|value| value == name)
        .and_then(|index| args.get(index + 1))
        .cloned()
}

fn send(value: Value) -> io::Result<()> {
    let mut stdout = io::stdout().lock();
    serde_json::to_writer(&mut stdout, &value)?;
    stdout.write_all(b"\n")?;
    stdout.flush()
}

fn send_split_event_burst(state: &FakeState, count: usize) -> io::Result<()> {
    let turn_id = state.active_turn_id.as_deref().unwrap_or("provider-turn-1");
    for index in 0..count {
        send(json!({
            "method": "item/agentMessage/delta",
            "params": {
                "threadId": state.thread_id,
                "turnId": turn_id,
                "itemId": "split-burst-message",
                "delta": format!("first-{index} "),
            }
        }))?;
    }
    send(json!({
        "id": "split-burst-tool",
        "method": "item/tool/call",
        "params": {
            "threadId": state.thread_id,
            "turnId": turn_id,
            "callId": "split-burst-semantic-call",
            "tool": "get_task_context",
            "arguments": {}
        }
    }))
}

fn finish_split_event_burst_with_send(
    state: &FakeState,
    count: usize,
    mut send: impl FnMut(Value) -> io::Result<()>,
) -> io::Result<()> {
    let turn_id = state.active_turn_id.as_deref().unwrap_or("provider-turn-1");
    for index in 0..count {
        send(json!({
            "method": "item/agentMessage/delta",
            "params": {
                "threadId": state.thread_id,
                "turnId": turn_id,
                "itemId": "split-burst-message",
                "delta": format!("second-{index} "),
            }
        }))?;
    }
    Ok(())
}

fn finish_split_event_turn_with_send(
    state_path: &Path,
    state: &mut FakeState,
    count: usize,
    lifecycle: Option<&str>,
    mut send: impl FnMut(Value) -> io::Result<()>,
) -> io::Result<()> {
    if lifecycle == Some("settled-before-output") {
        // This explicit fixture mode models completed work whose output is
        // still blocked in the pipe. Keep the original turn identity for all
        // suffix and terminal frames, but persist completion before any send.
        let suffix_state = state.clone();
        let mut suffix_sent = false;
        return finish_turn_with_send(state_path, state, "completed", |message| {
            if !suffix_sent {
                finish_split_event_burst_with_send(&suffix_state, count, &mut send)?;
                suffix_sent = true;
            }
            send(message)
        });
    }
    finish_split_event_burst_with_send(state, count, &mut send)?;
    if lifecycle == Some("active-after-output") {
        // Adversarial counterpart: no completion claim or durable settlement.
        // A later physical stop must not authorize this reported active turn.
        return Ok(());
    }
    finish_turn_with_send(state_path, state, "completed", send)
}

fn load_state(path: &Path) -> io::Result<FakeState> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(FakeState {
            thread_id: "codex-thread-1".to_owned(),
            active_turn_id: None,
            next_turn: 0,
            goal: None,
        }),
        Err(error) => Err(error),
    }
}

fn save_state(path: &Path, state: &FakeState) -> io::Result<()> {
    save_state_with_write(path, state, |path, bytes| {
        let mut file = OpenOptions::new().create_new(true).write(true).open(path)?;
        file.write_all(bytes)?;
        file.sync_all()
    })
}

fn save_state_with_write(
    path: &Path,
    state: &FakeState,
    write: impl FnOnce(&Path, &[u8]) -> io::Result<()>,
) -> io::Result<()> {
    // A stopped fake provider must leave either the previous complete counter
    // or the next complete counter, never a truncated file that looks fresh.
    // Unique sibling files also keep delayed interrupt writers independent.
    let temporary = path.with_file_name(format!(".fake-codex-state-{}.tmp", uuid::Uuid::new_v4()));
    let bytes = serde_json::to_vec_pretty(state)?;
    let saved = write(&temporary, &bytes).and_then(|()| fs::rename(&temporary, path));
    if saved.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    saved
}

fn log_call(path: Option<&Path>, method: &str) -> io::Result<()> {
    let Some(path) = path else { return Ok(()) };
    let mut file = OpenOptions::new().create(true).append(true).open(path)?;
    writeln!(file, "{method}")
}

fn has_task_context_tool(message: &Value) -> bool {
    message
        .pointer("/params/dynamicTools")
        .and_then(Value::as_array)
        .is_some_and(|tools| {
            tools.iter().any(|tool| {
                tool.get("name").and_then(Value::as_str) == Some("get_task_context")
                    && tool
                        .get("description")
                        .and_then(Value::as_str)
                        .is_some_and(|description| !description.trim().is_empty())
                    && tool.pointer("/inputSchema/type").and_then(Value::as_str) == Some("object")
            })
        })
}

fn matches_task_context_result(result: &Value, expected_canonical: Option<&Value>) -> bool {
    let Some(expected) = expected_canonical else {
        return result == &json!({"ok": true, "task": {"id": "task-1"}});
    };
    if result.get("ok") != Some(&json!(true))
        || result.get("operationId").and_then(Value::as_str) != Some("get_task_context")
        || result.get("callId").and_then(Value::as_str)
            != Some(
                expected
                    .get("callId")
                    .and_then(Value::as_str)
                    .unwrap_or("semantic-call-1"),
            )
    {
        return false;
    }
    [
        ("/value/company/id", "/companyId"),
        ("/value/actor/id", "/actorId"),
        ("/value/activeTask/id", "/taskId"),
        ("/value/run/id", "/runId"),
    ]
    .into_iter()
    .all(|(actual_pointer, expected_pointer)| {
        let actual = result.pointer(actual_pointer).and_then(Value::as_str);
        let expected = expected.pointer(expected_pointer).and_then(Value::as_str);
        actual.is_some_and(|value| !value.is_empty())
            && (actual == expected || (expected_pointer == "/runId" && expected.is_none()))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn thread_start(tool: Value) -> Value {
        json!({
            "method": "thread/start",
            "params": {"dynamicTools": [tool]},
        })
    }

    #[test]
    fn task_context_tool_accepts_any_non_empty_description() {
        let message = thread_start(json!({
            "name": "get_task_context",
            "description": "Read the active task, actor, wake context, ancestors, and budget summary.",
            "inputSchema": {"type": "object"},
        }));

        assert!(has_task_context_tool(&message));
    }

    #[test]
    fn task_context_tool_rejects_blank_descriptions_and_wrong_schemas() {
        for tool in [
            json!({
                "name": "get_task_context",
                "description": "   ",
                "inputSchema": {"type": "object"},
            }),
            json!({
                "name": "get_task_context",
                "description": "Read task context.",
                "inputSchema": {"type": "string"},
            }),
            json!({
                "name": "get_task_history",
                "description": "Read task context.",
                "inputSchema": {"type": "object"},
            }),
        ] {
            assert!(!has_task_context_tool(&thread_start(tool)));
        }
    }

    #[test]
    fn task_context_result_preserves_exact_legacy_fixture_by_default() {
        assert!(matches_task_context_result(
            &json!({"ok": true, "task": {"id": "task-1"}}),
            None,
        ));
        assert!(!matches_task_context_result(
            &json!({
                "ok": true,
                "operationId": "get_task_context",
                "callId": "semantic-call-1",
                "value": {
                    "company": {"id": "company-1"},
                    "actor": {"id": "actor-1"},
                    "activeTask": {"id": "task-1"},
                    "run": {"id": "run-1"},
                },
            }),
            None,
        ));
    }

    #[test]
    fn task_context_result_accepts_only_the_expected_canonical_binding() {
        let expected = json!({
            "companyId": "company-1",
            "actorId": "actor-1",
            "taskId": "task-1",
            "runId": "run-1",
        });
        let canonical = json!({
            "ok": true,
            "operationId": "get_task_context",
            "callId": "semantic-call-1",
            "value": {
                "company": {"id": "company-1"},
                "actor": {"id": "actor-1"},
                "activeTask": {"id": "task-1"},
                "run": {"id": "run-1"},
            },
        });

        assert!(matches_task_context_result(&canonical, Some(&expected)));
        assert!(!matches_task_context_result(
            &json!({
                "ok": true,
                "operationId": "get_task_context",
                "callId": "semantic-call-1",
                "value": {
                    "company": {"id": "company-1"},
                    "actor": {"id": "actor-1"},
                    "activeTask": {"id": "wrong-task"},
                    "run": {"id": "run-1"},
                },
            }),
            Some(&expected),
        ));
    }
}

fn finish_turn(state_path: &Path, state: &mut FakeState, status: &str) -> io::Result<()> {
    finish_turn_with_send(state_path, state, status, send)
}

fn finish_turn_with_send(
    state_path: &Path,
    state: &mut FakeState,
    status: &str,
    mut send: impl FnMut(Value) -> io::Result<()>,
) -> io::Result<()> {
    let turn_id = state
        .active_turn_id
        .clone()
        .unwrap_or_else(|| "provider-turn-1".to_owned());
    // Terminal visibility permits the supervisor to stop this process at once.
    // Persist the fixture's settled state before publishing that permission.
    state.active_turn_id = None;
    save_state(state_path, state)?;
    if std::env::args().any(|arg| arg == "--oversized-file-change") {
        send(json!({
            "method": "item/completed",
            "params": {"threadId": state.thread_id, "turnId": turn_id, "item": {
                "id": "large-file-change-1",
                "type": "fileChange",
                "status": "completed",
                "changes": [{
                    "path": "large-schema.sql",
                    "kind": {"type": "update", "move_path": null},
                    "diff": "x".repeat(5 * 1024 * 1024)
                }]
            }}
        }))?;
    }
    send(json!({
        "method": "item/completed",
        "params": {"threadId": state.thread_id, "turnId": turn_id, "item": {
            "id": "message-1",
            "type": "agentMessage",
            "status": "completed",
            "text": "Codex completed the fake turn."
        }}
    }))?;
    let cumulative_accounting = std::env::args().any(|arg| arg == "--cumulative-accounting-usage");
    let warm_tail_accounting = std::env::args().any(|arg| arg == "--warm-tail-accounting");
    let total_input = if warm_tail_accounting {
        if state.next_turn == 1 {
            100
        } else {
            150
        }
    } else if cumulative_accounting {
        100 + state.next_turn * 100
    } else {
        12
    };
    let total_output = if warm_tail_accounting {
        if state.next_turn == 1 {
            10
        } else {
            15
        }
    } else if cumulative_accounting {
        20 + state.next_turn * 10
    } else {
        3
    };
    if cumulative_accounting {
        send(
            json!({"method":"thread/tokenUsage/updated","params":{"threadId":state.thread_id,"turnId":turn_id,
            "tokenUsage":{"total":{"inputTokens":total_input-40,"outputTokens":total_output-4},"last":{"inputTokens":10,"outputTokens":1}}}}),
        )?;
    }
    send(json!({
        "method": "thread/tokenUsage/updated",
        "params": {
            "threadId": state.thread_id,
            "tokenUsage": {
                "total": {"inputTokens": total_input, "outputTokens": total_output},
                "last": {"inputTokens": if cumulative_accounting {40} else {12}, "outputTokens": if cumulative_accounting {4} else {3}, "requests": 1}
            }
        }
    }))?;
    if state.next_turn > 1 && std::env::args().any(|arg| arg == "--hold-second-accounting-terminal")
    {
        return Ok(());
    }
    send(json!({
        "method": "turn/completed",
        "params": {"turn": {"id": turn_id, "status": status}}
    }))?;
    if std::env::args().any(|arg| arg == "--accounting-tail-after-terminal") {
        send(
            json!({"method":"thread/tokenUsage/updated","params":{"threadId":state.thread_id,"turnId":turn_id,
            "tokenUsage":{"total":{"inputTokens":120,"outputTokens":12},"last":{"inputTokens":20,"outputTokens":2}}}}),
        )?;
    }
    Ok(())
}

fn emit_ambiguous_turn_evidence(
    state_path: &Path,
    state: &mut FakeState,
    emit_turn_started: bool,
    conflicting_identity: bool,
) -> io::Result<()> {
    let turn_id = state
        .active_turn_id
        .clone()
        .unwrap_or_else(|| "provider-turn-2".to_owned());
    if emit_turn_started {
        send(json!({
            "method": "turn/started",
            "params": {"turn": {"id": turn_id}}
        }))?;
    }
    if conflicting_identity {
        send(json!({
            "method": "turn/completed",
            "params": {"turn": {"id": "provider-turn-conflict", "status": "completed"}}
        }))
    } else {
        finish_turn(state_path, state, "completed")
    }
}

fn emit_ambiguous_turn_item(state: &FakeState) -> io::Result<()> {
    send(json!({
        "method": "item/completed",
        "params": {"threadId": state.thread_id, "item": {
            "id": "replacement-message-before-terminal",
            "type": "agentMessage",
            "status": "completed",
            "text": "Replacement output before terminal authority."
        }}
    }))
}

fn send_question(state: &FakeState) -> io::Result<()> {
    let turn_id = state.active_turn_id.as_deref().unwrap_or("provider-turn-1");
    send(json!({
        "id": "runtime-request-1",
        "method": "item/tool/requestUserInput",
        "params": {
            "threadId": state.thread_id,
            "turnId": turn_id,
            "itemId": "question-item-1",
            "isBlocking": true,
            "title": "Deployment input",
            "questions": [{
                "id": "environment",
                "header": "Environment",
                "question": "Where should we deploy?",
                "options": [
                    {"label": "Staging", "description": "Deploy safely."},
                    {"label": "Production", "description": "Deploy directly."}
                ]
            }]
        }
    }))
}

fn send_runtime_question(state: &FakeState) -> io::Result<()> {
    let turn_id = state.active_turn_id.as_deref().unwrap_or("provider-turn-1");
    send(json!({
        "id": "runtime-request-1",
        "method": "item/tool/requestUserInput",
        "params": {
            "threadId": state.thread_id,
            "turnId": turn_id,
            "itemId": "question-item-1",
            "isBlocking": true,
            "title": "Deployment input",
            "questions": [
                {
                    "id": "environment",
                    "header": "Environment",
                    "question": "Where should we deploy?",
                    "isOther": true,
                    "options": [
                        {"label": "Staging", "description": "Deploy safely."},
                        {"label": "Production", "description": "Deploy directly."}
                    ]
                },
                {
                    "id": "regions",
                    "header": "Region",
                    "question": "Which region should receive the deployment?",
                    "options": [
                        {"label": "us-east-1"},
                        {"label": "us-west-2"}
                    ]
                },
                {
                    "id": "notes",
                    "header": "Notes",
                    "question": "Add deployment notes."
                }
            ]
        }
    }))
}

fn send_opencode_proxy_runtime_question(state: &FakeState) -> io::Result<()> {
    let turn_id = state.active_turn_id.as_deref().unwrap_or("provider-turn-1");
    send(json!({
        "id": "opencode-runtime-request-1",
        "method": "paperclip/runtimeRequest",
        "params": {
            "request": {
                "schema": "paperclip.runtime_request.v2",
                "requestKind": "runtime",
                "requestId": "opencode-question-1",
                "type": "input",
                "status": "pending",
                "prompt": "OpenCode requests user input.",
                "input": {
                    "schema": "paperclip.question_set.v1",
                    "questions": [{
                        "id": "environment",
                        "prompt": "Where should we deploy?",
                        "required": true,
                        "answerMode": "single_select",
                        "options": [
                            {"id": "staging", "label": "Staging"},
                            {"id": "production", "label": "Production"}
                        ]
                    }]
                },
                "origin": {
                    "adapter": "opencode-server",
                    "provider": "opencode",
                    "method": "question.asked"
                },
                "turnId": turn_id,
                "itemId": "opencode-question-1"
            }
        }
    }))
}

fn send_runtime_elicitation(state: &FakeState) -> io::Result<()> {
    let turn_id = state.active_turn_id.as_deref().unwrap_or("provider-turn-1");
    send(json!({
        "id": "runtime-elicitation-1",
        "method": "mcpServer/elicitation/request",
        "params": {
            "threadId": state.thread_id,
            "turnId": turn_id,
            "itemId": "elicitation-item-1",
            "message": "Choose typed deployment settings.",
            "requestedSchema": {
                "type": "object",
                "required": ["approved", "environment", "regions", "replicas"],
                "properties": {
                    "environment": {"type": "string", "enum": ["staging", "production"]},
                    "regions": {"type": "array", "items": {"type": "string"}},
                    "replicas": {"type": "integer", "minimum": 1, "maximum": 10},
                    "approved": {"type": "boolean"}
                }
            }
        }
    }))
}

fn send_structured_activity(state: &FakeState) -> io::Result<()> {
    let turn_id = state.active_turn_id.as_deref().unwrap_or("provider-turn-1");
    send(json!({
        "method": "turn/plan/updated",
        "params": {
            "threadId": state.thread_id,
            "turnId": turn_id,
            "revision": 1,
            "explanation": "Exercise the structured provider boundary.",
            "plan": [
                {"step": "Inspect", "status": "completed"},
                {"step": "Implement", "status": "inProgress"}
            ]
        }
    }))?;
    send(json!({
        "method": "item/started",
        "params": {
            "threadId": state.thread_id,
            "turnId": turn_id,
            "item": {"id": "reasoning-1", "type": "reasoning", "status": "inProgress"}
        }
    }))?;
    send(json!({
        "method": "item/completed",
        "params": {
            "threadId": state.thread_id,
            "turnId": turn_id,
            "item": {"id": "reasoning-1", "type": "reasoning", "status": "completed"}
        }
    }))?;
    send(json!({
        "method": "item/completed",
        "params": {
            "threadId": state.thread_id,
            "turnId": turn_id,
            "item": {
                "id": "command-1",
                "type": "commandExecution",
                "status": "completed",
                "command": "verify",
                "aggregatedOutput": "verification passed",
                "exitCode": 0
            }
        }
    }))
}

fn send_runtime_request_flood(
    state: &FakeState,
    interrupt_count: u64,
    count: u64,
    question: &str,
) -> io::Result<()> {
    let turn_id = state.active_turn_id.as_deref().unwrap_or("provider-turn-1");
    for index in 0..count {
        send(json!({
            "id": format!("runtime-flood-{interrupt_count}-{index}"),
            "method": "item/tool/requestUserInput",
            "params": {
                "threadId": state.thread_id,
                "turnId": turn_id,
                "itemId": format!("question-item-{interrupt_count}-{index}"),
                "isBlocking": true,
                "title": "Bounded cleanup input",
                "questions": [{
                    "id": "environment",
                    "header": "Environment",
                    "question": question,
                    "options": [{"label": "Staging", "description": "Deploy safely."}],
                }],
            },
        }))?;
    }
    Ok(())
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    let state_path = if args
        .iter()
        .any(|value| value == "--state-file-in-codex-home")
    {
        PathBuf::from(std::env::var("CODEX_HOME")?).join("fake-codex-state.json")
    } else {
        PathBuf::from(argument(&args, "--state-file").ok_or("--state-file is required")?)
    };
    let reject_missing_resume_state = args
        .iter()
        .any(|value| value == "--require-existing-resume-state")
        && !state_path.exists();
    let call_log = argument(&args, "--call-log").map(PathBuf::from);
    let request_log = argument(&args, "--request-log").map(PathBuf::from);
    if args.iter().any(|value| value == "--record-process-start") {
        log_call(call_log.as_deref(), "process-start")?;
    }
    let emit_question = args.iter().any(|value| value == "--emit-question");
    let emit_runtime_question = args.iter().any(|value| value == "--runtime-question");
    let emit_opencode_proxy_runtime_question = args
        .iter()
        .any(|value| value == "--opencode-proxy-runtime-question");
    let emit_runtime_elicitation = args.iter().any(|value| value == "--runtime-elicitation");
    let emit_structured_activity = args.iter().any(|value| value == "--structured-activity");
    let emit_split_event_burst = args.iter().any(|value| value == "--split-event-burst");
    let split_event_prefix_count = argument(&args, "--split-event-prefix-count")
        .map(|value| value.parse::<usize>())
        .transpose()?
        .unwrap_or(96);
    if !(1..=4096).contains(&split_event_prefix_count) {
        return Err("split event prefix count must be between 1 and 4096".into());
    }
    let split_event_suffix_count = argument(&args, "--split-event-suffix-count")
        .map(|value| value.parse::<usize>())
        .transpose()?
        .unwrap_or(48);
    if !(1..=4096).contains(&split_event_suffix_count) {
        return Err("split event suffix count must be between 1 and 4096".into());
    }
    let split_event_suffix_lifecycle = argument(&args, "--split-event-suffix-lifecycle");
    if split_event_suffix_lifecycle
        .as_deref()
        .is_some_and(|value| {
            !emit_split_event_burst
                || !matches!(value, "settled-before-output" | "active-after-output")
        })
    {
        return Err(
            "split event suffix lifecycle requires an explicit supported split-burst mode".into(),
        );
    }
    let require_skill_instructions = args
        .iter()
        .any(|value| value == "--include-skill-instructions");
    let require_codex_home_auth = args
        .iter()
        .any(|value| value == "--require-codex-home-auth");
    if args
        .iter()
        .any(|value| value == "--require-otel-environment")
    {
        for (name, expected) in [
            (
                "OTEL_EXPORTER_OTLP_LOGS_HEADERS",
                "authorization=Bearer%20logs-fixture",
            ),
            (
                "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
                "authorization=Bearer%20traces-fixture",
            ),
        ] {
            assert_eq!(std::env::var(name).as_deref(), Ok(expected));
        }
        assert!(std::env::var_os("OTEL_EXPORTER_OTLP_HEADERS").is_none());
        assert!(std::env::var_os("OTEL_EXPORTER_OTLP_ENDPOINT").is_none());
    }
    let durable_turn_ids = args.iter().any(|value| value == "--durable-turn-ids");
    let hold_first_durable_turn = args
        .iter()
        .any(|value| value == "--hold-first-durable-turn");
    let durable_tool_ids = args.iter().any(|value| value == "--durable-tool-ids");
    // Real Codex records each turn's input, and accepted steering input when it
    // enters the conversation at the next model step, as userMessage items.
    let consume_steer = args.iter().any(|value| value == "--consume-steer");
    let expected_canonical_task_context_file =
        argument(&args, "--expected-canonical-task-context-file");
    let emit_tool_call = args.iter().any(|value| value == "--emit-tool-call");
    let tool_burst_count = argument(&args, "--tool-burst-count")
        .map(|value| value.parse::<u64>())
        .transpose()?
        .unwrap_or_default();
    let terminal_result = argument(&args, "--terminal-result-file")
        .map(|path| -> Result<Value, Box<dyn std::error::Error>> {
            Ok(serde_json::from_str(&fs::read_to_string(path)?)?)
        })
        .transpose()?;
    let replay_completed_tool_call = args
        .iter()
        .any(|value| value == "--replay-completed-tool-call");
    let complete_after_tool_call = args
        .iter()
        .any(|value| value == "--complete-after-tool-call");
    let exit_after_tool_call_completion = args
        .iter()
        .any(|value| value == "--exit-after-tool-call-completion");
    // Keep the turn open after an accepted completion report, so a test can
    // kill the runner between the durable proposal and the provider terminal.
    let hold_after_terminal_result = args
        .iter()
        .any(|value| value == "--hold-after-terminal-result");
    let emit_tool_call_on_resume = args
        .iter()
        .any(|value| value == "--emit-tool-call-on-resume");
    let resume_unowned_turn_when_marked = args
        .iter()
        .any(|value| value == "--resume-unowned-turn-when-marked");
    let replay_completed_tool_call_count = argument(&args, "--replay-completed-tool-call-count")
        .map(|value| value.parse::<u64>())
        .transpose()?
        .unwrap_or_default();
    let finish_turn_with_pending_tool = args
        .iter()
        .any(|value| value == "--finish-turn-with-pending-tool");
    let require_dynamic_tool = args.iter().any(|value| value == "--require-dynamic-tool");
    let repair_assigned_discovery = args
        .iter()
        .any(|value| value == "--repair-assigned-discovery");
    let repair_first_task_confirmation = args
        .iter()
        .any(|value| value == "--repair-first-task-confirmation");
    let require_completion_contract = args
        .iter()
        .any(|value| value == "--require-completion-contract");
    let require_external_sandbox = args
        .iter()
        .any(|value| value == "--require-external-sandbox");
    let forbid_plan_collaboration = args
        .iter()
        .any(|value| value == "--forbid-plan-collaboration");
    let expected_canonical_task_context = argument(&args, "--expected-canonical-task-context")
        .map(|value| serde_json::from_str::<Value>(&value))
        .transpose()?;
    let linger_after_turn_start = args
        .iter()
        .any(|value| value == "--linger-after-turn-start");
    // A tool job that leaves the provider's session (like `nohup job &` in a
    // Bash tool) and outlives the provider's process group.
    let escaped_tool_pid_file = argument(&args, "--spawn-escaped-tool-job");
    let hold_turn = args.iter().any(|value| value == "--hold-turn") || linger_after_turn_start;
    let held_output_count = argument(&args, "--held-output-count")
        .map(|value| value.parse::<usize>())
        .transpose()?
        .unwrap_or(64);
    if !(1..=8192).contains(&held_output_count) {
        return Err("--held-output-count must be between 1 and 8192".into());
    }
    let exit_after_turn_start = args.iter().any(|value| value == "--exit-after-turn-start");
    let exit_after_turn_completion = args
        .iter()
        .any(|value| value == "--exit-after-turn-completion");
    let emit_post_completion_warning = args
        .iter()
        .any(|value| value == "--emit-post-completion-warning");
    let emit_post_completion_passive_statuses = args
        .iter()
        .any(|value| value == "--emit-post-completion-passive-statuses");
    let emit_post_completion_foreign_turn = args
        .iter()
        .any(|value| value == "--emit-post-completion-foreign-turn");
    let post_completion_notification_gate =
        argument(&args, "--post-completion-notification-gate").map(PathBuf::from);
    let fail_after_turn_completion = args
        .iter()
        .any(|value| value == "--fail-after-turn-completion");
    let fail_after_second_turn_start = args
        .iter()
        .any(|value| value == "--fail-after-second-turn-start");
    let reject_second_turn_start = args
        .iter()
        .any(|value| value == "--reject-second-turn-start");
    let emit_turn_before_rejected_second_start = args
        .iter()
        .any(|value| value == "--emit-turn-before-rejected-second-start");
    let malformed_error_second_turn_start = args
        .iter()
        .any(|value| value == "--malformed-error-second-turn-start");
    let missing_id_second_turn_start = args
        .iter()
        .any(|value| value == "--missing-id-second-turn-start");
    let missing_id_live_turn_start = args
        .iter()
        .any(|value| value == "--missing-id-live-turn-start");
    let fail_after_accepting_second_turn_before_response = args
        .iter()
        .any(|value| value == "--fail-after-accepting-second-turn-before-response");
    let exit_after_accepting_second_turn_before_response = args
        .iter()
        .any(|value| value == "--exit-after-accepting-second-turn-before-response");
    let complete_ambiguous_second_turn = args
        .iter()
        .any(|value| value == "--complete-ambiguous-second-turn");
    let retain_ambiguous_second_turn_active = args
        .iter()
        .any(|value| value == "--retain-ambiguous-second-turn-active");
    let hold_ambiguous_second_turn_after_item = args
        .iter()
        .any(|value| value == "--hold-ambiguous-second-turn-after-item");
    let complete_ambiguous_second_turn_before_response = args
        .iter()
        .any(|value| value == "--complete-ambiguous-second-turn-before-response");
    let conflicting_ambiguous_second_turn = args
        .iter()
        .any(|value| value == "--conflicting-ambiguous-second-turn");
    let ambiguous_older_reused_turn = args
        .iter()
        .any(|value| value == "--ambiguous-older-reused-turn");
    let omit_ambiguous_turn_started = args
        .iter()
        .any(|value| value == "--omit-ambiguous-turn-started");
    let fail_after_thread_read = args.iter().any(|value| value == "--fail-after-thread-read");
    let fail_first_interrupt = args.iter().any(|value| value == "--fail-first-interrupt");
    let ignore_repeated_interrupt = args
        .iter()
        .any(|value| value == "--ignore-repeated-interrupt");
    let accept_interrupt_without_terminal_once = args
        .iter()
        .any(|value| value == "--accept-interrupt-without-terminal-once");
    let accept_interrupt_without_terminal = args
        .iter()
        .any(|value| value == "--accept-interrupt-without-terminal");
    let flood_runtime_requests_on_interrupt = args
        .iter()
        .any(|value| value == "--flood-runtime-requests-on-interrupt");
    let flood_large_runtime_requests_on_interrupt = args
        .iter()
        .any(|value| value == "--flood-large-runtime-requests-on-interrupt");
    let interrupt_terminal_delay_ms = argument(&args, "--interrupt-terminal-delay-ms")
        .map(|value| value.parse::<u64>())
        .transpose()?;
    let exit_after_thread_read = args.iter().any(|value| value == "--exit-after-thread-read");
    let fail_after_turn_completion_delay_ms =
        argument(&args, "--fail-after-turn-completion-delay-ms")
            .map(|value| value.parse::<u64>())
            .transpose()?;
    let delayed_tool_after_failed_turn = args
        .iter()
        .any(|value| value == "--delayed-tool-after-failed-turn");
    let delayed_tool_after_next_turn_start = args
        .iter()
        .any(|value| value == "--delayed-tool-after-next-turn-start");
    let delayed_tool_after_third_turn_start = args
        .iter()
        .any(|value| value == "--delayed-tool-after-third-turn-start");
    let delayed_tool_after_second_turn_completion = args
        .iter()
        .any(|value| value == "--delayed-tool-after-second-turn-completion");
    let tool_after_reused_turn_start = args
        .iter()
        .any(|value| value == "--tool-after-reused-turn-start");
    let tool_after_older_reused_turn_start = args
        .iter()
        .any(|value| value == "--tool-after-older-reused-turn-start");
    let question_before_failed_turn = args
        .iter()
        .any(|value| value == "--question-before-failed-turn");
    let fail_turn_immediately = args.iter().any(|value| value == "--fail-turn-immediately");
    let reuse_question_id = args.iter().any(|value| value == "--reuse-question-id");
    let descendant_notifications = args
        .iter()
        .any(|value| value == "--descendant-notifications");
    let pre_response_notification = args
        .iter()
        .any(|value| value == "--notification-before-response");
    let mut goal_update_on_next_thread_read: Option<String> = None;
    let goal_policy_disabled = args.iter().any(|value| value == "--goal-policy-disabled");
    let goal_autostart = args.iter().any(|value| value == "--goal-autostart");
    let goal_autocontinue = args.iter().any(|value| value == "--goal-autocontinue");
    let goal_item_trigger = argument(&args, "--goal-item-trigger");
    let reject_goal_set = args.iter().any(|value| value == "--reject-goal-set");
    let agent_created_goal = args
        .iter()
        .any(|value| value == "--agent-created-goal-on-open");
    if require_skill_instructions {
        let skill_path = std::env::var_os("HOME")
            .map(PathBuf::from)
            .map(|home| home.join("skills").join("assigned").join("SKILL.md"))
            .ok_or("HOME is required for the selected skill fixture")?;
        if !skill_path.is_file() {
            return Err(format!(
                "selected skill instructions were not materialized at {}",
                skill_path.display()
            )
            .into());
        }
    }
    if require_codex_home_auth {
        let auth_path = std::env::var_os("CODEX_HOME")
            .map(PathBuf::from)
            .map(|home| home.join("auth.json"))
            .ok_or("CODEX_HOME is required for the selected auth fixture")?;
        if !auth_path.is_file() {
            return Err(
                format!("Codex auth was not materialized at {}", auth_path.display()).into(),
            );
        }
    }
    let mut state = load_state(&state_path)?;
    let mut turn_start_count = 0_u64;
    let mut interrupt_count = 0_u64;
    let mut delayed_interrupt_terminal_scheduled = false;
    // A real Codex app-server that resumes a thread whose turn was in flight
    // when the previous process died reports that turn active in its history,
    // then interrupts it: no live task in this process owns the turn.
    let interrupt_restored_turn_after_history = args
        .iter()
        .any(|value| value == "--interrupt-restored-turn-after-history");
    let mut restored_turn_interrupt_pending = false;
    let mut answered_questions = 0u8;
    let mut replayed_completed_tool_calls = 0_u64;
    let mut rejected_helper_requests = 0_u8;

    for line in io::stdin().lock().lines() {
        let message: Value = serde_json::from_str(&line?)?;
        if message.get("method").is_none()
            && message
                .get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| id.starts_with("helper-request-"))
        {
            if message.pointer("/result/success") != Some(&json!(false))
                && message.get("error").is_none()
            {
                return Err("helper request was granted root authority".into());
            }
            rejected_helper_requests += 1;
            log_call(call_log.as_deref(), "helper-request:rejected")?;
            if rejected_helper_requests == 3 {
                send(
                    json!({"id":"tool-request-1", "method":"item/tool/call", "params":{
                        "threadId":state.thread_id, "turnId":state.active_turn_id,
                        "callId":"root-after-helper", "tool":"get_task_context", "arguments":{}
                    }}),
                )?;
            }
            continue;
        }
        if message.get("method").is_none()
            && message
                .get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| id.starts_with("runtime-flood-"))
        {
            let outcome = if message.get("error").is_some() {
                "runtime-response:rejected"
            } else {
                "runtime-response:cancelled"
            };
            log_call(call_log.as_deref(), outcome)?;
            continue;
        }
        if message.get("method").is_none()
            && message.get("id") == Some(&json!("runtime-elicitation-1"))
        {
            finish_turn(&state_path, &mut state, "completed")?;
            continue;
        }
        if message.get("method").is_none()
            && message.get("id") == Some(&json!("opencode-runtime-request-1"))
        {
            if message.pointer("/result/resolution/action") != Some(&json!("submit"))
                || message.pointer("/result/resolution/response/schema")
                    != Some(&json!("paperclip.question_response.v1"))
            {
                return Err("OpenCode proxy runtime response changed shape".into());
            }
            log_call(call_log.as_deref(), "opencode-runtime-response:submitted")?;
            finish_turn(&state_path, &mut state, "completed")?;
            continue;
        }
        if message.get("method").is_none() && message.get("id") == Some(&json!("runtime-request-1"))
        {
            if reuse_question_id && answered_questions == 0 {
                answered_questions = 1;
                send_question(&state)?;
                continue;
            }
            finish_turn(&state_path, &mut state, "completed")?;
            continue;
        }
        if message.get("method").is_none() && message.get("id") == Some(&json!("split-burst-tool"))
        {
            if message.pointer("/result/success") != Some(&json!(true)) {
                return Err("split event burst semantic tool failed".into());
            }
            finish_split_event_turn_with_send(
                &state_path,
                &mut state,
                split_event_suffix_count,
                split_event_suffix_lifecycle.as_deref(),
                send,
            )?;
            continue;
        }
        if repair_assigned_discovery
            && message.get("method").is_none()
            && message.get("id") == Some(&json!("discovery-request"))
        {
            let text = message
                .pointer("/result/contentItems/0/text")
                .and_then(Value::as_str)
                .ok_or("discovery response omitted content")?;
            let result: Value = serde_json::from_str(text)?;
            if message.pointer("/result/success") == Some(&json!(false)) {
                let hint = result
                    .pointer("/error/message")
                    .and_then(Value::as_str)
                    .ok_or("discovery rejection omitted guidance")?;
                if !hint.contains("Correct the arguments and retry")
                    || !hint.contains("/properties/query/type")
                    || hint.contains("PRIVATE_QUERY")
                {
                    return Err("discovery rejection lacks safe repair guidance".into());
                }
                log_call(call_log.as_deref(), "discovery:repair-guidance")?;
                send(
                    json!({"id":"discovery-request", "method":"item/tool/call", "params":{
                        "threadId":state.thread_id, "turnId":state.active_turn_id,
                        "callId":"assigned-discovery", "tool":"paperclip_search_assigned_tools",
                        "arguments":{"query":"github"}
                    }}),
                )?;
            } else {
                if message.pointer("/result/success") != Some(&json!(true))
                    || result != json!({"tools":[{"name":"app_github_read_pull_request"}]})
                {
                    return Err("corrected discovery did not return assigned tools".into());
                }
                log_call(call_log.as_deref(), "discovery:success")?;
                finish_turn(&state_path, &mut state, "completed")?;
            }
            continue;
        }
        if repair_first_task_confirmation
            && message.get("method").is_none()
            && message.get("id") == Some(&json!("first-task-confirmation-request"))
        {
            let text = message
                .pointer("/result/contentItems/0/text")
                .and_then(Value::as_str)
                .ok_or("confirmation response omitted content")?;
            let result: Value = serde_json::from_str(text)?;
            if message.pointer("/result/success") == Some(&json!(false)) {
                let hint = result
                    .pointer("/error/message")
                    .and_then(Value::as_str)
                    .ok_or("confirmation rejection omitted guidance")?;
                if !hint.contains("payload.version")
                    || !hint.contains("payload.supersedeOnUserComment")
                    || !hint.contains("Keep approval")
                    || !hint.contains("confirmation or checkbox")
                    || hint.contains("payload.questionSet")
                    || !hint.contains("/additionalProperties")
                    || hint.contains("PRIVATE_CONFIRMATION_SCOPE")
                {
                    return Err("confirmation rejection lacks metadata placement and approval-preserving guidance".into());
                }
                log_call(call_log.as_deref(), "first-task:repair-guidance")?;
                send(
                    json!({"id":"first-task-confirmation-request", "method":"item/tool/call", "params":{
                        "threadId":state.thread_id, "turnId":state.active_turn_id,
                        "callId":"first-task-confirmation", "tool":"request_human_input",
                        "arguments": {"idempotencyKey":"first-task-proposal-confirmation", "interactionKind":"confirmation",
                            "title":"Approve child task", "prompt":"Approve PRIVATE_CONFIRMATION_SCOPE?",
                            "continuationPolicy":"wake_assignee", "payload":{"version":1,"supersedeOnUserComment":false,
                                "acceptLabel":"Approve","rejectLabel":"Revise","rejectRequiresReason":true}}
                    }}),
                )?;
            } else {
                if message.pointer("/result/success") != Some(&json!(true))
                    || result.pointer("/interaction/kind") != Some(&json!("request_confirmation"))
                    || result.pointer("/interaction/status") != Some(&json!("pending"))
                {
                    return Err("corrected proposal did not return a pending confirmation".into());
                }
                log_call(call_log.as_deref(), "first-task:confirmation-pending")?;
                finish_turn(&state_path, &mut state, "completed")?;
            }
            continue;
        }
        if message.get("method").is_none()
            && message.get("id") == Some(&json!("terminal-result-request"))
        {
            let success = message.pointer("/result/success") == Some(&json!(true));
            log_call(
                call_log.as_deref(),
                if success {
                    "terminal-result:accepted"
                } else {
                    "terminal-result:rejected"
                },
            )?;
            if success && hold_after_terminal_result {
                continue;
            }
            finish_turn(
                &state_path,
                &mut state,
                if success || complete_after_tool_call {
                    "completed"
                } else {
                    "failed"
                },
            )?;
            continue;
        }
        if let Some(id) = message
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| message.get("method").is_none() && id.starts_with("tool-burst-"))
        {
            let success = message.pointer("/result/success") == Some(&json!(true));
            let retryable = message
                .pointer("/result/contentItems/0/text")
                .and_then(Value::as_str)
                .and_then(|text| serde_json::from_str::<Value>(text).ok())
                .is_some_and(|body| body.pointer("/error/retryable") == Some(&json!(true)));
            log_call(
                call_log.as_deref(),
                &format!("{id}:success={success}:retryable={retryable}"),
            )?;
            continue;
        }
        if message.get("method").is_none() && message.get("id") == Some(&json!("tool-request-1")) {
            if message.pointer("/result/success") == Some(&json!(false)) {
                log_call(call_log.as_deref(), "tool-response:failure")?;
                if state.active_turn_id.is_some() && !hold_turn {
                    finish_turn(&state_path, &mut state, "failed")?;
                }
                continue;
            }
            if message.pointer("/result/success") != Some(&json!(true)) {
                return Err("semantic tool response omitted success".into());
            }
            let text = message
                .pointer("/result/contentItems/0/text")
                .and_then(Value::as_str)
                .ok_or("semantic tool response omitted content text")?;
            let result: Value = serde_json::from_str(text)?;
            let expected_from_file = if let Some(path) = &expected_canonical_task_context_file {
                Some(serde_json::from_str::<Value>(&std::fs::read_to_string(
                    path,
                )?)?)
            } else {
                None
            };
            if !matches_task_context_result(
                &result,
                expected_from_file
                    .as_ref()
                    .or(expected_canonical_task_context.as_ref()),
            ) {
                return Err("semantic tool response changed the operation result".into());
            }
            log_call(call_log.as_deref(), &format!("tool-response:{text}"))?;
            if replay_completed_tool_call && replayed_completed_tool_calls == 0 {
                replayed_completed_tool_calls += 1;
                send(json!({
                    "id": "tool-request-replay",
                    "method": "item/tool/call",
                    "params": {
                        "threadId": state.thread_id,
                        "turnId": state.active_turn_id,
                        "callId": "semantic-call-1",
                        "tool": "get_task_context",
                        "arguments": {}
                    }
                }))?;
            } else if replayed_completed_tool_calls < replay_completed_tool_call_count {
                replayed_completed_tool_calls += 1;
                send(json!({
                    "id": "tool-request-1",
                    "method": "item/tool/call",
                    "params": {
                        "threadId": state.thread_id,
                        "turnId": state.active_turn_id,
                        "callId": "semantic-call-1",
                        "tool": "get_task_context",
                        "arguments": {}
                    }
                }))?;
            } else if !hold_turn {
                finish_turn(&state_path, &mut state, "completed")?;
            }
            continue;
        }
        let Some(method) = message.get("method").and_then(Value::as_str) else {
            continue;
        };
        log_call(call_log.as_deref(), method)?;
        log_call(request_log.as_deref(), &serde_json::to_string(&message)?)?;
        if require_skill_instructions
            && matches!(method, "thread/start" | "thread/resume")
            && message.pointer("/params/config/skills.include_instructions") != Some(&json!(true))
        {
            return Err("thread request omitted skills.include_instructions=true".into());
        }
        let id = message.get("id").cloned();
        match method {
            "initialize" => {
                if args
                    .iter()
                    .any(|value| value == "--require-startup-spawn-receipt")
                {
                    let receipt: Value = serde_json::from_slice(&fs::read(
                        state_path.with_file_name("codex-provider-state.json"),
                    )?)?;
                    if receipt.pointer("/startupAttempt/phase") != Some(&json!("spawned"))
                        || receipt.pointer("/startupAttempt/processId")
                            != Some(&json!(std::process::id()))
                    {
                        return Err(
                            "initialize arrived before durable exact-child spawn receipt".into(),
                        );
                    }
                }
                send(json!({
                "id": id,
                "result": {"user": {"sessionId": "codex-account-session"}}
                }))?;
            }
            "initialized" => {}
            "paperclip/ackTerminal" => {
                let path = argument(&args, "--cursor-cloud-terminal-file")
                    .ok_or("terminal fixture missing")?;
                let delivery: Value = serde_json::from_slice(&fs::read(&path)?)?;
                if message.pointer("/params/turnId") != delivery.get("turnId")
                    || message.pointer("/params/receiptId") != delivery.get("receiptId")
                {
                    return Err("terminal receipt changed".into());
                }
                if Path::new(&format!("{path}.hold-ack")).exists() {
                    send(
                        json!({"id": id, "error": {"code": -32000, "message": "controlled lost receipt"}}),
                    )?;
                } else {
                    fs::remove_file(path)?;
                    send(
                        json!({"id": id, "result": {"acknowledged": true, "turnId": delivery["turnId"], "receiptId": delivery["receiptId"]}}),
                    )?;
                }
            }
            "paperclip/shutdown" if args.iter().any(|arg| arg == "--cursor-cloud-shutdown") => {
                let unconfirmed =
                    argument(&args, "--cursor-cloud-shutdown-control").is_some_and(|path| {
                        fs::read_to_string(path).is_ok_and(|value| value.trim() == "unconfirmed")
                    });
                let params = &message["params"];
                let has_remote_run = state.next_turn > 0;
                if !unconfirmed {
                    state.active_turn_id = None;
                    save_state(&state_path, &state)?;
                }
                let mut receipt = json!({
                    "threadId": params["threadId"], "turnId": params["turnId"],
                    "remoteStopped": !unconfirmed,
                    "remoteAgentId": if has_remote_run { json!("cursor-agent-fixture") } else { Value::Null },
                    "remoteRunId": if has_remote_run { json!("cursor-run-fixture") } else { Value::Null },
                    "status": if unconfirmed { "RUNNING" } else { "CANCELLED" },
                });
                if let Some(path) = argument(&args, "--cursor-cloud-terminal-file") {
                    if !unconfirmed && Path::new(&path).exists() {
                        let delivery: Value = serde_json::from_slice(&fs::read(path)?)?;
                        receipt["remoteRunId"] = delivery["providerRunId"].clone();
                        receipt["status"] = delivery["status"].clone();
                        receipt["cursorCloudTerminalDelivery"] = delivery;
                    }
                }
                send(json!({"id":id,"result":receipt}))?;
            }

            "thread/start" => {
                if let Some(delay) = argument(&args, "--thread-start-delay-ms") {
                    thread::sleep(Duration::from_millis(delay.parse()?));
                }
                // A definite provider startup rejection, as Codex answers when
                // its sandbox helper cannot start (no thread is created).
                if let Some(reason) = argument(&args, "--reject-thread-start") {
                    send(json!({"id": id, "error": {"code": -32603, "message": reason}}))?;
                    continue;
                }
                if require_external_sandbox
                    && (message.pointer("/params/sandbox") != Some(&json!("danger-full-access"))
                        || message.pointer("/params/permissions").is_some())
                {
                    return Err("thread/start omitted the external sandbox boundary".into());
                }
                if require_dynamic_tool && !has_task_context_tool(&message) {
                    return Err("thread/start omitted the authorized dynamic tool".into());
                }
                if require_completion_contract
                    && message.pointer("/params/completionContract")
                        != Some(&json!({
                            "revision": "revision-1",
                            "criterionIds": ["criterion-1"],
                        }))
                {
                    return Err("thread/start omitted the durable completion contract".into());
                }
                state.thread_id = "codex-thread-1".to_owned();
                state.active_turn_id = None;
                if agent_created_goal {
                    state.goal = Some(json!({
                        "objective": "Goal created by the Codex agent",
                        "status": "active",
                        "tokenBudget": null,
                        "tokensUsed": 0,
                        "timeUsedSeconds": 0,
                        "iterations": 0,
                        "createdAt": "2026-08-28T00:00:00.000Z",
                        "updatedAt": "2026-08-28T00:00:00.000Z",
                        "completedAt": null
                    }));
                }
                save_state(&state_path, &state)?;
                if pre_response_notification {
                    send(json!({
                        "method": "warning",
                        "params": {"message": "buffered before thread response"}
                    }))?;
                }
                send(json!({
                    "id": id,
                    "result": {"thread": {"id": state.thread_id, "sessionId": "codex-account-session"},
                        "model": argument(&args, "--returned-model").map(Value::String).unwrap_or_else(|| message.pointer("/params/model").filter(|model| model.is_string()).cloned().unwrap_or(json!("gpt-test")))}
                }))?;
                if agent_created_goal {
                    send(json!({
                        "method": "thread/goal/updated",
                        "params": {"threadId": state.thread_id, "goal": state.goal}
                    }))?;
                }
                // Thread usage that predates this run's first turn, as a
                // shared thread reports after an earlier run's work.
                if args.iter().any(|arg| arg == "--usage-before-first-turn") {
                    send(json!({"method": "thread/tokenUsage/updated", "params": {
                        "threadId": state.thread_id,
                        "tokenUsage": {"total": {"inputTokens": 5, "outputTokens": 1}, "last": {"inputTokens": 5, "outputTokens": 1}}
                    }}))?;
                }
            }
            "thread/resume" => {
                if let Some(delay) = argument(&args, "--thread-resume-delay-ms") {
                    thread::sleep(Duration::from_millis(delay.parse()?));
                }
                // A provider that closes its stdout without replying once and
                // stays alive: a provider failure, not a silent stall.
                #[cfg(unix)]
                if args
                    .iter()
                    .any(|arg| arg == "--close-stdout-on-first-thread-resume")
                {
                    let marker = state_path.with_file_name("fake-thread-resume-closed");
                    if !marker.exists() {
                        fs::write(&marker, b"closed")?;
                        use std::os::fd::FromRawFd;
                        // SAFETY: fd 1 is this process's stdout; nothing writes to it after this.
                        drop(unsafe { std::os::fd::OwnedFd::from_raw_fd(1) });
                        thread::sleep(Duration::from_secs(120));
                    }
                }
                // A provider that stalls without replying once (host stall or
                // freeze), then answers normally after a relaunch.
                if let Some(delay) = argument(&args, "--stall-first-thread-resume-ms") {
                    let marker = state_path.with_file_name("fake-thread-resume-stalled");
                    if !marker.exists() {
                        fs::write(&marker, b"stalled")?;
                        thread::sleep(Duration::from_millis(delay.parse()?));
                    }
                }
                if reject_missing_resume_state {
                    send(json!({"id": id, "error": {
                        "code": -32600,
                        "message": "no rollout found for thread id"
                    }}))?;
                    continue;
                }
                if args
                    .iter()
                    .any(|arg| arg == "--require-lightweight-history")
                    && message.pointer("/params/excludeTurns") != Some(&json!(true))
                {
                    return Err("thread/resume must exclude turns".into());
                }
                if require_external_sandbox
                    && (message.pointer("/params/sandbox") != Some(&json!("danger-full-access"))
                        || message.pointer("/params/permissions").is_some())
                {
                    return Err("thread/resume omitted the external sandbox boundary".into());
                }
                if require_dynamic_tool && !has_task_context_tool(&message) {
                    return Err("thread/resume omitted the authorized dynamic tool".into());
                }
                if require_completion_contract
                    && message.pointer("/params/completionContract")
                        != Some(&json!({
                            "revision": "revision-1",
                            "criterionIds": ["criterion-1"],
                        }))
                {
                    return Err("thread/resume omitted the durable completion contract".into());
                }
                restored_turn_interrupt_pending =
                    interrupt_restored_turn_after_history && state.active_turn_id.is_some();
                let unowned_turn_marker = state_path.with_file_name("resume-unowned-turn");
                if resume_unowned_turn_when_marked && unowned_turn_marker.exists() {
                    state.active_turn_id = Some("provider-turn-unowned".to_owned());
                    save_state(&state_path, &state)?;
                    fs::remove_file(unowned_turn_marker)?;
                }
                send(json!({
                    "id": id,
                    "result": {"thread": {"id": state.thread_id, "sessionId": "codex-account-session"}}
                }))?;
                if args.iter().any(|arg| arg == "--resume-usage-snapshot")
                    && state.active_turn_id.is_none()
                    && state.next_turn > 0
                {
                    for _ in 0..2 {
                        send(json!({"method": "thread/tokenUsage/updated", "params": {
                            "threadId": state.thread_id, "turnId": format!("provider-turn-{}", state.next_turn),
                            "tokenUsage": {"total": {"inputTokens": if args.iter().any(|arg| arg == "--cumulative-accounting-usage") {100 + state.next_turn * 100} else {100}, "outputTokens": if args.iter().any(|arg| arg == "--cumulative-accounting-usage") {20 + state.next_turn * 10} else {20}}, "last": {"inputTokens": 50, "outputTokens": 10}}
                        }}))?;
                    }
                }
                if descendant_notifications {
                    // Restoration must retain lineage without a replay of thread/started.
                    send(json!({"method": "item/completed", "params": {
                        "threadId": "descendant-299", "turnId": "child-turn",
                        "item": {
                            "id": "restored-child-answer",
                            "type": "agentMessage",
                            "phase": "final_answer",
                            "text": "restored descendant-299 result"
                        }
                    }}))?;
                    send(json!({"method": "turn/completed", "params": {
                        "threadId": "descendant-299", "turnId": "child-turn", "status": "completed"
                    }}))?;
                }
                if emit_tool_call_on_resume {
                    if let Some(turn_id) = state.active_turn_id.as_deref() {
                        send(json!({
                            "id": "tool-request-1",
                            "method": "item/tool/call",
                            "params": {
                                "threadId": state.thread_id,
                                "turnId": turn_id,
                                "callId": "semantic-call-1",
                                "tool": "get_task_context",
                                "arguments": {}
                            }
                        }))?;
                    }
                }
            }
            "thread/turns/list" => {
                if args
                    .iter()
                    .any(|arg| arg == "--require-lightweight-history")
                    && message.pointer("/params/itemsView") != Some(&json!("notLoaded"))
                {
                    return Err("turn metadata must not hydrate items".into());
                }
                if args.iter().any(|arg| arg == "--repeat-history-cursor")
                    || (args.iter().any(|arg| arg == "--paginated-history")
                        && message.pointer("/params/cursor").is_none_or(Value::is_null))
                {
                    send(json!({"id": id, "result": {"data": [], "nextCursor": "next-page"}}))?;
                    continue;
                }
                // Newest first. The thread keeps every accepted turn; only
                // the active one is in progress.
                let mut history = load_turn_history(&state_path);
                if let Some(active) = state.active_turn_id.as_ref() {
                    history.retain(|turn_id| turn_id != active);
                    history.push(active.clone());
                }
                let limit = message
                    .pointer("/params/limit")
                    .and_then(Value::as_u64)
                    .unwrap_or(100) as usize;
                let turns = history
                    .iter()
                    .rev()
                    .take(limit)
                    .map(|turn_id| {
                        let status = if state.active_turn_id.as_ref() == Some(turn_id) {
                            "inProgress"
                        } else {
                            "completed"
                        };
                        json!({"id": turn_id, "status": status, "items": [], "itemsView": "notLoaded"})
                    })
                    .collect::<Vec<_>>();
                send(json!({"id": id, "result": {"data": turns, "nextCursor": null}}))?;
                if restored_turn_interrupt_pending && state.active_turn_id.is_some() {
                    restored_turn_interrupt_pending = false;
                    finish_turn(&state_path, &mut state, "interrupted")?;
                }
            }
            "thread/read" => {
                if let Some(path) = argument(&args, "--cursor-cloud-terminal-file") {
                    if Path::new(&path).exists() {
                        let first_read = format!("{path}.first-read");
                        let finishes_between_reads = args
                            .iter()
                            .any(|arg| arg == "--cursor-cloud-finish-between-reads")
                            && !Path::new(&first_read).exists();
                        if finishes_between_reads {
                            fs::write(first_read, b"observed active")?;
                        } else {
                            let delivery: Value = serde_json::from_slice(&fs::read(&path)?)?;
                            state.active_turn_id = None;
                            save_state(&state_path, &state)?;
                            send(
                                json!({"id": id, "result": {"thread": {"id": state.thread_id, "turns": []}, "cursorCloudTerminalDelivery": delivery}}),
                            )?;
                            continue;
                        }
                    }
                }
                if descendant_notifications
                    && message.pointer("/params/threadId").and_then(Value::as_str)
                        == Some("descendant-1")
                {
                    send(json!({"id": id, "result": {"thread": {
                        "id": "descendant-1", "parentThreadId": state.thread_id
                    }}}))?;
                    continue;
                }
                if args
                    .iter()
                    .any(|arg| arg == "--require-lightweight-history")
                    && message.pointer("/params/includeTurns") != Some(&json!(false))
                {
                    return Err("thread/read must not hydrate turns".into());
                }
                if let Some(status) = goal_update_on_next_thread_read.take() {
                    state.goal = Some(json!({"objective":"Final read goal", "status":status}));
                    save_state(&state_path, &state)?;
                    log_call(call_log.as_deref(), "late-goal-on-thread-read")?;
                    send(
                        json!({"method":"thread/goal/updated", "params":{"threadId":state.thread_id,"goal":state.goal}}),
                    )?;
                }
                let turns = state
                    .active_turn_id
                    .as_ref()
                    .map(|turn_id| vec![json!({"id": turn_id, "status": "inProgress"})])
                    .unwrap_or_default();
                send(json!({
                    "id": id,
                    "result": {"thread": {"id": state.thread_id, "status": {"type": if state.active_turn_id.is_some() { "active" } else { "idle" }}, "turns": turns}}
                }))?;
                if fail_after_thread_read {
                    return Err("configured failure after thread read".into());
                } else if exit_after_thread_read {
                    return Ok(());
                }
            }
            "thread/goal/get" if goal_policy_disabled => send(json!({
                "id": id,
                "error": {"code": -32004, "message": "goal feature disabled by provider policy"}
            }))?,
            "thread/goal/get" => {
                send(json!({"id": id, "result": {"goal": state.goal}}))?;
                goal_update_on_next_thread_read = argument(&args, "--goal-on-thread-read-file")
                    .and_then(|path| fs::read_to_string(path).ok());
                if args
                    .iter()
                    .any(|value| value == "--idle-protocol-failure-on-goal-probe")
                {
                    send(json!({"method": "turn/completed", "params": {
                        "threadId": "foreign-idle-thread", "turnId": "never-started-idle-turn", "status": "completed"
                    }}))?;
                }
                if args
                    .iter()
                    .any(|value| value == "--idle-descendant-overflow-on-goal-probe")
                {
                    send(json!({"method": "thread/started", "params": {"thread": {
                        "id": "descendant-overflow",
                        "parentThreadId": state.thread_id
                    }}}))?;
                }
            }
            "thread/goal/set" => {
                if reject_goal_set {
                    send(json!({
                        "id": id,
                        "error": {"code": -32000, "message": "goal set rejected"}
                    }))?;
                    continue;
                }
                let params = message.get("params").cloned().unwrap_or_else(|| json!({}));
                let previous = state.goal.clone().unwrap_or_else(|| json!({}));
                let objective = params
                    .get("objective")
                    .cloned()
                    .or_else(|| previous.get("objective").cloned())
                    .unwrap_or_else(|| json!("Fake Codex goal"));
                let status = params
                    .get("status")
                    .cloned()
                    .or_else(|| previous.get("status").cloned())
                    .unwrap_or_else(|| json!("active"));
                let token_budget = params
                    .get("tokenBudget")
                    .cloned()
                    .or_else(|| previous.get("tokenBudget").cloned())
                    .unwrap_or(Value::Null);
                state.goal = Some(json!({
                    "objective": objective,
                    "status": status,
                    "tokenBudget": token_budget,
                    "tokensUsed": previous.get("tokensUsed").cloned().unwrap_or_else(|| json!(0)),
                    "timeUsedSeconds": previous.get("timeUsedSeconds").cloned().unwrap_or_else(|| json!(0)),
                    "iterations": previous.get("iterations").cloned().unwrap_or_else(|| json!(0)),
                    "createdAt": previous.get("createdAt").cloned().unwrap_or_else(|| json!("2026-08-28T00:00:00.000Z")),
                    "updatedAt": "2026-08-28T00:00:01.000Z",
                    "completedAt": null
                }));
                if goal_autostart
                    && state
                        .goal
                        .as_ref()
                        .and_then(|goal| goal.get("status"))
                        .and_then(Value::as_str)
                        == Some("active")
                {
                    state.active_turn_id = Some("provider-goal-turn-1".to_owned());
                }
                save_state(&state_path, &state)?;
                send(json!({"id": id, "result": {"goal": state.goal}}))?;
                send(json!({
                    "method": "thread/goal/updated",
                    "params": {"threadId": state.thread_id, "goal": state.goal}
                }))?;
                if state.active_turn_id.is_some() {
                    send(json!({
                        "method": "turn/started",
                        "params": {"turn": {"id": "provider-goal-turn-1"}}
                    }))?;
                    if let Some(trigger) = goal_item_trigger.clone() {
                        let thread_id = state.thread_id.clone();
                        thread::spawn(move || {
                            for _ in 0..3_000 {
                                if PathBuf::from(&trigger).is_file() {
                                    if send(json!({"method":"item/started", "params":{
                                        "threadId":thread_id, "turnId":"provider-goal-turn-1",
                                        "item":{"id":"mid-recovery-item", "type":"agentMessage", "text":"Continuing after disconnect"}
                                    }})).is_ok() {
                                        let _ = fs::write(format!("{trigger}.sent"), "sent");
                                    }
                                    break;
                                }
                                thread::sleep(Duration::from_millis(10));
                            }
                        });
                    }
                    if goal_autocontinue {
                        send(json!({"method":"turn/completed", "params":{
                            "threadId":state.thread_id,
                            "turn":{"id":"provider-goal-turn-1", "status":"completed", "items":[]}
                        }}))?;
                        state.active_turn_id = Some("provider-goal-turn-2".to_owned());
                        save_state(&state_path, &state)?;
                        send(json!({"method":"turn/started", "params":{
                            "threadId":state.thread_id, "turn":{"id":"provider-goal-turn-2"}
                        }}))?;
                    }
                }
            }
            "thread/compact/start" => {
                // Codex answers before the compaction turn starts and binds
                // its identity only through turn/started.
                send(json!({"id": id, "result": {}}))?;
                let turn_id = "provider-compact-turn-1";
                send(json!({"method": "turn/started", "params": {
                    "threadId": state.thread_id, "turn": {"id": turn_id, "status": "inProgress"}
                }}))?;
                let item = json!({"id": "compact-item-1", "type": "contextCompaction"});
                send(json!({"method": "item/started", "params": {
                    "threadId": state.thread_id, "turnId": turn_id, "item": item
                }}))?;
                send(json!({"method": "thread/compacted", "params": {
                    "threadId": state.thread_id, "turnId": turn_id
                }}))?;
                send(json!({"method": "item/completed", "params": {
                    "threadId": state.thread_id, "turnId": turn_id, "item": item
                }}))?;
                send(json!({"method": "turn/completed", "params": {
                    "threadId": state.thread_id,
                    "turn": {"id": turn_id, "status": "completed", "items": []}
                }}))?;
            }
            "thread/goal/clear" => {
                state.goal = None;
                save_state(&state_path, &state)?;
                send(json!({"id": id, "result": {"cleared": true}}))?;
                send(json!({
                    "method": "thread/goal/cleared",
                    "params": {"threadId": state.thread_id}
                }))?;
            }
            "turn/start" => {
                // Models a provider killed while turn/start was in flight. The
                // file names where it stops: "before" the turn exists, or
                // "after" the thread recorded it but before the response.
                let hang_turn_start = argument(&args, "--hang-turn-start")
                    .and_then(|path| fs::read_to_string(path).ok())
                    .map(|stage| stage.trim().to_owned());
                if hang_turn_start.as_deref() == Some("before") {
                    loop {
                        std::thread::sleep(std::time::Duration::from_secs(60));
                    }
                }
                if require_external_sandbox
                    && (message.pointer("/params/sandboxPolicy")
                        != Some(&json!({
                            "type": "externalSandbox",
                            "networkAccess": "enabled",
                        }))
                        || message.pointer("/params/permissions").is_some())
                {
                    return Err("turn/start omitted the external sandbox boundary".into());
                }
                if forbid_plan_collaboration
                    && message.pointer("/params/collaborationMode").is_some()
                {
                    return Err("turn/start requested a collaboration mode outside planning".into());
                }
                if let Some(pid_file) = escaped_tool_pid_file.as_deref() {
                    if turn_start_count == 0 {
                        std::process::Command::new("perl")
                            .args([
                                "-e",
                                "use POSIX (); POSIX::setsid() or die; open(my $f, '>', \"$ARGV[0].tmp\") or die; print $f $$; close $f; rename(\"$ARGV[0].tmp\", $ARGV[0]) or die; exec '/bin/sh', '-c', 'while :; do sleep 1; done'",
                                pid_file,
                            ])
                            .stdin(std::process::Stdio::null())
                            .stdout(std::process::Stdio::null())
                            .stderr(std::process::Stdio::null())
                            .spawn()?;
                    }
                }
                turn_start_count += 1;
                if durable_turn_ids {
                    state.next_turn = state
                        .next_turn
                        .checked_add(1)
                        .ok_or("fake provider turn sequence exhausted")?;
                }
                let hold_turn = hold_turn || (hold_first_durable_turn && state.next_turn == 1);
                if reject_second_turn_start && turn_start_count == 2 {
                    send(json!({
                        "method": "warning",
                        "params": {"message": "buffered before replacement rejection"}
                    }))?;
                    if emit_turn_before_rejected_second_start {
                        send(json!({
                            "method": "turn/started",
                            "params": {"turn": {"id": "provider-turn-contradiction"}}
                        }))?;
                    }
                    send(json!({
                        "id": id,
                        "error": {"code": -32000, "message": "replacement turn rejected"}
                    }))?;
                    return Err("configured failure after second turn rejection".into());
                }
                let emits_ambiguous_turn_evidence = turn_start_count == 2
                    && (complete_ambiguous_second_turn
                        || complete_ambiguous_second_turn_before_response
                        || conflicting_ambiguous_second_turn);
                let provider_turn_id = if turn_start_count == 3 && ambiguous_older_reused_turn {
                    "provider-turn-1".to_owned()
                } else if emits_ambiguous_turn_evidence
                    || (turn_start_count == 2
                        && (retain_ambiguous_second_turn_active
                            || hold_ambiguous_second_turn_after_item))
                {
                    "provider-turn-2".to_owned()
                } else if tool_after_reused_turn_start
                    || (tool_after_older_reused_turn_start && turn_start_count == 3)
                {
                    "provider-turn-1".to_owned()
                } else {
                    format!(
                        "provider-turn-{}",
                        if durable_turn_ids {
                            state.next_turn
                        } else {
                            turn_start_count
                        }
                    )
                };
                state.active_turn_id = Some(provider_turn_id.clone());
                record_turn(&state_path, &provider_turn_id)?;
                save_state(&state_path, &state)?;
                if hang_turn_start.as_deref() == Some("after") {
                    loop {
                        std::thread::sleep(std::time::Duration::from_secs(60));
                    }
                }
                if ambiguous_older_reused_turn && turn_start_count == 3 {
                    send(json!({
                        "method": "turn/started",
                        "params": {"turn": {"id": provider_turn_id}}
                    }))?;
                    send(json!({"id": id, "error": {}}))?;
                    continue;
                }
                if complete_ambiguous_second_turn_before_response && turn_start_count == 2 {
                    emit_ambiguous_turn_evidence(
                        &state_path,
                        &mut state,
                        !omit_ambiguous_turn_started,
                        false,
                    )?;
                }
                if fail_after_accepting_second_turn_before_response && turn_start_count == 2 {
                    if emits_ambiguous_turn_evidence
                        && !complete_ambiguous_second_turn_before_response
                    {
                        emit_ambiguous_turn_evidence(
                            &state_path,
                            &mut state,
                            !omit_ambiguous_turn_started,
                            conflicting_ambiguous_second_turn,
                        )?;
                    }
                    return Err("configured failure after accepting second turn".into());
                }
                if exit_after_accepting_second_turn_before_response && turn_start_count == 2 {
                    return Ok(());
                }
                if malformed_error_second_turn_start && turn_start_count == 2 {
                    if hold_ambiguous_second_turn_after_item {
                        emit_ambiguous_turn_item(&state)?;
                    }
                    send(json!({"id": id, "error": {}}))?;
                    if emits_ambiguous_turn_evidence
                        && !complete_ambiguous_second_turn_before_response
                    {
                        emit_ambiguous_turn_evidence(
                            &state_path,
                            &mut state,
                            !omit_ambiguous_turn_started,
                            conflicting_ambiguous_second_turn,
                        )?;
                    }
                    return Err("configured failure after malformed turn error".into());
                }
                if missing_id_second_turn_start && turn_start_count == 2 {
                    send(json!({
                        "id": id,
                        "result": {"turn": {"status": "inProgress"}}
                    }))?;
                    if hold_ambiguous_second_turn_after_item {
                        emit_ambiguous_turn_item(&state)?;
                        continue;
                    }
                    if emits_ambiguous_turn_evidence
                        && !complete_ambiguous_second_turn_before_response
                    {
                        emit_ambiguous_turn_evidence(
                            &state_path,
                            &mut state,
                            !omit_ambiguous_turn_started,
                            conflicting_ambiguous_second_turn,
                        )?;
                    }
                    return Err("configured failure after missing turn identity".into());
                }
                if missing_id_live_turn_start {
                    send(json!({
                        "id": id,
                        "result": {"turn": {"status": "inProgress"}}
                    }))?;
                    continue;
                }
                send(json!({
                    "id": id,
                    "result": {"turn": {"id": provider_turn_id, "status": "inProgress"}}
                }))?;
                // A resumed Codex thread can report the cumulative usage of the
                // turn lost to a restart after it accepts the next turn.
                if durable_turn_ids
                    && state.next_turn > 1
                    && args
                        .iter()
                        .any(|value| value == "--stale-usage-after-turn-start")
                {
                    send(json!({"method": "thread/tokenUsage/updated", "params": {
                        "threadId": state.thread_id,
                        "turnId": format!("provider-turn-{}", state.next_turn - 1),
                        "tokenUsage": {"total": {"inputTokens": 100, "outputTokens": 20}, "last": {"inputTokens": 50, "outputTokens": 10}}
                    }}))?;
                }
                // A resumed Codex thread can also report items and the
                // terminal of the turn lost to a restart after it accepts the
                // next turn. They are history of an earlier generation.
                if durable_turn_ids
                    && state.next_turn > 1
                    && args
                        .iter()
                        .any(|value| value == "--stale-items-after-turn-start")
                {
                    let lost_turn_id = format!("provider-turn-{}", state.next_turn - 1);
                    for (method, params) in [
                        (
                            "item/started",
                            json!({"item": {"id": "lost-item", "type": "agentMessage", "text": ""}}),
                        ),
                        (
                            "item/agentMessage/delta",
                            json!({"itemId": "lost-item", "delta": "late"}),
                        ),
                        (
                            "item/completed",
                            json!({"item": {"id": "lost-item", "type": "agentMessage", "text": "late"}}),
                        ),
                        (
                            "turn/completed",
                            json!({"turn": {"id": lost_turn_id, "status": "failed", "items": [],
                            "error": {"message": "lost", "codexErrorInfo": "other"}}}),
                        ),
                    ] {
                        let mut params = params;
                        params["threadId"] = json!(state.thread_id);
                        if method != "turn/completed" {
                            params["turnId"] = json!(lost_turn_id);
                        }
                        send(json!({"method": method, "params": params}))?;
                    }
                }
                // A notification for a turn the runner never owned fails the
                // accepted turn before it starts.
                if args
                    .iter()
                    .any(|value| value == "--foreign-usage-before-turn-started")
                {
                    send(json!({"method": "thread/tokenUsage/updated", "params": {
                        "threadId": state.thread_id,
                        "turnId": "provider-turn-foreign",
                        "tokenUsage": {"total": {"inputTokens": 100, "outputTokens": 20}, "last": {"inputTokens": 50, "outputTokens": 10}}
                    }}))?;
                }
                // A loaded host can accept a turn long before it starts it.
                if let Some(delay) = argument(&args, "--turn-started-delay-ms") {
                    let delay = Duration::from_millis(delay.parse()?);
                    let started = Instant::now();
                    if let Some(interval) = argument(&args, "--turn-started-progress-ms") {
                        let interval = Duration::from_millis(interval.parse()?);
                        let mut server = 0;
                        while started.elapsed() + interval < delay {
                            thread::sleep(interval);
                            server += 1;
                            send(
                                json!({"method": "mcpServer/startupStatus/updated", "params": {
                                    "name": format!("startup-{server}"),
                                    "status": "failed",
                                    "error": "fixture server unavailable"
                                }}),
                            )?;
                        }
                    }
                    thread::sleep(delay.saturating_sub(started.elapsed()));
                }
                // A test can hold the start until it has detached the controller.
                if let Some(gate) = argument(&args, "--turn-started-gate").map(PathBuf::from) {
                    let deadline = std::time::Instant::now() + Duration::from_secs(30);
                    while !gate.is_file() && std::time::Instant::now() < deadline {
                        thread::sleep(Duration::from_millis(10));
                    }
                }
                // An accepted turn can be lost before it starts.
                if args
                    .iter()
                    .any(|value| value == "--exit-before-turn-started")
                {
                    return Err("configured exit before turn started".into());
                }
                send(json!({
                    "method": "turn/started",
                    "params": {"turn": {"id": provider_turn_id}}
                }))?;
                if consume_steer {
                    // Real Codex records the turn's own input as its first userMessage item.
                    for method in ["item/started", "item/completed"] {
                        send(json!({
                            "method": method,
                            "params": {
                                "threadId": state.thread_id,
                                "turnId": provider_turn_id,
                                "item": {"id": format!("{provider_turn_id}-input"), "type": "userMessage", "content": []}
                            }
                        }))?;
                    }
                }
                if args.iter().any(|value| value == "--account-notifications") {
                    send(json!({"method":"account/updated", "params":{
                        "authMode":"chatgpt", "planType":"pro"
                    }}))?;
                    send(json!({"method":"account/login/completed", "params":{
                        "loginId":"fixture-login", "success":true, "error":null
                    }}))?;
                }
                if args.iter().any(|value| value == "--helper-tool-requests") {
                    if !args.iter().any(|value| value == "--foreign-helper-tool") {
                        send(json!({"method":"item/completed", "params":{
                            "threadId":state.thread_id, "turnId":provider_turn_id,
                            "item":{"id":"spawn-helper", "type":"collabAgentToolCall",
                                "tool":"spawnAgent", "status":"completed",
                                "senderThreadId":state.thread_id, "receiverThreadIds":["helper-thread"]}
                        }}))?;
                    }
                    for (index, tool) in ["get_task_context", "paperclip_finish"].iter().enumerate()
                    {
                        send(
                            json!({"id":format!("helper-request-{index}"), "method":"item/tool/call", "params":{
                                "threadId":"helper-thread", "turnId":"helper-turn",
                                "callId":format!("helper-call-{index}"), "tool":tool, "arguments":{}
                            }}),
                        )?;
                    }
                    send(
                        json!({"id":"helper-request-question", "method":"item/tool/requestUserInput", "params":{
                            "threadId":"helper-thread", "turnId":"helper-turn", "itemId":"helper-question",
                            "questions":[]
                        }}),
                    )?;
                    continue;
                }
                if args.iter().any(|value| value == "--quiet-helper-turn") {
                    send(json!({"method":"item/completed","params":{
                        "threadId":state.thread_id,"turnId":provider_turn_id,
                        "item":{"id":"spawn-quiet-helper","type":"collabAgentToolCall",
                            "tool":"spawnAgent","status":"completed",
                            "senderThreadId":state.thread_id,"receiverThreadIds":["descendant-0"]}
                    }}))?;
                    send(json!({"method":"turn/started","params":{
                        "threadId":"descendant-0","turnId":"quiet-helper-turn"
                    }}))?;
                }
                if descendant_notifications {
                    // Real Codex announces a child's MCP startup before its
                    // thread/started notification establishes parent lineage.
                    send(json!({"method":"mcpServer/startupStatus/updated","params":{
                        "threadId":"descendant-0", "name":"paperclip", "status":"starting", "error":null
                    }}))?;
                    // Codex can announce a helper through the root's spawn receipt
                    // before emitting any thread/started notification for that helper.
                    send(json!({"method": "item/completed", "params": {
                        "threadId": state.thread_id, "turnId": provider_turn_id,
                        "item": {"id": "spawn-first-child", "type": "collabAgentToolCall",
                            "tool": "spawnAgent", "status": "completed",
                            "senderThreadId": state.thread_id,
                            "receiverThreadIds": ["descendant-0"]}
                    }}))?;
                    send(json!({"method": "turn/started", "params": {
                        "threadId": "descendant-0", "turnId": "first-child-turn"
                    }}))?;
                    // A helper turn may arrive before either spawn completion or thread/started.
                    send(json!({"method": "turn/started", "params": {
                        "threadId": "descendant-1", "turnId": "second-child-turn"
                    }}))?;
                    for index in 2..300 {
                        send(json!({"method": "thread/started", "params": {"thread": {
                            "id": format!("descendant-{index}"),
                            "parentThreadId": state.thread_id
                        }}}))?;
                    }
                    send(json!({"method": "turn/completed", "params": {
                        "threadId": "descendant-299", "turnId": "child-turn", "status": "completed"
                    }}))?;
                }
                if args.iter().any(|value| value == "--descendant-overflow") {
                    send(json!({"method": "thread/started", "params": {"thread": {
                        "id": "descendant-overflow",
                        "parentThreadId": state.thread_id
                    }}}))?;
                }
                if fail_after_second_turn_start && turn_start_count == 2 {
                    return Err("configured failure after second turn start".into());
                } else if fail_turn_immediately {
                    send(json!({
                        "method": "turn/completed",
                        "params": {
                            "threadId": state.thread_id,
                            "turn": {
                                "id": provider_turn_id,
                                "status": "failed",
                                "error": {"message": "immediate provider failure"}
                            }
                        }
                    }))?;
                    state.active_turn_id = None;
                    save_state(&state_path, &state)?;
                } else if question_before_failed_turn {
                    send_question(&state)?;
                    send(json!({
                        "method": "turn/completed",
                        "params": {
                            "threadId": state.thread_id,
                            "turn": {"id": provider_turn_id, "status": "failed"}
                        }
                    }))?;
                    state.active_turn_id = None;
                    save_state(&state_path, &state)?;
                } else if delayed_tool_after_failed_turn {
                    send(json!({
                        "method": "turn/failed",
                        "params": {
                            "threadId": state.thread_id,
                            "turn": {"id": provider_turn_id, "status": "failed"}
                        }
                    }))?;
                    state.active_turn_id = None;
                    save_state(&state_path, &state)?;
                    send(json!({
                        "id": "tool-request-delayed",
                        "method": "item/tool/call",
                        "params": {
                            "threadId": state.thread_id,
                            "turnId": provider_turn_id,
                            "callId": "semantic-call-delayed",
                            "tool": "get_task_context",
                            "arguments": {}
                        }
                    }))?;
                } else if delayed_tool_after_next_turn_start && turn_start_count == 2 {
                    send(json!({
                        "id": "tool-request-delayed",
                        "method": "item/tool/call",
                        "params": {
                            "threadId": state.thread_id,
                            "turnId": "provider-turn-1",
                            "callId": "semantic-call-delayed",
                            "tool": "get_task_context",
                            "arguments": {}
                        }
                    }))?;
                } else if delayed_tool_after_third_turn_start && turn_start_count == 3 {
                    send(json!({
                        "id": "tool-request-two-turns-delayed",
                        "method": "item/tool/call",
                        "params": {
                            "threadId": state.thread_id,
                            "turnId": "provider-turn-1",
                            "callId": "semantic-call-two-turns-delayed",
                            "tool": "get_task_context",
                            "arguments": {}
                        }
                    }))?;
                } else if tool_after_reused_turn_start && turn_start_count == 2 {
                    send(json!({
                        "id": "tool-request-reused-turn",
                        "method": "item/tool/call",
                        "params": {
                            "threadId": state.thread_id,
                            "turnId": "provider-turn-1",
                            "callId": "semantic-call-reused-turn",
                            "tool": "get_task_context",
                            "arguments": {}
                        }
                    }))?;
                } else if tool_after_older_reused_turn_start && turn_start_count == 3 {
                    send(json!({
                        "id": "tool-request-older-reused-turn",
                        "method": "item/tool/call",
                        "params": {
                            "threadId": state.thread_id,
                            "turnId": "provider-turn-1",
                            "callId": "semantic-call-older-reused-turn",
                            "tool": "get_task_context",
                            "arguments": {}
                        }
                    }))?;
                } else if exit_after_turn_start {
                    return Ok(());
                } else if repair_assigned_discovery {
                    send(
                        json!({"id":"discovery-request", "method":"item/tool/call", "params":{
                            "threadId":state.thread_id, "turnId":provider_turn_id,
                            "callId":"assigned-discovery", "tool":"paperclip_search_assigned_tools",
                            "arguments":{"query":{"PRIVATE_QUERY":"private search"}}
                        }}),
                    )?;
                } else if repair_first_task_confirmation {
                    send(
                        json!({"id":"first-task-confirmation-request", "method":"item/tool/call", "params":{
                            "threadId":state.thread_id, "turnId":provider_turn_id,
                            "callId":"first-task-confirmation", "tool":"request_human_input",
                            "arguments": {"idempotencyKey":"first-task-proposal-confirmation", "interactionKind":"confirmation",
                                "title":"Approve child task", "prompt":"Approve PRIVATE_CONFIRMATION_SCOPE?",
                                "continuationPolicy":"wake_assignee", "payload":{"acceptLabel":"Approve","rejectLabel":"Revise","rejectRequiresReason":true},
                                "version":1,"supersedeOnUserComment":false}
                        }}),
                    )?;
                } else if tool_burst_count > 0 && turn_start_count == 1 {
                    for index in 0..tool_burst_count {
                        let id = format!("tool-burst-{index}");
                        send(json!({
                            "id": id,
                            "method": "item/tool/call",
                            "params": {
                                "threadId": state.thread_id, "turnId": provider_turn_id,
                                "callId": id, "tool": "get_task_context", "arguments": {}
                            }
                        }))?;
                    }
                    if let Some(result) = &terminal_result {
                        let id = format!("tool-burst-{tool_burst_count}");
                        send(json!({
                            "id": id, "method": "item/tool/call",
                            "params": { "threadId": state.thread_id, "turnId": provider_turn_id,
                                "callId": id, "tool": "paperclip_finish", "arguments": result }
                        }))?;
                    }
                } else if let Some(result) =
                    terminal_result.as_ref().filter(|_| tool_burst_count == 0)
                {
                    send(json!({
                        "id": "terminal-result-request", "method": "item/tool/call",
                        "params": { "threadId": state.thread_id, "turnId": provider_turn_id,
                            "callId": "terminal-result-call", "tool": "paperclip_finish", "arguments": result }
                    }))?;
                } else if emit_tool_call {
                    send(json!({
                        "id": "tool-request-1",
                        "method": "item/tool/call",
                        "params": {
                            "threadId": state.thread_id,
                            "turnId": provider_turn_id,
                            "callId": if durable_tool_ids { format!("semantic-call-{}", state.next_turn) } else { "semantic-call-1".to_owned() },
                            "tool": "get_task_context",
                            "arguments": {}
                        }
                    }))?;
                    if complete_after_tool_call || finish_turn_with_pending_tool {
                        finish_turn(&state_path, &mut state, "completed")?;
                        if exit_after_tool_call_completion {
                            return Ok(());
                        }
                    }
                } else if emit_runtime_question {
                    send_runtime_question(&state)?;
                } else if emit_opencode_proxy_runtime_question {
                    send_opencode_proxy_runtime_question(&state)?;
                } else if emit_runtime_elicitation {
                    send_runtime_elicitation(&state)?;
                } else if emit_structured_activity {
                    send_structured_activity(&state)?;
                    finish_turn(&state_path, &mut state, "completed")?;
                } else if emit_split_event_burst {
                    send_split_event_burst(&state, split_event_prefix_count)?;
                } else if hold_turn && args.iter().any(|arg| arg == "--held-final-message") {
                    send(json!({"method": "item/completed", "params": {
                        "threadId": state.thread_id, "turnId": provider_turn_id,
                        "item": {"id": "final", "type": "agentMessage", "text": "Durable Cloud final"}
                    }}))?;
                } else if hold_turn && args.iter().any(|arg| arg == "--held-output") {
                    if let Some(release_file) = argument(&args, "--held-output-release-file") {
                        let deadline = Instant::now() + Duration::from_secs(60);
                        while !Path::new(&release_file).exists() {
                            if Instant::now() >= deadline {
                                return Err("held output was not released within 60 seconds".into());
                            }
                            thread::sleep(Duration::from_millis(10));
                        }
                    }
                    for index in 0..held_output_count {
                        send(json!({"method": "item/agentMessage/delta", "params": {
                            "threadId": state.thread_id, "turnId": provider_turn_id,
                            "itemId": "held-output", "delta": format!("still computing {index} ")
                        }}))?;
                    }
                } else if emit_question {
                    send_question(&state)?;
                } else if !hold_turn {
                    finish_turn(&state_path, &mut state, "completed")?;
                    if delayed_tool_after_second_turn_completion && turn_start_count == 2 {
                        send(json!({
                            "id": "tool-request-idle-two-turns-delayed",
                            "method": "item/tool/call",
                            "params": {
                                "threadId": state.thread_id,
                                "turnId": "provider-turn-1",
                                "callId": "semantic-call-idle-two-turns-delayed",
                                "tool": "get_task_context",
                                "arguments": {}
                            }
                        }))?;
                    }
                    if state.next_turn == 1 {
                        if let Some(gate) =
                            argument(&args, "--late-accounting-tail-gate").map(PathBuf::from)
                        {
                            let thread_id = state.thread_id.clone();
                            let turn_id = provider_turn_id.clone();
                            let unsafe_tail =
                                args.iter().any(|arg| arg == "--unsafe-after-late-usage");
                            let active_goal = args.iter().any(|arg| arg == "--late-active-goal");
                            let clear_goal = args.iter().any(|arg| arg == "--late-goal-cleared");
                            let duplicate_burst = args
                                .iter()
                                .any(|arg| arg == "--late-accounting-duplicate-burst");
                            thread::spawn(move || {
                                let deadline = std::time::Instant::now() + TEST_GATE_TIMEOUT;
                                while !gate.is_file() && std::time::Instant::now() < deadline {
                                    thread::sleep(Duration::from_millis(1));
                                }
                                if gate.is_file() {
                                    if active_goal || clear_goal {
                                        let method = if clear_goal {
                                            "thread/goal/cleared"
                                        } else {
                                            "thread/goal/updated"
                                        };
                                        let goal = if clear_goal {
                                            Value::Null
                                        } else {
                                            json!({"objective":"Continue work","status":"active"})
                                        };
                                        let _ = send(
                                            json!({"method":method,"params":{"threadId":thread_id,"goal":goal}}),
                                        );
                                        let _ = fs::write(gate.with_extension("sent"), "sent");
                                        return;
                                    }
                                    if duplicate_burst {
                                        for _ in 0..33 {
                                            let _ = send(
                                                json!({"method":"thread/tokenUsage/updated","params":{"threadId":thread_id,"turnId":turn_id,"tokenUsage":{"total":{"inputTokens":100,"outputTokens":10}}}}),
                                            );
                                        }
                                    }
                                    let _ = send(
                                        json!({"method":"thread/tokenUsage/updated","params":{"threadId":thread_id,"turnId":turn_id,
                                    "tokenUsage":{"total":{"inputTokens":120,"outputTokens":12},"last":{"inputTokens":20,"outputTokens":2}}}}),
                                    );
                                    if unsafe_tail {
                                        let _ = send(
                                            json!({"method":"turn/started","params":{"threadId":thread_id,"turn":{"id":"unsafe-next-turn"}}}),
                                        );
                                    }
                                }
                            });
                        }
                    }
                    if emit_post_completion_warning {
                        send(json!({
                            "method": "warning",
                            "params": {"message": "provider remained live after terminal"}
                        }))?;
                    }
                    if emit_post_completion_passive_statuses {
                        for notification in [
                            json!({
                                "method": "thread/tokenUsage/updated",
                                "params": {"threadId": state.thread_id, "turnId": provider_turn_id,
                                    "tokenUsage": {"total": {"inputTokens": if args.iter().any(|arg| arg == "--warm-tail-accounting") && state.next_turn > 1 {150} else {120}, "outputTokens": if args.iter().any(|arg| arg == "--warm-tail-accounting") && state.next_turn > 1 {15} else {12}},
                                        "last": {"inputTokens": 20, "outputTokens": 2}}}
                            }),
                            json!({
                                "method": "remoteControl/status/changed",
                                "params": {"status": "disabled", "environmentId": null}
                            }),
                            json!({
                                "method": "mcpServer/startupStatus/updated",
                                "params": {"name": "codex_apps", "status": "ready", "error": null}
                            }),
                            json!({
                                "method": "account/rateLimits/updated",
                                "params": {"rateLimits": {}}
                            }),
                            json!({
                                "method": "rawResponseItem/completed",
                                "params": {"threadId": state.thread_id, "turnId": provider_turn_id, "item": {"id": "raw-tail", "type": "reasoning"}}
                            }),
                            json!({
                                "method": "rawResponse/completed",
                                "params": {"threadId": state.thread_id, "turnId": provider_turn_id, "response": {"id": "response-tail"}}
                            }),
                            json!({
                                "method": "thread/goal/updated",
                                "params": {"threadId": state.thread_id, "goal": "finish the turn"}
                            }),
                            json!({
                                "method": "thread/goal/cleared",
                                "params": {"threadId": state.thread_id}
                            }),
                        ] {
                            send(notification)?;
                        }
                    }
                    if emit_post_completion_foreign_turn {
                        let gate = post_completion_notification_gate.clone();
                        let thread_id = state.thread_id.clone();
                        // Keep serving authoritative goal reads while the test waits
                        // for the completed turn before releasing the tail frame.
                        thread::spawn(move || {
                            let result = (|| -> io::Result<()> {
                                if let Some(gate) = gate.as_ref() {
                                    let deadline = std::time::Instant::now() + TEST_GATE_TIMEOUT;
                                    while !gate.is_file() {
                                        if std::time::Instant::now() >= deadline {
                                            return Err(io::Error::new(
                                                io::ErrorKind::TimedOut,
                                                "post-completion notification gate timed out",
                                            ));
                                        }
                                        thread::sleep(Duration::from_millis(1));
                                    }
                                }
                                send(json!({
                                    "method": "turn/started",
                                    "params": {"threadId": thread_id, "turn": {"id": "unowned-turn"}}
                                }))?;
                                if let Some(gate) = gate.as_ref() {
                                    fs::write(gate.with_extension("emitted"), b"emitted")?;
                                }
                                Ok(())
                            })();
                            if let Err(error) = result {
                                eprintln!("failed to emit post-completion foreign turn: {error}");
                            }
                        });
                    }
                    if fail_after_turn_completion {
                        if let Some(delay_ms) = fail_after_turn_completion_delay_ms {
                            thread::sleep(Duration::from_millis(delay_ms));
                            // Make the post-terminal liveness observation
                            // deterministic even when parallel tests delay the
                            // controller's next poll until after this process
                            // exits.
                            send(json!({
                                "method": "warning",
                                "params": {"message": "provider remained live after terminal"}
                            }))?;
                        }
                        return Err("configured failure after turn completion".into());
                    }
                    if exit_after_turn_completion {
                        return Ok(());
                    }
                }
            }
            "turn/steer" => {
                send(json!({"id": id, "result": {"accepted": true}}))?;
                if consume_steer {
                    for method in ["item/started", "item/completed"] {
                        send(json!({
                            "method": method,
                            "params": {
                                "threadId": state.thread_id,
                                "turnId": state.active_turn_id,
                                "item": {"id": "steered-user-message-1", "type": "userMessage", "content": []}
                            }
                        }))?;
                    }
                }
                if linger_after_turn_start {
                    send(json!({
                        "method": "item/completed",
                        "params": {
                            "threadId": state.thread_id,
                            "turnId": state.active_turn_id,
                            "item": {
                                "id": "steering-acknowledgement-1",
                                "type": "steering_acknowledgement",
                                "status": "completed"
                            }
                        }
                    }))?;
                }
            }
            "turn/interrupt" => {
                interrupt_count += 1;
                if ignore_repeated_interrupt && interrupt_count > 1 {
                    continue;
                }
                if fail_first_interrupt && interrupt_count == 1 {
                    send(json!({
                        "id": id,
                        "error": {"code": -32001, "message": "configured interrupt failure"}
                    }))?;
                } else {
                    send(json!({"id": id, "result": {"accepted": true}}))?;
                    if flood_runtime_requests_on_interrupt {
                        send_runtime_request_flood(
                            &state,
                            interrupt_count,
                            160,
                            "Where should we deploy?",
                        )?;
                    }
                    if flood_large_runtime_requests_on_interrupt {
                        let question = "x".repeat(2 * 1024 * 1024);
                        send_runtime_request_flood(&state, interrupt_count, 3, &question)?;
                    }
                    if !accept_interrupt_without_terminal
                        && !(accept_interrupt_without_terminal_once
                            && interrupt_count == if fail_first_interrupt { 2 } else { 1 })
                    {
                        if let Some(delay_ms) = interrupt_terminal_delay_ms {
                            if !delayed_interrupt_terminal_scheduled {
                                delayed_interrupt_terminal_scheduled = true;
                                let delayed_state_path = state_path.clone();
                                let mut delayed_state = state.clone();
                                thread::spawn(move || {
                                    thread::sleep(Duration::from_millis(delay_ms));
                                    if let Err(error) = finish_turn(
                                        &delayed_state_path,
                                        &mut delayed_state,
                                        "interrupted",
                                    ) {
                                        eprintln!(
                                            "failed to emit delayed interrupt terminal: {error}"
                                        );
                                    }
                                });
                            }
                        } else {
                            finish_turn(&state_path, &mut state, "interrupted")?;
                        }
                    }
                }
            }
            _ if id.is_some() => send(json!({
                "id": id,
                "error": {"code": -32601, "message": format!("unsupported fake method {method}")}
            }))?,
            _ => {}
        }
    }
    Ok(())
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("fake-codex-app-server: {error}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod state_persistence_tests {
    use super::*;

    struct StateFixture(PathBuf);

    impl StateFixture {
        fn new() -> Self {
            let root =
                std::env::temp_dir().join(format!("fake-codex-state-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&root).unwrap();
            Self(root)
        }

        fn path(&self) -> PathBuf {
            self.0.join("state.json")
        }
    }

    impl Drop for StateFixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn active_state() -> FakeState {
        FakeState {
            thread_id: "test-thread".to_owned(),
            active_turn_id: Some("provider-turn-1".to_owned()),
            next_turn: 1,
            goal: None,
        }
    }

    #[test]
    fn failed_partial_state_write_preserves_the_previous_turn_counter() {
        let fixture = StateFixture::new();
        let path = fixture.path();
        let previous = active_state();
        save_state(&path, &previous).unwrap();
        let previous_bytes = fs::read(&path).unwrap();
        let mut next = previous.clone();
        next.next_turn = 2;
        let failure = save_state_with_write(&path, &next, |target, _| {
            fs::write(target, b"{")?;
            Err(io::Error::other("injected interrupted fixture write"))
        });
        assert!(failure.is_err());
        assert_eq!(fs::read(&path).unwrap(), previous_bytes);
        assert_eq!(load_state(&path).unwrap().next_turn, 1);
        assert_eq!(fs::read_dir(&fixture.0).unwrap().count(), 1);
    }

    #[test]
    fn malformed_existing_state_does_not_reset_the_provider_turn_counter() {
        let fixture = StateFixture::new();
        let path = fixture.path();
        assert_eq!(load_state(&path).unwrap().next_turn, 0);
        fs::write(&path, b"{").unwrap();
        assert!(load_state(&path).is_err());
    }

    #[test]
    fn terminal_notification_observes_already_persisted_settled_state() {
        let fixture = StateFixture::new();
        let path = fixture.path();
        let mut state = active_state();
        save_state(&path, &state).unwrap();
        let mut terminal_count = 0;
        finish_turn_with_send(&path, &mut state, "completed", |message| {
            if message.get("method").and_then(Value::as_str) == Some("turn/completed") {
                let persisted = load_state(&path)?;
                assert_eq!(persisted.next_turn, 1);
                assert!(persisted.active_turn_id.is_none());
                assert_eq!(
                    message.pointer("/params/turn/id"),
                    Some(&json!("provider-turn-1"))
                );
                terminal_count += 1;
            }
            Ok(())
        })
        .unwrap();
        assert_eq!(terminal_count, 1);
    }

    #[test]
    fn settled_split_suffix_persists_before_output_even_when_the_first_write_fails() {
        let fixture = StateFixture::new();
        let path = fixture.path();
        let mut state = active_state();
        save_state(&path, &state).unwrap();
        let failure = finish_split_event_turn_with_send(
            &path,
            &mut state,
            1024,
            Some("settled-before-output"),
            |message| {
                assert_eq!(message["method"], "item/agentMessage/delta");
                assert_eq!(message["params"]["turnId"], "provider-turn-1");
                let persisted = load_state(&path)?;
                assert!(persisted.active_turn_id.is_none());
                assert_eq!(persisted.next_turn, 1);
                Err(io::Error::new(
                    io::ErrorKind::BrokenPipe,
                    "injected suffix write failure",
                ))
            },
        );
        assert_eq!(failure.unwrap_err().kind(), io::ErrorKind::BrokenPipe);
        assert!(load_state(&path).unwrap().active_turn_id.is_none());
    }

    #[test]
    fn active_split_suffix_retains_the_original_work_without_a_terminal_claim() {
        let fixture = StateFixture::new();
        let path = fixture.path();
        let mut state = active_state();
        save_state(&path, &state).unwrap();
        let original = fs::read(&path).unwrap();
        let mut messages = Vec::new();
        finish_split_event_turn_with_send(
            &path,
            &mut state,
            1024,
            Some("active-after-output"),
            |message| {
                messages.push(message);
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(messages.len(), 1024);
        assert!(messages
            .iter()
            .all(|message| message["method"] == "item/agentMessage/delta"
                && message["params"]["turnId"] == "provider-turn-1"));
        assert_eq!(fs::read(&path).unwrap(), original);
        assert_eq!(state.active_turn_id.as_deref(), Some("provider-turn-1"));
        assert_eq!(state.next_turn, 1);
    }

    #[test]
    fn settled_split_suffix_keeps_the_original_identity_and_terminal_after_all_output() {
        let fixture = StateFixture::new();
        let path = fixture.path();
        let mut state = active_state();
        state.active_turn_id = Some("provider-turn-7".to_owned());
        state.next_turn = 7;
        save_state(&path, &state).unwrap();
        let mut messages = Vec::new();
        finish_split_event_turn_with_send(
            &path,
            &mut state,
            1024,
            Some("settled-before-output"),
            |message| {
                assert!(load_state(&path)?.active_turn_id.is_none());
                messages.push(message);
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(messages.len(), 1027);
        assert!(messages[..1024]
            .iter()
            .all(|message| message["method"] == "item/agentMessage/delta"
                && message["params"]["turnId"] == "provider-turn-7"));
        assert_eq!(messages.last().unwrap()["method"], "turn/completed");
        assert_eq!(
            messages.last().unwrap()["params"]["turn"]["id"],
            "provider-turn-7"
        );
        assert_eq!(
            messages.last().unwrap()["params"]["turn"]["status"],
            "completed"
        );
        assert_eq!(load_state(&path).unwrap().next_turn, 7);
    }
}
