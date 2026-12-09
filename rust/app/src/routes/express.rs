//! Responses exactly as the server's HTTP stack sends them: `res.json` (weak ETag, `304` for a
//! fresh conditional request), then the `/api` middleware: compression and `Server-Timing`.

use std::io::Write;
use std::time::Instant;

use axum::body::Body;
use axum::http::{HeaderMap, Method, StatusCode, header};
use axum::response::Response;
use base64::Engine;
use sha1::{Digest, Sha1};

/// Bodies from this size up are compressed when the client accepts it.
const COMPRESSION_THRESHOLD: usize = 1024;
const SERVER_TIMING_METRIC: &str = "clippy_api";

/// `res.status(status).json(value)` for a body already written by `js_json::stringify`.
pub fn json(
    method: &Method,
    request: &HeaderMap,
    status: StatusCode,
    body: String,
    started: Instant,
) -> Response {
    json_with(method, request, status, body, started, &[])
}

/// The same, with response headers the route itself sets before `res.json`
/// (`Cache-Control` on the probes, `Retry-After` when not ready).
pub fn json_with(
    method: &Method,
    request: &HeaderMap,
    status: StatusCode,
    body: String,
    started: Instant,
    extra: &[(&'static str, &str)],
) -> Response {
    let etag = weak_etag(body.as_bytes());
    let mut builder = Response::builder()
        .header("x-powered-by", "Express")
        .header(header::ETAG, &etag);
    for (name, value) in extra {
        builder = builder.header(*name, *value);
    }

    let fresh = (method == Method::GET || method == Method::HEAD)
        && (status.is_success() || status == StatusCode::NOT_MODIFIED)
        && is_fresh(request, &etag);
    let status = if fresh {
        StatusCode::NOT_MODIFIED
    } else {
        status
    };
    let mut body = if fresh || method == Method::HEAD {
        Vec::new()
    } else {
        body.into_bytes()
    };

    if !fresh {
        builder = builder.header(header::CONTENT_TYPE, "application/json; charset=utf-8");
        if method != Method::HEAD
            && status_allows_body(status)
            && body.len() >= COMPRESSION_THRESHOLD
            && let Some(encoding) = select_encoding(request)
            && let Ok(compressed) = compress(encoding, &body)
        {
            body = compressed;
            builder = builder
                .header(header::VARY, "Accept-Encoding")
                .header(header::CONTENT_ENCODING, encoding);
        }
        builder = builder.header(header::CONTENT_LENGTH, body.len());
    }
    let timing = format!(
        "{SERVER_TIMING_METRIC};dur={:.1}",
        started.elapsed().as_secs_f64() * 1000.0
    );
    builder
        .status(status)
        .header("server-timing", timing)
        .body(Body::from(body))
        .unwrap_or_else(|_| Response::new(Body::empty()))
}

/// The `etag` package's weak tag: `W/"<byte length in hex>-<first 27 chars of base64 SHA-1>"`.
fn weak_etag(body: &[u8]) -> String {
    let hash = base64::engine::general_purpose::STANDARD.encode(Sha1::digest(body));
    format!("W/\"{:x}-{}\"", body.len(), &hash[..27])
}

/// The `fresh` package, for a response that has an ETag and no Last-Modified.
fn is_fresh(request: &HeaderMap, etag: &str) -> bool {
    let header_text = |name: header::HeaderName| request.get(name).and_then(|v| v.to_str().ok());
    let modified_since = header_text(header::IF_MODIFIED_SINCE);
    let none_match = header_text(header::IF_NONE_MATCH);
    if modified_since.is_none() && none_match.is_none() {
        return false;
    }
    if let Some(cache_control) = header_text(header::CACHE_CONTROL)
        && cache_control.split(',').any(|d| d.trim() == "no-cache")
    {
        return false;
    }
    if let Some(none_match) = none_match
        && none_match != "*"
    {
        let matched = none_match
            .split([' ', ','])
            .filter(|t| !t.is_empty())
            .any(|t| t == etag || format!("W/{t}") == etag || t.strip_prefix("W/") == Some(etag));
        if !matched {
            return false;
        }
    }
    // With If-Modified-Since the response would need a Last-Modified, which it never has.
    modified_since.is_none()
}

fn status_allows_body(status: StatusCode) -> bool {
    !(status.is_informational()
        || status == StatusCode::NO_CONTENT
        || status == StatusCode::NOT_MODIFIED)
}

/// gzip or deflate, whichever the client prefers (gzip on a tie); `*` stands for either.
fn select_encoding(request: &HeaderMap) -> Option<&'static str> {
    let raw: Vec<&str> = request
        .get_all(header::ACCEPT_ENCODING)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .collect();
    let prefs: Vec<(String, f64)> = raw
        .join(",")
        .split(',')
        .filter_map(|part| {
            let mut pieces = part.trim().split(';');
            let encoding = pieces.next()?.trim().to_lowercase();
            if encoding.is_empty() {
                return None;
            }
            let q = pieces
                .map(str::trim)
                .find(|p| p.to_lowercase().starts_with("q="))
                .map_or(1.0, |p| js_number(&p[2..]));
            Some((encoding, if q.is_finite() { q } else { 0.0 }))
        })
        .filter(|(_, q)| *q > 0.0)
        .collect();
    let q_of = |name: &str| {
        prefs
            .iter()
            .find(|(e, _)| e == name)
            .or_else(|| prefs.iter().find(|(e, _)| e == "*"))
            .map_or(0.0, |(_, q)| *q)
    };
    let (gzip, deflate) = (q_of("gzip"), q_of("deflate"));
    if gzip <= 0.0 && deflate <= 0.0 {
        None
    } else if gzip >= deflate {
        Some("gzip")
    } else {
        Some("deflate")
    }
}

/// `Number(text)`: blank is 0, anything that is not a number is NaN.
fn js_number(text: &str) -> f64 {
    let t = text.trim();
    if t.is_empty() {
        0.0
    } else {
        t.parse().unwrap_or(f64::NAN)
    }
}

fn compress(encoding: &str, body: &[u8]) -> std::io::Result<Vec<u8>> {
    if encoding == "gzip" {
        let mut out = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::new(6));
        out.write_all(body)?;
        out.finish()
    } else {
        let mut out = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::new(6));
        out.write_all(body)?;
        out.finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn etag_matches_the_etag_package() {
        assert_eq!(weak_etag(b""), "W/\"0-2jmj7l5rSw0yVb/vlWAYkK/YBwk\"");
    }

    #[test]
    fn fresh_follows_if_none_match() {
        let etag = weak_etag(b"[]");
        let with = |name: header::HeaderName, value: &str| {
            let mut h = HeaderMap::new();
            h.insert(name, HeaderValue::from_str(value).expect("a header"));
            h
        };
        assert!(is_fresh(&with(header::IF_NONE_MATCH, &etag), &etag));
        assert!(is_fresh(
            &with(header::IF_NONE_MATCH, &format!("\"x\", {etag}")),
            &etag
        ));
        assert!(is_fresh(&with(header::IF_NONE_MATCH, "*"), &etag));
        assert!(!is_fresh(&with(header::IF_NONE_MATCH, "\"other\""), &etag));
        assert!(!is_fresh(
            &with(header::IF_MODIFIED_SINCE, "Sat, 05 Dec 2026 12:00:00 GMT"),
            &etag
        ));
        assert!(!is_fresh(&HeaderMap::new(), &etag));
    }

    #[test]
    fn encoding_preference() {
        let with = |value: &str| {
            let mut h = HeaderMap::new();
            h.insert(
                header::ACCEPT_ENCODING,
                HeaderValue::from_str(value).expect("a header"),
            );
            h
        };
        assert_eq!(select_encoding(&with("gzip, deflate, br")), Some("gzip"));
        assert_eq!(
            select_encoding(&with("deflate;q=1, gzip;q=0.5")),
            Some("deflate")
        );
        assert_eq!(select_encoding(&with("br")), None);
        assert_eq!(select_encoding(&with("*")), Some("gzip"));
        assert_eq!(select_encoding(&with("gzip;q=0")), None);
        assert_eq!(select_encoding(&HeaderMap::new()), None);
    }
}
