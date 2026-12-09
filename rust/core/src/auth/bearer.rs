//! The rejection of credentials this wave does not yet verify: an empty bearer, and any
//! token that matches no known credential, with the expiration-aware message.

use serde_json::Value;

use super::authz::HttpDenial;

/// Whether an authorization header carries bearer credentials at all (`bearer` followed by
/// whitespace or nothing, case-insensitive).
pub fn has_bearer_credentials(header: Option<&str>) -> bool {
    let Some(header) = header else {
        return false;
    };
    split_bearer(header).is_some()
}

fn split_bearer(header: &str) -> Option<&str> {
    let bytes = header.as_bytes();
    if bytes.len() < 6 || !b"bearer".eq_ignore_ascii_case(&bytes[..6]) {
        return None;
    }
    let rest = &header[6..];
    if !(rest.is_empty() || rest.starts_with(char::is_whitespace)) {
        return None;
    }
    Some(rest)
}

/// The token text after the scheme, trimmed.
pub fn bearer_token(header: &str) -> Option<&str> {
    split_bearer(header).map(str::trim)
}

fn base64url_decode(input: &str) -> Option<Vec<u8>> {
    let mut symbols = Vec::new();
    for character in input.chars() {
        let value = match character {
            'A'..='Z' => character as u8 - b'A',
            'a'..='z' => character as u8 - b'a' + 26,
            '0'..='9' => character as u8 - b'0' + 52,
            '-' => 62,
            '_' => 63,
            '=' => continue,
            _ => return None,
        };
        symbols.push(value);
    }
    let mut decoded = Vec::new();
    for chunk in symbols.chunks(4) {
        match chunk {
            [a, b, c, d] => {
                decoded.push(a << 2 | b >> 4);
                decoded.push(b << 4 | c >> 2);
                decoded.push(c << 6 | d);
            }
            [a, b, c] => {
                decoded.push(a << 2 | b >> 4);
                decoded.push(b << 4 | c >> 2);
            }
            [a, b] => decoded.push(a << 2 | b >> 4),
            _ => return None,
        }
    }
    Some(decoded)
}

/// The 401 message for a token that verified against nothing: expired-looking agent tokens
/// get the expiration-aware text, everything else the generic one.
pub fn invalid_agent_token_message(token: &str, now_epoch_seconds: u64) -> String {
    let payload = token
        .split('.')
        .nth(1)
        .and_then(base64url_decode)
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
    if let Some(exp) = payload.as_ref().and_then(|payload| payload.get("exp"))
        && let Some(exp) = exp.as_u64()
        && exp <= now_epoch_seconds
    {
        return "Expired agent token; obtain fresh credentials and retry".into();
    }
    "Agent token did not verify; obtain fresh credentials and retry".into()
}

/// `unauthorized("Empty bearer token; …")`.
pub fn reject_empty_bearer() -> HttpDenial {
    HttpDenial::json(
        401,
        serde_json::json!({
            "error": "Empty bearer token; provide valid agent credentials and retry"
        }),
    )
}

/// The 401 for a bearer that matched no credential this wave can verify.
pub fn reject_unknown_token(token: &str, now_epoch_seconds: u64) -> HttpDenial {
    HttpDenial::json(
        401,
        serde_json::json!({ "error": invalid_agent_token_message(token, now_epoch_seconds) }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn token_with_payload(payload: &str) -> String {
        format!("h.{payload}.s")
    }

    fn base64url(text: &str) -> String {
        let alphabet = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        let bytes = text.as_bytes();
        let mut out = String::new();
        for chunk in bytes.chunks(3) {
            let b = [
                chunk[0],
                chunk.get(1).copied().unwrap_or(0),
                chunk.get(2).copied().unwrap_or(0),
            ];
            out.push(alphabet[(b[0] >> 2) as usize] as char);
            out.push(alphabet[(((b[0] & 0x03) << 4) | (b[1] >> 4)) as usize] as char);
            if chunk.len() > 1 {
                out.push(alphabet[(((b[1] & 0x0f) << 2) | (b[2] >> 6)) as usize] as char);
            }
            if chunk.len() > 2 {
                out.push(alphabet[(b[2] & 0x3f) as usize] as char);
            }
        }
        out
    }

    #[test]
    fn bearer_detection_follows_the_scheme_rule() {
        assert!(has_bearer_credentials(Some("bearer abc")));
        assert!(has_bearer_credentials(Some("Bearer abc")));
        assert!(has_bearer_credentials(Some("BEARER  double")));
        assert!(has_bearer_credentials(Some("bearer")));
        assert!(!has_bearer_credentials(Some("bearerX")));
        assert!(!has_bearer_credentials(Some("basic abc")));
        assert!(!has_bearer_credentials(None));
    }

    #[test]
    fn the_token_is_what_removes_the_scheme_and_trims() {
        assert_eq!(bearer_token("bearer  tok en ").unwrap(), "tok en");
        assert!(bearer_token("bearish").is_none());
    }

    #[test]
    fn the_empty_bearer_message_is_exact() {
        let denial = reject_empty_bearer();
        assert_eq!(denial.status, 401);
        assert_eq!(
            denial.body.to_string(),
            r#"{"error":"Empty bearer token; provide valid agent credentials and retry"}"#
        );
    }

    #[test]
    fn unknown_tokens_get_the_generic_message() {
        let denial = reject_unknown_token("garbage", 2_000);
        assert_eq!(
            denial.body.to_string(),
            r#"{"error":"Agent token did not verify; obtain fresh credentials and retry"}"#
        );
    }

    #[test]
    fn an_expired_payload_gets_the_expiration_aware_message() {
        let token = token_with_payload(&base64url(r#"{"exp":1000,"sub":"a"}"#));
        assert_eq!(
            invalid_agent_token_message(&token, 1_000),
            "Expired agent token; obtain fresh credentials and retry"
        );
        assert_eq!(
            invalid_agent_token_message(&token, 1_001),
            "Expired agent token; obtain fresh credentials and retry"
        );
        // Still valid expirations share the generic failure.
        assert_eq!(
            invalid_agent_token_message(&token, 999),
            "Agent token did not verify; obtain fresh credentials and retry"
        );
    }

    #[test]
    fn malformed_payloads_share_the_generic_failure() {
        for token in ["garbage", "a.b.c", "x.not-base64!!", "only-one-dot"] {
            assert_eq!(
                invalid_agent_token_message(token, 5),
                "Agent token did not verify; obtain fresh credentials and retry"
            );
        }
    }

    #[test]
    fn a_non_numeric_exp_is_ignored() {
        let token = token_with_payload(&base64url(r#"{"exp":"soon"}"#));
        assert_eq!(
            invalid_agent_token_message(&token, 5),
            "Agent token did not verify; obtain fresh credentials and retry"
        );
    }
}
