use super::*;

fn closed_turn_bridge_with_pending_call(call_id: &str) -> ProviderToolBridge {
    let operation = crate::provider_bridge::AuthorizedTool {
        operation_id: "get_task_context".to_owned(),
        version: 1,
        description: "Read the active task context.".to_owned(),
        input_schema: json!({"type": "object"}),
        response_schema: json!({"type": "object"}),
    };
    let mut bridge = ProviderToolBridge::default();
    bridge
        .prepare(AuthorizedToolSet {
            schema: TOOL_SET_SCHEMA.to_owned(),
            schema_version: 1,
            catalog_digest: authorized_tool_catalog_digest(std::slice::from_ref(&operation))
                .unwrap(),
            operations: vec![operation],
        })
        .unwrap();
    bridge
        .begin_call(call_id.to_owned(), "get_task_context".to_owned(), json!({}))
        .unwrap();
    bridge.settle_turn("provider_turn_terminated").unwrap();
    bridge
}

fn codex_script_config(script: &str) -> CodexProviderConfig {
    CodexProviderConfig {
        provider: "codex".to_owned(),
        driver: "codex_app_server".to_owned(),
        provider_version: "test".to_owned(),
        command: PathBuf::from("/bin/sh"),
        args: vec!["-c".to_owned(), script.to_owned()],
        cwd: std::env::current_dir()
            .unwrap()
            .to_string_lossy()
            .into_owned(),
        model: None,
        provider_session_id: None,
        instructions: String::new(),
        approval_policy: "never".to_owned(),
        externally_sandboxed: false,
        read_only: false,
        include_skill_instructions: None,
        conversation_mode: None,
    }
}

#[test]
fn start_turn_keeps_blocking_unclosed_pending_tool_calls() {
    let operation = crate::provider_bridge::AuthorizedTool {
        operation_id: "get_task_context".to_owned(),
        version: 1,
        description: "Read the active task context.".to_owned(),
        input_schema: json!({"type": "object"}),
        response_schema: json!({"type": "object"}),
    };
    let mut bridge = ProviderToolBridge::default();
    bridge
        .prepare(AuthorizedToolSet {
            schema: TOOL_SET_SCHEMA.to_owned(),
            schema_version: 1,
            catalog_digest: authorized_tool_catalog_digest(std::slice::from_ref(&operation))
                .unwrap(),
            operations: vec![operation],
        })
        .unwrap();
    bridge
        .begin_call(
            "unclosed-call".to_owned(),
            "get_task_context".to_owned(),
            json!({}),
        )
        .unwrap();
    assert!(!bridge.turn_closed());

    let state = CodexProviderState::new(codex_script_config(""), None, bridge);
    let mut executor = CodexCommandExecutor::new(PathBuf::from("unused-test-state"));
    executor.state = Some(state);
    executor.restore_checked = true;

    let error = executor
        .start_turn(&json!({"text": "Must not start while turn_closed is false."}))
        .expect_err("an active unclosed pending tool call must still block start_turn");
    assert!(error
        .to_string()
        .contains("Codex semantic tool receipts could not prepare the next turn"));
    assert_eq!(
        executor
            .state
            .as_ref()
            .unwrap()
            .tool_bridge
            .pending_calls()
            .count(),
        1
    );
}

#[cfg(unix)]
#[test]
fn start_turn_expires_closed_turn_calls_and_preserves_accounting() {
    let directory = std::env::temp_dir().join(format!(
        "paperclip-codex-start-turn-expire-{}",
        uuid::Uuid::new_v4()
    ));
    fs::create_dir_all(&directory).unwrap();
    let script = r#"
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*) printf '%s\n' '{"id":1,"result":{}}' ;;
    *'"method":"thread/start"'*) printf '%s\n' '{"id":2,"result":{"thread":{"id":"thread-expire"}}}' ;;
    *'"method":"thread/goal/get"'*) printf '%s\n' '{"id":3,"result":{"goal":null}}' ;;
    *'"method":"turn/start"'*)
      id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
      printf '{"id":%s,"result":{"turn":{"id":"turn-2","status":"inProgress"}}}\n' "$id"
      ;;
  esac
done
"#;
    let bridge = closed_turn_bridge_with_pending_call("closed-turn-call");
    let state = CodexProviderState::new(codex_script_config(script), None, bridge);
    let mut executor = CodexCommandExecutor::new(&directory);
    executor.state = Some(state);
    executor.restore_checked = true;

    let started = executor
        .start_turn(&json!({"text": "Continue after closed turn."}))
        .expect("closed-turn pending call expires cleanly before next turn");
    assert_eq!(started.result["status"], "accepted");
    let polled = executor.poll_events().unwrap();
    let diagnostic = polled
        .iter()
        .find(|event| {
            event.event_type == "harness.diagnostic" && event.payload["code"] == EXPIRED_RESULT_CODE
        })
        .map(|event| event.payload.clone())
        .expect("diagnostic queued durably");
    assert_eq!(
        diagnostic["calls"],
        json!([{"callId": "closed-turn-call", "operationId": "get_task_context"}])
    );
    let bridge = &mut executor.state.as_mut().unwrap().tool_bridge;
    assert_eq!(bridge.pending_calls().count(), 0);
    assert!(!bridge.turn_closed());
    assert_eq!(bridge.retained_result_bytes_for_test(), 0);
    assert!(bridge.has_completed_call("closed-turn-call"));
    assert!(bridge
        .begin_call(
            "closed-turn-call".to_owned(),
            "get_task_context".to_owned(),
            json!({}),
        )
        .is_err());

    if let Some(mut provider) = executor.provider.take() {
        let _ = provider.shutdown();
    }
    fs::remove_dir_all(directory).unwrap();
}

#[cfg(unix)]
#[test]
fn start_turn_failure_preserves_expired_closed_turn_diagnostic_on_disk_and_memory() {
    let directory = std::env::temp_dir().join(format!(
        "paperclip-codex-start-turn-fail-expire-{}",
        uuid::Uuid::new_v4()
    ));
    fs::create_dir_all(&directory).unwrap();
    let script = r#"
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*) printf '%s\n' '{"id":1,"result":{}}' ;;
    *'"method":"thread/start"'*) printf '%s\n' '{"id":2,"result":{"thread":{"id":"thread-expire-fail"}}}' ;;
    *'"method":"thread/goal/get"'*) printf '%s\n' '{"id":3,"result":{"goal":null}}' ;;
    *'"method":"turn/start"'*)
      id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
      printf '{"id":%s,"error":{"code":-32000,"message":"simulated turn/start rejection"}}\n' "$id"
      ;;
  esac
done
"#;
    let bridge = closed_turn_bridge_with_pending_call("failed-turn-start-call");
    let state = CodexProviderState::new(codex_script_config(script), None, bridge);
    let mut executor = CodexCommandExecutor::new(&directory);
    executor.persist_state(&state).unwrap();
    executor.state = Some(state);
    executor.restore_checked = true;

    let error = executor
        .start_turn(&json!({"text": "Fail during provider turn/start."}))
        .expect_err("simulated provider turn/start failure should return Err");
    assert!(error.to_string().contains("Codex turn/start failed"));

    let in_memory_events = executor.retained_events().unwrap();
    assert!(in_memory_events.iter().any(|event| {
        event.event_type == "harness.diagnostic"
            && event.payload["code"] == EXPIRED_RESULT_CODE
            && event.payload["calls"]
                == json!([{"callId": "failed-turn-start-call", "operationId": "get_task_context"}])
    }));
    let in_memory_bridge = &executor.state.as_ref().unwrap().tool_bridge;
    assert_eq!(in_memory_bridge.pending_calls().count(), 0);
    assert!(!in_memory_bridge.turn_closed());
    assert!(in_memory_bridge.has_completed_call("failed-turn-start-call"));

    if let Some(mut provider) = executor.provider.take() {
        let _ = provider.shutdown();
    }
    drop(executor);

    let mut reloaded = CodexCommandExecutor::new(&directory);
    reloaded.load_state_without_provider().unwrap();
    let persisted_events = reloaded.retained_events().unwrap();
    assert!(persisted_events.iter().any(|event| {
        event.event_type == "harness.diagnostic"
            && event.payload["code"] == EXPIRED_RESULT_CODE
            && event.payload["calls"]
                == json!([{"callId": "failed-turn-start-call", "operationId": "get_task_context"}])
    }));
    let persisted_bridge = &reloaded.state.as_ref().unwrap().tool_bridge;
    assert_eq!(persisted_bridge.pending_calls().count(), 0);
    assert!(!persisted_bridge.turn_closed());
    assert!(persisted_bridge.has_completed_call("failed-turn-start-call"));

    fs::remove_dir_all(directory).unwrap();
}
