//! The few JavaScript value rules the ported provider parsers depend on, so a payload
//! the TypeScript accepted is accepted here and one it rejected is rejected.

use chrono::{DateTime, NaiveDate, NaiveDateTime, SecondsFormat, Utc};
use serde_json::{Map, Number, Value};

/// `String.length`: UTF-16 code units.
pub fn length(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `value !== null && typeof value === 'object' && !Array.isArray(value)`
pub fn record(value: Option<&Value>) -> Option<&Map<String, Value>> {
    value.and_then(Value::as_object)
}

/// `String(number)` for the numbers JSON carries.
pub fn number_string(number: &Number) -> String {
    if let Some(integer) = number.as_i64() {
        return integer.to_string();
    }
    if let Some(integer) = number.as_u64() {
        return integer.to_string();
    }
    let float = number.as_f64().unwrap_or(f64::NAN);
    if float.fract() == 0.0 && float.abs() < 1e21 {
        format!("{float:.0}")
    } else {
        float.to_string()
    }
}

/// A trimmed non-empty string, or a finite number as text (the adapters' `text`).
pub fn text_or_number(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(text) => Some(text.trim())
            .filter(|t| !t.is_empty())
            .map(str::to_owned),
        Value::Number(number) => Some(number_string(number)),
        _ => None,
    }
}

/// A trimmed non-empty string only.
pub fn text(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

/// A trimmed non-empty string of at most `maximum` UTF-16 units (`boundedText`).
pub fn bounded_text(value: Option<&Value>, maximum: usize) -> Option<String> {
    text(value).filter(|text| length(text) <= maximum)
}

/// `Date.parse` for the ISO 8601 forms providers and our webhooks send. Text without
/// an offset is read as UTC, as the Trigger runtime did.
pub fn parse_date(text: &str) -> Option<DateTime<Utc>> {
    let text = text.trim();
    DateTime::parse_from_rfc3339(text)
        .map(|at| at.with_timezone(&Utc))
        .ok()
        .or_else(|| {
            // Meta's `2026-11-14T10:00:00+0000`: an offset without the colon.
            DateTime::parse_from_str(text, "%Y-%m-%dT%H:%M:%S%.f%z")
                .map(|at| at.with_timezone(&Utc))
                .ok()
        })
        .or_else(|| {
            [
                "%Y-%m-%dT%H:%M:%S%.f",
                "%Y-%m-%dT%H:%M",
                "%Y-%m-%d %H:%M:%S",
                "%Y-%m-%d %H:%M",
            ]
            .iter()
            .find_map(|format| NaiveDateTime::parse_from_str(text, format).ok())
            .map(|naive| naive.and_utc())
        })
        .or_else(|| {
            NaiveDate::parse_from_str(text, "%Y-%m-%d")
                .ok()
                .and_then(|date| date.and_hms_opt(0, 0, 0))
                .map(|naive| naive.and_utc())
        })
}

/// `Date.prototype.toISOString`: milliseconds and `Z`.
pub fn iso(at: DateTime<Utc>) -> String {
    at.to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// `Number(text)` for a trimmed string; `None` when it is not a finite number.
pub fn finite_number(text: &str) -> Option<f64> {
    let text = text.trim();
    if text.is_empty() {
        return Some(0.0);
    }
    text.parse::<f64>().ok().filter(|number| number.is_finite())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn follows_javascript() {
        assert_eq!(length("é😀"), 3);
        assert_eq!(text_or_number(Some(&json!(12))), Some("12".into()));
        assert_eq!(text_or_number(Some(&json!(1.5))), Some("1.5".into()));
        assert_eq!(text_or_number(Some(&json!("  "))), None);
        assert_eq!(text(Some(&json!(12))), None);
        assert_eq!(bounded_text(Some(&json!(" abc ")), 3), Some("abc".into()));
        assert_eq!(bounded_text(Some(&json!("abcd")), 3), None);
        assert_eq!(
            parse_date("2026-11-14T10:00:00+05:30").map(iso).as_deref(),
            Some("2026-11-14T04:30:00.000Z")
        );
        assert_eq!(
            parse_date("2026-11-14T10:00:00+0000").map(iso).as_deref(),
            Some("2026-11-14T10:00:00.000Z")
        );
        assert!(parse_date("tomorrow").is_none());
        assert_eq!(finite_number("1.7e9"), Some(1.7e9));
        assert_eq!(finite_number("inf"), None);
    }
}
