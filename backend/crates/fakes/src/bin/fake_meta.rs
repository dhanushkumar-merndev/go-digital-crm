//! `fake-meta`: a stand-in for the WhatsApp Cloud API send call
//! (`POST /{version}/{phone_number_id}/messages`), for local runs and the offline stress
//! test. Point `META_GRAPH_BASE_URL` at it.
//!
//! - The bearer token must equal `FAKE_META_ACCESS_TOKEN`, else 401 with Graph error 190.
//! - Every accepted message is kept; `GET /fake/sent` lists them, `DELETE` clears them.
//! - A text body or template name containing `fail-400` gives 400 with error 131030
//!   (recipient not allowed), `fail-429` gives 429 with error 130429, `fail-500` a 500.

use std::{
    net::SocketAddr,
    sync::{Arc, Mutex},
};

use anyhow::Context;
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde_json::{Value, json};

#[derive(Clone, Default)]
struct AppState {
    token: Arc<String>,
    sent: Arc<Mutex<Vec<Value>>>,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "fake_meta=info".into()),
        )
        .init();
    let token = std::env::var("FAKE_META_ACCESS_TOKEN")
        .ok()
        .filter(|token| !token.trim().is_empty())
        .context("FAKE_META_ACCESS_TOKEN is required")?;
    let addr: SocketAddr = std::env::var("FAKE_META_LISTEN")
        .unwrap_or_else(|_| "127.0.0.1:56994".into())
        .parse()
        .context("FAKE_META_LISTEN")?;
    let state = AppState {
        token: Arc::new(token.trim().to_owned()),
        ..AppState::default()
    };
    let listener = tokio::net::TcpListener::bind(addr).await?;
    tracing::info!(%addr, "fake Meta Graph listening");
    axum::serve(listener, router(state)).await?;
    Ok(())
}

fn router(state: AppState) -> Router {
    Router::new()
        .route("/{version}/{phone}/messages", post(send))
        .route("/fake/sent", get(sent).delete(clear))
        .route("/healthz", get(|| async { "ok" }))
        .with_state(state)
}

fn graph_error(status: StatusCode, code: i64, message: &str, details: &str) -> Response {
    (
        status,
        Json(json!({ "error": {
            "message": message,
            "type": "OAuthException",
            "code": code,
            "error_data": { "messaging_product": "whatsapp", "details": details },
            "fbtrace_id": "FAKE",
        }})),
    )
        .into_response()
}

async fn send(
    State(state): State<AppState>,
    Path((version, phone)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let bearer = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "));
    if bearer != Some(state.token.as_str()) {
        return graph_error(
            StatusCode::UNAUTHORIZED,
            190,
            "Invalid OAuth access token.",
            "",
        );
    }
    if body["messaging_product"] != "whatsapp" || body["to"].as_str().is_none_or(str::is_empty) {
        return graph_error(
            StatusCode::BAD_REQUEST,
            100,
            "Invalid parameter",
            "to is required",
        );
    }
    let marker = format!("{} {}", body["text"]["body"], body["template"]["name"]);
    if marker.contains("fail-400") {
        return graph_error(
            StatusCode::BAD_REQUEST,
            131030,
            "Recipient phone number not in allowed list",
            "Recipient phone number not in allowed list",
        );
    }
    if marker.contains("fail-429") {
        return graph_error(StatusCode::TOO_MANY_REQUESTS, 130429, "Rate limit hit", "");
    }
    if marker.contains("fail-500") {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    let id = format!("wamid.FAKE{}", uuid::Uuid::new_v4().simple());
    tracing::info!(to = %body["to"], kind = %body["type"], "message accepted");
    state
        .sent
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .push(json!({ "id": id, "version": version, "phone_number_id": phone, "request": body }));
    Json(json!({
        "messaging_product": "whatsapp",
        "contacts": [{ "input": body["to"], "wa_id": body["to"] }],
        "messages": [{ "id": id }],
    }))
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

    async fn post_message(app: &Router, token: &str, text: &str) -> (StatusCode, Value) {
        let request = axum::http::Request::post("/v99.0/123/messages")
            .header("content-type", "application/json")
            .header("authorization", format!("Bearer {token}"))
            .body(axum::body::Body::from(
                json!({ "messaging_product": "whatsapp", "to": "919811100000", "type": "text", "text": { "body": text } })
                    .to_string(),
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
    async fn answers_like_graph() {
        let app = router(AppState {
            token: Arc::new("t".into()),
            ..AppState::default()
        });
        let (status, body) = post_message(&app, "t", "hello").await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            body["messages"][0]["id"]
                .as_str()
                .is_some_and(|id| id.starts_with("wamid."))
        );
        assert_eq!(
            post_message(&app, "x", "hello").await.0,
            StatusCode::UNAUTHORIZED
        );
        let (status, body) = post_message(&app, "t", "fail-400").await;
        assert_eq!(
            (status, body["error"]["code"].as_i64()),
            (StatusCode::BAD_REQUEST, Some(131030))
        );
        assert_eq!(
            post_message(&app, "t", "fail-429").await.0,
            StatusCode::TOO_MANY_REQUESTS
        );
        assert_eq!(
            post_message(&app, "t", "fail-500").await.0,
            StatusCode::INTERNAL_SERVER_ERROR
        );
    }
}
