//! The read half of the local encrypted secret store: load the instance master key and
//! decrypt stored secret versions, so run payloads can replace registered secret values with
//! `***REDACTED***`. The write half (creating keys and secrets) stays with its own unit.

use serde_json::{Map, Value};
use std::path::PathBuf;

pub const REDACTED_EVENT_VALUE: &str = "***REDACTED***";

/// The registry key a run's context snapshot keeps its redaction entries under.
pub const REGISTRY_KEY: &str = "clippySecretRedactions";
/// The same for run output secrets.
pub const OUTPUT_SECRET_KEY: &str = "clippyOutputSecretRedactions";

/// Environment variable override for the raw master key.
pub const MASTER_KEY_ENV: &str = "CLIPPY_SECRETS_MASTER_KEY";
/// Environment variable override for the master key file path.
pub const MASTER_KEY_FILE_ENV: &str = "CLIPPY_SECRETS_MASTER_KEY_FILE";
/// Home override for the default key path.
pub const HOME_ENV: &str = "CLIPPY_HOME";
/// Instance id override for the default key path.
pub const INSTANCE_ID_ENV: &str = "CLIPPY_INSTANCE_ID";

/// `resolveDefaultSecretsKeyFilePath`: `<home>/instances/<instance>/secrets/master.key`.
pub fn default_master_key_file_path(home: &std::path::Path, instance_id: &str) -> PathBuf {
    home.join("instances").join(instance_id).join("secrets").join("master.key")
}

/// Node's `Buffer.from(text, "base64")`: invalid characters are skipped, padding is loose.
fn lenient_base64_decode(text: &str) -> Vec<u8> {
    let value = |c: u8| -> Option<u32> {
        match c {
            b'A'..=b'Z' => Some(u32::from(c - b'A')),
            b'a'..=b'z' => Some(u32::from(c - b'a') + 26),
            b'0'..=b'9' => Some(u32::from(c - b'0') + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    };
    let chars: Vec<u8> = text
        .bytes()
        .filter(|&c| c.is_ascii_alphanumeric() || c == b'+' || c == b'/')
        .collect();
    let mut out = Vec::with_capacity(chars.len() / 4 * 3 + 3);
    for chunk in chars.chunks(4) {
        let mut n = 0u32;
        let mut bits = 0u32;
        for &c in chunk {
            n = (n << 6) | value(c).unwrap_or(0);
            bits += 6;
        }
        let whole_bytes = (bits / 8) as u32;
        for shift in 0..whole_bytes {
            let shift = 8 * (whole_bytes - 1 - shift);
            out.push(((n >> shift) & 0xff) as u8);
        }
    }
    out
}

/// `decodeMasterKey`: 64 hex chars, base64 decoding to 32 bytes, or a raw 32-byte string.
pub fn decode_master_key(raw: &str) -> Option<[u8; 32]> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.len() == 64 && trimmed.bytes().all(|c| c.is_ascii_hexdigit()) {
        let mut key = [0u8; 32];
        for (index, pair) in trimmed.as_bytes().chunks(2).enumerate() {
            let high = (pair[0] as char).to_digit(16)?;
            let low = (pair[1] as char).to_digit(16)?;
            key[index] = (high * 16 + low) as u8;
        }
        return Some(key);
    }
    let decoded = lenient_base64_decode(trimmed);
    if decoded.len() == 32 {
        let mut key = [0u8; 32];
        key.copy_from_slice(&decoded);
        return Some(key);
    }
    if trimmed.len() == 32 {
        let mut key = [0u8; 32];
        key.copy_from_slice(trimmed.as_bytes());
        return Some(key);
    }
    None
}

fn read_env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.trim().is_empty())
}

/// `loadOrCreateMasterKey(false)`: the key must already exist; reads never create one.
pub fn load_master_key() -> Result<[u8; 32], String> {
    if let Some(raw) = read_env(MASTER_KEY_ENV) {
        return decode_master_key(&raw)
            .ok_or_else(|| "LocalSecrets: invalid master key (expected 32-byte base64, 64-char hex, or raw 32-char string)".to_owned());
    }
    let key_path = match read_env(MASTER_KEY_FILE_ENV) {
        Some(path) => PathBuf::from(path.trim()),
        None => {
            let home = read_env(HOME_ENV)
                .map(PathBuf::from)
                .unwrap_or_else(|| {
                    PathBuf::from(
                        std::env::var("HOME").unwrap_or_else(|_| "/".to_owned()),
                    )
                });
            let instance = read_env(INSTANCE_ID_ENV).unwrap_or_else(|| "default".to_owned());
            default_master_key_file_path(&home, &instance)
        }
    };
    let raw = std::fs::read_to_string(&key_path).map_err(|e| {
        format!("LocalSecrets: secrets master key file is missing: {}: {e}", key_path.display())
    })?;
    decode_master_key(&raw)
        .ok_or_else(|| format!("LocalSecrets: invalid secrets master key at {}", key_path.display()))
}

/// Decrypt one `local_encrypted_v1` version material into its plaintext value.
pub fn decrypt_local_encrypted(
    master_key: &[u8; 32],
    material: &Value,
) -> Result<String, String> {
    let object = material
        .as_object()
        .ok_or_else(|| "LocalSecrets: invalid local_encrypted secret material".to_owned())?;
    if object.get("scheme").and_then(Value::as_str) != Some("local_encrypted_v1") {
        return Err("LocalSecrets: invalid local_encrypted secret material".to_owned());
    }
    let iv = object
        .get("iv")
        .and_then(Value::as_str)
        .ok_or_else(|| "LocalSecrets: invalid local_encrypted secret material".to_owned())?;
    let tag = object
        .get("tag")
        .and_then(Value::as_str)
        .ok_or_else(|| "LocalSecrets: invalid local_encrypted secret material".to_owned())?;
    let ciphertext = object
        .get("ciphertext")
        .and_then(Value::as_str)
        .ok_or_else(|| "LocalSecrets: invalid local_encrypted secret material".to_owned())?;
    use aes_gcm::aead::{Aead, KeyInit, Payload};
    use aes_gcm::{Aes256Gcm, Nonce};
    let key = aes_gcm::Key::<Aes256Gcm>::from_slice(master_key);
    let cipher = Aes256Gcm::new(key);
    let iv_bytes = base64_decode(iv);
    let tag_bytes = base64_decode(tag);
    let ciphertext_bytes = base64_decode(ciphertext);
    if iv_bytes.len() != 12 {
        return Err("LocalSecrets: secret decryption failed: bad nonce length".to_owned());
    }
    let mut buffer = ciphertext_bytes;
    buffer.extend_from_slice(&tag_bytes);
    match cipher.decrypt(Nonce::from_slice(&iv_bytes), Payload { msg: &buffer, aad: &[] }) {
        Ok(plain) => String::from_utf8(plain)
            .map(|text| text)
            .map_err(|e| format!("LocalSecrets: secret plaintext was not UTF-8: {e}")),
        Err(_) => Err(
            "LocalSecrets: secret decryption failed: the master key does not match the key used to encrypt the secret".to_owned(),
        ),
    }
}

fn base64_decode(text: &str) -> Vec<u8> {
    lenient_base64_decode(text)
}

/// One registered redaction entry from a run's context snapshot.
#[derive(Clone, Debug)]
pub struct RegistryEntry {
    pub fingerprint_sha256: String,
    pub material: Value,
}

/// `registryEntries`: the well-formed entries of one registry array.
pub fn registry_entries(context_snapshot: &Value, key: &str) -> Vec<RegistryEntry> {
    let Some(raw) = context_snapshot
        .as_object()
        .and_then(|context| context.get(key))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    raw.iter()
        .filter_map(|value| {
            let entry = value.as_object()?;
            let fingerprint_sha256 = entry.get("fingerprintSha256")?.as_str()?.to_owned();
            let material = entry.get("material")?.clone();
            Some(RegistryEntry {
                fingerprint_sha256,
                material,
            })
        })
        .collect()
}

fn redact_text(input: &str, values: &[String]) -> String {
    let mut result = input.to_owned();
    for value in values {
        if !value.is_empty() {
            result = result.replace(value.as_str(), REDACTED_EVENT_VALUE);
        }
    }
    result
}

/// `redactRegisteredSecretValues`: walk the payload, dropping the registry keys, replacing
/// every registered plaintext occurrence, and collapsing `credentialAccess` to its visible
/// connection name.
pub fn redact_registered_secret_values(
    input: &Value,
    values: &[String],
    credential_connection_name: Option<&str>,
) -> Value {
    match input {
        Value::String(text) => Value::String(redact_text(text, values)),
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|item| {
                    redact_registered_secret_values(item, values, credential_connection_name)
                })
                .collect(),
        ),
        Value::Object(record) => {
            let mut out = Map::new();
            for (key, value) in record {
                if matches!(
                    key.as_str(),
                    REGISTRY_KEY | OUTPUT_SECRET_KEY | "nativeControllerRecovery" | "nativeTaskSessionPublication" | "legacyProcessSettlement"
                ) {
                    continue;
                }
                let redacted = if key == "credentialAccess" {
                    match credential_connection_name {
                        Some(name) => serde_json::json!({
                            "connectionName": redact_text(name, values),
                        }),
                        None => serde_json::json!({}),
                    }
                } else {
                    redact_registered_secret_values(value, values, credential_connection_name)
                };
                out.insert(key.clone(), redacted);
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn master_key_decodes_hex_base64_and_raw() {
        let hex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        assert_eq!(decode_master_key(hex).map(|k| k.len()), Some(32));
        let raw = "0123456789abcdef0123456789abcdef";
        assert_eq!(decode_master_key(raw).map(|k| k.len()), Some(32));
        assert_eq!(decode_master_key("short"), None);
        assert_eq!(decode_master_key("  "), None);
    }

    #[test]
    fn registry_entries_takes_well_formed_entries_only() {
        let snapshot = json!({ "clippySecretRedactions": [
            {"fingerprintSha256": "abc", "material": {"scheme": "local_encrypted_v1"}},
            {"fingerprintSha256": 7, "material": {}},
            {"material": {}},
            "junk",
        ]});
        let entries = registry_entries(&snapshot, REGISTRY_KEY);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].fingerprint_sha256, "abc");
        assert!(registry_entries(&json!({}), REGISTRY_KEY).is_empty());
    }

    #[test]
    fn registered_values_are_replaced_and_registries_dropped() {
        let payload = json!({
            "note": "token sk-test-123 in text",
            "clippySecretRedactions": [{"fingerprintSha256": "x", "material": {}}],
            "credentialAccess": {"connectionName": "sk-test-123", "grantId": "g"},
            "kept": [1, "sk-test-123"],
        });
        let redacted = redact_registered_secret_values(&payload, &["sk-test-123".to_owned()], Some("sk-test-123"));
        assert_eq!(redacted["note"], json!("token ***REDACTED*** in text"));
        assert_eq!(redacted["credentialAccess"], json!({"connectionName": "***REDACTED***"}));
        assert_eq!(redacted["kept"], json!([1, "***REDACTED***"]));
        assert!(redacted.get(REGISTRY_KEY).is_none());
    }

    #[test]
    fn empty_values_leave_the_payload_but_still_collapse_credential_access() {
        let payload = json!({"credentialAccess": {"connectionName": "n", "grantId": "g"}, "note": "x"});
        let redacted = redact_registered_secret_values(&payload, &[], None);
        assert_eq!(redacted["credentialAccess"], json!({}));
        assert_eq!(redacted["note"], json!("x"));
    }
}
