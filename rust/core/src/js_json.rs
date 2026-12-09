//! JSON exactly as the server's runtime writes it (`JSON.stringify`), so a response body from Rust
//! is byte-identical: numbers in JavaScript's shortest form (`0`, not `0.0`), object keys in
//! JavaScript's property order, and dates as `Date.prototype.toISOString` prints them.

use chrono::{DateTime, Datelike, Timelike, Utc};
use serde_json::{Map, Value};

/// `JSON.stringify(value)`.
pub fn stringify(value: &Value) -> String {
    let mut out = String::with_capacity(256);
    write_value(&mut out, value);
    out
}

/// `new Date(<timestamptz text>).toISOString()`: the driver hands timestamps over as text and
/// `Date` keeps milliseconds, dropping the rest of the fraction.
pub fn iso_date(at: DateTime<Utc>) -> String {
    let year = at.year();
    let year = if (0..=9999).contains(&year) {
        format!("{year:04}")
    } else if year < 0 {
        format!("-{:06}", -i64::from(year))
    } else {
        format!("+{year:06}")
    };
    format!(
        "{year}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        at.month(),
        at.day(),
        at.hour(),
        at.minute(),
        at.second(),
        at.nanosecond() % 1_000_000_000 / 1_000_000,
    )
}

/// A date column as the response carries it: the ISO string, or `null`.
pub fn date_or_null(at: Option<DateTime<Utc>>) -> Value {
    at.map_or(Value::Null, |at| Value::String(iso_date(at)))
}

/// A JavaScript number: every number the runtime holds is an IEEE double.
pub fn number(n: f64) -> Value {
    serde_json::Number::from_f64(n).map_or(Value::Null, Value::Number)
}

fn write_value(out: &mut String, value: &Value) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => write_number(out, n),
        Value::String(s) => write_string(out, s),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_value(out, item);
            }
            out.push(']');
        }
        Value::Object(map) => write_object(out, map),
    }
}

fn write_number(out: &mut String, n: &serde_json::Number) {
    // Integers the JSON held beyond 2^53 are rounded to the nearest double, as `JSON.parse` does.
    let as_double = n.as_f64().unwrap_or(f64::NAN);
    if as_double.is_finite() {
        out.push_str(ryu_js::Buffer::new().format(as_double));
    } else {
        out.push_str("null");
    }
}

/// An array index key (`"0"` to `"4294967294"`, no sign or leading zero): JavaScript lists these
/// first, in numeric order, before every other key in insertion order.
fn array_index(key: &str) -> Option<u32> {
    if key.is_empty() || key.len() > 10 || (key.len() > 1 && key.starts_with('0')) {
        return None;
    }
    if !key.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    key.parse::<u64>()
        .ok()
        .filter(|&n| n < u64::from(u32::MAX))
        .and_then(|n| u32::try_from(n).ok())
}

fn write_object(out: &mut String, map: &Map<String, Value>) {
    let mut indexed: Vec<(u32, &String, &Value)> = Vec::new();
    let mut named: Vec<(&String, &Value)> = Vec::new();
    for (key, value) in map {
        match array_index(key) {
            Some(index) => indexed.push((index, key, value)),
            None => named.push((key, value)),
        }
    }
    indexed.sort_by_key(|(index, _, _)| *index);
    out.push('{');
    let entries = indexed.into_iter().map(|(_, k, v)| (k, v)).chain(named);
    for (i, (key, value)) in entries.enumerate() {
        if i > 0 {
            out.push(',');
        }
        write_string(out, key);
        out.push(':');
        write_value(out, value);
    }
    out.push('}');
}

fn write_string(out: &mut String, s: &str) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if u32::from(c) < 0x20 => out.push_str(&format!("\\u{:04x}", u32::from(c))),
            c => out.push(c),
        }
    }
    out.push('"');
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;
    use serde_json::json;

    #[test]
    fn numbers_print_as_javascript_does() {
        let v = json!([
            0.0,
            -0.0,
            1.0,
            1.5,
            1e21,
            1e-7,
            123456789012345680000.0,
            0.1
        ]);
        assert_eq!(
            stringify(&v),
            "[0,0,1,1.5,1e+21,1e-7,123456789012345680000,0.1]"
        );
    }

    #[test]
    fn integer_keys_come_first_in_numeric_order() {
        let v: Value = serde_json::from_str(r#"{"b":1,"10":2,"a":3,"2":4,"01":5,"4294967295":6}"#)
            .expect("valid JSON");
        assert_eq!(
            stringify(&v),
            r#"{"2":4,"10":2,"b":1,"a":3,"01":5,"4294967295":6}"#
        );
    }

    #[test]
    fn strings_escape_as_json_stringify() {
        let v = json!("a\"b\\c\u{1}\u{1f}\n\t\u{2028}é/");
        assert_eq!(
            stringify(&v),
            "\"a\\\"b\\\\c\\u0001\\u001f\\n\\t\u{2028}é/\""
        );
    }

    #[test]
    fn dates_keep_milliseconds_only() {
        let at = Utc
            .with_ymd_and_hms(2026, 12, 5, 12, 34, 56)
            .single()
            .expect("a date")
            + chrono::Duration::microseconds(789_999);
        assert_eq!(iso_date(at), "2026-12-05T12:34:56.789Z");
        let far = Utc
            .with_ymd_and_hms(12345, 1, 2, 3, 4, 5)
            .single()
            .expect("a date");
        assert_eq!(iso_date(far), "+012345-01-02T03:04:05.000Z");
    }
}
