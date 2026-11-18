//! The zod 4 checks the Edge Functions used, with zod's own rules, so a payload the Deno
//! version accepted is accepted here and one it refused is refused.
//!
//! JSON has no `undefined`, so zod's `.optional()` means "key absent" and a `null` still
//! fails unless the schema also said `.nullable()`. String lengths are UTF-16 units
//! (`String.prototype.length`) and `.trim()` is JavaScript's trim, applied before the
//! length checks as zod does.

use std::sync::LazyLock;

use fancy_regex::Regex;
use serde_json::{Map, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Invalid;

pub type Checked<T> = Result<T, Invalid>;

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).unwrap_or_else(|error| panic!("invalid pattern {pattern}: {error}"))
}

fn matches(pattern: &Regex, value: &str) -> bool {
    pattern.is_match(value).unwrap_or(false)
}

/// `z.uuid()`: RFC 9562 versions 1 to 8 with the RFC variant, plus the nil and max UUIDs.
pub fn is_uuid(value: &str) -> bool {
    static UUID: LazyLock<Regex> = LazyLock::new(|| {
        regex(
            "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}\
             |00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$",
        )
    });
    matches(&UUID, value)
}

/// `z.iso.datetime()`: a valid calendar date, seconds required, optional fraction, `Z`
/// only (no offset).
pub fn is_iso_datetime(value: &str) -> bool {
    static DATETIME: LazyLock<Regex> = LazyLock::new(|| {
        regex(concat!(
            "^(?:(?:\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29",
            "|\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\d|30)",
            "|(?:02)-(?:0[1-9]|1\\d|2[0-8])))",
            "T(?:(?:[01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d(?:\\.\\d+)?(?:Z))$",
        ))
    });
    matches(&DATETIME, value)
}

/// `z.email()`.
pub fn is_email(value: &str) -> bool {
    static EMAIL: LazyLock<Regex> = LazyLock::new(|| {
        regex(
            "^(?:[A-Za-z0-9_'+\\-]+\\.)*[A-Za-z0-9_'+\\-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9\\-]*\\.)+[A-Za-z]{2,}$",
        )
    });
    matches(&EMAIL, value)
}

pub fn matches_pattern(pattern: &Regex, value: &str) -> bool {
    matches(pattern, value)
}

pub fn pattern(source: &str) -> Regex {
    regex(source)
}

/// `String.prototype.trim()`: WhiteSpace plus LineTerminator, which is not quite Rust's
/// `char::is_whitespace` (JS trims U+FEFF and keeps U+0085).
pub fn js_trim(value: &str) -> &str {
    value.trim_matches(is_js_space)
}

/// JavaScript's `\s` and `trim()` set.
pub fn is_js_space(c: char) -> bool {
    {
        matches!(
            c,
            '\u{0009}'..='\u{000D}'
                | '\u{0020}'
                | '\u{00A0}'
                | '\u{1680}'
                | '\u{2000}'..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
        )
    }
}

/// A JavaScript number as JSON: whole numbers print without a fraction.
pub fn js_value(number: f64) -> Value {
    if number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0 {
        Value::from(number as i64)
    } else {
        Value::from(number)
    }
}

/// `String.prototype.length`.
pub fn js_len(value: &str) -> usize {
    value.encode_utf16().count()
}

pub fn object(value: &Value) -> Checked<&Map<String, Value>> {
    value.as_object().ok_or(Invalid)
}

pub fn required<'a>(object: &'a Map<String, Value>, key: &str) -> Checked<&'a Value> {
    object.get(key).ok_or(Invalid)
}

/// A string with zod's `.trim()` (when `trim`), `.min(min)` and `.max(max)`.
pub fn string(value: &Value, trim: bool, min: usize, max: usize) -> Checked<String> {
    let raw = value.as_str().ok_or(Invalid)?;
    let value = if trim { js_trim(raw) } else { raw };
    let length = js_len(value);
    if length < min || length > max {
        return Err(Invalid);
    }
    Ok(value.to_owned())
}

pub fn string_field(
    object: &Map<String, Value>,
    key: &str,
    trim: bool,
    min: usize,
    max: usize,
) -> Checked<String> {
    string(required(object, key)?, trim, min, max)
}

/// `.optional()`: absent is `None`, anything present must pass.
pub fn optional_string(
    object: &Map<String, Value>,
    key: &str,
    trim: bool,
    min: usize,
    max: usize,
) -> Checked<Option<String>> {
    object
        .get(key)
        .map(|value| string(value, trim, min, max))
        .transpose()
}

pub fn uuid(value: &Value) -> Checked<String> {
    let value = value.as_str().ok_or(Invalid)?;
    is_uuid(value).then(|| value.to_owned()).ok_or(Invalid)
}

pub fn uuid_field(object: &Map<String, Value>, key: &str) -> Checked<String> {
    uuid(required(object, key)?)
}

/// `z.uuid().nullable().optional()`.
pub fn nullish_uuid_field(object: &Map<String, Value>, key: &str) -> Checked<Option<String>> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => uuid(value).map(Some),
    }
}

/// `z.int()`: a number with no fraction inside the safe-integer range.
pub fn int(value: &Value) -> Checked<i64> {
    const MAX_SAFE: f64 = 9_007_199_254_740_991.0;
    let number = value.as_number().ok_or(Invalid)?;
    if let Some(integer) = number.as_i64() {
        return ((integer as f64).abs() <= MAX_SAFE)
            .then_some(integer)
            .ok_or(Invalid);
    }
    let float = number.as_f64().ok_or(Invalid)?;
    if !float.is_finite() || float.fract() != 0.0 || float.abs() > MAX_SAFE {
        return Err(Invalid);
    }
    Ok(float as i64)
}

pub fn int_field(object: &Map<String, Value>, key: &str) -> Checked<i64> {
    int(required(object, key)?)
}

/// `z.number().min(min).max(max)`.
pub fn number_field(object: &Map<String, Value>, key: &str, min: f64, max: f64) -> Checked<f64> {
    let number = required(object, key)?.as_f64().ok_or(Invalid)?;
    (number.is_finite() && number >= min && number <= max)
        .then_some(number)
        .ok_or(Invalid)
}

/// `z.enum([...])`.
pub fn one_of(object: &Map<String, Value>, key: &str, allowed: &[&str]) -> Checked<String> {
    let value = required(object, key)?.as_str().ok_or(Invalid)?;
    allowed
        .contains(&value)
        .then(|| value.to_owned())
        .ok_or(Invalid)
}

/// `z.boolean()`.
pub fn boolean_field(object: &Map<String, Value>, key: &str) -> Checked<bool> {
    required(object, key)?.as_bool().ok_or(Invalid)
}

/// `z.boolean().default(fallback)`: absent takes the default, `null` still fails.
pub fn boolean_or(object: &Map<String, Value>, key: &str, fallback: bool) -> Checked<bool> {
    object
        .get(key)
        .map_or(Ok(fallback), |value| value.as_bool().ok_or(Invalid))
}

/// `z.array(z.uuid()).max(max).default([])`: absent is empty, `null` fails, every item
/// must be a UUID.
pub fn uuid_list(object: &Map<String, Value>, key: &str, max: usize) -> Checked<Vec<String>> {
    let Some(value) = object.get(key) else {
        return Ok(Vec::new());
    };
    let items = value.as_array().ok_or(Invalid)?;
    if items.len() > max {
        return Err(Invalid);
    }
    items.iter().map(uuid).collect()
}

/// `z.number().int().positive()`.
pub fn positive_int_field(object: &Map<String, Value>, key: &str) -> Checked<i64> {
    let value = int_field(object, key)?;
    (value > 0).then_some(value).ok_or(Invalid)
}

pub fn iso_datetime_field(object: &Map<String, Value>, key: &str) -> Checked<String> {
    let value = required(object, key)?.as_str().ok_or(Invalid)?;
    is_iso_datetime(value)
        .then(|| value.to_owned())
        .ok_or(Invalid)
}

/// `Number(value)` for the JSON values a request can carry. Arrays and objects are refused
/// (zod would coerce `["7"]` to 7; no client sends that).
pub fn js_number(value: &Value) -> Option<f64> {
    match value {
        Value::Number(number) => number.as_f64(),
        Value::Bool(flag) => Some(if *flag { 1.0 } else { 0.0 }),
        Value::Null => Some(0.0),
        Value::String(text) => {
            let text = js_trim(text);
            if text.is_empty() {
                return Some(0.0);
            }
            if let Some(hex) = text.strip_prefix("0x").or_else(|| text.strip_prefix("0X")) {
                return u64::from_str_radix(hex, 16).ok().map(|n| n as f64);
            }
            match text {
                "Infinity" | "+Infinity" => Some(f64::INFINITY),
                "-Infinity" => Some(f64::NEG_INFINITY),
                _ if text
                    .chars()
                    .all(|c| c.is_ascii_digit() || "+-.eE".contains(c)) =>
                {
                    text.parse::<f64>().ok()
                }
                _ => None,
            }
        }
        Value::Array(_) | Value::Object(_) => None,
    }
}

/// `z.coerce.number().int()` plus a `min..=max` range; the coerced number is what is passed on.
pub fn coerced_int(value: &Value, min: i64, max: i64) -> Checked<i64> {
    const MAX_SAFE: f64 = 9_007_199_254_740_991.0;
    let number = js_number(value).ok_or(Invalid)?;
    if !number.is_finite() || number.fract() != 0.0 || number.abs() > MAX_SAFE {
        return Err(Invalid);
    }
    let number = number as i64;
    (min..=max)
        .contains(&number)
        .then_some(number)
        .ok_or(Invalid)
}

/// `z.coerce.number()`: `Number(value)`, finite.
pub fn coerced_number(value: &Value) -> Checked<f64> {
    js_number(value)
        .filter(|number| number.is_finite())
        .ok_or(Invalid)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn uuids_follow_zod() {
        assert!(is_uuid("a63c5607-ff04-4d58-9ae8-51dc23c6f100"));
        assert!(is_uuid("00000000-0000-0000-0000-000000000000"));
        assert!(!is_uuid("a63c5607-ff04-0d58-9ae8-51dc23c6f100"));
        assert!(!is_uuid("a63c5607-ff04-4d58-cae8-51dc23c6f100"));
        assert!(!is_uuid("a63c5607ff044d589ae851dc23c6f100"));
    }

    #[test]
    fn datetimes_need_seconds_and_z() {
        assert!(is_iso_datetime("2026-11-14T10:15:30Z"));
        assert!(is_iso_datetime("2026-11-14T10:15:30.123456Z"));
        assert!(is_iso_datetime("2024-02-29T00:00:00Z"));
        assert!(!is_iso_datetime("2026-02-29T00:00:00Z"));
        assert!(!is_iso_datetime("2026-11-14T10:15Z"));
        assert!(!is_iso_datetime("2026-11-14T10:15:30+05:30"));
        assert!(!is_iso_datetime("2026-11-14 10:15:30Z"));
    }

    #[test]
    fn integers_accept_whole_floats() {
        assert_eq!(int(&json!(5)), Ok(5));
        assert_eq!(int(&json!(5.0)), Ok(5));
        assert_eq!(int(&json!(5.5)), Err(Invalid));
        assert_eq!(int(&json!("5")), Err(Invalid));
        assert_eq!(int(&json!(9_007_199_254_740_992_u64)), Err(Invalid));
    }

    #[test]
    fn strings_trim_like_javascript() {
        assert_eq!(js_trim("\u{feff} hi \u{3000}"), "hi");
        assert_eq!(js_trim("\u{0085}hi"), "\u{0085}hi");
        assert_eq!(js_len("😀"), 2);
        assert_eq!(string(&json!("  ab  "), true, 2, 2), Ok("ab".into()));
        assert_eq!(string(&json!("  ab  "), false, 2, 2), Err(Invalid));
    }

    #[test]
    fn emails_follow_zod() {
        assert!(is_email("owner@dealer.co.in"));
        assert!(is_email("first.last+crm@dealer.com"));
        assert!(!is_email(".owner@dealer.com"));
        assert!(!is_email("owner@dealer"));
        assert!(!is_email("owner..x@dealer.com"));
    }

    #[test]
    fn lists_and_booleans_follow_zod() {
        let object = json!({ "a": [], "b": null, "c": ["a63c5607-ff04-4d58-9ae8-51dc23c6f100"],
            "d": ["x"], "t": true, "n": null });
        let object = object.as_object().cloned().unwrap_or_default();
        assert_eq!(uuid_list(&object, "missing", 2), Ok(vec![]));
        assert_eq!(uuid_list(&object, "a", 2), Ok(vec![]));
        assert_eq!(uuid_list(&object, "b", 2), Err(Invalid));
        assert_eq!(uuid_list(&object, "c", 0), Err(Invalid));
        assert_eq!(uuid_list(&object, "c", 1).map(|v| v.len()), Ok(1));
        assert_eq!(uuid_list(&object, "d", 2), Err(Invalid));
        assert_eq!(boolean_field(&object, "t"), Ok(true));
        assert_eq!(boolean_field(&object, "n"), Err(Invalid));
        assert_eq!(boolean_or(&object, "missing", true), Ok(true));
        assert_eq!(boolean_or(&object, "n", true), Err(Invalid));
    }

    #[test]
    fn optional_rejects_null() {
        let object = json!({ "a": null });
        let object = object.as_object().cloned().unwrap_or_default();
        assert_eq!(optional_string(&object, "a", true, 0, 5), Err(Invalid));
        assert_eq!(optional_string(&object, "b", true, 0, 5), Ok(None));
        assert_eq!(nullish_uuid_field(&object, "a"), Ok(None));
    }
}
