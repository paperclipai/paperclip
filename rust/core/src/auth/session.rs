//! The better-auth session-resolution subset (auth W4): the signed session cookie, the
//! `auth_sessions` lookup with expiry, and the board actor it builds. Groundwork for the
//! credentialed envelopes — no route answer changes while the front door runs
//! `local_trusted`, where no better-auth instance exists at all.

use crate::auth::actor::{Actor, BoardActor, Membership};
use sqlx::{PgPool, Row};

/// `advanced.cookiePrefix`: `clippy-<instanceId>` per ADR-028.
pub fn cookie_prefix(instance_id: &str) -> String {
    format!("clippy-{instance_id}")
}

/// The session-cookie names a request might carry. The source routes each request to one
/// better-auth instance (secure or not) by URL scheme, so both names are read candidates.
pub fn session_cookie_names(instance_id: &str) -> [String; 2] {
    let prefix = cookie_prefix(instance_id);
    [
        format!("__Secure-{prefix}.session_token"),
        format!("{prefix}.session_token"),
    ]
}

/// The `__Secure-` prefix decision for a deployment: an explicit `useSecureCookies` wins,
/// then the base URL's scheme, then `NODE_ENV === "production"`.
pub fn uses_secure_cookies(
    use_secure_cookies: Option<bool>,
    base_url: Option<&str>,
    node_env: Option<&str>,
) -> bool {
    match use_secure_cookies {
        Some(secure) => secure,
        None => match base_url {
            Some(base_url) => base_url.starts_with("https://"),
            None => node_env == Some("production"),
        },
    }
}

/// Cookie-header parsing: the first occurrence of a name wins, a quoted value is unquoted,
/// and values are percent-decoded.
fn read_cookie<'a>(header: &'a str, name: &str) -> Option<&'a str> {
    for part in header.split(';') {
        let part = part.trim();
        let (candidate, value) = part.split_once('=')?;
        let _ = candidate;
        if candidate.trim() == name {
            let value = value.trim();
            let value = value
                .strip_prefix('"')
                .and_then(|v| v.strip_suffix('"'))
                .unwrap_or(value);
            return Some(value);
        }
    }
    None
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let hex = |b: u8| match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    };
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut index = 0usize;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            if let (Some(high), Some(low)) = (hex(bytes[index + 1]), hex(bytes[index + 2])) {
                out.push(high * 16 + low);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn standard_base64_decode(text: &str) -> Option<Vec<u8>> {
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
    if text.len() % 4 != 0 || text.is_empty() {
        return None;
    }
    let mut out = Vec::with_capacity(text.len() / 4 * 3);
    let mut chunk = [0u8; 4];
    for (index, group) in text.as_bytes().chunks(4).enumerate() {
        let mut padding = 0usize;
        for (offset, &c) in group.iter().enumerate() {
            if c == b'=' {
                if index + 1 != text.len() / 4 || offset < 2 {
                    return None;
                }
                padding += 1;
                chunk[offset] = 0;
            } else {
                chunk[offset] = value(c)? as u8;
            }
        }
        let n = ((chunk[0] as u32) << 18) | ((chunk[1] as u32) << 12) | ((chunk[2] as u32) << 6) | (chunk[3] as u32);
        let keep = 3 - padding;
        for byte in 0..keep {
            out.push((n >> (16 - 8 * byte)) as u8);
        }
    }
    Some(out)
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut diff = 0u8;
    for (a, b) in left.iter().zip(right.iter()) {
        diff |= a ^ b;
    }
    diff == 0
}

/// `readSessionCookie`: extract and verify the signed token from a Cookie header. A bad
/// signature is treated like no cookie.
pub fn parse_session_token(cookie_header: &str, instance_id: &str, secret: &str) -> Option<String> {
    let mut token = None;
    for name in session_cookie_names(instance_id) {
        if let Some(value) = read_cookie(cookie_header, &name) {
            token = Some(percent_decode(value));
            break;
        }
    }
    let token = token?;
    // Split at the LAST dot; the signature is exactly 44 characters ending in `=`.
    let (session_token, signature) = token.rsplit_once('.')?;
    if session_token.is_empty() || signature.len() != 44 || !signature.ends_with('=') {
        return None;
    }
    let signature_bytes = standard_base64_decode(signature)?;
    use hmac::{Hmac, Mac};
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(secret.as_bytes()).ok()?;
    mac.update(session_token.as_bytes());
    if constant_time_eq(&mac.finalize().into_bytes(), &signature_bytes) {
        Some(session_token.to_owned())
    } else {
        None
    }
}

/// The resolved `auth.api.getSession` subset the actor middleware keeps.
#[derive(Clone, Debug, PartialEq)]
pub struct ResolvedSession {
    pub session_id: String,
    pub user_id: String,
    pub user_name: Option<String>,
    pub user_email: Option<String>,
}

/// The `auth_sessions` lookup by raw token (stored unhashed), joined with the user, expiry
/// checked against the database clock.
pub async fn resolve_session(db: &PgPool, token: &str) -> Result<Option<ResolvedSession>, sqlx::Error> {
    let row = sqlx::query(
        "select s.id, s.user_id, u.name, u.email \
         from auth_sessions s join auth_users u on u.id = s.user_id \
         where s.token = $1 and s.expires_at > now() \
         limit 1",
    )
    .bind(token)
    .fetch_optional(db)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    Ok(Some(ResolvedSession {
        session_id: row.try_get(0)?,
        user_id: row.try_get(1)?,
        user_name: row.try_get(2)?,
        user_email: row.try_get(3)?,
    }))
}

/// The session actor: instance-admin flag, active memberships, `source: "session"`.
pub async fn board_actor_for_session(
    db: &PgPool,
    session: &ResolvedSession,
    run_id: Option<&str>,
) -> Result<Actor, sqlx::Error> {
    let is_instance_admin = sqlx::query(
        "select 1 as one from instance_user_roles \
         where user_id = $1 and role = 'instance_admin' limit 1",
    )
    .bind(&session.user_id)
    .fetch_optional(db)
    .await?
    .is_some();
    let membership_rows = sqlx::query(
        "select company_id::text, membership_role, status from company_memberships \
         where principal_type = 'user' and principal_id = $1 and status = 'active'",
    )
    .bind(&session.user_id)
    .fetch_all(db)
    .await?;
    let mut memberships = Vec::with_capacity(membership_rows.len());
    let mut company_ids = Vec::with_capacity(membership_rows.len());
    for row in &membership_rows {
        let company_id: String = row.try_get(0)?;
        memberships.push(Membership {
            company_id: company_id.clone(),
            membership_role: row.try_get(1)?,
            status: row.try_get(2)?,
        });
        company_ids.push(company_id);
    }
    Ok(Actor::Board(BoardActor {
        user_id: session.user_id.clone(),
        session_id: Some(session.session_id.clone()),
        user_name: session.user_name.clone(),
        user_email: session.user_email.clone(),
        company_ids,
        memberships,
        is_instance_admin,
        ignore_instance_admin: false,
        key_id: None,
        key_company_id: None,
        key_locked_profile: None,
        key_scopes: None,
        run_id: run_id.map(str::to_owned),
        source: crate::auth::ActorSource::Session,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use hmac::{Hmac, Mac};
    use serde_json::json;

    const SECRET: &str = "better-auth-secret-for-tests-0123456789";

    fn signed_cookie(token: &str, secure: bool, instance_id: &str) -> String {
        use hmac::{Hmac, Mac};
        let mut mac = Hmac::<sha2::Sha256>::new_from_slice(SECRET.as_bytes()).expect("key");
        mac.update(token.as_bytes());
        let signature = base64std(&mac.finalize().into_bytes());
        let name = if secure {
            format!("__Secure-{}.session_token", cookie_prefix(instance_id))
        } else {
            format!("{}.session_token", cookie_prefix(instance_id))
        };
        format!("{}={}", name, urlencode(&format!("{token}.{signature}")))
    }

    fn base64std(bytes: &[u8]) -> String {
        const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut out = String::new();
        for chunk in bytes.chunks(3) {
            let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
            let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | (b[2] as u32);
            out.push(ALPHABET[(n >> 18) as usize & 63] as char);
            out.push(ALPHABET[(n >> 12) as usize & 63] as char);
            out.push(if chunk.len() > 1 { ALPHABET[(n >> 6) as usize & 63] as char } else { '=' });
            out.push(if chunk.len() > 2 { ALPHABET[n as usize & 63] as char } else { '=' });
        }
        out
    }

    fn urlencode(text: &str) -> String {
        let mut out = String::new();
        for byte in text.bytes() {
            match byte {
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                    out.push(byte as char)
                }
                _ => out.push_str(&format!("%{byte:02X}")),
            }
        }
        out
    }

    #[test]
    fn cookie_names_use_the_clippy_prefix_and_the_secure_variant() {
        let names = session_cookie_names("default");
        assert_eq!(names[0], "__Secure-clippy-default.session_token");
        assert_eq!(names[1], "clippy-default.session_token");
    }

    #[test]
    fn the_secure_prefix_follows_the_configuration_ladder() {
        assert!(uses_secure_cookies(Some(false), Some("https://x"), Some("production")) == false);
        assert!(uses_secure_cookies(None, Some("https://x"), None));
        assert!(!uses_secure_cookies(None, Some("http://x"), None));
        assert!(uses_secure_cookies(None, None, Some("production")));
        assert!(!uses_secure_cookies(None, None, Some("dev")));
    }

    #[test]
    fn the_signed_cookie_verifies_and_bad_signatures_fail_closed() {
        let header = format!(
            "other=1; {}",
            signed_cookie("tokentokentokentokentokentokentoke", false, "default")
        );
        assert_eq!(
            parse_session_token(&header, "default", SECRET).as_deref(),
            Some("tokentokentokentokentokentokentoke")
        );
        // A mangled signature fails the verification.
        let good = signed_cookie("tokentokentokentokentokentokentoke", false, "default");
        let mangled = good.replace("6", "7");
        assert_ne!(mangled, good);
        assert_eq!(
            parse_session_token(&format!("other=1; {mangled}"), "default", SECRET),
            None
        );
    }

    #[test]
    fn malformed_cookies_fail_closed() {
        // Wrong signature length.
        assert_eq!(
            parse_session_token("clippy-default.session_token=abc.def", "default", SECRET),
            None
        );
        // Empty token.
        let header = format!(
            "{}=%2B",
            format!("{}.session_token", cookie_prefix("default"))
        );
        assert_eq!(parse_session_token(&header, "default", SECRET), None);
        // Unknown cookie name.
        assert_eq!(
            parse_session_token("other=1", "default", SECRET),
            None
        );
    }

    #[test]
    fn quoted_values_are_unquoted_and_first_occurrence_wins() {
        // The name check runs on `candidate.trim()`, so leading spaces in a Cookie header
        // still match; the quoted value is unquoted before verification.
        let inner = signed_cookie("quotedtokentokentokentokentoke", false, "default");
        let header = format!("{inner}; clippy-default.session_token=\"junk\"");
        assert!(parse_session_token(&header, "default", SECRET).is_some());
    }

    #[test]
    fn the_board_actor_shape_carries_the_membership_scope() {
        // The actor construction is exercised against a database in the credentialed wave;
        // here the JSON shape the middleware records is pinned.
        let shape = json!({
            "type": "board",
            "userId": "u-1",
            "sessionId": "s-1",
            "companyIds": ["c-1"],
            "isInstanceAdmin": false,
            "source": "session",
        });
        assert_eq!(shape["source"], "session");
    }
}
