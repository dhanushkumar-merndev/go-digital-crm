//! crm-whatsapp: the personal WhatsApp gateway, replacing the Node service on Render.
//!
//! Same signed HTTP routes crm-api already calls (`integrations::personal_whatsapp`), and
//! every 30 seconds a restore pass that reopens enabled numbers this copy can hold. Any
//! number of copies can run: the database lease decides which copy owns a number.
//!
//! With several copies (one per app server) each one sets `PERSONAL_WHATSAPP_ADVERTISE_URL`
//! to the private address it answers on. A request for a number another copy holds is then
//! re-signed and forwarded to that copy, so crm-api can call any copy.
//!
//! Commands: `crm-whatsapp` (or `serve`) runs; `crm-whatsapp healthcheck` probes a running
//! copy for the container health check.

use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use anyhow::Context;
use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use db::{Db, PoolSettings};
use platform::config::{optional, parsed_or, required};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;
use whatsapp::crypto::{KeyCipher, sign, valid_signature};
use whatsapp::db::{GatewayDb, Identity};
use whatsapp::gateway::{CAPACITY, Config, Gateway};

const MAX_BODY: usize = 8192;
/// Marks a request one copy passed to another, so it is never passed on again.
const FORWARDED: &str = "x-gateway-forwarded";

#[derive(Clone)]
struct App {
    gateway: Arc<Gateway>,
    secret: Arc<str>,
    healthy: Arc<AtomicBool>,
    /// This copy's private address; unset when only one copy runs.
    advertise: Option<Arc<str>>,
    http: reqwest::Client,
    /// Requests passed to the copy holding the number.
    forwarded: Arc<AtomicU64>,
}

/// `http(s)://host[:port]` with no path, as stored by personal_whatsapp_worker_beat.
fn valid_advertise(url: &str) -> bool {
    let Some(rest) = url
        .strip_prefix("http://")
        .or_else(|| url.strip_prefix("https://"))
    else {
        return false;
    };
    !rest.is_empty() && url.len() <= 200 && !rest.contains(['/', '?', '#', ' ', '@'])
}

fn port() -> String {
    optional("PORT").unwrap_or_else(|| "10000".into())
}

async fn healthcheck() -> anyhow::Result<()> {
    let response = reqwest::Client::new()
        .get(format!("http://127.0.0.1:{}/health", port()))
        .timeout(Duration::from_secs(3))
        .send()
        .await?;
    anyhow::ensure!(
        response.status().is_success(),
        "health returned {}",
        response.status()
    );
    Ok(())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    match std::env::args().nth(1).as_deref() {
        Some("healthcheck") => return healthcheck().await,
        Some(other) if other != "serve" => anyhow::bail!("unknown command {other}"),
        _ => {}
    }
    platform::telemetry::init("crm-whatsapp");
    serve().await
}

async fn serve() -> anyhow::Result<()> {
    let secret = required("PERSONAL_WHATSAPP_SIGNING_SECRET")?;
    anyhow::ensure!(
        secret.encode_utf16().count() >= 32,
        "GATEWAY_CONFIGURATION_INVALID"
    );
    let cipher = KeyCipher::from_base64(&required("PERSONAL_WHATSAPP_ENCRYPTION_KEY")?)?;
    let max_sessions: usize = parsed_or("PERSONAL_WHATSAPP_MAX_SESSIONS", 200_usize)?;
    let memory_mb: u64 = parsed_or("PERSONAL_WHATSAPP_MEMORY_MB", 512_u64)?;
    anyhow::ensure!(
        (1..=1000).contains(&max_sessions),
        "GATEWAY_CONFIGURATION_INVALID"
    );
    anyhow::ensure!(
        (128..=16384).contains(&memory_mb),
        "GATEWAY_CONFIGURATION_INVALID"
    );
    let host = optional("HOST").unwrap_or_else(|| "0.0.0.0".into());
    anyhow::ensure!(
        matches!(host.as_str(), "127.0.0.1" | "0.0.0.0" | "::1"),
        "GATEWAY_CONFIGURATION_INVALID"
    );

    let db = Db::connect(
        &required("DATABASE_URL")?,
        None,
        &PoolSettings {
            max_connections: parsed_or("DB_MAX_CONNECTIONS", 10_u32)?,
            acquire_timeout: Duration::from_secs(parsed_or("DB_ACQUIRE_TIMEOUT_SECONDS", 10_u64)?),
        },
    )
    .await
    .context("connecting to the database")?;
    let advertise = optional("PERSONAL_WHATSAPP_ADVERTISE_URL");
    if let Some(url) = &advertise {
        anyhow::ensure!(valid_advertise(url), "GATEWAY_CONFIGURATION_INVALID");
    }
    let gateway = Gateway::new(
        GatewayDb { db },
        Config::new(cipher, max_sessions, memory_mb),
    );
    let app = App {
        gateway: gateway.clone(),
        secret: secret.into(),
        healthy: Arc::new(AtomicBool::new(false)),
        advertise: advertise.map(Into::into),
        http: reqwest::Client::builder()
            .timeout(Duration::from_secs(20))
            .build()?,
        forwarded: Arc::new(AtomicU64::new(0)),
    };

    let router = Router::new()
        .route("/health", get(health))
        .route("/metrics", get(metrics))
        .fallback(signed)
        .with_state(app.clone());
    let addr: SocketAddr = format!(
        "{}:{}",
        if host == "::1" {
            "[::1]".to_owned()
        } else {
            host
        },
        port()
    )
    .parse()?;
    let listener = tokio::net::TcpListener::bind(addr).await?;
    tracing::info!(%addr, "crm-whatsapp listening");

    let restorer = tokio::spawn(restore_loop(app.clone()));
    let announcer = tokio::spawn(announce_loop(app.clone()));
    axum::serve(listener, router)
        .with_graceful_shutdown(shutdown_signal())
        .await?;
    app.healthy.store(false, Ordering::Release);
    restorer.abort();
    announcer.abort();
    if tokio::time::timeout(Duration::from_secs(25), gateway.shutdown())
        .await
        .is_err()
    {
        tracing::warn!("shutdown did not finish in 25 s");
    }
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let term = async {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            signal.recv().await;
        }
    };
    #[cfg(not(unix))]
    let term = std::future::pending::<()>();
    tokio::select! {
        () = ctrl_c => {},
        () = term => {},
    }
}

/// Tells the other copies where to forward requests for the numbers this copy holds.
async fn announce_loop(app: App) {
    let Some(url) = app.advertise.clone() else {
        return;
    };
    let mut tick = tokio::time::interval(Duration::from_secs(10));
    loop {
        tick.tick().await;
        if let Err(error) = app
            .gateway
            .db()
            .worker_beat(app.gateway.worker(), &url)
            .await
        {
            tracing::warn!(%error, "could not announce this copy");
        }
    }
}

async fn restore_loop(app: App) {
    let mut tick = tokio::time::interval(Duration::from_secs(30));
    loop {
        tick.tick().await;
        let ok = restore(&app).await.is_ok();
        app.healthy.store(ok, Ordering::Release);
    }
}

/// Reopens enabled numbers, owners seen most recently first, so the people at work get
/// sockets first. A number another copy holds answers LEASE_HELD and is skipped.
async fn restore(app: &App) -> Result<(), String> {
    let db = app.gateway.db();
    db.reconcile().await?;
    let rows = db.restore_rows().await?;
    for (connection_id, generation, seen) in rows {
        let identity = Identity {
            connection_id,
            generation,
        };
        if let Some(seen) = seen {
            app.gateway
                .mark_seen(connection_id, seen.timestamp_millis());
        }
        if let Err(error) = app.gateway.connect(identity, false).await
            // Full with online owners only: tell this owner the server is busy. An away
            // owner just waits for the next pass.
            && error == CAPACITY
            && app.gateway.is_online(connection_id)
        {
            let _ = db.capacity_wait(identity).await;
        }
    }
    Ok(())
}

fn reply(status: StatusCode, data: &Value) -> Response {
    let mut response = (status, data.to_string()).into_response();
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn health(State(app): State<App>) -> Response {
    let ok = app.healthy.load(Ordering::Acquire);
    reply(
        if ok {
            StatusCode::OK
        } else {
            StatusCode::SERVICE_UNAVAILABLE
        },
        &json!({ "ok": ok }),
    )
}

async fn metrics(State(app): State<App>) -> impl IntoResponse {
    let counters = app.gateway.counters();
    format!(
        "# TYPE crm_whatsapp_sessions gauge\ncrm_whatsapp_sessions {}\n\
         # TYPE crm_whatsapp_rss_bytes gauge\ncrm_whatsapp_rss_bytes {}\n\
         # TYPE crm_whatsapp_forwarded_total counter\ncrm_whatsapp_forwarded_total {}\n\
         # TYPE crm_whatsapp_disconnects_total counter\n\
         crm_whatsapp_disconnects_total{{reason=\"logged_out\"}} {}\n\
         crm_whatsapp_disconnects_total{{reason=\"banned\"}} {}\n\
         crm_whatsapp_disconnects_total{{reason=\"dropped\"}} {}\n\
         # TYPE crm_whatsapp_send_failures_total counter\ncrm_whatsapp_send_failures_total {}\n",
        app.gateway.session_count(),
        whatsapp::crypto::rss_bytes(),
        app.forwarded.load(Ordering::Relaxed),
        counters.logged_out,
        counters.banned,
        counters.dropped,
        counters.send_failures,
    )
}

/// `/^PERSONAL_WHATSAPP_[A-Z_]+$/` passes through, anything else is generic.
fn safe_error(error: &str) -> &str {
    let known = error
        .strip_prefix("PERSONAL_WHATSAPP_")
        .is_some_and(|rest| {
            !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_uppercase() || b == b'_')
        });
    if known {
        error
    } else {
        "GATEWAY_REQUEST_FAILED"
    }
}

#[derive(Deserialize)]
struct SessionBody {
    connection_id: Uuid,
    generation: Uuid,
    online: Option<bool>,
}

#[derive(Deserialize)]
struct HistoryBody {
    connection_id: Uuid,
    generation: Uuid,
    conversation_id: Uuid,
}

#[derive(Deserialize)]
struct MessageBody {
    connection_id: Uuid,
    generation: Uuid,
    message_id: Uuid,
}

fn parse<T: for<'de> Deserialize<'de>>(body: &str) -> Result<T, String> {
    serde_json::from_str(body).map_err(|_| "GATEWAY_REQUEST_FAILED".to_owned())
}

async fn signed(
    State(app): State<App>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let Ok(bytes) = to_bytes(body, MAX_BODY).await else {
        return reply(
            StatusCode::PAYLOAD_TOO_LARGE,
            &json!({ "error": "REQUEST_TOO_LARGE" }),
        );
    };
    let body = String::from_utf8_lossy(&bytes);
    let path = uri
        .path_and_query()
        .map_or_else(|| uri.path().to_owned(), ToString::to_string);
    let header = |name: &str| {
        headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
    };
    let timestamp = header("x-gateway-timestamp");
    let nonce = header("x-gateway-nonce");
    let signed_ok = valid_signature(
        &app.secret,
        method.as_str(),
        &path,
        timestamp,
        nonce,
        &body,
        header("x-gateway-signature"),
        chrono::Utc::now().timestamp_millis(),
    );
    let fresh = signed_ok
        && match Uuid::parse_str(nonce) {
            Ok(nonce) => app
                .gateway
                .db()
                .nonce(nonce, chrono::Utc::now() + chrono::Duration::seconds(120))
                .await
                .unwrap_or(false),
            Err(_) => false,
        };
    if !fresh {
        return reply(
            StatusCode::UNAUTHORIZED,
            &json!({ "error": "GATEWAY_AUTH_REQUIRED" }),
        );
    }
    if app.advertise.is_some()
        && headers.get(FORWARDED).is_none()
        && let Some(response) = forward(&app, &method, &path, &body).await
    {
        return response;
    }
    match route(&app, &method, &path, &body).await {
        Ok((status, data)) => reply(status, &data),
        Err(error) => reply(
            StatusCode::CONFLICT,
            &json!({ "error": safe_error(&error) }),
        ),
    }
}

#[derive(Deserialize)]
struct Target {
    connection_id: Uuid,
}

/// The number a request is about, read without validating the rest of the body.
fn target(method: &Method, path: &str, body: &str) -> Option<Uuid> {
    match (method.as_str(), path) {
        ("POST", "/v1/sessions" | "/v1/history" | "/v1/messages") => {
            serde_json::from_str::<Target>(body)
                .ok()
                .map(|t| t.connection_id)
        }
        ("DELETE", _) => session_path(path),
        _ => None,
    }
}

/// Passes the request to the copy holding the number, when that is another live copy.
/// `None` means this copy answers it (no owner, owner is us, or the owner is unreachable).
async fn forward(app: &App, method: &Method, path: &str, body: &str) -> Option<Response> {
    let connection_id = target(method, path, body)?;
    if app.gateway.holds(connection_id) {
        return None;
    }
    let owner = app
        .gateway
        .db()
        .owner_url(connection_id, app.gateway.worker())
        .await
        .ok()
        .flatten()?;
    let timestamp = chrono::Utc::now().timestamp_millis().to_string();
    let nonce = Uuid::new_v4().to_string();
    let signature = sign(&app.secret, method.as_str(), path, &timestamp, &nonce, body);
    let sent = app
        .http
        .request(method.clone(), format!("{owner}{path}"))
        .header(header::CONTENT_TYPE, "application/json")
        .header("x-gateway-timestamp", timestamp)
        .header("x-gateway-nonce", nonce)
        .header("x-gateway-signature", signature)
        .header(FORWARDED, "1")
        .body(body.to_owned())
        .send()
        .await;
    let response = match sent {
        Ok(response) => response,
        Err(error) => {
            tracing::warn!(%error, %connection_id, "owner copy unreachable; answering here");
            return None;
        }
    };
    let status = StatusCode::from_u16(response.status().as_u16()).ok()?;
    let data: Value = response.json().await.ok()?;
    app.forwarded.fetch_add(1, Ordering::Relaxed);
    Some(reply(status, &data))
}

fn session_path(path: &str) -> Option<Uuid> {
    let id = path.strip_prefix("/v1/sessions/")?;
    (id.len() == 36).then(|| Uuid::parse_str(id).ok()).flatten()
}

async fn route(
    app: &App,
    method: &Method,
    path: &str,
    body: &str,
) -> Result<(StatusCode, Value), String> {
    let gateway = &app.gateway;
    match (method.as_str(), path) {
        ("POST", "/v1/sessions") => {
            let input: SessionBody = parse(body)?;
            let identity = Identity {
                connection_id: input.connection_id,
                generation: input.generation,
            };
            gateway
                .connect(identity, input.online.unwrap_or(false))
                .await?;
            Ok((StatusCode::ACCEPTED, json!({ "ok": true })))
        }
        ("POST", "/v1/history") => {
            let input: HistoryBody = parse(body)?;
            let identity = Identity {
                connection_id: input.connection_id,
                generation: input.generation,
            };
            Ok((
                StatusCode::ACCEPTED,
                gateway.sync(identity, input.conversation_id).await?,
            ))
        }
        ("POST", "/v1/messages") => {
            let input: MessageBody = parse(body)?;
            let identity = Identity {
                connection_id: input.connection_id,
                generation: input.generation,
            };
            Ok((
                StatusCode::OK,
                gateway.send(identity, input.message_id).await?,
            ))
        }
        ("DELETE", _) if session_path(path).is_some() => {
            let connection_id = session_path(path).ok_or("GATEWAY_REQUEST_FAILED")?;
            // crm-api revokes the generation in the database before closing the socket.
            if gateway.db().session_enabled(connection_id).await? != Some(false) {
                return Err("SESSION_NOT_REVOKED".into());
            }
            gateway.disconnect(connection_id).await;
            Ok((StatusCode::OK, json!({ "ok": true })))
        }
        _ => Ok((StatusCode::NOT_FOUND, json!({ "error": "NOT_FOUND" }))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forwarding_reads_the_target_and_checks_addresses() {
        let id = "5b0e5f0e-2f0c-4c8e-9a3e-2d2b8f2b6c11";
        let body = format!(r#"{{"connection_id":"{id}","generation":3,"message_id":"{id}"}}"#);
        assert_eq!(
            target(&Method::POST, "/v1/messages", &body).map(|u| u.to_string()),
            Some(id.to_owned())
        );
        assert_eq!(
            target(&Method::DELETE, &format!("/v1/sessions/{id}"), "").map(|u| u.to_string()),
            Some(id.to_owned())
        );
        assert!(target(&Method::GET, "/v1/messages", &body).is_none());
        assert!(target(&Method::POST, "/v1/messages", "not json").is_none());
        assert!(valid_advertise("http://10.0.0.12:10000"));
        assert!(valid_advertise("https://wa-2.internal"));
        assert!(!valid_advertise("http://10.0.0.12:10000/v1"));
        assert!(!valid_advertise("ftp://10.0.0.12"));
        assert!(!valid_advertise("http://"));
        assert!(!valid_advertise("http://user@host"));
    }

    #[test]
    fn errors_and_paths() {
        assert_eq!(
            safe_error("PERSONAL_WHATSAPP_LEASE_HELD"),
            "PERSONAL_WHATSAPP_LEASE_HELD"
        );
        assert_eq!(safe_error("SESSION_NOT_REVOKED"), "GATEWAY_REQUEST_FAILED");
        assert_eq!(safe_error("PERSONAL_WHATSAPP_"), "GATEWAY_REQUEST_FAILED");
        let id = Uuid::new_v4();
        assert_eq!(session_path(&format!("/v1/sessions/{id}")), Some(id));
        assert_eq!(session_path("/v1/sessions/abc"), None);
    }
}
