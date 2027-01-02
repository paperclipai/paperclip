#![cfg(unix)]

use paperclip_runner_core::acpx_sidecar_transport::{
    AcpxSidecarTransport, AcpxSidecarTransportConfig,
};
use paperclip_runner_core::generated_acpx_sidecar_contract::{
    GeneratedAcpxSidecarCommand, GENERATED_ACPX_SIDECAR_PROTOCOL_VERSION,
};
use serde_json::json;
use std::path::PathBuf;
use std::time::Duration;

#[test]
fn whitespace_only_credential_placeholders_do_not_cross_sidecar_boundary() {
    const CHILD: &str = "PAPERCLIP_TEST_WHITESPACE_CREDENTIAL_CHILD";
    if std::env::var_os(CHILD).is_none() {
        for agent in ["grok", "antigravity", "claude"] {
            let mut command = std::process::Command::new(std::env::current_exe().unwrap());
            command
                .args([
                    "--exact",
                    "whitespace_only_credential_placeholders_do_not_cross_sidecar_boundary",
                ])
                .env_clear()
                .env(CHILD, agent)
                .env("PATH", "/usr/bin:/bin")
                .env("PAPERCLIP_ACPX_AUTH_JSON_FILE", "   ")
                .env("PAPERCLIP_ACPX_GROK_AUTH_JSON_SECRET", " \t\n ")
                .env("PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET", "   ")
                .env("XAI_API_KEY", "fixture-xai-key")
                .env("GEMINI_API_KEY", "fixture-gemini-key")
                .env("ANTHROPIC_API_KEY", "fixture-anthropic-key");
            let output = command.output().unwrap();
            assert!(
                output.status.success(),
                "agent={agent}: {} {}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr),
            );
        }
        return;
    }
    let agent = std::env::var(CHILD).unwrap();
    let response = json!({
        "protocolVersion": GENERATED_ACPX_SIDECAR_PROTOCOL_VERSION,
        "id": 1,
        "ok": true,
        "result": { "environment": ["%s", "%s", "%s", "%s", "%s"] },
    });
    let config = AcpxSidecarTransportConfig {
        command: PathBuf::from("/bin/sh"),
        args: vec![
            "-c".into(),
            format!(
                "IFS= read -r request; printf '{response}\\n' \
                 \"${{PAPERCLIP_ACPX_AUTH_JSON_FILE+set}}\" \
                 \"${{PAPERCLIP_ACPX_GROK_AUTH_JSON_SECRET+set}}\" \
                 \"${{PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET+set}}\" \
                 \"$XAI_API_KEY\" \
                 \"$GEMINI_API_KEY\"; IFS= read -r next"
            ),
        ],
        verified_launch: None,
        request_timeout: Duration::from_secs(1),
        shutdown_grace: Duration::from_millis(100),
    };
    let mut transport = AcpxSidecarTransport::start_for_agent(&config, &agent)
        .expect("whitespace-only placeholders must not fail sidecar launch");
    let observed = transport
        .request(GeneratedAcpxSidecarCommand::Initialize, json!({}))
        .expect("sidecar should report launch env");
    let env_values = observed["environment"].as_array().unwrap();
    assert_eq!(env_values[0], "");
    assert_eq!(env_values[1], "");
    assert_eq!(env_values[2], "");
    if agent == "grok" {
        assert_eq!(env_values[3], "fixture-xai-key");
    }
    if agent == "antigravity" {
        assert_eq!(env_values[4], "fixture-gemini-key");
    }
    transport.shutdown().unwrap();
}
