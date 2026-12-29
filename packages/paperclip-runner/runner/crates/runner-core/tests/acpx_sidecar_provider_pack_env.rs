#![cfg(unix)]

use std::ffi::OsString;
use std::time::Duration;

use paperclip_runner_core::acpx_sidecar_transport::{
    AcpxSidecarTransport, AcpxSidecarTransportConfig,
};
use paperclip_runner_core::generated_acpx_sidecar_contract::{
    GeneratedAcpxSidecarCommand, GENERATED_ACPX_SIDECAR_PROTOCOL_VERSION,
};
use serde_json::json;

struct EnvGuard {
    previous: Option<OsString>,
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        match &self.previous {
            Some(value) => {
                std::env::set_var("PAPERCLIP_RUNNER_REMOTE_PROVIDER_PACK_PATH", value);
            }
            None => std::env::remove_var("PAPERCLIP_RUNNER_REMOTE_PROVIDER_PACK_PATH"),
        }
    }
}

#[test]
fn start_for_agent_propagates_validated_provider_pack_path_only_to_antigravity() {
    let _guard = EnvGuard {
        previous: std::env::var_os("PAPERCLIP_RUNNER_REMOTE_PROVIDER_PACK_PATH"),
    };
    let version = serde_json::to_string(&GENERATED_ACPX_SIDECAR_PROTOCOL_VERSION).unwrap();
    let script = format!(
        r#"read req; printf '{{"protocolVersion":{version},"id":1,"ok":true,"result":{{"pack":"%s"}}}}\n' "$PAPERCLIP_RUNNER_REMOTE_PROVIDER_PACK_PATH""#,
    );
    let config = AcpxSidecarTransportConfig {
        command: "/bin/sh".into(),
        args: vec!["-c".to_owned(), script],
        verified_launch: None,
        request_timeout: Duration::from_secs(5),
        shutdown_grace: Duration::from_millis(100),
    };

    std::env::set_var(
        "PAPERCLIP_RUNNER_REMOTE_PROVIDER_PACK_PATH",
        "/opt/paperclip-runner/provider-pack",
    );
    let mut agy = AcpxSidecarTransport::start_for_agent(&config, "antigravity").unwrap();
    let agy_reply = agy
        .request(GeneratedAcpxSidecarCommand::Initialize, json!({}))
        .unwrap();
    assert_eq!(agy_reply["pack"], "/opt/paperclip-runner/provider-pack");
    agy.shutdown().unwrap();

    let mut codex = AcpxSidecarTransport::start_for_agent(&config, "codex").unwrap();
    let codex_reply = codex
        .request(GeneratedAcpxSidecarCommand::Initialize, json!({}))
        .unwrap();
    assert_eq!(codex_reply["pack"], "");
    codex.shutdown().unwrap();

    std::env::set_var(
        "PAPERCLIP_RUNNER_REMOTE_PROVIDER_PACK_PATH",
        "/opt/paperclip-runner/../etc",
    );
    let rejected = AcpxSidecarTransport::start_for_agent(&config, "antigravity");
    assert!(rejected.is_err());
}
