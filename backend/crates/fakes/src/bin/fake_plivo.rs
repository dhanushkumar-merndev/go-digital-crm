//! `fake-plivo`: a stand-in for the Plivo voice API, so the voice server's staff calls,
//! incoming IVR calls and AI calls run end to end with no account, no money and no
//! internet (local runs and the offline stress test).
//!
//! What it does, the way Plivo does it:
//!
//! - `POST /v1/Account/{id}/Call/` answers `request_uuid` at once, then rings: the
//!   `ring_url`, the `answer_url` (signed, XML back), the media WebSocket from a
//!   `<Stream>` answer with 20 ms μ-law silence and replies to `checkpoint` and
//!   `clearAudio`, and the `hangup_url` with the final status and duration.
//! - `DELETE .../Call/{uuid}/` and `.../Request/{uuid}/` end the call early.
//! - `GET .../Call/{uuid}/` gives a billing record; recordings, applications and numbers
//!   answer what the voice server expects.
//! - `POST /fake/inbound` `{ "from", "to", "digits"? }` starts an incoming call on the
//!   application's answer URL, pressing `digits` on the menu if given.
//!
//! Webhooks carry `X-Plivo-Signature-V3` made with `PLIVO_AUTH_TOKEN`, over the URL as
//! the voice server builds it. `FAKE_PLIVO_DELIVER_FROM` / `FAKE_PLIVO_DELIVER_TO`
//! rewrite only where they are sent (a URL behind Caddy reached directly).
//!
//! Number endings choose the outcome: `...0000` is not answered, `...1111` is busy;
//! anything else answers and talks for `FAKE_PLIVO_TALK_SECS` (a staff leg three times
//! as long, since the voice server hangs it up when the customer leaves).

use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use anyhow::Context;
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use futures::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::Notify;
use tokio_tungstenite::tungstenite::Message;

/// μ-law silence, one 20 ms frame at 8 kHz.
const FRAME: [u8; 160] = [0xFF; 160];

#[derive(Clone)]
struct Config {
    auth_token: String,
    talk_secs: u64,
    deliver_from: Option<String>,
    deliver_to: Option<String>,
    inbound_answer: String,
    inbound_hangup: String,
}

struct Call {
    hangup: Arc<Notify>,
    request_uuid: String,
    from: String,
    to: String,
    duration: Option<u64>,
}

#[derive(Clone)]
struct AppState {
    config: Arc<Config>,
    http: reqwest::Client,
    calls: Arc<Mutex<HashMap<String, Call>>>,
    application: Arc<Mutex<Option<(String, String, String)>>>,
}

impl AppState {
    fn calls(&self) -> std::sync::MutexGuard<'_, HashMap<String, Call>> {
        self.calls
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

fn env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "fake_plivo=info".into()),
        )
        .init();
    let voice_base = env("FAKE_PLIVO_VOICE_BASE").unwrap_or_else(|| "http://127.0.0.1:8080".into());
    let voice_base = voice_base.trim_end_matches('/').to_owned();
    let config = Config {
        auth_token: env("PLIVO_AUTH_TOKEN").context("PLIVO_AUTH_TOKEN is required")?,
        talk_secs: env("FAKE_PLIVO_TALK_SECS")
            .and_then(|v| v.parse().ok())
            .unwrap_or(6),
        deliver_from: env("FAKE_PLIVO_DELIVER_FROM"),
        deliver_to: env("FAKE_PLIVO_DELIVER_TO"),
        inbound_answer: format!("{voice_base}/plivo/inbound"),
        inbound_hangup: format!("{voice_base}/plivo/inbound-hangup"),
    };
    let addr: SocketAddr = env("FAKE_PLIVO_LISTEN")
        .unwrap_or_else(|| "127.0.0.1:56992".into())
        .parse()
        .context("FAKE_PLIVO_LISTEN")?;
    let state = AppState {
        config: Arc::new(config),
        http: reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .build()?,
        calls: Arc::default(),
        application: Arc::default(),
    };
    let app = Router::new()
        .route("/v1/Account/{account}/Call/", post(make_call))
        .route(
            "/v1/Account/{account}/Call/{uuid}/",
            get(call_detail).delete(hangup_call),
        )
        .route(
            "/v1/Account/{account}/Call/{uuid}/Record/",
            post(start_recording),
        )
        .route(
            "/v1/Account/{account}/Request/{uuid}/",
            axum::routing::delete(cancel_request),
        )
        .route("/v1/Account/{account}/Recording/", get(recordings))
        .route(
            "/v1/Account/{account}/Recording/{id}/",
            axum::routing::delete(no_content),
        )
        .route(
            "/v1/Account/{account}/Application/",
            get(applications).post(create_application),
        )
        .route(
            "/v1/Account/{account}/Application/{id}/",
            post(update_application),
        )
        .route("/v1/Account/{account}/Number/{number}/", post(link_number))
        .route("/fake/inbound", post(fake_inbound))
        .route("/healthz", get(|| async { "ok" }))
        .with_state(state);
    let listener = tokio::net::TcpListener::bind(addr).await?;
    tracing::info!(%addr, "fake Plivo listening");
    axum::serve(listener, app).await?;
    Ok(())
}

#[derive(Deserialize)]
struct MakeCall {
    from: String,
    to: String,
    answer_url: String,
    #[serde(default)]
    ring_url: Option<String>,
    #[serde(default)]
    hangup_url: Option<String>,
    #[serde(default)]
    time_limit: Option<u64>,
}

async fn make_call(State(state): State<AppState>, Json(req): Json<MakeCall>) -> Response {
    let request_uuid = uuid::Uuid::new_v4().to_string();
    let call_uuid = uuid::Uuid::new_v4().to_string();
    let leg = CallSpec {
        uuid: call_uuid,
        request_uuid: request_uuid.clone(),
        from: req.from,
        to: req.to.clone(),
        answer_url: req.answer_url,
        ring_url: req.ring_url,
        hangup_url: req.hangup_url,
        time_limit: req.time_limit.unwrap_or(3600),
        digits: None,
        outbound: true,
    };
    tokio::spawn(run_call(state, leg));
    (
        StatusCode::CREATED,
        Json(json!({ "api_id": uuid::Uuid::new_v4(), "message": "call fired", "request_uuid": request_uuid })),
    )
        .into_response()
}

#[derive(Deserialize)]
struct Inbound {
    from: String,
    to: String,
    #[serde(default)]
    digits: Option<String>,
}

async fn fake_inbound(State(state): State<AppState>, Json(req): Json<Inbound>) -> Response {
    let (answer, hangup) = state
        .application
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .as_ref()
        .map(|(_, a, h)| (a.clone(), h.clone()))
        .unwrap_or_else(|| {
            (
                state.config.inbound_answer.clone(),
                state.config.inbound_hangup.clone(),
            )
        });
    let call_uuid = uuid::Uuid::new_v4().to_string();
    let spec = CallSpec {
        uuid: call_uuid.clone(),
        request_uuid: String::new(),
        from: req.from.trim_start_matches('+').to_owned(),
        to: req.to.trim_start_matches('+').to_owned(),
        answer_url: answer,
        ring_url: None,
        hangup_url: Some(hangup),
        time_limit: 1800,
        digits: req.digits,
        outbound: false,
    };
    tokio::spawn(run_call(state, spec));
    Json(json!({ "call_uuid": call_uuid })).into_response()
}

struct CallSpec {
    uuid: String,
    request_uuid: String,
    from: String,
    to: String,
    answer_url: String,
    ring_url: Option<String>,
    hangup_url: Option<String>,
    time_limit: u64,
    digits: Option<String>,
    outbound: bool,
}

impl CallSpec {
    fn params(&self, status: &str) -> Vec<(String, String)> {
        vec![
            ("CallUUID".into(), self.uuid.clone()),
            ("RequestUUID".into(), self.request_uuid.clone()),
            ("From".into(), self.from.trim_start_matches('+').to_owned()),
            ("To".into(), self.to.trim_start_matches('+').to_owned()),
            ("CallStatus".into(), status.into()),
            (
                "Direction".into(),
                if self.outbound { "outbound" } else { "inbound" }.into(),
            ),
        ]
    }
}

async fn run_call(state: AppState, spec: CallSpec) {
    let hangup = Arc::new(Notify::new());
    state.calls().insert(
        spec.uuid.clone(),
        Call {
            hangup: hangup.clone(),
            request_uuid: spec.request_uuid.clone(),
            from: spec.from.clone(),
            to: spec.to.clone(),
            duration: None,
        },
    );
    let digits: String = spec.to.chars().filter(char::is_ascii_digit).collect();
    let refused = spec.outbound && (digits.ends_with("0000") || digits.ends_with("1111"));

    if let Some(ring) = &spec.ring_url {
        tokio::time::sleep(Duration::from_millis(300)).await;
        deliver(&state, ring, spec.params("ringing")).await;
    }
    if refused {
        let (status, cause) = if digits.ends_with("1111") {
            ("busy", "USER_BUSY")
        } else {
            tokio::time::sleep(Duration::from_secs(2)).await;
            ("no-answer", "NO_ANSWER")
        };
        finish(&state, &spec, status, cause, 0).await;
        return;
    }
    let early = tokio::select! {
        () = tokio::time::sleep(Duration::from_millis(900)) => false,
        () = hangup.notified() => true,
    };
    if early {
        finish(&state, &spec, "cancel", "ORIGINATOR_CANCEL", 0).await;
        return;
    }

    let answered = Instant::now();
    let xml = deliver(&state, &spec.answer_url, spec.params("in-progress"))
        .await
        .unwrap_or_default();
    let staff_leg = spec.answer_url.contains("/leg/");
    let talk = Duration::from_secs(if staff_leg {
        state.config.talk_secs * 3
    } else {
        state.config.talk_secs
    })
    .min(Duration::from_secs(spec.time_limit.max(1)));
    if let Some(ws) = stream_url(&xml) {
        let ws = rewrite(&state.config, &ws);
        if let Err(error) = run_stream(&ws, &spec, talk, &hangup).await {
            tracing::warn!(call = %spec.uuid, %error, "media stream failed");
        }
    } else if !xml.contains("<Hangup") {
        tokio::select! {
            () = tokio::time::sleep(talk) => {}
            () = hangup.notified() => {}
        }
    }
    let secs = answered.elapsed().as_secs().max(1);
    finish(&state, &spec, "completed", "NORMAL_CLEARING", secs).await;
}

async fn finish(state: &AppState, spec: &CallSpec, status: &str, cause: &str, secs: u64) {
    if let Some(call) = state.calls().get_mut(&spec.uuid) {
        call.duration = Some(secs);
    }
    if let Some(url) = &spec.hangup_url {
        let mut params = spec.params(status);
        params.push(("HangupCause".into(), cause.into()));
        params.push(("Duration".into(), secs.to_string()));
        params.push(("BillDuration".into(), secs.to_string()));
        deliver(state, url, params).await;
    }
    tracing::info!(call = %spec.uuid, %status, secs, to = %spec.to, "call ended");
}

/// Runs the bidirectional media stream until the talk time is up, the voice server
/// closes it, or the call is hung up through the API.
async fn run_stream(
    url: &str,
    spec: &CallSpec,
    talk: Duration,
    hangup: &Notify,
) -> anyhow::Result<()> {
    let (socket, _) = tokio::time::timeout(
        Duration::from_secs(10),
        tokio_tungstenite::connect_async(url),
    )
    .await
    .context("stream connect timed out")??;
    let (mut sink, mut stream) = socket.split();
    let stream_id = uuid::Uuid::new_v4().to_string();
    let start = json!({
        "event": "start", "sequenceNumber": 1, "extra_headers": "",
        "start": { "callId": spec.uuid, "streamId": stream_id, "accountId": "fake",
                   "tracks": ["inbound"], "mediaFormat": { "encoding": "audio/x-mulaw", "sampleRate": 8000 } }
    });
    sink.send(Message::Text(start.to_string().into())).await?;
    let deadline = tokio::time::sleep(talk);
    tokio::pin!(deadline);
    let mut tick = tokio::time::interval(Duration::from_millis(20));
    let mut seq = 1u64;
    let mut digits = spec
        .digits
        .clone()
        .unwrap_or_default()
        .chars()
        .collect::<Vec<_>>()
        .into_iter();
    let started = Instant::now();
    loop {
        tokio::select! {
            () = &mut deadline => break,
            () = hangup.notified() => break,
            _ = tick.tick() => {
                seq += 1;
                let media = json!({
                    "event": "media", "sequenceNumber": seq, "streamId": stream_id,
                    "media": { "track": "inbound", "timestamp": (seq * 20).to_string(), "chunk": seq,
                               "payload": STANDARD.encode(FRAME) }
                });
                sink.send(Message::Text(media.to_string().into())).await?;
                // A menu key every two seconds, once the greeting has had time to start.
                if started.elapsed() > Duration::from_secs(2)
                    && seq.is_multiple_of(100)
                    && let Some(digit) = digits.next()
                {
                    let dtmf = json!({"event": "dtmf", "sequenceNumber": seq, "streamId": stream_id, "dtmf": {"digit": digit.to_string()}});
                    sink.send(Message::Text(dtmf.to_string().into())).await?;
                }
            }
            message = stream.next() => {
                let Some(Ok(message)) = message else { break };
                let Message::Text(text) = message else {
                    if matches!(message, Message::Close(_)) { break }
                    continue;
                };
                let Ok(event) = serde_json::from_str::<Value>(text.as_str()) else { continue };
                seq += 1;
                let reply = match event["event"].as_str() {
                    Some("checkpoint") => Some(json!({"event": "playedStream", "sequenceNumber": seq, "streamId": stream_id, "name": event["name"]})),
                    Some("clearAudio") => Some(json!({"event": "clearedAudio", "sequenceNumber": seq, "streamId": stream_id})),
                    _ => None,
                };
                if let Some(reply) = reply {
                    sink.send(Message::Text(reply.to_string().into())).await?;
                }
            }
        }
    }
    let stop = json!({"event": "stop", "sequenceNumber": seq + 1, "streamId": stream_id});
    let _ = sink.send(Message::Text(stop.to_string().into())).await;
    let _ = sink.close().await;
    Ok(())
}

/// The `<Stream>` URL in an answer, unescaped.
fn stream_url(xml: &str) -> Option<String> {
    let open = xml.find("<Stream")?;
    let body_start = open + xml[open..].find('>')? + 1;
    let body_end = body_start + xml[body_start..].find("</Stream>")?;
    Some(
        xml[body_start..body_end]
            .trim()
            .replace("&amp;", "&")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&apos;", "'"),
    )
}

fn rewrite(config: &Config, url: &str) -> String {
    match (&config.deliver_from, &config.deliver_to) {
        (Some(from), Some(to)) => {
            let ws_from = from.replacen("http", "ws", 1);
            let ws_to = to.replacen("http", "ws", 1);
            if let Some(rest) = url.strip_prefix(from.as_str()) {
                format!("{to}{rest}")
            } else if let Some(rest) = url.strip_prefix(ws_from.as_str()) {
                format!("{ws_to}{rest}")
            } else {
                url.to_owned()
            }
        }
        _ => url.to_owned(),
    }
}

/// POSTs a signed webhook and returns the body.
async fn deliver(state: &AppState, url: &str, params: Vec<(String, String)>) -> Option<String> {
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let signature = telephony::signature::sign_post(&state.config.auth_token, url, &params, &nonce);
    let body = form_urlencoded::Serializer::new(String::new())
        .extend_pairs(params.iter())
        .finish();
    let target = rewrite(&state.config, url);
    let response = state
        .http
        .post(&target)
        .header("content-type", "application/x-www-form-urlencoded")
        .header(telephony::signature::SIGNATURE_HEADER, signature)
        .header(telephony::signature::NONCE_HEADER, nonce)
        .body(body)
        .send()
        .await;
    match response {
        Ok(response) if response.status().is_success() => response.text().await.ok(),
        Ok(response) => {
            tracing::warn!(%target, status = %response.status(), "webhook refused");
            None
        }
        Err(error) => {
            tracing::warn!(%target, %error, "webhook failed");
            None
        }
    }
}

async fn hangup_call(
    State(state): State<AppState>,
    Path((_, uuid)): Path<(String, String)>,
) -> StatusCode {
    match state.calls().get(&uuid) {
        Some(call) if call.duration.is_none() => {
            call.hangup.notify_one();
            StatusCode::NO_CONTENT
        }
        _ => StatusCode::NOT_FOUND,
    }
}

async fn cancel_request(
    State(state): State<AppState>,
    Path((_, uuid)): Path<(String, String)>,
) -> StatusCode {
    let calls = state.calls();
    match calls
        .values()
        .find(|call| call.request_uuid == uuid && call.duration.is_none())
    {
        Some(call) => {
            call.hangup.notify_one();
            StatusCode::NO_CONTENT
        }
        None => StatusCode::NOT_FOUND,
    }
}

async fn call_detail(
    State(state): State<AppState>,
    Path((_, uuid)): Path<(String, String)>,
) -> Response {
    let calls = state.calls();
    let Some(call) = calls.get(&uuid) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let billed = call.duration.map_or(0, |secs| secs.div_ceil(60) * 60);
    // A flat rate in USD per minute, so the voice server's cost and billing paths run. It is
    // Plivo's real India outbound rate (backend/voice/config/pricing.toml): a made-up $0.50
    // charged ₹45 a minute per leg against the local wallet and emptied it in a few test calls.
    let rate = 0.00475_f64;
    Json(json!({
        "call_uuid": uuid,
        "from_number": call.from,
        "to_number": call.to,
        "call_duration": call.duration,
        "billed_duration": billed,
        "bill_rate": format!("{rate:.5}"),
        "total_amount": format!("{:.5}", rate * billed as f64 / 60.0),
        "call_state": if call.duration.is_some() { "ANSWER" } else { "ONGOING" },
    }))
    .into_response()
}

async fn start_recording(Path((_, uuid)): Path<(String, String)>) -> Response {
    (
        StatusCode::ACCEPTED,
        Json(json!({ "api_id": uuid::Uuid::new_v4(), "message": "call recording started",
                     "recording_id": uuid::Uuid::new_v4(), "url": format!("https://fake-plivo.invalid/{uuid}.mp3") })),
    )
        .into_response()
}

#[derive(Deserialize)]
struct RecordingQuery {
    #[serde(default)]
    call_uuid: Option<String>,
}

async fn recordings(Query(query): Query<RecordingQuery>) -> Response {
    let _ = query.call_uuid;
    Json(json!({ "meta": { "total_count": 0 }, "objects": [] })).into_response()
}

async fn no_content() -> StatusCode {
    StatusCode::NO_CONTENT
}

#[derive(Deserialize)]
struct ApplicationParams {
    app_name: String,
    answer_url: String,
    hangup_url: String,
}

async fn applications(State(state): State<AppState>) -> Response {
    let app = state
        .application
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clone();
    let objects: Vec<Value> = app
        .map(|(name, answer, hangup)| {
            vec![json!({ "app_id": "fake-app", "app_name": name, "answer_url": answer, "hangup_url": hangup })]
        })
        .unwrap_or_default();
    Json(json!({ "meta": { "total_count": objects.len() }, "objects": objects })).into_response()
}

async fn create_application(
    State(state): State<AppState>,
    Json(req): Json<ApplicationParams>,
) -> Response {
    *state
        .application
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) =
        Some((req.app_name, req.answer_url, req.hangup_url));
    (
        StatusCode::CREATED,
        Json(json!({ "app_id": "fake-app", "message": "created" })),
    )
        .into_response()
}

async fn update_application(
    State(state): State<AppState>,
    Path(_): Path<(String, String)>,
    Json(req): Json<ApplicationParams>,
) -> Response {
    *state
        .application
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) =
        Some((req.app_name, req.answer_url, req.hangup_url));
    (StatusCode::ACCEPTED, Json(json!({ "message": "changed" }))).into_response()
}

async fn link_number(Path(_): Path<(String, String)>) -> Response {
    (StatusCode::ACCEPTED, Json(json!({ "message": "changed" }))).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_stream_url_from_an_answer() {
        let xml =
            telephony::xml::stream_answer("wss://v.example/plivo/stream/1?t=a&b", "https://cb", 60);
        assert_eq!(
            stream_url(&xml).as_deref(),
            Some("wss://v.example/plivo/stream/1?t=a&b")
        );
        assert_eq!(stream_url(&telephony::xml::hangup()), None);
    }

    #[test]
    fn rewrites_only_the_delivery_prefix() {
        let config = Config {
            auth_token: "t".into(),
            talk_secs: 1,
            deliver_from: Some("http://127.0.0.1:56080/voice".into()),
            deliver_to: Some("http://voice-server:8080".into()),
            inbound_answer: String::new(),
            inbound_hangup: String::new(),
        };
        assert_eq!(
            rewrite(&config, "http://127.0.0.1:56080/voice/plivo/leg/answer/x"),
            "http://voice-server:8080/plivo/leg/answer/x"
        );
        assert_eq!(
            rewrite(&config, "ws://127.0.0.1:56080/voice/plivo/stream/x?t=1"),
            "ws://voice-server:8080/plivo/stream/x?t=1"
        );
        assert_eq!(rewrite(&config, "https://other/x"), "https://other/x");
    }

    #[test]
    fn signs_the_way_the_voice_server_checks() {
        let params = vec![("CallUUID".to_owned(), "u".to_owned())];
        let sig = telephony::signature::sign_post("tok", "http://v/plivo/answer/1", &params, "n");
        assert!(telephony::signature::verify_post(
            "tok",
            "http://v/plivo/answer/1",
            &params,
            "n",
            &sig
        ));
    }
}
