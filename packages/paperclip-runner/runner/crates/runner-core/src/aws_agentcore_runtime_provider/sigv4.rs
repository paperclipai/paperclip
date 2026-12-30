use std::collections::BTreeMap;
use std::time::{SystemTime, UNIX_EPOCH};

use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};

type HmacSha256 = Hmac<Sha256>;

#[derive(Clone)]
pub(super) struct AwsSigV4Credentials {
    pub(super) access_key_id: String,
    pub(super) secret_access_key: String,
    pub(super) session_token: Option<String>,
}

impl Drop for AwsSigV4Credentials {
    fn drop(&mut self) {
        self.access_key_id.clear();
        self.secret_access_key.clear();
        if let Some(tok) = self.session_token.as_mut() {
            tok.clear();
        }
    }
}

pub(super) fn encode_rfc3986(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

pub(super) fn format_amz_date(unix_secs: i64) -> (String, String) {
    let dt = time::OffsetDateTime::from_unix_timestamp(unix_secs)
        .unwrap_or(time::OffsetDateTime::UNIX_EPOCH);
    let year = dt.year();
    let month = dt.month() as u8;
    let day = dt.day();
    let hour = dt.hour();
    let minute = dt.minute();
    let second = dt.second();
    let date_stamp = format!("{year:04}{month:02}{day:02}");
    let amz_date = format!("{date_stamp}T{hour:02}{minute:02}{second:02}Z");
    (amz_date, date_stamp)
}

/// Non-S3 AWS services (`bedrock-agentcore`) double-encode percent-encoded path
/// segments present on the wire (e.g. `arn%3Aaws%3A...` -> `arn%253Aaws%253A...`).
pub(super) fn canonicalize_sigv4_path(raw_path: &str) -> String {
    if raw_path.is_empty() || raw_path == "/" {
        return "/".to_owned();
    }
    let encoded: Vec<String> = raw_path
        .split('/')
        .map(|seg| {
            if seg.is_empty() {
                String::new()
            } else {
                encode_rfc3986(seg)
            }
        })
        .collect();
    let joined = encoded.join("/");
    if joined.starts_with('/') {
        joined
    } else {
        format!("/{joined}")
    }
}

pub(super) fn canonicalize_sigv4_query(url: &reqwest::Url) -> String {
    let mut pairs: Vec<(String, String)> = url
        .query_pairs()
        .map(|(k, v)| (encode_rfc3986(&k), encode_rfc3986(&v)))
        .collect();
    pairs.sort();
    pairs
        .into_iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("&")
}

pub(super) fn sign_bedrock_agentcore_post(
    url: &reqwest::Url,
    region: &str,
    credentials: &AwsSigV4Credentials,
    extra_headers: &[(&str, &str)],
    body: &[u8],
    now_unix_secs: Option<i64>,
) -> Vec<(String, String)> {
    let unix_secs = now_unix_secs.unwrap_or_else(|| {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0)
    });
    let (amz_date, date_stamp) = format_amz_date(unix_secs);
    let payload_hash = sha256_hex(body);

    let host_header = match (url.host_str(), url.port()) {
        (Some(host), Some(port)) => format!("{host}:{port}"),
        (Some(host), None) => host.to_owned(),
        _ => String::new(),
    };

    let mut canonical_map: BTreeMap<String, String> = BTreeMap::new();
    let mut out_headers: Vec<(String, String)> = Vec::new();

    for (name, val) in extra_headers {
        let lower = name.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "authorization"
                | "host"
                | "x-amz-date"
                | "x-amz-security-token"
                | "x-amz-content-sha256"
        ) {
            continue;
        }
        let normalized_val = val.split_whitespace().collect::<Vec<_>>().join(" ");
        canonical_map.insert(lower, normalized_val);
        out_headers.push(((*name).to_owned(), (*val).to_owned()));
    }

    canonical_map.insert("host".to_owned(), host_header);
    canonical_map.insert("x-amz-content-sha256".to_owned(), payload_hash.clone());
    canonical_map.insert("x-amz-date".to_owned(), amz_date.clone());
    out_headers.push(("x-amz-date".to_owned(), amz_date.clone()));
    out_headers.push(("x-amz-content-sha256".to_owned(), payload_hash.clone()));

    if let Some(token) = credentials
        .session_token
        .as_deref()
        .filter(|tok| !tok.is_empty())
    {
        canonical_map.insert("x-amz-security-token".to_owned(), token.to_owned());
        out_headers.push(("x-amz-security-token".to_owned(), token.to_owned()));
    }

    let signed_headers = canonical_map.keys().cloned().collect::<Vec<_>>().join(";");
    let canonical_headers = canonical_map
        .iter()
        .map(|(k, v)| format!("{k}:{v}\n"))
        .collect::<String>();

    let canonical_uri = canonicalize_sigv4_path(url.path());
    let canonical_query = canonicalize_sigv4_query(url);
    let canonical_request = format!(
        "POST\n{canonical_uri}\n{canonical_query}\n{canonical_headers}\n{signed_headers}\n{payload_hash}"
    );

    let credential_scope = format!("{date_stamp}/{region}/bedrock-agentcore/aws4_request");
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{amz_date}\n{credential_scope}\n{}",
        sha256_hex(canonical_request.as_bytes())
    );

    let k_secret = format!("AWS4{}", credentials.secret_access_key);
    let k_date = hmac_sha256(k_secret.as_bytes(), date_stamp.as_bytes());
    let k_region = hmac_sha256(&k_date, region.as_bytes());
    let k_service = hmac_sha256(&k_region, b"bedrock-agentcore");
    let k_signing = hmac_sha256(&k_service, b"aws4_request");
    let sig_bytes = hmac_sha256(&k_signing, string_to_sign.as_bytes());
    let mut signature = String::with_capacity(64);
    for byte in sig_bytes {
        signature.push_str(&format!("{byte:02x}"));
    }

    let auth_value = format!(
        "AWS4-HMAC-SHA256 Credential={}/{credential_scope}, SignedHeaders={signed_headers}, Signature={signature}",
        credentials.access_key_id
    );
    out_headers.push(("Authorization".to_owned(), auth_value));
    out_headers
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonicalizes_wire_encoded_runtime_arn_with_double_encoding() {
        let encoded_arn = encode_rfc3986(
            "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/strands-agent-abc123",
        );
        let wire_path = format!("/runtimes/{encoded_arn}/invocations");
        assert!(wire_path.contains("arn%3Aaws%3Abedrock-agentcore"));
        let canonical = canonicalize_sigv4_path(&wire_path);
        assert!(canonical.contains("arn%253Aaws%253Abedrock-agentcore"));
        assert!(canonical.contains("runtime%252Fstrands-agent-abc123"));
    }

    #[test]
    fn signs_bedrock_agentcore_post_with_session_token_and_qualifier() {
        let encoded_arn = encode_rfc3986(
            "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/langgraph-agent-xyz",
        );
        let url = reqwest::Url::parse(&format!(
            "https://bedrock-agentcore.us-east-1.amazonaws.com/runtimes/{encoded_arn}/invocations?qualifier=DEFAULT"
        ))
        .unwrap();
        let creds = AwsSigV4Credentials {
            access_key_id: "ASIAEXAMPLEKEY".to_owned(),
            secret_access_key: "secret-example-key".to_owned(),
            session_token: Some("session-token-123".to_owned()),
        };
        let headers = sign_bedrock_agentcore_post(
            &url,
            "us-east-1",
            &creds,
            &[
                ("content-type", "application/json"),
                (
                    "x-amzn-bedrock-agentcore-runtime-session-id",
                    "paperclip-ac-11111111-1111-1111-1111-111111111111",
                ),
            ],
            br#"{"prompt":"hello"}"#,
            Some(1_735_000_000),
        );
        let auth = headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("authorization"))
            .map(|(_, v)| v.as_str())
            .unwrap();
        assert!(auth.starts_with(
            "AWS4-HMAC-SHA256 Credential=ASIAEXAMPLEKEY/20241224/us-east-1/bedrock-agentcore/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token;x-amzn-bedrock-agentcore-runtime-session-id, Signature="
        ));
    }
}
