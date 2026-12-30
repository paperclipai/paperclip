#[test]
fn reconnect_renews_the_connection_lease_immediately() {
    reconnect_renews_the_connection_lease(false);
}

#[test]
fn reconnect_renews_the_connection_lease_before_welcome_commands() {
    reconnect_renews_the_connection_lease(true);
}

fn reconnect_renews_the_connection_lease(welcome_command_on_reconnect: bool) {
    struct LiveTurnExecutor;

    impl super::super::CommandExecutor for LiveTurnExecutor {
        fn execute(
            &mut self,
            _command: &Command,
        ) -> Result<super::super::CommandExecution, DurableRunnerError> {
            Ok(super::super::CommandExecution::result(
                json!({"status": "completed"}),
            ))
        }
    }

    fn renewal_welcome(
        state: &DurableState,
        connection_id: &str,
        lease_token: Option<&str>,
        expires: u64,
    ) -> Value {
        let mut greeting = welcome(state, connection_id, lease_token, expires, 0, Vec::new());
        greeting["payload"]["connectionLeaseRenewalVersion"] = json!(1);
        greeting
    }

    fn receive_kind(
        socket: &mut WebSocket<TcpStream>,
        secure: &mut SecureChannel,
        config: &DurableRunnerConfig,
        kind: &str,
    ) -> Value {
        for _ in 0..8 {
            let frame = receive_secure(socket, secure, config);
            if frame["kind"] == kind {
                return frame;
            }
        }
        panic!("runner did not send {kind}");
    }

    fn accept_within(listener: &TcpListener, timeout: Duration) -> TcpStream {
        let deadline = Instant::now() + timeout;
        loop {
            match listener.accept() {
                Ok((stream, _)) => {
                    stream.set_nonblocking(false).unwrap();
                    return stream;
                }
                Err(error)
                    if error.kind() == std::io::ErrorKind::WouldBlock
                        && Instant::now() < deadline =>
                {
                    thread::sleep(Duration::from_millis(10));
                }
                Err(error) => panic!("runner did not connect: {error}"),
            }
        }
    }

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let port = listener.local_addr().unwrap().port();
    let mut config = config(port);
    config.max_runtime = Duration::from_secs(5);
    let directory = std::env::temp_dir().join(format!(
        "paperclip-runner-reconnect-lease-renewal-{}-{welcome_command_on_reconnect}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&directory);
    config.state_dir = directory.clone();
    let state = test_state(&config);
    let expires = current_unix_ms().unwrap() + 600_000;
    let renewed_expiry = expires + 3_600_000;
    let server_config = config.clone();
    let server_state = state.clone();

    let server = thread::spawn(move || {
        let stream1 = accept_within(&listener, Duration::from_secs(3));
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
            &renewal_welcome(&server_state, "connection_1", Some("lease-secret"), expires),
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
        receive_kind(&mut socket1, &mut secure1, &server_config, "command_result");
        drop(socket1);

        let stream2 = accept_within(&listener, Duration::from_secs(3));
        stream2
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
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
        let mut reconnect_welcome = renewal_welcome(&server_state, "connection_2", None, expires);
        if welcome_command_on_reconnect {
            reconnect_welcome["payload"]["pendingCommands"] = json!([{
                "schema": "paperclip.prp.command.v1",
                "commandId": "command_welcome",
                "controllerSeq": 2,
                "type": "session.snapshot",
                "issuedAt": "2026-08-24T00:00:00.500Z",
                "payload": {},
            }]);
        }
        send_secure(&mut socket2, &mut secure2, &server_config, &reconnect_welcome);
        let renewal = if welcome_command_on_reconnect {
            let first = receive_secure(&mut socket2, &mut secure2, &server_config);
            assert_eq!(
                first["kind"], "lease_renew",
                "runner ran a welcome command before renewing its lease"
            );
            first
        } else {
            receive_kind(&mut socket2, &mut secure2, &server_config, "lease_renew")
        };
        assert_eq!(
            renewal["payload"]["connectionLeaseExpiresAtUnixMs"],
            json!(expires)
        );
        send_secure(
            &mut socket2,
            &mut secure2,
            &server_config,
            &control(
                &server_state,
                "connection_2",
                "lease_renewed",
                json!({
                    "previousExpiresAtUnixMs": expires,
                    "connectionLeaseExpiresAtUnixMs": renewed_expiry,
                    "connectionLeaseRevocationEpoch": 1,
                }),
            ),
        );
        if welcome_command_on_reconnect {
            loop {
                let result =
                    receive_kind(&mut socket2, &mut secure2, &server_config, "command_result");
                if result["payload"]["commandId"] == "command_welcome" {
                    break;
                }
            }
        }
        let shutdown_seq = if welcome_command_on_reconnect { 3 } else { 2 };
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
                    "controllerSeq": shutdown_seq,
                    "type": "runner.shutdown",
                    "issuedAt": "2026-08-24T00:00:01.000Z",
                    "payload": {},
                }),
            ),
        );
        loop {
            let result = receive_kind(&mut socket2, &mut secure2, &server_config, "command_result");
            if result["payload"]["commandId"] == "command_2" {
                break;
            }
        }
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
                    "controllerSeq": shutdown_seq,
                    "status": "completed",
                }),
            ),
        );
    });

    let outcome = super::super::run_durable_runner(
        config.clone(),
        BootstrapTicket::new("bootstrap-secret".to_owned()).unwrap(),
        LiveTurnExecutor,
    );
    let served = server.join();
    assert!(
        served.is_ok(),
        "runner did not renew its lease after reconnecting"
    );
    assert!(outcome.is_ok(), "{outcome:?}");
    std::fs::remove_dir_all(directory).unwrap();
}
