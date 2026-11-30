//! Our own voice server (Plivo for the line, Sarvam for speech and language), which runs
//! AI agent calls. Port of `_shared/voice-backend.ts` and `_shared/voice-ai-script.ts`.
//! Its URL and API key are platform secrets, so no tenant credential is involved. The
//! voice server stays generic: everything about cars, dealerships and CRM fields is the
//! call brief built here.

use platform::outbound::ObservedSend;
use std::time::Duration;

use serde_json::{Map, Value, json};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);

/// `VoiceBackendError`: the safe code, and whether more calls would fail the same way.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VoiceError {
    pub code: &'static str,
    pub pause_dialer: bool,
}

impl VoiceError {
    const fn new(code: &'static str, pause_dialer: bool) -> Self {
        Self { code, pause_dialer }
    }
}

#[derive(Debug, Clone)]
pub struct VoiceConfig {
    pub url: String,
    pub api_key: String,
}

impl VoiceConfig {
    /// `voiceBackendConfig`: `VOICE_BACKEND_URL` (one trailing slash dropped) and
    /// `VOICE_BACKEND_API_KEY`, both required.
    pub fn from_env() -> Option<Self> {
        let url = std::env::var("VOICE_BACKEND_URL").ok()?;
        let url = url.trim();
        let url = url.strip_suffix('/').unwrap_or(url).to_owned();
        let api_key = std::env::var("VOICE_BACKEND_API_KEY")
            .ok()?
            .trim()
            .to_owned();
        (!url.is_empty() && !api_key.is_empty()).then_some(Self { url, api_key })
    }
}

/// `voiceNumber`: E.164, which the voice server requires. A 10-digit Indian mobile
/// (or one behind a trunk `0`) gets `+91`.
pub fn voice_number(value: &str) -> Result<String, VoiceError> {
    let mut digits: String = value.chars().filter(char::is_ascii_digit).collect();
    if digits.len() == 11 && digits.starts_with('0') {
        digits.remove(0);
    }
    if digits.len() == 10 {
        digits.insert_str(0, "91");
    }
    let valid = (8..=15).contains(&digits.len()) && !digits.starts_with('0');
    if valid {
        Ok(format!("+{digits}"))
    } else {
        Err(VoiceError::new("VOICE_AI_NUMBER_INVALID", false))
    }
}

/// `failureFor`: why a rejected call failed.
fn failure_for(status: u16, code: Option<&str>) -> VoiceError {
    if status == 401 || status == 403 {
        return VoiceError::new("VOICE_AI_AUTH_FAILED", true);
    }
    match code {
        Some("provider_not_configured") => VoiceError::new("VOICE_AI_NOT_CONFIGURED", true),
        Some("outside_call_hours") => VoiceError::new("VOICE_AI_OUTSIDE_HOURS", false),
        _ if status == 429 => VoiceError::new("VOICE_AI_RATE_LIMITED", false),
        _ if (400..500).contains(&status) => VoiceError::new("VOICE_AI_REJECTED", false),
        _ => VoiceError::new("VOICE_AI_UNAVAILABLE", false),
    }
}

pub struct StartCall<'a> {
    pub job_id: &'a str,
    pub call_id: &'a str,
    pub context_token: &'a str,
    pub to_number: &'a str,
    pub caller_id: Option<&'a str>,
    pub ring_timeout_sec: i64,
    pub max_duration_sec: i64,
    pub brief: Map<String, Value>,
}

/// `startVoiceAiCall`: places one call and returns the voice server's call id. The job
/// id is the idempotency key, so a retried dispatch cannot ring the customer twice.
pub async fn start_call(
    http: &reqwest::Client,
    config: &VoiceConfig,
    input: StartCall<'_>,
) -> Result<String, VoiceError> {
    let mut body = input.brief;
    body.insert("to".into(), Value::String(voice_number(input.to_number)?));
    if let Some(from) = input.caller_id.filter(|from| !from.is_empty()) {
        body.insert("from".into(), Value::from(from));
    }
    body.insert(
        "ring_timeout_secs".into(),
        Value::from(input.ring_timeout_sec),
    );
    body.insert(
        "max_duration_secs".into(),
        Value::from(input.max_duration_sec),
    );
    body.insert(
        "crm".into(),
        json!({ "call_id": input.call_id, "context_token": input.context_token }),
    );
    let response = http
        .post(format!("{}/v1/calls", config.url))
        .header("x-api-key", &config.api_key)
        .header("idempotency-key", input.job_id)
        .json(&body)
        .timeout(REQUEST_TIMEOUT)
        .send_observed("voice-server")
        .await
        .map_err(|_| VoiceError::new("VOICE_AI_UNREACHABLE", false))?;
    let status = response.status();
    let body: Option<Value> = response.json().await.ok();
    if !status.is_success() {
        let code = body
            .as_ref()
            .and_then(|body| body.get("error"))
            .and_then(|error| error.get("code"))
            .and_then(Value::as_str);
        // The voice server's reason (no caller number, bad field, ...) is otherwise lost
        // behind VOICE_AI_REJECTED; it names settings, never the customer.
        let reason = body
            .as_ref()
            .and_then(|body| body.get("error"))
            .and_then(|error| error.get("message"))
            .and_then(Value::as_str)
            .map(|message| message.chars().take(200).collect::<String>());
        tracing::warn!(
            status = status.as_u16(),
            ?code,
            ?reason,
            "voice server refused the call"
        );
        return Err(failure_for(status.as_u16(), code));
    }
    body.as_ref()
        .and_then(|body| body.get("call_id"))
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .ok_or(VoiceError::new("VOICE_AI_RESPONSE_MALFORMED", false))
}

/// `testVoiceBackend`: proves the URL and key without placing a call.
pub async fn ping(http: &reqwest::Client, config: &VoiceConfig) -> Result<(), VoiceError> {
    let response = http
        .get(format!("{}/v1/ping", config.url))
        .header("x-api-key", &config.api_key)
        .timeout(REQUEST_TIMEOUT)
        .send_observed("voice-server")
        .await
        .map_err(|_| VoiceError::new("VOICE_AI_UNREACHABLE", false))?;
    if response.status().is_success() {
        Ok(())
    } else {
        Err(failure_for(response.status().as_u16(), None))
    }
}

// ------------------------------------------------------------------ call brief

const LANGUAGE_NAMES: &[(&str, &str)] = &[
    ("en-IN", "English"),
    ("hi-IN", "Hindi"),
    ("kn-IN", "Kannada"),
    ("ta-IN", "Tamil"),
    ("te-IN", "Telugu"),
    ("ml-IN", "Malayalam"),
];

fn language_name(code: &str) -> Option<&'static str> {
    LANGUAGE_NAMES
        .iter()
        .find(|(key, _)| *key == code)
        .map(|(_, name)| *name)
}

/// The CRM fields `record_auto_ai_call_result` accepts: (key, label, description, type,
/// options).
const FIELDS: &[(&str, &str, &str, &str, &[&str])] = &[
    (
        "interested_model",
        "Interested model",
        "The car model the customer wants.",
        "text",
        &[],
    ),
    (
        "variant",
        "Variant",
        "The variant or trim of that model.",
        "text",
        &[],
    ),
    (
        "purchase_timeline",
        "Purchase timeline",
        "When they plan to buy, for example 'this month' or '2-3 months'.",
        "text",
        &[],
    ),
    (
        "budget_max",
        "Maximum budget",
        "Their maximum budget in rupees, as a plain number such as 1200000.",
        "number",
        &[],
    ),
    (
        "finance_required",
        "Finance required",
        "Whether they need a car loan.",
        "boolean",
        &[],
    ),
    (
        "exchange_required",
        "Exchange required",
        "Whether they want to exchange an old vehicle.",
        "boolean",
        &[],
    ),
    (
        "test_drive_required",
        "Test drive required",
        "Whether they want a test drive.",
        "boolean",
        &[],
    ),
    (
        "temperature",
        "Buying intent",
        "HOT if ready to buy soon, WARM if interested, COLD if just exploring.",
        "choice",
        &["HOT", "WARM", "COLD"],
    ),
    (
        "not_interested",
        "Reason not interested",
        "Why they are not interested, only if they are not.",
        "text",
        &[],
    ),
    // Read from the transcript, never asked; the voice server sends it as the outcome.
    (
        "call_outcome",
        "Call outcome",
        "ANSWERED_QUALIFIED: questions answered. CALLBACK_REQUESTED: asked to be called later. \
         VOICEMAIL: a machine answered. NO_RESPONSE: the customer never really spoke.",
        "choice",
        &[
            "ANSWERED_QUALIFIED",
            "CALLBACK_REQUESTED",
            "NOT_INTERESTED",
            "DO_NOT_CALL",
            "WRONG_NUMBER",
            "NO_RESPONSE",
            "VOICEMAIL",
        ],
    ),
];

fn field_json(field: &(&str, &str, &str, &str, &[&str])) -> Value {
    let (key, label, description, kind, options) = *field;
    let mut value = json!({ "key": key, "label": label, "description": description, "type": kind });
    if !options.is_empty() {
        value["options"] = json!(options);
    }
    value
}

/// JavaScript's `\s`.
fn is_js_space(c: char) -> bool {
    c.is_whitespace() || c == '\u{FEFF}'
}

/// `text(value, limit)`: a string collapsed to one line, trimmed and cut to `limit`
/// UTF-16 units; anything else is empty. Lead fields come from outside forms, so a value
/// can only ever be one line of the prompt.
fn text(value: Option<&Value>, limit: usize) -> String {
    let Some(Value::String(raw)) = value else {
        return String::new();
    };
    let mut collapsed = String::with_capacity(raw.len());
    let mut in_space = false;
    for c in raw.chars() {
        if is_js_space(c) {
            if !in_space {
                collapsed.push(' ');
            }
            in_space = true;
        } else {
            collapsed.push(c);
            in_space = false;
        }
    }
    let mut units = 0;
    collapsed
        .trim_matches(is_js_space)
        .chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= limit
        })
        .collect()
}

fn get<'a>(object: &'a Map<String, Value>, key: &str) -> Option<&'a Value> {
    object.get(key)
}

fn questions(script: &Map<String, Value>) -> Vec<(String, String)> {
    let Some(Value::Array(items)) = script.get("questions") else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let ask = text(item.get("ask"), 300);
            let field = item
                .get("field")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            (!ask.is_empty()).then_some((ask, field))
        })
        .collect()
}

fn other_languages(script: &Map<String, Value>, language: &str) -> Vec<&'static str> {
    let Some(Value::Array(codes)) = script.get("languages") else {
        return Vec::new();
    };
    codes
        .iter()
        .filter_map(Value::as_str)
        .filter(|code| *code != language)
        .filter_map(language_name)
        .collect()
}

fn closing_line(context: &Map<String, Value>, script: &Map<String, Value>) -> String {
    let custom = text(get(script, "closing"), 400);
    if !custom.is_empty() {
        return custom;
    }
    let executive = text(get(context, "executive_first_name"), 40);
    let who = if executive.is_empty() {
        "Our executive".to_owned()
    } else {
        format!("Our executive {executive}")
    };
    format!("Thank you for your time. {who} will get in touch with you soon. Have a nice day!")
}

fn or(value: String, fallback: &str) -> String {
    if value.is_empty() {
        fallback.to_owned()
    } else {
        value
    }
}

fn system_prompt(context: &Map<String, Value>, script: &Map<String, Value>) -> String {
    let language = context
        .get("language")
        .and_then(Value::as_str)
        .unwrap_or("");
    let agent = or(text(get(script, "agent_name"), 40), "the assistant");
    let dealership = or(text(get(context, "dealership_name"), 80), "the dealership");
    let branch = text(get(context, "branch_name"), 80);
    let model = text(get(context, "interested_model"), 80);
    let source = text(get(context, "source"), 40);
    let executive = text(get(context, "executive_first_name"), 40);
    let intro = text(get(script, "intro"), 400);
    let question_lines: Vec<String> = questions(script)
        .iter()
        .enumerate()
        .map(|(index, (ask, field))| {
            let hint = FIELDS[..FIELDS.len() - 1]
                .iter()
                .find(|candidate| candidate.0 == field)
                .map(|candidate| candidate.2);
            match hint {
                Some(hint) => format!("{}. {ask} ({hint})", index + 1),
                None => format!("{}. {ask}", index + 1),
            }
        })
        .collect();
    let others = other_languages(script, language);
    let enquiry = if model.is_empty() {
        "They made a car enquiry.".to_owned()
    } else if source.is_empty() {
        format!("They enquired about the {model}.")
    } else {
        format!("They enquired about the {model} through {source}.")
    };
    let branch_part = if branch.is_empty() {
        String::new()
    } else {
        format!(" ({branch})")
    };
    let intro_part = if intro.is_empty() {
        String::new()
    } else {
        format!(" {intro}")
    };
    let others_part = if others.is_empty() {
        String::new()
    } else {
        format!(
            " If the customer prefers {}, continue in that language.",
            others.join(" or ")
        )
    };
    let mut lines = vec![
        format!(
            "You are {agent}, an automated phone assistant for {dealership}{branch_part}, a car dealership in India."
        ),
        format!("You are on a live phone call with a customer who made an enquiry. {enquiry}"),
        "The call has already told them it is an AI assistant and asked if you have the right person.".to_owned(),
        String::new(),
        format!(
            "When they confirm, say you are {agent} from {dealership}.{intro_part} Then ask if it is a good time to talk for a minute."
        ),
        String::new(),
        format!("Goal: {}", text(get(script, "goal"), 800)),
        String::new(),
        "Ask these questions, one at a time, in a natural order:".to_owned(),
    ];
    lines.extend(question_lines);
    lines.extend([
        String::new(),
        "How to speak:".to_owned(),
        format!(
            "- Start in {}.{others_part}",
            language_name(language).unwrap_or("English")
        ),
        "- Say numbers and prices the way people say them in India (lakh, crore).".to_owned(),
        format!(
            "- Never invent prices, offers, discounts, stock or delivery dates. If asked, say {} will share the details.",
            or(executive, "our sales executive")
        ),
        String::new(),
        "When to end the call:".to_owned(),
        format!(
            "- All questions answered: say \"{}\" in the customer's language, then end_call.",
            closing_line(context, script)
        ),
        "- They are busy or ask to be called later: ask for a convenient time, then close politely and end_call.".to_owned(),
        "- They are not interested: thank them and end_call.".to_owned(),
        "- They ask not to be called again: apologise and end_call.".to_owned(),
        "- You reached the wrong person: apologise and end_call.".to_owned(),
    ]);
    lines.join("\n")
}

/// `voiceCallBrief`: the dealership's AI call script and the lead as the voice server's
/// brief. `context` is `get_auto_ai_call_dispatch_context`.
pub fn call_brief(context: &Map<String, Value>, customer_name: Option<&str>) -> Map<String, Value> {
    let empty = Map::new();
    let script = context
        .get("script")
        .and_then(Value::as_object)
        .unwrap_or(&empty);
    let customer = customer_name.map(|name| Value::String(name.to_owned()));
    let lead_name = or(
        or(
            text(get(context, "customer_first_name"), 100),
            &text(customer.as_ref(), 100),
        ),
        "Customer",
    );
    let mut brief = Map::new();
    brief.insert("lead_name".into(), Value::String(lead_name));
    brief.insert(
        "system_prompt".into(),
        Value::String(system_prompt(context, script)),
    );
    brief.insert("language".into(), Value::from("auto"));
    brief.insert(
        "initial_language".into(),
        context.get("language").cloned().unwrap_or(Value::Null),
    );
    brief.insert(
        "extract_fields".into(),
        Value::Array(FIELDS.iter().map(field_json).collect()),
    );
    // The script's voice choices. Speaker names differ between TTS models, so a voice is
    // only sent with its model (scripts saved before the picker carry a bulbul:v2 name
    // the server no longer offers, and keep its default voice).
    let pick = |key: &str| {
        script
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| {
                !value.is_empty()
                    && value.len() <= 64
                    && value
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
            })
            .map(|value| Value::String(value.to_owned()))
    };
    if let (Some(model), Some(voice)) = (pick("tts_model"), pick("voice")) {
        brief.insert("tts_model".into(), model);
        brief.insert("voice".into(), voice);
    }
    if let Some(model) = pick("llm_model") {
        brief.insert("llm_model".into(), model);
    }
    if let Some(kb) = pick("knowledge_base_id") {
        brief.insert("knowledge_base_id".into(), kb);
    }
    brief
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_become_e164() {
        assert_eq!(voice_number("98450 12345").unwrap(), "+919845012345");
        assert_eq!(voice_number("09845012345").unwrap(), "+919845012345");
        assert_eq!(voice_number("+44 20 7946 0958").unwrap(), "+442079460958");
        assert_eq!(
            voice_number("123").unwrap_err().code,
            "VOICE_AI_NUMBER_INVALID"
        );
    }

    #[test]
    fn failures_classify_like_the_ts() {
        assert!(failure_for(401, None).pause_dialer);
        assert_eq!(
            failure_for(400, Some("outside_call_hours")).code,
            "VOICE_AI_OUTSIDE_HOURS"
        );
        assert_eq!(failure_for(429, None).code, "VOICE_AI_RATE_LIMITED");
        assert_eq!(failure_for(503, None).code, "VOICE_AI_UNAVAILABLE");
    }

    #[test]
    fn brief_collapses_lead_text_and_lists_fields() {
        let context: Map<String, Value> = serde_json::from_value(json!({
            "language": "kn-IN",
            "dealership_name": "Go  Honda\nBengaluru",
            "interested_model": "City",
            "source": "Website",
            "customer_first_name": null,
            "script": {
                "agent_name": "Asha",
                "goal": "Qualify the lead",
                "languages": ["kn-IN", "en-IN", "xx"],
                "questions": [{ "ask": "Which model?", "field": "interested_model" }, { "ask": "  " }],
            },
        }))
        .unwrap();
        let brief = call_brief(&context, Some(" Ravi  Kumar "));
        assert_eq!(brief["lead_name"], "Ravi Kumar");
        let prompt = brief["system_prompt"].as_str().unwrap();
        assert!(prompt.starts_with("You are Asha, an automated phone assistant for Go Honda Bengaluru, a car dealership in India."));
        assert!(prompt.contains("They enquired about the City through Website."));
        assert!(prompt.contains("1. Which model? (The car model the customer wants.)"));
        assert!(prompt.contains(
            "- Start in Kannada. If the customer prefers English, continue in that language."
        ));
        assert!(!prompt.contains("2. "));
        assert_eq!(brief["extract_fields"].as_array().unwrap().len(), 10);
        assert_eq!(brief["initial_language"], "kn-IN");
        // No model in the script: no voice choices are sent.
        assert!(brief.get("voice").is_none() && brief.get("tts_model").is_none());
        assert!(brief.get("llm_model").is_none() && brief.get("knowledge_base_id").is_none());
    }

    #[test]
    fn brief_carries_the_scripts_voice_choices() {
        let script = |extra: Value| {
            let mut script = json!({
                "agent_name": "Asha",
                "goal": "Qualify the lead",
                "languages": ["en-IN"],
                "questions": [{ "ask": "Which model?" }],
            });
            script
                .as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            serde_json::from_value::<Map<String, Value>>(json!({ "script": script })).unwrap()
        };
        let brief = call_brief(
            &script(json!({
                "voice": "simran_en_automobile",
                "tts_model": "bulbul:v4-flash",
                "llm_model": "gemma4",
                "knowledge_base_id": "019a0000-0000-7000-8000-000000000001",
            })),
            None,
        );
        assert_eq!(brief["voice"], "simran_en_automobile");
        assert_eq!(brief["tts_model"], "bulbul:v4-flash");
        assert_eq!(brief["llm_model"], "gemma4");
        assert_eq!(
            brief["knowledge_base_id"],
            "019a0000-0000-7000-8000-000000000001"
        );
        // An old script: a bulbul:v2 voice and no model keeps the server's default.
        let old = call_brief(&script(json!({ "voice": "anushka" })), None);
        assert!(old.get("voice").is_none());
        // Anything that is not a plain id is dropped, not forwarded.
        let bad = call_brief(&script(json!({ "llm_model": "gemma4\"; drop" })), None);
        assert!(bad.get("llm_model").is_none());
    }
}
