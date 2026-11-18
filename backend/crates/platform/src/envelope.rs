//! The response contract of `supabase/functions/_shared/http.ts`, unchanged:
//!
//! ```json
//! { "ok": true,  "data": {...}, "error": null, "request_id": "uuid" }
//! { "ok": false, "data": null,  "error": { "code": "...", "message": "..." }, "request_id": "uuid" }
//! ```
//!
//! Handlers return `ApiResult<T>`; the error side carries a stable code, a safe message
//! and the HTTP status. Internal causes are logged, never sent to the client.

use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::Serialize;
use serde_json::{Map, Value, json};

pub const CORS_ALLOW_HEADERS: &str =
    "authorization, apikey, content-type, idempotency-key, x-client-info, x-request-id";
pub const CORS_ALLOW_METHODS: &str = "GET, POST, OPTIONS";
pub const PREFLIGHT_MAX_AGE_SECONDS: &str = "7200";

/// The request ID: the caller's `x-request-id` when it is a valid UUID, else a new one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RequestId(pub String);

impl RequestId {
    pub fn from_headers(headers: &HeaderMap) -> Self {
        headers
            .get("x-request-id")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| uuid::Uuid::parse_str(value).ok())
            .filter(|parsed| {
                let version = parsed.get_version_num();
                (1..=8).contains(&version) && is_rfc_variant(parsed)
            })
            .map(|parsed| Self(parsed.hyphenated().to_string()))
            .unwrap_or_else(Self::new)
    }

    pub fn new() -> Self {
        Self(uuid::Uuid::new_v4().to_string())
    }
}

impl Default for RequestId {
    fn default() -> Self {
        Self::new()
    }
}

fn is_rfc_variant(value: &uuid::Uuid) -> bool {
    matches!(value.get_variant(), uuid::Variant::RFC4122)
}

#[derive(Debug, Clone)]
pub struct ApiError {
    pub status: StatusCode,
    pub code: String,
    pub message: String,
    pub details: Option<Box<Map<String, Value>>>,
    pub request_id: Option<String>,
}

pub type ApiResult<T> = Result<Success<T>, ApiError>;

impl ApiError {
    pub fn new(status: StatusCode, code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            status,
            code: code.into(),
            message: message.into(),
            details: None,
            request_id: None,
        }
    }

    pub fn bad_request(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, code, message)
    }

    pub fn unauthorized() -> Self {
        Self::new(
            StatusCode::UNAUTHORIZED,
            "UNAUTHORIZED",
            "Sign in again to continue.",
        )
    }

    pub fn forbidden(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self::new(StatusCode::FORBIDDEN, code, message)
    }

    pub fn not_found(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, code, message)
    }

    pub fn conflict(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self::new(StatusCode::CONFLICT, code, message)
    }

    pub fn rate_limited() -> Self {
        Self::new(
            StatusCode::TOO_MANY_REQUESTS,
            "RATE_LIMITED",
            "Too many requests. Try again shortly.",
        )
    }

    /// Logs the cause with the request ID and returns a safe 500.
    pub fn internal(cause: impl std::fmt::Display) -> Self {
        tracing::error!(%cause, "internal error");
        Self::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "INTERNAL_ERROR",
            "Something went wrong. Try again, and contact support with the reference if it continues.",
        )
    }

    pub fn with_details(mut self, details: Map<String, Value>) -> Self {
        self.details = Some(Box::new(details));
        self
    }

    pub fn with_request_id(mut self, request_id: &RequestId) -> Self {
        self.request_id = Some(request_id.0.clone());
        self
    }

    pub fn body(&self) -> Value {
        let mut error = Map::new();
        error.insert("code".into(), Value::String(self.code.clone()));
        error.insert("message".into(), Value::String(self.message.clone()));
        if let Some(details) = &self.details {
            error.insert("details".into(), Value::Object((**details).clone()));
        }
        json!({
            "ok": false,
            "data": null,
            "error": error,
            "request_id": self.request_id.clone().unwrap_or_else(|| RequestId::new().0),
        })
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{} {}: {}",
            self.status.as_u16(),
            self.code,
            self.message
        )
    }
}

impl std::error::Error for ApiError {}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        json_response(self.status, &self.body())
    }
}

/// A successful envelope.
#[derive(Debug)]
pub struct Success<T> {
    pub status: StatusCode,
    pub data: T,
    pub request_id: RequestId,
}

pub fn success<T>(data: T, request_id: &RequestId) -> ApiResult<T> {
    Ok(Success {
        status: StatusCode::OK,
        data,
        request_id: request_id.clone(),
    })
}

impl<T: Serialize> IntoResponse for Success<T> {
    fn into_response(self) -> Response {
        let body = json!({ "ok": true, "data": self.data, "error": null, "request_id": self.request_id.0 });
        json_response(self.status, &body)
    }
}

pub fn json_response(status: StatusCode, body: &Value) -> Response {
    let mut response = (status, body.to_string()).into_response();
    apply_json_headers(response.headers_mut());
    response
}

pub fn apply_json_headers(headers: &mut HeaderMap) {
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    apply_cors_headers(headers);
}

pub fn apply_cors_headers(headers: &mut HeaderMap) {
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static(CORS_ALLOW_HEADERS),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static(CORS_ALLOW_METHODS),
    );
}

/// `OPTIONS` answer with the same 2-hour cache as the Edge Functions.
pub fn preflight() -> Response {
    let mut response = StatusCode::NO_CONTENT.into_response();
    apply_json_headers(response.headers_mut());
    response.headers_mut().insert(
        header::ACCESS_CONTROL_MAX_AGE,
        HeaderValue::from_static(PREFLIGHT_MAX_AGE_SECONDS),
    );
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_id_keeps_a_valid_uuid_and_replaces_anything_else() {
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-request-id",
            HeaderValue::from_static("6f1c2b8e-3d4a-4b5c-9d6e-7f8091a2b3c4"),
        );
        assert_eq!(
            RequestId::from_headers(&headers).0,
            "6f1c2b8e-3d4a-4b5c-9d6e-7f8091a2b3c4"
        );

        headers.insert("x-request-id", HeaderValue::from_static("not-a-uuid"));
        assert_ne!(RequestId::from_headers(&headers).0, "not-a-uuid");
    }

    #[test]
    fn failure_body_matches_the_edge_envelope() {
        let error = ApiError::bad_request("INVALID_PAYLOAD", "Bad input")
            .with_request_id(&RequestId("r".into()));
        assert_eq!(
            error.body(),
            json!({"ok": false, "data": null, "error": {"code": "INVALID_PAYLOAD", "message": "Bad input"}, "request_id": "r"})
        );
    }
}
