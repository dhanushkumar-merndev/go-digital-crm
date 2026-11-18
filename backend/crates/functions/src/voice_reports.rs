//! What our voice server reports back. Port of `provider-ai-agent-result` (the
//! end-of-call outcome, summary, answers and transcript), `provider-voice-ai-event`
//! (answered, ended, recording ready) and `provider-webhook-ai-voice` (the earlier call
//! status webhook keyed by the CRM call in its metadata), with `_shared/ai-agent.ts`.
//!
//! The first two are signed with `AI_AGENT_SERVICE_SECRET` over `{timestamp}.{body}` and
//! each also carries the call's context token, so a leaked signature still reaches only an
//! open call. The webhook is signed with `AI_VOICE_WEBHOOK_SECRET`.

use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use fancy_regex::Regex;
use gateway::GatewayError;
use platform::crypto::{constant_time_eq, hmac_sha256_hex, sha256_base64url};
use platform::envelope::json_response;
use serde_json::{Map, Value, json};
use std::sync::LazyLock;

use crate::check::{self, Checked, Invalid};
use crate::common::declared_too_large;
use crate::kit::{self, service_rpc};
use crate::leads::dial_next_auto_calls;
use crate::{FnRequest, FnState, Registry};

pub fn register(registry: &mut Registry) {
    registry.register(
        "provider-ai-agent-result",
        kit::handler(provider_ai_agent_result),
    );
    registry.register(
        "provider-voice-ai-event",
        kit::handler(provider_voice_ai_event),
    );
    registry.register(
        "provider-webhook-ai-voice",
        kit::handler(provider_webhook_ai_voice),
    );
}

const MAX_BODY_BYTES: usize = 512_000;
const LANGUAGES: &[&str] = &["en-IN", "hi-IN", "kn-IN", "ta-IN", "te-IN", "ml-IN"];

static TOKEN: LazyLock<Regex> = LazyLock::new(|| check::pattern("^[a-f0-9]{64}$"));
static TEN_DIGITS: LazyLock<Regex> = LazyLock::new(|| check::pattern("^[0-9]{10}$"));
static SIGNATURE: LazyLock<Regex> = LazyLock::new(|| check::pattern("^sha256=[a-f0-9]{64}$"));
static ANSWER_KEY: LazyLock<Regex> = LazyLock::new(|| check::pattern("^[a-z_]{2,40}$"));
static SAFE_CODE: LazyLock<Regex> = LazyLock::new(|| check::pattern("^[A-Z0-9_]{3,100}$"));

fn agent_json(status: StatusCode, body: Value) -> Response {
    json_response(status, &body)
}

fn code(status: StatusCode, code: &str) -> Response {
    agent_json(status, json!({ "code": code }))
}

fn header_text<'a>(headers: &'a HeaderMap, name: &str) -> &'a str {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(check::js_trim)
        .unwrap_or("")
}

/// `{timestamp}.{body}` under HMAC-SHA256, within five minutes of now. `request.text()`
/// decodes the body as UTF-8 (bad bytes become U+FFFD), and the TS signed and measured
/// that decoded text, so this does the same.
fn signed_body(
    headers: &HeaderMap,
    body: &[u8],
    secret_env: &str,
    timestamp_header: &str,
    signature_header: &str,
) -> Option<String> {
    let text = String::from_utf8_lossy(body).into_owned();
    if text.len() > MAX_BODY_BYTES {
        return None;
    }
    let secret = std::env::var(secret_env).unwrap_or_default();
    let secret = check::js_trim(&secret);
    let timestamp = header_text(headers, timestamp_header);
    let supplied = header_text(headers, signature_header).to_lowercase();
    if check::js_len(secret) < 32
        || !check::matches_pattern(&TEN_DIGITS, timestamp)
        || !check::matches_pattern(&SIGNATURE, &supplied)
    {
        return None;
    }
    let seconds: i64 = timestamp.parse().ok()?;
    let now = chrono::Utc::now().timestamp_millis() as f64 / 1000.0;
    if (now - seconds as f64).abs() > 300.0 {
        return None;
    }
    let expected = format!(
        "sha256={}",
        hmac_sha256_hex(secret.as_bytes(), format!("{timestamp}.{text}").as_bytes())
    );
    constant_time_eq(supplied.as_bytes(), expected.as_bytes()).then_some(text)
}

fn signed_agent_body(request: &FnRequest) -> Option<String> {
    if declared_too_large(&request.headers, MAX_BODY_BYTES) {
        return None;
    }
    signed_body(
        &request.headers,
        &request.body,
        "AI_AGENT_SERVICE_SECRET",
        "x-ai-agent-timestamp",
        "x-ai-agent-signature",
    )
}

/// `aiAgentRpcFailure`.
fn rpc_failure(error: &GatewayError) -> Response {
    match error.message.as_str() {
        "AI_CALL_TOKEN_INVALID" => code(StatusCode::FORBIDDEN, "AI_CALL_TOKEN_INVALID"),
        "AUTO_CALL_NOT_FOUND" => code(StatusCode::NOT_FOUND, "AUTO_CALL_NOT_FOUND"),
        "AI_CALL_CLOSED" => code(StatusCode::CONFLICT, "AI_CALL_CLOSED"),
        _ if error.code == "22023" => {
            code(StatusCode::UNPROCESSABLE_ENTITY, "AI_CALL_RESULT_INVALID")
        }
        _ => code(StatusCode::INTERNAL_SERVER_ERROR, "AI_AGENT_REQUEST_FAILED"),
    }
}

/// `.nullable().optional()`: absent and null are both `None`.
fn nullish<'a>(object: &'a Map<String, Value>, key: &str) -> Option<&'a Value> {
    object.get(key).filter(|value| !value.is_null())
}

fn nullish_duration(object: &Map<String, Value>) -> Checked<Option<i64>> {
    nullish(object, "duration_seconds")
        .map(|value| {
            let seconds = check::int(value)?;
            (0..=86_400)
                .contains(&seconds)
                .then_some(seconds)
                .ok_or(Invalid)
        })
        .transpose()
}

fn context_token(object: &Map<String, Value>) -> Checked<String> {
    let token = check::required(object, "context_token")?
        .as_str()
        .ok_or(Invalid)?;
    check::matches_pattern(&TOKEN, token)
        .then(|| token.to_owned())
        .ok_or(Invalid)
}

// ------------------------------------------------------------------ provider-ai-agent-result

const OUTCOMES: &[&str] = &[
    "ANSWERED_QUALIFIED",
    "CALLBACK_REQUESTED",
    "NOT_INTERESTED",
    "DO_NOT_CALL",
    "WRONG_NUMBER",
    "NO_RESPONSE",
    "VOICEMAIL",
    "FAILED",
];

/// `answerValue`: a trimmed 1-120 string, a finite number or a boolean.
fn answer_value(value: &Value) -> Checked<Value> {
    match value {
        Value::String(_) => check::string(value, true, 1, 120).map(Value::String),
        Value::Number(number) if number.as_f64().is_some_and(f64::is_finite) => Ok(value.clone()),
        Value::Bool(_) => Ok(value.clone()),
        _ => Err(Invalid),
    }
}

fn agent_result_args(body: &Value) -> Checked<Value> {
    let object = check::object(body)?;
    let call_id = check::uuid_field(object, "call_id")?;
    let token = context_token(object)?;
    let outcome = check::one_of(object, "outcome", OUTCOMES)?;
    let language = nullish(object, "language")
        .map(|value| {
            value
                .as_str()
                .filter(|language| LANGUAGES.contains(language))
                .map(str::to_owned)
                .ok_or(Invalid)
        })
        .transpose()?;
    let summary = nullish(object, "summary")
        .map(|value| check::string(value, true, 0, 4000))
        .transpose()?;
    let mut answers = Map::new();
    if let Some(given) = object.get("answers") {
        for (key, value) in given.as_object().ok_or(Invalid)? {
            if !check::matches_pattern(&ANSWER_KEY, key) {
                return Err(Invalid);
            }
            answers.insert(key.clone(), answer_value(value)?);
        }
    }
    let mut turns = Vec::new();
    if let Some(given) = object.get("turns") {
        let given = given.as_array().ok_or(Invalid)?;
        if given.len() > 400 {
            return Err(Invalid);
        }
        for turn in given {
            let turn = check::object(turn)?;
            turns.push(json!({
                "speaker": check::one_of(turn, "speaker", &["AGENT", "CUSTOMER"])?,
                "text": check::string_field(turn, "text", true, 1, 4000)?,
            }));
        }
    }
    Ok(json!({
        "target_call_id": call_id,
        "target_context_token": token,
        "target_outcome": outcome,
        "target_language": language,
        "target_summary": summary,
        "target_answers": answers,
        "target_turns": turns,
        "target_duration_seconds": nullish_duration(object)?,
    }))
}

async fn provider_ai_agent_result(state: FnState, request: FnRequest) -> Response {
    if request.method != axum::http::Method::POST {
        return code(StatusCode::METHOD_NOT_ALLOWED, "METHOD_NOT_ALLOWED");
    }
    let Some(raw) = signed_agent_body(&request) else {
        return code(StatusCode::UNAUTHORIZED, "INVALID_SIGNATURE");
    };
    let Ok(body) = serde_json::from_str::<Value>(&raw) else {
        return code(StatusCode::BAD_REQUEST, "INVALID_JSON");
    };
    let Ok(args) = agent_result_args(&body) else {
        return code(StatusCode::UNPROCESSABLE_ENTITY, "INVALID_PAYLOAD");
    };
    let call_id = args["target_call_id"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    let result = match service_rpc(&state, "record_auto_ai_call_result", args).await {
        Ok(result) => result,
        Err(error) => return rpc_failure(&error),
    };
    let replayed = check_true(&result, "replayed");
    // The telecaller's next lead is dialled now rather than at the next minute.
    if !replayed {
        let _ = dial_next_auto_calls(&state, &format!("ai-agent-result:{call_id}"), 5).await;
    }
    agent_json(
        StatusCode::OK,
        json!({
            "code": if replayed { "REPLAYED" } else { "RECORDED" },
            "answered": result.get("answered").cloned().filter(|v| !v.is_null()).unwrap_or(Value::Bool(false)),
        }),
    )
}

/// `result.flag` in a JS condition.
fn check_true(result: &Value, key: &str) -> bool {
    result.get(key).is_some_and(crate::core::truthy)
}

// ------------------------------------------------------------------ provider-voice-ai-event

struct VoiceEvent {
    call_id: String,
    context_token: String,
    voice_call_id: String,
    event: &'static str,
    status: Option<String>,
    duration: Option<i64>,
    recording_url: Option<String>,
}

/// `z.url().max(4096)`.
fn url_field(object: &Map<String, Value>, key: &str) -> Checked<String> {
    let url = check::required(object, key)?.as_str().ok_or(Invalid)?;
    if check::js_len(url) > 4096 || reqwest::Url::parse(check::js_trim(url)).is_err() {
        return Err(Invalid);
    }
    Ok(url.to_owned())
}

fn voice_event(body: &Value) -> Checked<VoiceEvent> {
    let object = check::object(body)?;
    let event = match object.get("event").and_then(Value::as_str) {
        Some("answered") => "answered",
        Some("ended") => "ended",
        Some("recording") => "recording",
        _ => return Err(Invalid),
    };
    let call_id = check::uuid_field(object, "call_id")?;
    let context_token = context_token(object)?;
    let voice_call_id = check::uuid_field(object, "voice_call_id")?;
    let (status, duration, recording_url) = match event {
        "ended" => (
            Some(check::one_of(
                object,
                "status",
                &["COMPLETED", "BUSY", "NO_ANSWER", "FAILED"],
            )?),
            nullish_duration(object)?,
            None,
        ),
        "recording" => (None, None, Some(url_field(object, "recording_url")?)),
        _ => (None, None, None),
    };
    Ok(VoiceEvent {
        call_id,
        context_token,
        voice_call_id,
        event,
        status,
        duration,
        recording_url,
    })
}

async fn provider_voice_ai_event(state: FnState, request: FnRequest) -> Response {
    if request.method != axum::http::Method::POST {
        return code(StatusCode::METHOD_NOT_ALLOWED, "METHOD_NOT_ALLOWED");
    }
    let failed = || code(StatusCode::INTERNAL_SERVER_ERROR, "AI_AGENT_REQUEST_FAILED");
    let Some(raw) = signed_agent_body(&request) else {
        return code(StatusCode::UNAUTHORIZED, "INVALID_SIGNATURE");
    };
    let Ok(body) = serde_json::from_str::<Value>(&raw) else {
        return code(StatusCode::BAD_REQUEST, "INVALID_JSON");
    };
    let Ok(input) = voice_event(&body) else {
        return code(StatusCode::UNPROCESSABLE_ENTITY, "INVALID_PAYLOAD");
    };
    let applied = service_rpc(
        &state,
        "apply_voice_ai_call_event",
        json!({
            "target_call_id": input.call_id,
            "target_context_token": input.context_token,
            "target_event": input.event,
            "target_status": input.status,
            "target_duration_seconds": input.duration,
            // The recording is known by the voice call it belongs to.
            "target_recording_ref": (input.event == "recording").then_some(&input.voice_call_id),
        }),
    )
    .await;
    let result = match applied {
        Ok(result) => result,
        Err(error) => return rpc_failure(&error),
    };
    let recording_id = result
        .get("recording_id")
        .filter(|id| crate::core::truthy(id));
    if let (Some(url), Some(recording_id)) = (&input.recording_url, recording_id) {
        // The signed URL is temporary input; the job copies the file to Tigris. A failed
        // enqueue answers 500, and the voice server's retry is safe here: the recording
        // row and this idempotency key both dedupe.
        let recording_key = match recording_id {
            Value::String(id) => id.clone(),
            other => other.to_string(),
        };
        let queued = match jobs::spec::find("provider-recording-ingest") {
            Some(task) => jobs::Queue::new(state.db.clone())
                .enqueue(
                    task,
                    &json!({
                        "organizationId": result.get("organization_id"),
                        "branchId": result.get("branch_id"),
                        "callId": result.get("call_id"),
                        "recordingId": recording_id,
                        "providerRecordingUrl": url,
                        "mimeType": "audio/mpeg",
                    }),
                    Some(&format!("voice-ai-recording:{recording_key}")),
                    None,
                )
                .await
                .is_ok(),
            None => false,
        };
        if !queued {
            return failed();
        }
    }
    if input.event == "ended" && !check_true(&result, "pending_result") {
        let _ = dial_next_auto_calls(&state, &format!("voice-ai-event:{}", input.call_id), 5).await;
    }
    code(StatusCode::OK, "APPLIED")
}

// ------------------------------------------------------------------ provider-webhook-ai-voice

fn webhook_json(status: StatusCode, code: &str) -> Response {
    json_response(
        status,
        &json!({ "ok": status.as_u16() < 400, "code": code }),
    )
}

fn no_content() -> Response {
    let mut response = StatusCode::NO_CONTENT.into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// `safeCode`: a code-shaped error message passes through, anything else is generic.
fn safe_code(message: &str) -> String {
    if check::matches_pattern(&SAFE_CODE, message) {
        message.to_owned()
    } else {
        "AI_VOICE_WEBHOOK_FAILED".to_owned()
    }
}

fn normalized_call_status(value: Option<&Value>) -> Option<&'static str> {
    let status = value?.as_str()?;
    Some(match check::js_trim(status).to_uppercase().as_str() {
        "QUEUED" | "PENDING" => "PENDING",
        "RINGING" => "RINGING",
        "ANSWERED" | "IN_PROGRESS" => "IN_PROGRESS",
        "COMPLETED" => "COMPLETED",
        "NO_ANSWER" | "BUSY" | "FAILED" => "FAILED",
        "CANCELED" | "CANCELLED" => "CANCELLED",
        _ => return None,
    })
}

/// `validatedRecordingUrl`: https only, no credentials or fragment.
fn validated_recording_url(value: &str) -> Result<String, String> {
    let invalid = || "AI_VOICE_RECORDING_URL_INVALID".to_owned();
    if check::js_len(value) > 2048 {
        return Err(invalid());
    }
    // `new URL` threw a TypeError whose message is not code-shaped.
    let url = reqwest::Url::parse(value).map_err(|_| "Invalid URL".to_owned())?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some_and(|password| !password.is_empty())
        || url.fragment().is_some_and(|fragment| !fragment.is_empty())
    {
        return Err(invalid());
    }
    Ok(url.to_string())
}

fn validated_recording_mime(value: Option<&str>) -> Result<String, String> {
    let value = value
        .filter(|value| !value.is_empty())
        .unwrap_or("audio/mpeg");
    let normalized = check::js_trim(value.split(';').next().unwrap_or("")).to_lowercase();
    const ALLOWED: &[&str] = &[
        "audio/mpeg",
        "audio/mp4",
        "audio/wav",
        "audio/x-wav",
        "audio/ogg",
        "audio/webm",
    ];
    if ALLOWED.contains(&normalized.as_str()) {
        Ok(normalized)
    } else {
        Err("AI_VOICE_RECORDING_MIME_INVALID".to_owned())
    }
}

/// The recording fields of a COMPLETED event: (url, provider id, mime type).
fn recording_fields(
    payload: &Map<String, Value>,
    url: &Value,
    provider_call_id: &str,
) -> Result<(String, String, String), String> {
    let url = url
        .as_str()
        .filter(|url| !check::js_trim(url).is_empty())
        .ok_or_else(|| "AI_VOICE_RECORDING_URL_INVALID".to_owned())?;
    let url = validated_recording_url(url)?;
    let recording_id = match payload.get("recording_id") {
        None => None,
        Some(Value::String(id)) => Some(id.as_str()),
        Some(_) => return Err("AI_VOICE_RECORDING_ID_INVALID".to_owned()),
    };
    let mime = match payload.get("recording_mime_type") {
        None => None,
        Some(Value::String(mime)) => Some(mime.as_str()),
        Some(_) => return Err("AI_VOICE_RECORDING_MIME_INVALID".to_owned()),
    };
    let provider_id = recording_id
        .map(check::js_trim)
        .filter(|id| !id.is_empty())
        .unwrap_or(provider_call_id)
        .to_owned();
    if check::js_len(&provider_id) > 255 {
        return Err("AI_VOICE_RECORDING_ID_INVALID".to_owned());
    }
    Ok((url, provider_id, validated_recording_mime(mime)?))
}

fn trimmed_text(object: &Map<String, Value>, key: &str) -> String {
    object
        .get(key)
        .and_then(Value::as_str)
        .map(|text| check::js_trim(text).to_owned())
        .unwrap_or_default()
}

/// `Number.isSafeInteger` within 0..=86400.
fn safe_duration(value: &Value) -> bool {
    check::int(value).is_ok_and(|seconds| (0..=86_400).contains(&seconds))
}

async fn provider_webhook_ai_voice(state: FnState, request: FnRequest) -> Response {
    if request.method != axum::http::Method::POST {
        return webhook_json(StatusCode::METHOD_NOT_ALLOWED, "METHOD_NOT_ALLOWED");
    }
    if declared_too_large(&request.headers, MAX_BODY_BYTES)
        || String::from_utf8_lossy(&request.body).len() > MAX_BODY_BYTES
    {
        return webhook_json(StatusCode::PAYLOAD_TOO_LARGE, "PAYLOAD_TOO_LARGE");
    }
    let Some(raw) = signed_body(
        &request.headers,
        &request.body,
        "AI_VOICE_WEBHOOK_SECRET",
        "x-ai-voice-timestamp",
        "x-ai-voice-signature",
    ) else {
        return webhook_json(StatusCode::UNAUTHORIZED, "INVALID_SIGNATURE");
    };
    let Ok(payload) = serde_json::from_str::<Value>(&raw) else {
        return webhook_json(StatusCode::BAD_REQUEST, "INVALID_JSON");
    };
    let invalid = || webhook_json(StatusCode::UNPROCESSABLE_ENTITY, "INVALID_EVENT");
    let Some(payload) = payload.as_object() else {
        return invalid();
    };
    let empty = Map::new();
    let metadata = payload
        .get("metadata")
        .and_then(Value::as_object)
        .unwrap_or(&empty);
    let organization_id = trimmed_text(metadata, "organization_id");
    let crm_call_id = trimmed_text(metadata, "crm_call_id");
    let provider_call_id = trimmed_text(payload, "call_id");
    let provider_event_id = trimmed_text(payload, "event_id");
    let next_status = normalized_call_status(payload.get("status"));
    let Some(next_status) = next_status.filter(|_| {
        !organization_id.is_empty()
            && !crm_call_id.is_empty()
            && !provider_call_id.is_empty()
            && !provider_event_id.is_empty()
    }) else {
        return invalid();
    };
    if payload
        .get("duration_seconds")
        .is_some_and(|value| !safe_duration(value))
    {
        return webhook_json(StatusCode::UNPROCESSABLE_ENTITY, "INVALID_DURATION");
    }
    if payload.get("outcome").is_some_and(|outcome| {
        outcome
            .as_str()
            .is_none_or(|outcome| check::js_len(check::js_trim(outcome)) > 100)
    }) {
        return webhook_json(StatusCode::UNPROCESSABLE_ENTITY, "INVALID_OUTCOME");
    }
    let mut recording = None;
    if next_status == "COMPLETED"
        && let Some(url) = payload.get("recording_url")
    {
        match recording_fields(payload, url, &provider_call_id) {
            Ok(fields) => recording = Some(fields),
            Err(error) => {
                return webhook_json(StatusCode::UNPROCESSABLE_ENTITY, &safe_code(&error));
            }
        }
    }
    let claimed = service_rpc(
        &state,
        "claim_ai_voice_webhook_event",
        json!({
            "target_organization_id": organization_id,
            "target_call_id": crm_call_id,
            "target_provider_event_id": provider_event_id,
            "target_provider_call_id": provider_call_id,
            "target_payload_hash": sha256_base64url(&raw),
        }),
    )
    .await;
    let Ok(claim) = claimed else {
        return webhook_json(
            StatusCode::UNPROCESSABLE_ENTITY,
            "WEBHOOK_IDENTITY_REJECTED",
        );
    };
    if !check_true(&claim, "claimed") {
        return no_content();
    }
    let lease = (
        claim
            .get("event_id")
            .filter(|id| crate::core::truthy(id))
            .cloned(),
        claim
            .get("lease_token")
            .filter(|token| crate::core::truthy(token))
            .cloned(),
    );
    let (Some(event_id), Some(lease_token)) = lease else {
        return webhook_json(
            StatusCode::SERVICE_UNAVAILABLE,
            "AI_VOICE_WEBHOOK_CLAIM_INVALID",
        );
    };
    let outcome = payload
        .get("outcome")
        .and_then(Value::as_str)
        .map(check::js_trim)
        .filter(|outcome| !outcome.is_empty());
    let run = apply_webhook_event(
        &state,
        WebhookEvent {
            event_id: &event_id,
            lease_token: &lease_token,
            organization_id: &organization_id,
            crm_call_id: &crm_call_id,
            provider_call_id: &provider_call_id,
            next_status,
            outcome,
            duration: payload.get("duration_seconds"),
            recording: recording.as_ref(),
        },
    )
    .await;
    match run {
        Ok(()) => no_content(),
        Err(error) => {
            let code = safe_code(&error);
            let _ = service_rpc(
                &state,
                "fail_ai_voice_webhook_event",
                json!({
                    "target_event_id": event_id,
                    "target_lease_token": lease_token,
                    "target_safe_error_code": code,
                }),
            )
            .await;
            webhook_json(StatusCode::SERVICE_UNAVAILABLE, &code)
        }
    }
}

struct WebhookEvent<'a> {
    event_id: &'a Value,
    lease_token: &'a Value,
    organization_id: &'a str,
    crm_call_id: &'a str,
    provider_call_id: &'a str,
    next_status: &'static str,
    outcome: Option<&'a str>,
    duration: Option<&'a Value>,
    recording: Option<&'a (String, String, String)>,
}

/// Everything after the claim. `Err` is the message the TS threw.
async fn apply_webhook_event(state: &FnState, event: WebhookEvent<'_>) -> Result<(), String> {
    let applied = service_rpc(
        state,
        "apply_ai_voice_call_event",
        json!({
            "target_event_id": event.event_id,
            "target_lease_token": event.lease_token,
            "target_organization_id": event.organization_id,
            "target_call_id": event.crm_call_id,
            "target_provider_call_id": event.provider_call_id,
            "target_next_status": event.next_status,
            "target_outcome": event.outcome,
            "target_duration_seconds": event.duration,
            "target_recording_provider_id": event.recording.map(|(_, id, _)| id),
        }),
    )
    .await
    .map_err(|error| error.message)?;
    let truthy = |key: &str| {
        applied
            .get(key)
            .filter(|value| crate::core::truthy(value))
            .cloned()
    };
    let (Some(call_id), Some(branch_id)) = (truthy("call_id"), truthy("branch_id")) else {
        return Err("AI_VOICE_CALL_EVENT_APPLY_INVALID".to_owned());
    };
    if let (Some((url, _, mime)), Some(recording_id)) = (event.recording, truthy("recording_id"))
        && applied.get("recording_status").and_then(Value::as_str) != Some("READY")
    {
        let recording_key = match &recording_id {
            Value::String(id) => id.clone(),
            other => other.to_string(),
        };
        let task = jobs::spec::find("provider-recording-ingest")
            .ok_or_else(|| "RECORDING_INGEST_ENQUEUE_FAILED".to_owned())?;
        jobs::Queue::new(state.db.clone())
            .enqueue(
                task,
                &json!({
                    "organizationId": event.organization_id,
                    "branchId": branch_id,
                    "callId": call_id,
                    "recordingId": recording_id,
                    "providerRecordingUrl": url,
                    "mimeType": mime,
                }),
                Some(&format!("ai-voice-recording:{recording_key}")),
                None,
            )
            .await
            .map_err(|_| "RECORDING_INGEST_ENQUEUE_FAILED".to_owned())?;
    }
    let completed = service_rpc(
        state,
        "complete_ai_voice_webhook_event",
        json!({ "target_event_id": event.event_id, "target_lease_token": event.lease_token }),
    )
    .await;
    match completed {
        Ok(value) if crate::core::truthy(&value) => Ok(()),
        _ => Err("AI_VOICE_WEBHOOK_LEASE_LOST".to_owned()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agent_results_are_cleaned_like_zod() {
        let body = json!({
            "call_id": "2e79c952-1815-4632-8770-29369a80a710",
            "context_token": "a".repeat(64),
            "outcome": "ANSWERED_QUALIFIED",
            "summary": "  Wants a City  ",
            "answers": { "interested_model": " City ", "budget_max": 1_200_000, "finance_required": true },
            "turns": [{ "speaker": "AGENT", "text": " Hello ", "extra": 1 }],
            "duration_seconds": 42.0,
        });
        let args = agent_result_args(&body).unwrap();
        assert_eq!(args["target_summary"], "Wants a City");
        assert_eq!(args["target_answers"]["interested_model"], "City");
        assert_eq!(
            args["target_turns"],
            json!([{ "speaker": "AGENT", "text": "Hello" }])
        );
        assert_eq!(args["target_duration_seconds"], 42);
        let mut bad = body.clone();
        bad["answers"] = json!({ "Bad-Key": "x" });
        assert!(agent_result_args(&bad).is_err());
        let mut null_answer = body;
        null_answer["answers"] = json!({ "variant": null });
        assert!(agent_result_args(&null_answer).is_err());
    }

    #[test]
    fn recording_urls_must_be_plain_https() {
        assert!(validated_recording_url("https://rec.example/a.mp3").is_ok());
        assert_eq!(
            validated_recording_url("http://rec.example/a.mp3").unwrap_err(),
            "AI_VOICE_RECORDING_URL_INVALID"
        );
        assert!(validated_recording_url("https://u:p@rec.example/a").is_err());
        assert!(validated_recording_url("https://rec.example/a#x").is_err());
        assert_eq!(
            safe_code(&validated_recording_url("nope").unwrap_err()),
            "AI_VOICE_WEBHOOK_FAILED"
        );
        assert_eq!(
            validated_recording_mime(Some("Audio/MP4; codecs=x")).unwrap(),
            "audio/mp4"
        );
        assert_eq!(validated_recording_mime(Some("")).unwrap(), "audio/mpeg");
    }

    #[test]
    fn statuses_normalize() {
        assert_eq!(
            normalized_call_status(Some(&json!(" busy "))),
            Some("FAILED")
        );
        assert_eq!(
            normalized_call_status(Some(&json!("answered"))),
            Some("IN_PROGRESS")
        );
        assert_eq!(normalized_call_status(Some(&json!(3))), None);
    }
}
