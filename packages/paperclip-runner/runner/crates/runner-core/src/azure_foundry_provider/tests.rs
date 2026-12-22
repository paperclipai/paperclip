use super::*;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};

#[derive(Clone, Debug)]
struct CapturedRequest {
    path: String,
    headers: String,
    body: Value,
}

fn spawn_fake_foundry(
    responses: Vec<(&'static str, String)>,
) -> (String, Arc<Mutex<Vec<CapturedRequest>>>, JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    let addr = listener.local_addr().expect("local addr");
    let captured = Arc::new(Mutex::new(Vec::new()));
    let captured_clone = Arc::clone(&captured);
    let handle = thread::spawn(move || {
        for (content_type, body_text) in responses {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut buf = Vec::new();
            let mut chunk = [0_u8; 4096];
            let mut header_end = None;
            let mut content_length = 0_usize;
            loop {
                let n = stream.read(&mut chunk).expect("read");
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&chunk[..n]);
                if header_end.is_none() {
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        header_end = Some(pos + 4);
                        let head = String::from_utf8_lossy(&buf[..pos]);
                        for line in head.lines() {
                            if let Some((k, v)) = line.split_once(':') {
                                if k.eq_ignore_ascii_case("content-length") {
                                    content_length = v.trim().parse().unwrap_or(0);
                                }
                            }
                        }
                    }
                }
                if let Some(end) = header_end {
                    if buf.len() >= end + content_length {
                        break;
                    }
                }
            }
            let end = header_end.unwrap_or(buf.len());
            let head = String::from_utf8_lossy(&buf[..end]).into_owned();
            let path = head
                .lines()
                .next()
                .and_then(|l| l.split_whitespace().nth(1))
                .unwrap_or("")
                .to_owned();
            let req_body: Value = serde_json::from_slice(&buf[end..]).unwrap_or_else(|_| json!({}));
            captured_clone.lock().unwrap().push(CapturedRequest {
                path,
                headers: head,
                body: req_body,
            });
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body_text.len(),
                body_text
            );
            stream.write_all(response.as_bytes()).expect("write");
        }
    });
    (
        format!("http://127.0.0.1:{}/api/projects/demo-proj", addr.port()),
        captured,
        handle,
    )
}

fn drain_turn(provider: &mut AzureFoundryProvider) -> Vec<ProviderEvent> {
    let mut events = Vec::new();
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while std::time::Instant::now() < deadline {
        if let Some(event) = provider.poll().expect("poll") {
            let done = matches!(
                &event,
                ProviderEvent::Notification { method, .. } if method == "turn/completed"
            );
            events.push(event);
            if done {
                break;
            }
        } else {
            thread::sleep(Duration::from_millis(5));
        }
    }
    events
}

fn base_config(endpoint: String, protocol: &str) -> AzureFoundryProviderConfig {
    AzureFoundryProviderConfig {
        profile_id: "foundry-prof-1".to_owned(),
        connection_id: "11111111-1111-4111-8111-111111111111".to_owned(),
        project_endpoint: endpoint,
        agent_name: "triage-bot".to_owned(),
        agent_version: Some("3".to_owned()),
        protocol: protocol.to_owned(),
        foundry_portal_url: Some(
            "https://ai.azure.com/foundryProject/demo-proj/agents/triage-bot".to_owned(),
        ),
        enable_paperclip_mcp: false,
        max_estimated_session_cost_usd: 5.0,
        company_context_instructions: "Follow Paperclip release policy.".to_owned(),
        instructions: String::new(),
        runtime_context: None,
    }
}

#[test]
fn responses_sse_streams_deltas_and_preserves_multiturn_conversation_id() {
    let sse_turn_1 = concat!(
        "event: response.output_text.delta\n",
        "data: {\"type\":\"response.output_text.delta\",\"delta\":\"Hello \"}\n\n",
        "event: response.output_text.delta\n",
        "data: {\"type\":\"response.output_text.delta\",\"delta\":\"world!\"}\n\n",
        "event: response.completed\n",
        "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_1\",\"conversation\":{\"id\":\"conv_abc\"},\"output\":[{\"content\":[{\"text\":\"Hello world!\"}]}],\"usage\":{\"input_tokens\":120,\"output_tokens\":30}}}\n\n",
    );
    let sse_turn_2 = concat!(
        "event: response.output_text.delta\n",
        "data: {\"type\":\"response.output_text.delta\",\"delta\":\"Follow-up done.\"}\n\n",
        "event: response.completed\n",
        "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_2\",\"conversation\":{\"id\":\"conv_abc\"},\"usage\":{\"input_tokens\":80,\"output_tokens\":20}}}\n\n",
    );
    let (endpoint, captured, handle) = spawn_fake_foundry(vec![
        ("application/json", json!({ "id": "conv_abc" }).to_string()),
        ("text/event-stream", sse_turn_1.to_owned()),
        ("text/event-stream", sse_turn_2.to_owned()),
    ]);

    let cfg = base_config(endpoint, "responses");
    let mut provider = AzureFoundryProvider::start_with_credentials(
        &cfg,
        SensitiveCredential("entra-token-xyz".to_owned()),
        FoundryAuthMode::Bearer,
        None,
        None,
        None,
        true,
    )
    .expect("start");

    provider
        .start_turn("Summarize open bugs", "", "turn-1")
        .expect("turn 1");
    let events_1 = drain_turn(&mut provider);
    assert_eq!(provider.provider_session_id(), Some("conv:conv_abc"));
    assert!(events_1.iter().any(|ev| matches!(
        ev,
        ProviderEvent::Notification { method, params }
            if method == "item/agentMessage/delta" && params["delta"] == "Hello "
    )));
    assert!(events_1.iter().any(|ev| matches!(
        ev,
        ProviderEvent::Notification { method, params }
            if method == "item/completed" && params["item"]["text"] == "Hello world!"
    )));
    assert!(events_1.iter().any(|ev| matches!(
        ev,
        ProviderEvent::Notification { method, params }
            if method == "turn/completed" && params["turn"]["status"] == "completed"
    )));

    // Second turn resumes with conversation=conv_abc!
    let persisted_session = provider.provider_session_id().unwrap().to_owned();
    let persisted_usage = provider.usage_snapshot();
    let mut resumed = AzureFoundryProvider::start_with_credentials(
        &cfg,
        SensitiveCredential("entra-token-xyz".to_owned()),
        FoundryAuthMode::Bearer,
        None,
        Some(&persisted_session),
        persisted_usage.as_ref(),
        true,
    )
    .expect("resume");
    resumed
        .start_turn("Now prioritize them", "", "turn-2")
        .expect("turn 2");
    let events_2 = drain_turn(&mut resumed);
    assert!(events_2.iter().any(|ev| matches!(
        ev,
        ProviderEvent::Notification { method, params }
            if method == "item/completed" && params["item"]["text"] == "Follow-up done."
    )));
    assert_eq!(resumed.model_request_count(), Some(2));
    let final_usage = resumed.usage_snapshot().unwrap();
    assert_eq!(final_usage["inputTokens"], 200);
    assert_eq!(final_usage["outputTokens"], 50);

    handle.join().expect("server thread");
    let reqs = captured.lock().unwrap();
    assert_eq!(reqs.len(), 3);
    assert_eq!(
        reqs[0].path,
        "/api/projects/demo-proj/openai/v1/conversations"
    );
    assert_eq!(
        reqs[1].path,
        "/api/projects/demo-proj/agents/triage-bot/endpoint/protocols/openai/responses?api-version=v1"
    );
    assert!(
        reqs[1]
            .headers
            .contains("authorization: Bearer entra-token-xyz")
            || reqs[1]
                .headers
                .contains("Authorization: Bearer entra-token-xyz")
    );
    assert_eq!(reqs[1].body["conversation"], "conv_abc");
    assert_eq!(reqs[2].body["conversation"], "conv_abc");
}

#[test]
fn a2a_jsonrpc_sends_version_header_and_persists_context_id() {
    let resp_1 = json!({
        "jsonrpc": "2.0",
        "id": "turn-1",
        "result": {
            "contextId": "ctx-999",
            "status": {
                "state": "completed",
                "message": {
                    "role": "agent",
                    "parts": [{ "kind": "text", "text": "A2A reply one" }]
                }
            }
        }
    })
    .to_string();
    let resp_2 = json!({
        "jsonrpc": "2.0",
        "id": "turn-2",
        "result": {
            "contextId": "ctx-999",
            "artifacts": [{ "parts": [{ "kind": "text", "text": "A2A reply two" }] }]
        }
    })
    .to_string();
    let (endpoint, captured, handle) = spawn_fake_foundry(vec![
        ("application/json", resp_1),
        ("application/json", resp_2),
    ]);
    let cfg = base_config(endpoint, "a2a");
    let mut provider = AzureFoundryProvider::start_with_credentials(
        &cfg,
        SensitiveCredential("a2a-token".to_owned()),
        FoundryAuthMode::Bearer,
        None,
        None,
        None,
        true,
    )
    .expect("start");
    provider
        .start_turn("Hello A2A", "", "turn-1")
        .expect("turn 1");
    let ev1 = drain_turn(&mut provider);
    assert_eq!(provider.provider_session_id(), Some("a2a:ctx-999"));
    assert!(ev1.iter().any(|ev| matches!(
        ev,
        ProviderEvent::Notification { method, params }
            if method == "item/completed" && params["item"]["text"] == "A2A reply one"
    )));

    provider
        .start_turn("Second A2A turn", "", "turn-2")
        .expect("turn 2");
    let ev2 = drain_turn(&mut provider);
    assert!(ev2.iter().any(|ev| matches!(
        ev,
        ProviderEvent::Notification { method, params }
            if method == "item/completed" && params["item"]["text"] == "A2A reply two"
    )));

    handle.join().expect("server thread");
    let reqs = captured.lock().unwrap();
    assert_eq!(
        reqs[0].path,
        "/api/projects/demo-proj/agents/triage-bot/endpoint/protocols/a2a"
    );
    assert!(reqs[0]
        .headers
        .to_ascii_lowercase()
        .contains("a2a-version: 1.0"));
    assert!(reqs[0]
        .headers
        .to_ascii_lowercase()
        .contains("foundry-features: a2aagents=v1preview"));
    assert_eq!(reqs[0].body["method"], "SendMessage");
    assert_eq!(reqs[0].body["params"]["message"]["role"], "ROLE_USER");
    assert_eq!(
        reqs[0].body["params"]["configuration"]["returnImmediately"],
        false
    );
    assert!(reqs[0].body.pointer("/params/message/contextId").is_none());
    assert_eq!(reqs[1].body["params"]["message"]["contextId"], "ctx-999");
}

#[test]
fn mcp_tool_is_attached_only_for_public_https_urls() {
    let mut cfg = base_config(
        "https://demo.services.ai.azure.com/api/projects/p1".to_owned(),
        "responses",
    );
    cfg.enable_paperclip_mcp = true;

    let local_mcp = TransientMcpBinding {
        url: "http://127.0.0.1:3100/api/mcp/foundry-runs/tok123".to_owned(),
        bearer_token: "secret-run-tok".to_owned(),
    };
    let local_body = build_responses_request_body(
        &cfg,
        &FoundrySessionRef::Pending("p".to_owned()),
        "Check task",
        Some(&local_mcp),
    );
    assert!(
        local_body.get("tools").is_none(),
        "localhost MCP URL must NOT be sent in OpenAI Responses tools[]"
    );

    let public_mcp = TransientMcpBinding {
        url: "https://paperclip.example.com/api/mcp/foundry-runs/tok123".to_owned(),
        bearer_token: "secret-run-tok".to_owned(),
    };
    let public_body = build_responses_request_body(
        &cfg,
        &FoundrySessionRef::Pending("p".to_owned()),
        "Check task",
        Some(&public_mcp),
    );
    assert_eq!(public_body["tools"][0]["type"], "mcp");
    assert_eq!(public_body["tools"][0]["server_label"], "paperclip");
    assert_eq!(
        public_body["tools"][0]["server_url"],
        "https://paperclip.example.com/api/mcp/foundry-runs/tok123"
    );
    assert_eq!(
        public_body["tools"][0]["headers"]["Authorization"],
        "Bearer secret-run-tok"
    );
}

#[test]
fn rejects_non_azure_foundry_endpoints() {
    assert!(is_valid_foundry_project_endpoint(
        "https://myacct.services.ai.azure.com/api/projects/myproj",
        false
    ));
    assert!(!is_valid_foundry_project_endpoint(
        "https://evil.example.com/api/projects/myproj",
        false
    ));
    assert!(!is_valid_foundry_project_endpoint(
        "http://127.0.0.1:8080/api/projects/myproj",
        false
    ));
    assert!(is_valid_foundry_project_endpoint(
        "http://127.0.0.1:8080/api/projects/myproj",
        true
    ));
}

#[test]
fn managed_backend_tier0_completes_without_paperclip_finish_and_excludes_secrets() {
    use crate::durable::{Command, CommandExecutor, DurableRunnerConfig};
    use crate::managed_provider_backend::{
        ManagedProviderCommandExecutor, MANAGED_PROVIDER_STATE_FILE,
    };

    let sse = concat!(
        "event: response.output_text.delta\n",
        "data: {\"type\":\"response.output_text.delta\",\"delta\":\"Triaged 3 issues.\"}\n\n",
        "event: response.completed\n",
        "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_t0\",\"conversation\":{\"id\":\"conv_t0\"},\"usage\":{\"input_tokens\":50,\"output_tokens\":10}}}\n\n",
    );
    let (endpoint, _captured, handle) = spawn_fake_foundry(vec![
        ("application/json", json!({ "id": "conv_t0" }).to_string()),
        ("text/event-stream", sse.to_owned()),
    ]);

    let dir = std::env::temp_dir().join(format!("pc-foundry-t0-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).expect("mkdir");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).expect("chmod");
    }

    // Inject transient bearer token via env only for this test; verify it never lands on disk.
    let secret_token = format!("entra-secret-{}", Uuid::new_v4());
    std::env::set_var("AZURE_FOUNDRY_BEARER_TOKEN", &secret_token);

    let runner_config = DurableRunnerConfig {
        connect_url: "ws://127.0.0.1/runner".to_owned(),
        ca_bundle_path: None,
        state_dir: dir.clone(),
        runner_instance_id: "runner-t0-1".to_owned(),
        environment_lease_id: "lease-t0-1".to_owned(),
        run_id: "run-t0-1".to_owned(),
        normalized_session_id: "sess-t0-1".to_owned(),
        turn_id: "turn-t0-1".to_owned(),
        item_id: "item-t0-1".to_owned(),
        runner_version: "0.0.0".to_owned(),
        runner_digest: "sha256:test".to_owned(),
        acpx_launch_profile: None,
        opencode_launch_profile: None,
        cursor_cloud_launch_profile: None,
        max_outbox_bytes: 1024 * 1024,
        p0_reserve_bytes: 64 * 1024,
        max_frame_bytes: 1024 * 1024,
        reconnect_delay: Duration::from_millis(1),
        reconnect_grace: None,
        max_runtime: Duration::from_secs(60),
        turn_scoped: false,
        controller_silence: crate::durable::DEFAULT_CONTROLLER_SILENCE,
    };
    let make_cmd = |seq: u64, command_type: &str, payload: Value| Command {
        schema: "paperclip.prp.command.v1".to_owned(),
        command_id: format!("c{seq}"),
        controller_seq: seq,
        command_type: command_type.to_owned(),
        issued_at: "2026-09-01T00:00:00.000Z".to_owned(),
        deadline_at: None,
        precondition: None,
        payload,
    };
    let mut exec = ManagedProviderCommandExecutor::with_runner_config(&dir, &runner_config);

    exec.execute(&make_cmd(
        1,
        "run.prepare",
        json!({
            "provider": {
                "kind": "azure_foundry",
                "profileId": "foundry-p1",
                "connectionId": "11111111-1111-4111-8111-111111111111",
                "projectEndpoint": endpoint,
                "agentName": "triage-bot",
                "agentVersion": "2",
                "protocol": "responses",
                "enablePaperclipMcp": false,
                "maxEstimatedSessionCostUsd": 5.0,
                "companyContextInstructions": "Be concise."
            },
            "completionContract": {
                "revision": "rev-1",
                "criterionIds": ["c1"]
            }
        }),
    ))
    .expect("run.prepare");

    exec.execute(&make_cmd(2, "session.open", json!({})))
        .expect("session.open");

    exec.execute(&make_cmd(
        3,
        "turn.start",
        json!({ "text": "Triage incoming issues" }),
    ))
    .expect("turn.start");

    let mut observed = Vec::new();
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while std::time::Instant::now() < deadline {
        let batch = exec.poll_events().expect("poll_events");
        if !batch.is_empty() {
            let count = batch.len();
            let saw_terminal = batch.iter().any(|ev| ev.event_type == "run.terminal");
            observed.extend(batch);
            exec.acknowledge_events(count).expect("ack");
            if saw_terminal {
                break;
            }
        } else {
            thread::sleep(Duration::from_millis(10));
        }
    }
    handle.join().expect("server thread");

    let proposed = observed
        .iter()
        .find(|ev| ev.event_type == "run.result.proposed")
        .expect("Tier 0 must synthesize run.result.proposed without paperclip_finish");
    assert_eq!(proposed.payload["reportedWorkDisposition"], "done");
    assert_eq!(proposed.payload["summary"], "Triaged 3 issues.");
    assert_eq!(
        proposed.payload["completionClaim"]["objectiveSatisfied"],
        true
    );

    let terminal = observed
        .iter()
        .find(|ev| ev.event_type == "run.terminal")
        .expect("run.terminal emitted");
    assert_eq!(terminal.payload["provider"], "azure_foundry");
    assert_eq!(terminal.payload["runTerminalState"], "succeeded");

    // Verify managed-provider-state.json saved providerSessionId and ZERO secrets.
    let disk_state =
        std::fs::read_to_string(dir.join(MANAGED_PROVIDER_STATE_FILE)).expect("read state");
    assert!(disk_state.contains("conv:conv_t0"));
    assert!(
        !disk_state.contains(&secret_token),
        "bearer token must never be persisted to managed-provider-state.json"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn cold_rotated_run_attach_reuses_foundry_conversation_and_allows_mcp_toggle() {
    use crate::durable::{Command, CommandExecutor, DurableRunnerConfig};
    use crate::managed_provider_backend::ManagedProviderCommandExecutor;

    let sse1 = concat!(
        "event: response.output_text.delta\n",
        "data: {\"type\":\"response.output_text.delta\",\"delta\":\"Stored COBALT-77.\"}\n\n",
        "event: response.completed\n",
        "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_turn1\",\"conversation\":{\"id\":\"conv_persist_1\"},\"usage\":{\"input_tokens\":20,\"output_tokens\":8}}}\n\n",
    );
    let sse2 = concat!(
        "event: response.output_text.delta\n",
        "data: {\"type\":\"response.output_text.delta\",\"delta\":\"You stored COBALT-77.\"}\n\n",
        "event: response.completed\n",
        "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_turn2\",\"conversation\":{\"id\":\"conv_persist_1\"},\"usage\":{\"input_tokens\":25,\"output_tokens\":10}}}\n\n",
    );
    let (endpoint, captured, handle) = spawn_fake_foundry(vec![
        (
            "application/json",
            json!({ "id": "conv_persist_1" }).to_string(),
        ),
        ("text/event-stream", sse1.to_owned()),
        ("text/event-stream", sse2.to_owned()),
    ]);

    let secret_token = format!("foundry-secret-{}", Uuid::new_v4());
    std::env::set_var("AZURE_FOUNDRY_BEARER_TOKEN", &secret_token);
    std::env::set_var("AZURE_FOUNDRY_AUTH_MODE", "entra_service_principal");
    std::env::set_var("PAPERCLIP_ALLOW_LOOPBACK_FOUNDRY_ENDPOINT", "1");

    let dir = std::env::temp_dir().join(format!("pc-foundry-rot-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).expect("mkdir");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).expect("chmod");
    }

    let make_cfg = |run_id: &str| DurableRunnerConfig {
        connect_url: "ws://127.0.0.1/runner".to_owned(),
        ca_bundle_path: None,
        state_dir: dir.clone(),
        runner_instance_id: "runner-rot-1".to_owned(),
        environment_lease_id: "lease-rot-1".to_owned(),
        run_id: run_id.to_owned(),
        normalized_session_id: "session-rot-1".to_owned(),
        turn_id: format!("turn-{run_id}"),
        item_id: format!("item-{run_id}"),
        runner_version: "0.0.0".to_owned(),
        runner_digest: "sha256:test".to_owned(),
        acpx_launch_profile: None,
        opencode_launch_profile: None,
        cursor_cloud_launch_profile: None,
        max_outbox_bytes: 1024 * 1024,
        p0_reserve_bytes: 64 * 1024,
        max_frame_bytes: 1024 * 1024,
        reconnect_delay: Duration::from_millis(1),
        reconnect_grace: None,
        max_runtime: Duration::from_secs(60),
        turn_scoped: false,
        controller_silence: crate::durable::DEFAULT_CONTROLLER_SILENCE,
    };
    let make_cmd = |seq: u64, command_type: &str, payload: Value| Command {
        schema: "paperclip.prp.command.v1".to_owned(),
        command_id: format!("cmd_{seq}"),
        controller_seq: seq,
        command_type: command_type.to_owned(),
        issued_at: "2026-09-01T00:00:00.000Z".to_owned(),
        deadline_at: None,
        precondition: None,
        payload,
    };

    // Run 1: prepare -> open -> turn.start -> drain
    {
        let mut exec1 =
            ManagedProviderCommandExecutor::with_runner_config(&dir, &make_cfg("run-1"));
        exec1
            .execute(&make_cmd(
                1,
                "run.prepare",
                json!({
                    "provider": {
                        "kind": "azure_foundry",
                        "profileId": "foundry-p1",
                        "connectionId": "11111111-1111-4111-8111-111111111111",
                        "projectEndpoint": endpoint,
                        "agentName": "triage-bot",
                        "agentVersion": "3",
                        "protocol": "responses",
                        "enablePaperclipMcp": false,
                        "maxEstimatedSessionCostUsd": 5.0,
                        "companyContextInstructions": "Turn 1 context",
                        "instructions": "Run 1 instructions"
                    },
                    "completionContract": { "revision": "rev-1", "criterionIds": ["c1"] }
                }),
            ))
            .expect("run1 prepare");
        exec1
            .execute(&make_cmd(2, "session.open", json!({})))
            .expect("run1 session.open");
        exec1
            .execute(&make_cmd(
                3,
                "turn.start",
                json!({ "text": "Remember COBALT-77" }),
            ))
            .expect("run1 turn.start");
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while std::time::Instant::now() < deadline {
            let batch = exec1.poll_events().expect("poll1");
            if !batch.is_empty() {
                let done = batch.iter().any(|ev| ev.event_type == "run.terminal");
                exec1.acknowledge_events(batch.len()).expect("ack1");
                if done {
                    break;
                }
            } else {
                thread::sleep(Duration::from_millis(10));
            }
        }
    }

    // Run 2 (cold rotated run_id = "run-2", enablePaperclipMcp toggled true, updated instructions):
    {
        let mut exec2 =
            ManagedProviderCommandExecutor::with_runner_config(&dir, &make_cfg("run-2"));
        // Commands before run.attach must be rejected under rotated run_id
        assert!(exec2
            .execute(&make_cmd(5, "turn.start", json!({ "text": "early" })))
            .is_err());

        let attach_res = exec2
            .execute(&make_cmd(
                6,
                "run.attach",
                json!({
                    "provider": {
                        "kind": "azure_foundry",
                        "profileId": "foundry-p1",
                        "connectionId": "11111111-1111-4111-8111-111111111111",
                        "projectEndpoint": endpoint,
                        "agentName": "triage-bot",
                        "agentVersion": "3",
                        "protocol": "responses",
                        "enablePaperclipMcp": true,
                        "maxEstimatedSessionCostUsd": 5.0,
                        "companyContextInstructions": "Turn 2 context",
                        "instructions": "Run 2 instructions"
                    },
                    "completionContract": { "revision": "rev-2", "criterionIds": ["c1"] }
                }),
            ))
            .expect("run2 run.attach");
        assert_eq!(attach_res.result["status"], "resumed");
        assert_eq!(
            attach_res.result["providerSessionId"],
            "conv:conv_persist_1"
        );

        exec2
            .execute(&make_cmd(
                7,
                "turn.start",
                json!({ "text": "What code did I store?" }),
            ))
            .expect("run2 turn.start");
        let mut observed2 = Vec::new();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while std::time::Instant::now() < deadline {
            let batch = exec2.poll_events().expect("poll2");
            if !batch.is_empty() {
                let done = batch.iter().any(|ev| ev.event_type == "run.terminal");
                let len = batch.len();
                observed2.extend(batch);
                exec2.acknowledge_events(len).expect("ack2");
                if done {
                    break;
                }
            } else {
                thread::sleep(Duration::from_millis(10));
            }
        }
        let proposed2 = observed2
            .iter()
            .find(|ev| ev.event_type == "run.result.proposed")
            .expect("run2 proposed");
        assert_eq!(proposed2.payload["summary"], "You stored COBALT-77.");
    }

    handle.join().expect("server thread");
    let reqs = captured.lock().unwrap();
    assert_eq!(
        reqs.len(),
        3,
        "must issue 1 conversation create + 2 turn responses"
    );
    assert_eq!(reqs[1].body["conversation"], "conv_persist_1");
    assert_eq!(reqs[2].body["conversation"], "conv_persist_1");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn unwraps_paperclip_native_model_envelope_to_clean_user_prompt_for_custom_foundry_agents() {
    let wake_envelope = json!({
        "schema": "paperclip.native-model-envelope.v3",
        "task": {
            "identifier": "FOU-10",
            "title": "Chat with Foundry Strategy Analyst",
            "prompt": "Paperclip task context:\nInternal coordinator markdown...\n\nLatest wake comment:\n```text\nRemember code COBALT-77 and reply in one short sentence.\n```\n\nUse this task context as the current assignment."
        }
    })
    .to_string();
    assert_eq!(
        turns::extract_clean_foundry_turn_input(&wake_envelope),
        "Remember code COBALT-77 and reply in one short sentence."
    );

    let task_envelope = json!({
        "schema": "paperclip.native-model-envelope.v3",
        "task": {
            "identifier": "FOU-11",
            "title": "Coordinate Q1 Foundry rollout",
            "description": "Call paperclip_create_subtask titled \"Audit Q1 Foundry latency metrics\".",
            "prompt": "Paperclip task context:\nInternal coordinator markdown..."
        }
    })
    .to_string();
    assert_eq!(
        turns::extract_clean_foundry_turn_input(&task_envelope),
        "Coordinate Q1 Foundry rollout\n\nCall paperclip_create_subtask titled \"Audit Q1 Foundry latency metrics\"."
    );

    // Real buildNativeModelEnvelope v3 shape omits task.description and carries task.prompt only.
    let v3_prompt_only_envelope = json!({
        "schema": "paperclip.native-model-envelope.v3",
        "requestedSkills": [],
        "task": {
            "identifier": "FOU-12",
            "title": "Investigate Foundry latency spike",
            "prompt": "Inspect p99 latency across East US 2 and propose remediation steps.",
            "workMode": "standard"
        },
        "workspace": { "cwd": "/tmp/ws" },
        "completionContract": {
            "revision": "rev-1",
            "objective": "Investigate Foundry latency spike",
            "criteria": [{ "id": "c1", "requirement": "Done" }]
        },
        "interactionResponses": []
    })
    .to_string();
    assert_eq!(
        turns::extract_clean_foundry_turn_input(&v3_prompt_only_envelope),
        "Investigate Foundry latency spike\n\nInspect p99 latency across East US 2 and propose remediation steps."
    );

    // User prose mentioning "Latest wake comment:" inline must never be truncated or corrupted.
    let inline_mention_envelope = json!({
        "schema": "paperclip.native-model-envelope.v3",
        "task": {
            "identifier": "FOU-13",
            "title": "Chat with Foundry Helper",
            "prompt": "Explain why the phrase \"Latest wake comment:\" appeared in our logs yesterday.",
            "workMode": "standard"
        }
    })
    .to_string();
    assert_eq!(
        turns::extract_clean_foundry_turn_input(&inline_mention_envelope),
        "Explain why the phrase \"Latest wake comment:\" appeared in our logs yesterday."
    );
}

#[test]
fn responses_sse_fails_on_incomplete_and_unexpected_eof_after_partial_delta() {
    let incomplete_sse = concat!(
        "event: response.output_text.delta\n",
        "data: {\"type\":\"response.output_text.delta\",\"delta\":\"Partial answer...\"}\n\n",
        "event: response.incomplete\n",
        "data: {\"type\":\"response.incomplete\",\"response\":{\"id\":\"resp_inc\",\"status\":\"incomplete\",\"incomplete_details\":{\"reason\":\"max_output_tokens\"}}}\n\n",
    );
    let truncated_eof_sse = concat!(
        "event: response.output_text.delta\n",
        "data: {\"type\":\"response.output_text.delta\",\"delta\":\"Cut off mid-stream\"}\n\n",
    );
    let (endpoint, _captured, handle) = spawn_fake_foundry(vec![
        ("application/json", json!({ "id": "conv_err" }).to_string()),
        ("text/event-stream", incomplete_sse.to_owned()),
        ("text/event-stream", truncated_eof_sse.to_owned()),
    ]);
    let cfg = base_config(endpoint, "responses");
    let mut provider = AzureFoundryProvider::start_with_credentials(
        &cfg,
        SensitiveCredential("tok".to_owned()),
        FoundryAuthMode::Bearer,
        None,
        None,
        None,
        true,
    )
    .expect("start");

    provider
        .start_turn("Turn 1", "", "turn-inc")
        .expect("start turn-inc");
    let ev_inc = drain_turn(&mut provider);
    assert!(ev_inc.iter().any(|ev| matches!(
        ev,
        ProviderEvent::Notification { method, params }
            if method == "turn/completed"
                && params["turn"]["status"] == "failed"
                && params["error"]["code"] == "azure_foundry_response_incomplete"
                && params["error"]["message"].as_str().unwrap_or("").contains("max_output_tokens")
    )));

    provider
        .start_turn("Turn 2", "", "turn-eof")
        .expect("start turn-eof");
    let ev_eof = drain_turn(&mut provider);
    assert!(ev_eof.iter().any(|ev| matches!(
        ev,
        ProviderEvent::Notification { method, params }
            if method == "turn/completed"
                && params["turn"]["status"] == "failed"
                && params["error"]["code"] == "azure_foundry_stream_incomplete"
    )));
    handle.join().expect("server thread");
}

#[test]
fn a2a_fails_on_non_completed_states_and_records_token_usage() {
    let failed_resp = json!({
        "jsonrpc": "2.0",
        "id": "turn-fail",
        "result": {
            "contextId": "ctx-a2a-1",
            "status": {
                "state": "TASK_STATE_FAILED",
                "message": {
                    "role": "agent",
                    "parts": [{ "kind": "text", "text": "Downstream tool crashed" }]
                }
            }
        }
    })
    .to_string();
    let input_req_resp = json!({
        "jsonrpc": "2.0",
        "id": "turn-input",
        "result": {
            "contextId": "ctx-a2a-1",
            "status": {
                "state": "input-required",
                "message": {
                    "role": "agent",
                    "parts": [{ "kind": "text", "text": "Need subscription ID" }]
                }
            }
        }
    })
    .to_string();
    let ok_with_usage_resp = json!({
        "jsonrpc": "2.0",
        "id": "turn-ok",
        "result": {
            "contextId": "ctx-a2a-1",
            "status": {
                "state": "TASK_STATE_COMPLETED",
                "message": {
                    "role": "agent",
                    "parts": [{ "kind": "text", "text": "All checks green" }]
                }
            },
            "metadata": {
                "usage": {
                    "input_tokens": 250,
                    "output_tokens": 75,
                    "cached_tokens": 50
                }
            }
        }
    })
    .to_string();
    let (endpoint, _captured, handle) = spawn_fake_foundry(vec![
        ("application/json", failed_resp),
        ("application/json", input_req_resp),
        ("application/json", ok_with_usage_resp),
    ]);
    let cfg = base_config(endpoint, "a2a");
    let mut provider = AzureFoundryProvider::start_with_credentials(
        &cfg,
        SensitiveCredential("tok".to_owned()),
        FoundryAuthMode::Bearer,
        None,
        None,
        None,
        true,
    )
    .expect("start");

    provider
        .start_turn("Run check 1", "", "turn-fail")
        .expect("turn-fail");
    let ev1 = drain_turn(&mut provider);
    assert!(ev1.iter().any(|ev| matches!(
        ev,
        ProviderEvent::Notification { method, params }
            if method == "turn/completed"
                && params["turn"]["status"] == "failed"
                && params["error"]["code"] == "azure_foundry_a2a_task_failed"
    )));

    provider
        .start_turn("Run check 2", "", "turn-input")
        .expect("turn-input");
    let ev2 = drain_turn(&mut provider);
    assert!(ev2.iter().any(|ev| matches!(
        ev,
        ProviderEvent::Notification { method, params }
            if method == "turn/completed"
                && params["turn"]["status"] == "failed"
                && params["error"]["code"] == "azure_foundry_a2a_input_required"
    )));

    provider
        .start_turn("Run check 3", "", "turn-ok")
        .expect("turn-ok");
    let ev3 = drain_turn(&mut provider);
    assert!(ev3.iter().any(|ev| matches!(
        ev,
        ProviderEvent::Notification { method, params }
            if method == "turn/completed" && params["turn"]["status"] == "completed"
    )));
    let usage = provider.usage_snapshot().expect("usage snapshot");
    assert_eq!(usage["inputTokens"], 250);
    assert_eq!(usage["outputTokens"], 75);
    assert_eq!(usage["cacheReadInputTokens"], 50);
    handle.join().expect("server thread");
}

#[test]
fn non_sse_json_and_a2a_task_require_explicit_completed_status_and_gate_a2a_mcp() {
    // 1. Non-SSE JSON /responses with unfinished "in_progress" or missing status on "object": "response" must fail.
    let json_in_progress = json!({
        "id": "resp_ip",
        "object": "response",
        "status": "in_progress",
        "output": [{ "content": [{ "text": "Still working" }] }]
    })
    .to_string();
    let json_missing_status = json!({
        "id": "resp_no_status",
        "object": "response",
        "output": [{ "content": [{ "text": "No terminal status" }] }]
    })
    .to_string();
    let (endpoint_json, _cap_json, handle_json) = spawn_fake_foundry(vec![
        (
            "application/json",
            json!({ "id": "conv_json_1" }).to_string(),
        ),
        ("application/json", json_in_progress),
        ("application/json", json_missing_status),
    ]);
    let cfg_json = base_config(endpoint_json, "responses");
    let mut provider_json = AzureFoundryProvider::start_with_credentials(
        &cfg_json,
        SensitiveCredential("tok".to_owned()),
        FoundryAuthMode::Bearer,
        None,
        None,
        None,
        true,
    )
    .expect("start json");

    provider_json
        .start_turn("Check JSON in_progress", "", "turn-json-ip")
        .expect("start json ip");
    let ev_ip = drain_turn(&mut provider_json);
    assert!(ev_ip.iter().any(|ev| matches!(
        ev,
        ProviderEvent::Notification { method, params }
            if method == "turn/completed"
                && params["turn"]["status"] == "failed"
                && params["error"]["code"] == "azure_foundry_response_incomplete"
    )));

    provider_json
        .start_turn("Check JSON missing status", "", "turn-json-nostat")
        .expect("start json nostat");
    let ev_nostat = drain_turn(&mut provider_json);
    assert!(ev_nostat.iter().any(|ev| matches!(
        ev,
        ProviderEvent::Notification { method, params }
            if method == "turn/completed"
                && params["turn"]["status"] == "failed"
                && params["error"]["code"] == "azure_foundry_response_failed"
    )));
    handle_json.join().expect("json server");

    // 2. A2A "kind": "task" with "status": { "state": "working" } or missing state must fail,
    //    and enable_paperclip_mcp must never inject MCP endpoint text into A2A prompts.
    let a2a_working = json!({
        "jsonrpc": "2.0",
        "id": "turn-a2a-work",
        "result": {
            "kind": "task",
            "contextId": "ctx-work",
            "status": { "state": "working" }
        }
    })
    .to_string();
    let a2a_missing_state = json!({
        "jsonrpc": "2.0",
        "id": "turn-a2a-nostate",
        "result": {
            "kind": "task",
            "contextId": "ctx-work",
            "status": {}
        }
    })
    .to_string();
    let (endpoint_a2a, captured_a2a, handle_a2a) = spawn_fake_foundry(vec![
        ("application/json", a2a_working),
        ("application/json", a2a_missing_state),
    ]);
    let mut cfg_a2a = base_config(endpoint_a2a, "a2a");
    cfg_a2a.enable_paperclip_mcp = true;
    let public_mcp = TransientMcpBinding {
        url: "https://paperclip.example.com/api/mcp/foundry-runs/11111111-1111-4111-8111-111111111111"
            .to_owned(),
        bearer_token: "secret-run-tok".to_owned(),
    };
    let mut provider_a2a = AzureFoundryProvider::start_with_credentials(
        &cfg_a2a,
        SensitiveCredential("tok".to_owned()),
        FoundryAuthMode::Bearer,
        Some(public_mcp),
        None,
        None,
        true,
    )
    .expect("start a2a");

    provider_a2a
        .start_turn("Run task 1", "", "turn-a2a-work")
        .expect("turn a2a work");
    let ev_work = drain_turn(&mut provider_a2a);
    assert!(ev_work.iter().any(|ev| matches!(
        ev,
        ProviderEvent::Notification { method, params }
            if method == "turn/completed"
                && params["turn"]["status"] == "failed"
                && params["error"]["code"] == "azure_foundry_a2a_not_completed"
    )));

    provider_a2a
        .start_turn("Run task 2", "", "turn-a2a-nostate")
        .expect("turn a2a nostate");
    let ev_missing = drain_turn(&mut provider_a2a);
    assert!(ev_missing.iter().any(|ev| matches!(
        ev,
        ProviderEvent::Notification { method, params }
            if method == "turn/completed"
                && params["turn"]["status"] == "failed"
                && params["error"]["code"] == "azure_foundry_a2a_not_completed"
    )));
    handle_a2a.join().expect("a2a server");

    let reqs = captured_a2a.lock().unwrap();
    let sent_text = reqs[0].body["params"]["message"]["parts"][0]["text"]
        .as_str()
        .unwrap_or("");
    assert!(
        !sent_text.contains("PAPERCLIP_MCP_ENDPOINT"),
        "A2A turns must never inject unauthenticated MCP endpoint instructions"
    );
}

#[test]
fn streaming_rejects_oversized_body_and_cancels_stalled_stream_promptly() {
    // Server 1: advertises/streams > MAX_RESPONSE_BODY_BYTES JSON body and stops as soon as client drops socket.
    let listener_big = TcpListener::bind("127.0.0.1:0").expect("bind big");
    let port_big = listener_big.local_addr().unwrap().port();
    let big_handle = thread::spawn(move || {
        let (mut stream, _) = listener_big.accept().expect("accept big");
        let mut req_buf = [0_u8; 4096];
        let _ = stream.read(&mut req_buf);
        let oversized_len = MAX_RESPONSE_BODY_BYTES + 64 * 1024;
        let head = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {oversized_len}\r\n\r\n"
        );
        let _ = stream.write_all(head.as_bytes());
        let chunk = vec![b'a'; 16 * 1024];
        for _ in 0..(oversized_len / chunk.len()) {
            if stream.write_all(&chunk).is_err() {
                break;
            }
        }
    });

    let cfg_big = base_config(
        format!("http://127.0.0.1:{port_big}/api/projects/demo-proj"),
        "a2a",
    );
    let mut provider_big = AzureFoundryProvider::start_with_credentials(
        &cfg_big,
        SensitiveCredential("tok".to_owned()),
        FoundryAuthMode::Bearer,
        None,
        None,
        None,
        true,
    )
    .expect("start big");
    provider_big
        .start_turn("Trigger big body", "", "turn-big")
        .expect("start big turn");
    let ev_big = drain_turn(&mut provider_big);
    assert!(ev_big.iter().any(|ev| matches!(
        ev,
        ProviderEvent::Notification { method, params }
            if method == "turn/completed"
                && params["turn"]["status"] == "failed"
                && params["error"]["code"] == "azure_foundry_response_too_large"
    )));
    big_handle.join().expect("big server");

    // Server 2: sends SSE headers + one delta, then stalls forever until client cancels.
    let listener_stall = TcpListener::bind("127.0.0.1:0").expect("bind stall");
    let port_stall = listener_stall.local_addr().unwrap().port();
    let (release_tx, release_rx) = mpsc::channel::<()>();
    let stall_handle = thread::spawn(move || {
        // First connection: conversation create -> 404 fallback so session starts immediately
        let (mut conv_stream, _) = listener_stall.accept().expect("accept conv");
        let mut buf = [0_u8; 2048];
        let _ = conv_stream.read(&mut buf);
        let _ = conv_stream
            .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        drop(conv_stream);

        // Second connection: SSE stream that stalls mid-response
        let (mut sse_stream, _) = listener_stall.accept().expect("accept sse");
        let _ = sse_stream.read(&mut buf);
        let _ = sse_stream.write_all(
            b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\nevent: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"Working...\"}\n\n",
        );
        let _ = release_rx.recv_timeout(Duration::from_secs(5));
    });

    let cfg_stall = base_config(
        format!("http://127.0.0.1:{port_stall}/api/projects/demo-proj"),
        "responses",
    );
    let mut provider_stall = AzureFoundryProvider::start_with_credentials_and_timeout(
        &cfg_stall,
        SensitiveCredential("tok".to_owned()),
        FoundryAuthMode::Bearer,
        None,
        None,
        None,
        true,
        Duration::from_secs(30),
    )
    .expect("start stall");
    provider_stall
        .start_turn("Long running task", "", "turn-stall")
        .expect("start stall turn");

    // Wait briefly for initial delta, then interrupt and assert responsive shutdown (< 500ms).
    thread::sleep(Duration::from_millis(50));
    let cancel_started = std::time::Instant::now();
    provider_stall
        .interrupt_turn("turn-stall")
        .expect("interrupt");
    let ev_cancel = drain_turn(&mut provider_stall);
    let elapsed = cancel_started.elapsed();
    let _ = release_tx.send(());
    stall_handle.join().expect("stall server");

    assert!(
        elapsed < Duration::from_millis(500),
        "cancellation took too long: {elapsed:?}"
    );
    assert!(ev_cancel.iter().any(|ev| matches!(
        ev,
        ProviderEvent::Notification { method, params }
            if method == "turn/completed" && params["turn"]["status"] == "interrupted"
    )));
}
