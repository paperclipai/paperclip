#[test]
fn a_provider_poll_error_that_ends_the_runner_is_kept_in_its_saved_state() {
    struct FailingExecutor {
        opened: bool,
    }

    impl super::super::CommandExecutor for FailingExecutor {
        fn execute(
            &mut self,
            _command: &Command,
        ) -> Result<super::super::CommandExecution, DurableRunnerError> {
            self.opened = true;
            Ok(super::super::CommandExecution::result(
                json!({"status": "completed"}),
            ))
        }

        fn poll_events(&mut self) -> Result<Vec<super::super::PolledEvent>, DurableRunnerError> {
            if self.opened {
                return Err(DurableRunnerError::invalid(
                    "Codex provider failed: notification named another thread api_key=abc123secret",
                ));
            }
            Ok(Vec::new())
        }
    }

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let mut config = config(listener.local_addr().unwrap().port());
    config.max_runtime = Duration::from_secs(5);
    let directory = std::env::temp_dir().join(format!(
        "paperclip-runner-exit-reason-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&directory);
    config.state_dir = directory.clone();
    let state = test_state(&config);
    let expires = current_unix_ms().unwrap() + 60_000;
    let server_config = config.clone();
    let server = thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let mut socket = accept(stream).unwrap();
        let mut secure = server_authenticate(
            &mut socket,
            &server_config,
            &state,
            ServerCredential {
                token: "bootstrap-secret",
                kind: "bootstrap",
                lease_id: None,
                expires_at_unix_ms: expires,
                revocation_epoch: 0,
            },
        );
        let open = json!({
            "schema": "paperclip.prp.command.v1",
            "commandId": "command_1",
            "controllerSeq": 1,
            "type": "session.open",
            "issuedAt": "2026-08-24T00:00:00.000Z",
            "payload": {},
        });
        send_secure(
            &mut socket,
            &mut secure,
            &server_config,
            &welcome(
                &state,
                "connection_1",
                Some("lease-secret"),
                expires,
                0,
                vec![open],
            ),
        );
        let result = receive_secure(&mut socket, &mut secure, &server_config);
        assert_eq!(result["kind"], "command_result");
        // The connection stays open until the Runner ends on its own.
        socket
    });

    let store = super::super::DurableStateStore::new(&directory).unwrap();
    let error = super::super::run_durable_runner(
        config.clone(),
        BootstrapTicket::new("bootstrap-secret".to_owned()).unwrap(),
        FailingExecutor { opened: false },
    )
    .unwrap_err();
    drop(server.join().unwrap());
    assert!(error.to_string().contains("named another thread"));

    let saved = std::fs::read_to_string(store.path()).unwrap();
    assert!(!saved.contains("abc123secret"));
    let saved: serde_json::Value = serde_json::from_str(&saved).unwrap();
    let notes = saved["diagnostics"].as_array().unwrap();
    assert!(
        notes.last().unwrap().as_str().unwrap().starts_with(
            "runner stopped after an error: Codex provider failed: notification named another thread"
        ),
        "{notes:?}"
    );
    assert!(store.load_or_create(&config).is_ok());
    std::fs::remove_dir_all(directory).unwrap();
}
