//! Replay the recorded redaction cases: every recorded input and output of the source's
//! `sanitizeRecord`, `redactEventPayload`, `redactSensitiveText` and
//! `redactAgentAdapterConfig`. The two recorded cases JSON cannot express (a lone-surrogate
//! string and a thrown `TypeError` on a `null` record) are excluded from the copy this reads.

use serde_json::Value;
use std::fs;

#[test]
fn replay_the_recorded_redaction_cases() {
    let text = fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/redaction-cases.jsonl"
    ))
    .expect("the recorded cases file");
    let cases: Vec<Value> = text
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| serde_json::from_str(line).expect("a recorded case line"))
        .collect();
    assert_eq!(cases.len(), 1694, "the recording is intact");
    let mut failed = 0;
    for case in &cases {
        let name = case["fn"].as_str().expect("a function name");
        let input = &case["args"][0];
        let expected = case.get("ok").cloned().unwrap_or(Value::Null);
        let actual = match name {
            "sanitizeRecord" => clippy_core::redaction::sanitize_record(input),
            "redactEventPayload" => {
                clippy_core::redaction::redact_event_payload(Some(input)).unwrap_or(Value::Null)
            }
            "redactSensitiveText" => Value::String(clippy_core::redaction::redact_sensitive_text(
                input.as_str().unwrap_or_default(),
            )),
            "redactAgentAdapterConfig" => {
                clippy_core::redaction::redact_agent_adapter_config(input)
            }
            other => panic!("a recorded function the port does not cover: {other}"),
        };
        if actual != expected {
            failed += 1;
            if failed <= 5 {
                println!("mismatch for {name}({input}):\n  got:  {actual}\n  want: {expected}");
            }
        }
    }
    assert_eq!(failed, 0, "{failed} recorded cases disagree with the port");
}
