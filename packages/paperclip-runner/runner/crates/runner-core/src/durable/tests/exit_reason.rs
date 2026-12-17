type BeforeExit = fn(&std::path::Path);

/// Runs a Runner whose provider poll fails after `before_exit`. Checks that the
/// Runner returns that error. Returns the saved state from just before and just after its exit.
fn end_runner_with_a_provider_error(
    name: &str,
    before_exit: BeforeExit,
) -> (Vec<u8>, Vec<u8>, DurableRunnerConfig) {
    struct FailingExecutor {
        opened: bool,
        state: std::path::PathBuf,
        before_exit: BeforeExit,
        seen: Arc<std::sync::Mutex<Vec<u8>>>,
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
                (self.before_exit)(&self.state);
                *self.seen.lock().unwrap() = std::fs::read(&self.state).unwrap();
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
        "paperclip-runner-exit-reason-{name}-{}",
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

    let path = directory.join("runner-state.json");
    let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
    let error = super::super::run_durable_runner(
        config.clone(),
        BootstrapTicket::new("bootstrap-secret".to_owned()).unwrap(),
        FailingExecutor {
            opened: false,
            state: path.clone(),
            before_exit,
            seen: seen.clone(),
        },
    )
    .unwrap_err();
    drop(server.join().unwrap());
    assert!(error.to_string().contains("named another thread"));
    let before = seen.lock().unwrap().clone();
    (before, std::fs::read(path).unwrap(), config)
}

#[test]
fn a_provider_poll_error_that_ends_the_runner_is_kept_in_its_saved_state() {
    let (before, after, config) = end_runner_with_a_provider_error("kept", |_| {});
    assert!(!String::from_utf8_lossy(&after).contains("abc123secret"));
    let mut before: serde_json::Value = serde_json::from_slice(&before).unwrap();
    let mut saved: serde_json::Value = serde_json::from_slice(&after).unwrap();
    let notes = saved["diagnostics"].take();
    let last = notes.as_array().unwrap().last().unwrap().as_str().unwrap();
    assert!(
        last.starts_with(
            "runner stopped after an error: Codex provider failed: notification named another thread"
        ),
        "{notes:?}"
    );
    // Only the note is new, so a recovery or an older reader sees the same state.
    before["diagnostics"].take();
    assert_eq!(saved, before);
    let (recovered, existed) = super::super::DurableStateStore::new(&config.state_dir)
        .unwrap()
        .load_or_create(&config)
        .unwrap();
    assert!(existed);
    assert_eq!(recovered.lifecycle, "ready");
    std::fs::remove_dir_all(config.state_dir).unwrap();
}

#[test]
fn a_replaced_runner_that_ends_with_an_error_leaves_the_newer_state_unchanged() {
    let (newer, after, config) = end_runner_with_a_provider_error("replaced", |path| {
        // What a replacement Runner saves first: the same identity, next generation.
        let mut state: serde_json::Value =
            serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        state["generation"] = json!(state["generation"].as_u64().unwrap() + 1);
        std::fs::write(path, serde_json::to_vec_pretty(&state).unwrap()).unwrap();
    });
    assert_eq!(after, newer);
    std::fs::remove_dir_all(config.state_dir).unwrap();
}

#[test]
fn a_damaged_state_keeps_its_bytes_and_the_original_error() {
    let (damaged, after, config) = end_runner_with_a_provider_error("damaged", |path| {
        std::fs::write(path, b"{\"schema\":").unwrap();
    });
    assert_eq!(after, damaged);
    std::fs::remove_dir_all(config.state_dir).unwrap();
}

#[test]
fn a_state_that_cannot_be_written_keeps_its_bytes_and_the_original_error() {
    let (before, after, config) = end_runner_with_a_provider_error("unwritable", |path| {
        // No temporary file can be created, as on a full disk.
        for attempt in 0..32 {
            let name = format!(".runner-state.json.{}.{attempt}.tmp", std::process::id());
            std::fs::write(path.with_file_name(name), b"").unwrap();
        }
    });
    assert_eq!(after, before);
    std::fs::remove_dir_all(config.state_dir).unwrap();
}

#[test]
fn a_state_replaced_while_the_note_is_being_written_stays_unchanged() {
    let directory = std::env::temp_dir().join(format!(
        "paperclip-runner-exit-reason-race-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&directory);
    let mut config = config(1);
    config.state_dir = directory.clone();
    let store = super::super::DurableStateStore::new(&directory).unwrap();
    let (state, _) = store.load_or_create(&config).unwrap();
    let mut newer = state.clone();
    newer.begin_recovered_generation();
    // Another Runner's store writes between this store's read and its rename.
    super::super::DurableStateStore::new(&directory)
        .unwrap()
        .save(&newer)
        .unwrap();
    let saved = std::fs::read(store.path()).unwrap();
    assert!(store.save_over_owned(&state).is_err());
    assert_eq!(std::fs::read(store.path()).unwrap(), saved);
    assert_eq!(std::fs::read_dir(&directory).unwrap().count(), 1);
    std::fs::remove_dir_all(directory).unwrap();
}
