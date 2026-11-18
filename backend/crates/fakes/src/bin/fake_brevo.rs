//! `fake-brevo`: a stand-in for Brevo's transactional email API (`POST /v3/smtp/email`),
//! for local runs and the offline stress test. Point `BREVO_API_URL` at it.
//!
//! - Every accepted email is kept in memory; `GET /fake/sent` lists them (newest last)
//!   and `DELETE /fake/sent` clears the list.
//! - The `api-key` header must equal `BREVO_API_KEY`, else 401 `unauthorized`, as Brevo.
//! - A repeated `idempotency-key` returns the first message ID and sends nothing again.
//! - The recipient chooses a failure: `fail-400@` gives 400 `invalid_parameter`,
//!   `fail-429@` 429 `too_many_requests`, `fail-500@` 500 with no body.

use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::{Arc, Mutex},
};

use anyhow::Context;
use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde_json::{Value, json};

#[derive(Clone, Default)]
struct AppState {
    api_key: Arc<String>,
    sent: Arc<Mutex<Vec<Value>>>,
    keys: Arc<Mutex<HashMap<String, String>>>,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "fake_brevo=info".into()),
        )
        .init();
    let api_key = std::env::var("BREVO_API_KEY")
        .ok()
        .filter(|key| !key.trim().is_empty())
        .context("BREVO_API_KEY is required")?;
    let addr: SocketAddr = std::env::var("FAKE_BREVO_LISTEN")
        .unwrap_or_else(|_| "127.0.0.1:56993".into())
        .parse()
        .context("FAKE_BREVO_LISTEN")?;
    let state = AppState {
        api_key: Arc::new(api_key.trim().to_owned()),
        ..AppState::default()
    };
    let listener = tokio::net::TcpListener::bind(addr).await?;
    tracing::info!(%addr, "fake Brevo listening");
    axum::serve(listener, router(state)).await?;
    Ok(())
}

fn router(state: AppState) -> Router {
    Router::new()
        .route("/v3/smtp/email", post(send))
        .route("/fake/sent", get(sent).delete(clear))
        .route("/healthz", get(|| async { "ok" }))
        .with_state(state)
}

fn error(status: StatusCode, code: &str, message: &str) -> Response {
    (status, Json(json!({ "code": code, "message": message }))).into_response()
}

async fn send(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let header = |name: &str| {
        headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned)
    };
    if header("api-key").as_deref() != Some(state.api_key.as_str()) {
        return error(StatusCode::UNAUTHORIZED, "unauthorized", "Key not found");
    }
    let recipient = body["to"][0]["email"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    if recipient.is_empty() || (body["templateId"].is_null() && body["htmlContent"].is_null()) {
        return error(
            StatusCode::BAD_REQUEST,
            "missing_parameter",
            "to and templateId are required",
        );
    }
    if recipient.starts_with("fail-400@") {
        return error(
            StatusCode::BAD_REQUEST,
            "invalid_parameter",
            "Invalid template",
        );
    }
    if recipient.starts_with("fail-429@") {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "too_many_requests",
            "Rate limit",
        );
    }
    if recipient.starts_with("fail-500@") {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    let key = header("idempotency-key");
    let mut keys = state
        .keys
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(existing) = key.as_ref().and_then(|key| keys.get(key)) {
        return (StatusCode::CREATED, Json(json!({ "messageId": existing }))).into_response();
    }
    let message_id = format!("<{}@fake-brevo.invalid>", uuid::Uuid::new_v4());
    if let Some(key) = key.clone() {
        keys.insert(key, message_id.clone());
    }
    drop(keys);
    tracing::info!(%recipient, template = %body["templateId"], "email accepted");
    state
        .sent
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .push(json!({ "message_id": message_id, "idempotency_key": key, "request": body }));
    (
        StatusCode::CREATED,
        Json(json!({ "messageId": message_id })),
    )
        .into_response()
}

async fn sent(State(state): State<AppState>) -> Json<Value> {
    let sent = state
        .sent
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    Json(json!({ "sent": *sent }))
}

async fn clear(State(state): State<AppState>) -> StatusCode {
    state
        .sent
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clear();
    StatusCode::NO_CONTENT
}

#[cfg(test)]
mod tests {
    use super::*;
    use tower::ServiceExt;

    fn app() -> Router {
        router(AppState {
            api_key: Arc::new("k".into()),
            ..AppState::default()
        })
    }

    async fn post_email(app: &Router, key: &str, to: &str, idem: &str) -> (StatusCode, Value) {
        let request = axum::http::Request::post("/v3/smtp/email")
            .header("content-type", "application/json")
            .header("api-key", key)
            .header("idempotency-key", idem)
            .body(axum::body::Body::from(
                json!({ "to": [{ "email": to }], "templateId": 7 }).to_string(),
            ))
            .unwrap_or_default();
        let response = app.clone().oneshot(request).await.unwrap_or_default();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap_or_default();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    #[tokio::test]
    async fn sends_once_per_key_and_fails_on_request() {
        let app = app();
        let (status, first) = post_email(&app, "k", "a@x.in", "one").await;
        assert_eq!(status, StatusCode::CREATED);
        let (_, again) = post_email(&app, "k", "a@x.in", "one").await;
        assert_eq!(first["messageId"], again["messageId"]);
        assert_eq!(
            post_email(&app, "bad", "a@x.in", "two").await.0,
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            post_email(&app, "k", "fail-429@x.in", "three").await.0,
            StatusCode::TOO_MANY_REQUESTS
        );
        assert_eq!(
            post_email(&app, "k", "fail-500@x.in", "four").await.0,
            StatusCode::INTERNAL_SERVER_ERROR
        );
        let (status, body) = post_email(&app, "k", "fail-400@x.in", "five").await;
        assert_eq!(
            (status, body["code"].as_str()),
            (StatusCode::BAD_REQUEST, Some("invalid_parameter"))
        );
    }
}
