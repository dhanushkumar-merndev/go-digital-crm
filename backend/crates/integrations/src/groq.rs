//! Groq chat completions, OpenAI compatible (`trigger/providers/groq-text.ts`):
//! translation of call turns to English, then the call summary and CRM field
//! suggestions. Nothing is applied here: the database fills only empty requirement
//! fields and a person reviews the rest (AGENTS.md section 19).

use platform::outbound::ObservedSend;
use std::collections::BTreeMap;
use std::time::Duration;

use chrono::{DateTime, FixedOffset, NaiveDate, NaiveDateTime, SecondsFormat, Utc};
use serde_json::{Map, Value, json};

pub const DEFAULT_BASE_URL: &str = "https://api.groq.com/openai/v1";

/// Bounded so a long call is translated in pieces that fit one response.
const TRANSLATION_CHUNK_CHARACTERS: usize = 6_000;

const TRANSLATION_PROMPT: &str = "You translate an automobile dealership phone call into English. The turns come from speaker separation; speaker_id is the voice, not the role. Translate each turn faithfully into natural English (keep names, car models, prices and numbers exactly; if a turn is already English, return it unchanged). Decide which speaker_id is the dealership AGENT (greets for the showroom, offers models, prices or test drives) and which is the CUSTOMER; use UNKNOWN when it is not clear. Return JSON only: {\"turns\":[{\"id\":number,\"english\":string}],\"roles\":{\"<speaker_id>\":\"AGENT\"|\"CUSTOMER\"|\"UNKNOWN\"}} with one entry per input id.";

const ANALYSIS_PROMPT: &str = "You review an English automobile dealership call transcript with AGENT and CUSTOMER lines. Return JSON only: {\"summary\":string,\"fields\":object}. The summary is a short factual recap (what the customer wants, budget, timeline, objections, agreed next step). fields may include customer_name, phone, email, interested_model, variant, budget_max, purchase_timeline, finance_required, exchange_required, test_drive_required, competitors, lifecycle_status, temperature, next_followup_at and lost_reason only when the call directly supports them. budget_max is the top of the stated budget as a number of rupees (15 lakh = 1500000). purchase_timeline is short text such as \"This month\" or \"Within 3 months\". finance_required, exchange_required and test_drive_required are true or false. competitors is an array of other brands or models the customer is considering. temperature is HOT (ready to buy, intent confirmed), WARM (interested, not committed) or COLD (little engagement). Only suggest lost_reason when the customer clearly gives a reason and lifecycle_status is Lost. next_followup_at is the agreed next contact or visit as ISO 8601 with the offset of the call time given in the user message, or null; resolve relative days such as \"this Saturday\" from that call time. Preserve uncertain wording rather than inventing details. All fields are suggestions requiring human approval.";

const LIFECYCLE_STATUSES: [&str; 6] = [
    "New",
    "Contacted",
    "Qualified",
    "Appointment Scheduled",
    "Transferred to Sales",
    "Lost",
];

pub type GroqResult<T> = Result<T, String>;

#[derive(Debug, Clone)]
pub struct Groq {
    client: reqwest::Client,
    api_key: String,
    completions_url: String,
}

#[derive(Debug, Clone)]
pub struct SourceTurn {
    pub speaker_id: String,
    pub text: String,
}

#[derive(Debug, Clone, Default)]
pub struct Translated {
    pub english: Vec<String>,
    /// Sarvam speaker id to `AGENT` or `CUSTOMER`.
    pub roles: BTreeMap<String, String>,
}

#[derive(Debug, Clone)]
pub struct Analysis {
    pub summary: String,
    pub fields: Map<String, Value>,
}

fn failure_code(status: u16) -> String {
    match status {
        401 | 403 => "GROQ_AUTH_FAILED",
        429 => "GROQ_RATE_LIMITED",
        500.. => "GROQ_UNAVAILABLE",
        _ => "GROQ_REQUEST_FAILED",
    }
    .into()
}

fn chars(text: &str, limit: usize) -> String {
    text.chars().take(limit).collect()
}

/// JavaScript `String.length` (UTF-16 code units), which sized the chunks.
fn js_length(text: &str) -> usize {
    text.encode_utf16().count()
}

/// Splits turns into `(offset, turns)` chunks of about 6000 characters.
pub fn translation_chunks(turns: &[SourceTurn]) -> Vec<(usize, &[SourceTurn])> {
    let mut chunks = Vec::new();
    let (mut start, mut size) = (0, 0);
    for (index, turn) in turns.iter().enumerate() {
        let length = js_length(&turn.text);
        if index > start && size + length > TRANSLATION_CHUNK_CHARACTERS {
            chunks.push((start, &turns[start..index]));
            start = index;
            size = 0;
        }
        size += length;
    }
    if start < turns.len() {
        chunks.push((start, &turns[start..]));
    }
    chunks
}

impl Groq {
    pub fn new(client: reqwest::Client, api_key: &str, base_url: &str) -> Self {
        Self {
            client,
            api_key: api_key.to_owned(),
            completions_url: format!("{}/chat/completions", base_url.trim_end_matches('/')),
        }
    }

    async fn complete_json(
        &self,
        model: &str,
        system: &str,
        user: &str,
    ) -> GroqResult<Map<String, Value>> {
        let response = self
            .client
            .post(&self.completions_url)
            .bearer_auth(&self.api_key)
            .json(&json!({
                "model": model,
                "temperature": 0,
                "response_format": { "type": "json_object" },
                "messages": [
                    { "role": "system", "content": system },
                    { "role": "user", "content": user },
                ],
            }))
            .timeout(Duration::from_secs(120))
            .send_observed("groq")
            .await
            .map_err(|error| format!("groq: {}", error.without_url()))?;
        if !response.status().is_success() {
            return Err(failure_code(response.status().as_u16()));
        }
        let payload: Value = response.json().await.unwrap_or(Value::Null);
        let content = payload
            .pointer("/choices/0/message/content")
            .and_then(Value::as_str)
            .filter(|content| !content.is_empty())
            .ok_or_else(|| "GROQ_MALFORMED_RESPONSE".to_owned())?;
        match serde_json::from_str::<Value>(content) {
            Ok(Value::Object(map)) => Ok(map),
            _ => Err("GROQ_MALFORMED_RESPONSE".into()),
        }
    }

    /// English for every turn, in order, and the role of each speaker id.
    pub async fn translate_turns(
        &self,
        model: &str,
        language_code: Option<&str>,
        turns: &[SourceTurn],
    ) -> GroqResult<Translated> {
        let mut english: Vec<String> = turns.iter().map(|turn| turn.text.clone()).collect();
        let mut roles = BTreeMap::new();
        for (offset, chunk) in translation_chunks(turns) {
            let user = json!({
                "language": language_code.unwrap_or("unknown"),
                "turns": chunk.iter().enumerate().map(|(index, turn)| json!({
                    "id": index, "speaker_id": turn.speaker_id, "text": turn.text,
                })).collect::<Vec<_>>(),
            })
            .to_string();
            let parsed = self.complete_json(model, TRANSLATION_PROMPT, &user).await?;
            apply_translation(&parsed, offset, chunk.len(), &mut english, &mut roles);
        }
        Ok(Translated { english, roles })
    }

    /// Summary and validated suggestions; unknown or malformed fields are dropped.
    pub async fn analyze_call(
        &self,
        model: &str,
        transcript: &str,
        call_started_at: Option<DateTime<Utc>>,
    ) -> GroqResult<Analysis> {
        let call_time = call_started_at
            .map(|at| format!("Call time: {} (India, UTC+05:30)\n\n", india_call_time(at)))
            .unwrap_or_default();
        let user = format!("{call_time}{}", chars(transcript, 100_000));
        let parsed = self.complete_json(model, ANALYSIS_PROMPT, &user).await?;
        Ok(validate_analysis(&parsed))
    }
}

fn apply_translation(
    parsed: &Map<String, Value>,
    offset: usize,
    chunk_len: usize,
    english: &mut [String],
    roles: &mut BTreeMap<String, String>,
) {
    for item in parsed
        .get("turns")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let Some(id) = item
            .get("id")
            .and_then(Value::as_f64)
            .filter(|id| id.fract() == 0.0 && *id >= 0.0 && (*id as usize) < chunk_len)
        else {
            continue;
        };
        if let Some(text) = item
            .get("english")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
        {
            english[offset + id as usize] = chars(text, 12_000);
        }
    }
    if let Some(chunk_roles) = parsed.get("roles").and_then(Value::as_object) {
        for (speaker, role) in chunk_roles {
            // The first confident answer wins; a later chunk cannot swap the roles.
            if let Some(role @ ("AGENT" | "CUSTOMER")) = role.as_str()
                && !roles.contains_key(speaker)
            {
                roles.insert(speaker.clone(), role.to_owned());
            }
        }
    }
}

/// `Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'long', ... })`:
/// "Friday, 13 November 2026 at 3:05 pm". India has no daylight saving.
pub fn india_call_time(at: DateTime<Utc>) -> String {
    const FORMAT: &str = "%A, %-d %B %Y at %-I:%M %P";
    match FixedOffset::east_opt(19_800) {
        Some(india) => at.with_timezone(&india).format(FORMAT).to_string(),
        None => at.format(FORMAT).to_string(),
    }
}

/// `Number(value)` for the shapes a model returns.
fn js_number(value: &Value) -> f64 {
    match value {
        Value::Number(number) => number.as_f64().unwrap_or(f64::NAN),
        Value::String(text) if text.trim().is_empty() => 0.0,
        Value::String(text) => text.trim().parse().unwrap_or(f64::NAN),
        Value::Bool(flag) => f64::from(u8::from(*flag)),
        Value::Null => 0.0,
        _ => f64::NAN,
    }
}

/// `new Date(Date.parse(text)).toISOString()` for ISO forms; text without an offset is
/// read as UTC, as the Trigger runtime did.
fn iso_timestamp(text: &str) -> Option<String> {
    let text = text.trim();
    let parsed = DateTime::parse_from_rfc3339(text)
        .map(|at| at.with_timezone(&Utc))
        .ok()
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
        })?;
    Some(parsed.to_rfc3339_opts(SecondsFormat::Millis, true))
}

pub fn validate_analysis(parsed: &Map<String, Value>) -> Analysis {
    let summary = parsed
        .get("summary")
        .and_then(Value::as_str)
        .map(|text| chars(text.trim(), 12_000))
        .unwrap_or_default();
    let empty = Map::new();
    let candidate = parsed
        .get("fields")
        .and_then(Value::as_object)
        .unwrap_or(&empty);
    let mut fields = Map::new();
    // Lengths match the lead_requirements check constraints.
    for (key, maximum) in [
        ("customer_name", 200),
        ("phone", 40),
        ("email", 320),
        ("interested_model", 200),
        ("lost_reason", 500),
        ("variant", 120),
        ("purchase_timeline", 60),
    ] {
        if let Some(text) = candidate
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
        {
            fields.insert(key.into(), json!(chars(text, maximum)));
        }
    }
    if let Some(value) = candidate.get("budget_max").filter(|value| !value.is_null()) {
        let budget = js_number(value);
        if budget.is_finite() && budget > 0.0 && budget <= 1e9 {
            fields.insert("budget_max".into(), json!(budget.round() as i64));
        }
    }
    for key in [
        "finance_required",
        "exchange_required",
        "test_drive_required",
    ] {
        if let Some(flag) = candidate.get(key).and_then(Value::as_bool) {
            fields.insert(key.into(), json!(flag));
        }
    }
    if let Some(list) = candidate.get("competitors").and_then(Value::as_array) {
        let competitors: Vec<String> = list
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|item| !item.is_empty())
            .map(|item| chars(item, 80))
            .take(12)
            .collect();
        if !competitors.is_empty() {
            fields.insert("competitors".into(), json!(competitors));
        }
    }
    if let Some(status) = candidate
        .get("lifecycle_status")
        .and_then(Value::as_str)
        .filter(|status| LIFECYCLE_STATUSES.contains(status))
    {
        fields.insert("lifecycle_status".into(), json!(status));
    }
    let temperature = candidate
        .get("temperature")
        .and_then(Value::as_str)
        .map(str::to_uppercase)
        .unwrap_or_default();
    if ["HOT", "WARM", "COLD", "DORMANT"].contains(&temperature.as_str()) {
        fields.insert("temperature".into(), json!(temperature));
    }
    if let Some(at) = candidate
        .get("next_followup_at")
        .and_then(Value::as_str)
        .and_then(iso_timestamp)
    {
        fields.insert("next_followup_at".into(), json!(at));
    }
    if fields.contains_key("lost_reason")
        && fields.get("lifecycle_status").and_then(Value::as_str) != Some("Lost")
    {
        fields.remove("lost_reason");
    }
    Analysis { summary, fields }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn turn(text: &str) -> SourceTurn {
        SourceTurn {
            speaker_id: "0".into(),
            text: text.into(),
        }
    }

    #[test]
    fn chunks_like_the_ts() {
        let turns = vec![
            turn(&"a".repeat(4_000)),
            turn(&"b".repeat(3_000)),
            turn("c"),
        ];
        let chunks = translation_chunks(&turns);
        assert_eq!(chunks.len(), 2);
        assert_eq!((chunks[0].0, chunks[0].1.len()), (0, 1));
        assert_eq!((chunks[1].0, chunks[1].1.len()), (1, 2));
        let huge = vec![turn(&"x".repeat(7_000))];
        assert_eq!(translation_chunks(&huge).len(), 1);
        assert!(translation_chunks(&[]).is_empty());
    }

    #[test]
    fn applies_translations_and_first_roles() {
        let mut english = vec!["uno".to_owned(), "dos".to_owned()];
        let mut roles = BTreeMap::new();
        roles.insert("1".to_owned(), "CUSTOMER".to_owned());
        let parsed = json!({
            "turns": [{ "id": 1, "english": " two " }, { "id": 5, "english": "x" }, { "id": 0.5, "english": "y" }],
            "roles": { "0": "AGENT", "1": "AGENT", "2": "UNKNOWN" },
        });
        apply_translation(parsed.as_object().unwrap(), 0, 2, &mut english, &mut roles);
        assert_eq!(english, ["uno", "two"]);
        assert_eq!(roles.get("0").map(String::as_str), Some("AGENT"));
        assert_eq!(roles.get("1").map(String::as_str), Some("CUSTOMER"));
        assert!(!roles.contains_key("2"));
    }

    #[test]
    fn validates_fields_like_the_ts() {
        let parsed = json!({
            "summary": " Wants Elevate ",
            "fields": {
                "customer_name": " Ravi ", "phone": "", "budget_max": "1500000.4",
                "finance_required": true, "exchange_required": "yes",
                "competitors": ["Creta", " ", 4], "lifecycle_status": "Qualified",
                "temperature": "hot", "lost_reason": "price", "unknown": 1,
                "next_followup_at": "2026-11-14T10:00:00+05:30",
            }
        });
        let analysis = validate_analysis(parsed.as_object().unwrap());
        assert_eq!(analysis.summary, "Wants Elevate");
        assert_eq!(
            Value::Object(analysis.fields),
            json!({
                "customer_name": "Ravi", "budget_max": 1500000, "finance_required": true,
                "competitors": ["Creta"], "lifecycle_status": "Qualified", "temperature": "HOT",
                "next_followup_at": "2026-11-14T04:30:00.000Z",
            })
        );
        assert_eq!(
            iso_timestamp("2026-11-14").as_deref(),
            Some("2026-11-14T00:00:00.000Z")
        );
        assert_eq!(iso_timestamp("Saturday"), None);
    }

    #[test]
    fn formats_call_time_like_intl() {
        let at = DateTime::parse_from_rfc3339("2026-11-13T09:35:00Z")
            .unwrap()
            .with_timezone(&Utc);
        assert_eq!(india_call_time(at), "Friday, 13 November 2026 at 3:05 pm");
        let at = DateTime::parse_from_rfc3339("2026-11-13T18:30:00Z")
            .unwrap()
            .with_timezone(&Utc);
        assert_eq!(
            india_call_time(at),
            "Saturday, 14 November 2026 at 12:00 am"
        );
    }
}
