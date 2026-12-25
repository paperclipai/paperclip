#[test]
fn pong_send_failure_schedules_reconnect_instead_of_exiting_runner() {
    struct LiveTurnExecutor {
        commands: Arc<std::sync::Mutex<Vec<String>>>,
    }

    impl super::super::CommandExecutor for LiveTurnExecutor {
        fn execute(
            &mut self,
            command: &Command,
        ) -> Result<super::super::CommandExecution, DurableRunnerError> {
            self.commands
                .lock()
                .unwrap()
                .push(command.command_type.clone());
            Ok(super::super::CommandExecution::result(
                json!({"status": "completed"}),
            ))
        }
    }

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let mut config = config(port);
    config.max_runtime = Duration::from_secs(5);
    let directory = std::env::temp_dir().join(format!(
        "paperclip-runner-pong-reconnect-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&directory);
    config.state_dir = directory.clone();
    let state = test_state(&config);
    let expires = current_unix_ms().unwrap() + 60_000;
    let server_config = config.clone();
    let server_state = state.clone();
    let (done_tx, done_rx) = mpsc::channel::<()>();

    let server = thread::spawn(move || {
        listener.set_nonblocking(true).unwrap();
        let accept_with_cancel = || {
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                match listener.accept() {
                    Ok((stream, _)) => {
                        stream.set_nonblocking(false).unwrap();
                        return Some(stream);
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        if done_rx.try_recv().is_ok() || Instant::now() >= deadline {
                            return None;
                        }
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(error) => panic!("listener accept failed: {error}"),
                }
            }
        };

        // Connection 1: authenticate with bootstrap, open turn, send ping, then drop.
        let stream1 = accept_with_cancel().expect("first connection accepted");
        let mut socket1 = accept(stream1).unwrap();
        let mut secure1 = server_authenticate(
            &mut socket1,
            &server_config,
            &server_state,
            ServerCredential {
                token: "bootstrap-secret",
                kind: "bootstrap",
                lease_id: None,
                expires_at_unix_ms: expires,
                revocation_epoch: 0,
            },
        );
        send_secure(
            &mut socket1,
            &mut secure1,
            &server_config,
            &welcome(
                &server_state,
                "connection_1",
                Some("lease-secret"),
                expires,
                0,
                Vec::new(),
            ),
        );
        send_secure(
            &mut socket1,
            &mut secure1,
            &server_config,
            &control(
                &server_state,
                "connection_1",
                "command",
                json!({
                    "schema": "paperclip.prp.command.v1",
                    "commandId": "command_1",
                    "controllerSeq": 1,
                    "type": "session.open",
                    "issuedAt": "2026-08-24T00:00:00.000Z",
                    "payload": {},
                }),
            ),
        );
        let open_result = receive_secure(&mut socket1, &mut secure1, &server_config);
        assert_eq!(open_result["kind"], "command_result");

        send_secure(
            &mut socket1,
            &mut secure1,
            &server_config,
            &control(&server_state, "connection_1", "ping", json!({})),
        );
        // Drop connection 1 right after sending ping; runnerd's pong write fails and must reconnect.
        drop(socket1);

        // Connection 2: runnerd must reconnect using its lease and complete shutdown cleanly.
        let Some(stream2) = accept_with_cancel() else {
            return false;
        };
        let mut socket2 = accept(stream2).unwrap();
        let mut secure2 = server_authenticate(
            &mut socket2,
            &server_config,
            &server_state,
            ServerCredential {
                token: "lease-secret",
                kind: "lease",
                lease_id: Some("lease_1"),
                expires_at_unix_ms: expires,
                revocation_epoch: 1,
            },
        );
        send_secure(
            &mut socket2,
            &mut secure2,
            &server_config,
            &welcome(&server_state, "connection_2", None, expires, 0, Vec::new()),
        );
        send_secure(
            &mut socket2,
            &mut secure2,
            &server_config,
            &control(
                &server_state,
                "connection_2",
                "command",
                json!({
                    "schema": "paperclip.prp.command.v1",
                    "commandId": "command_2",
                    "controllerSeq": 2,
                    "type": "runner.shutdown",
                    "issuedAt": "2026-08-24T00:00:01.000Z",
                    "payload": {},
                }),
            ),
        );
        let shutdown_result = receive_secure(&mut socket2, &mut secure2, &server_config);
        assert_eq!(shutdown_result["kind"], "command_result");
        assert_eq!(shutdown_result["payload"]["commandId"], "command_2");
        send_secure(
            &mut socket2,
            &mut secure2,
            &server_config,
            &control(
                &server_state,
                "connection_2",
                "command_result_ack",
                json!({
                    "commandId": "command_2",
                    "commandType": "runner.shutdown",
                    "controllerSeq": 2,
                    "status": "completed",
                }),
            ),
        );
        true
    });

    let _pong_fault = FailNextSendKindGuard::new("pong");
    let commands = Arc::new(std::sync::Mutex::new(Vec::new()));
    let outcome = super::super::run_durable_runner(
        config.clone(),
        BootstrapTicket::new("bootstrap-secret".to_owned()).unwrap(),
        LiveTurnExecutor {
            commands: commands.clone(),
        },
    );
    let _ = done_tx.send(());
    let reconnected = server.join().unwrap();

    assert!(
        outcome.is_ok(),
        "ping/pong transport failure should trigger reconnect instead of exiting with Err: {outcome:?}"
    );
    assert!(reconnected, "runnerd did not reconnect after pong send failure");
    assert!(
        FAIL_NEXT_SEND_KIND.with(|slot| slot.borrow().is_none()),
        "expected pong send fault to be exercised"
    );
    assert_eq!(*commands.lock().unwrap(), ["session.open", "runner.shutdown"]);

    let store = super::super::DurableStateStore::new(&directory).unwrap();
    let (saved, _) = store.load_or_create(&config).unwrap();
    assert_eq!(saved.lifecycle, "stopped");
    assert!(
        saved.reconnect_count >= 1,
        "reconnect_count should increment after pong send failure"
    );
    std::fs::remove_dir_all(directory).unwrap();
}
