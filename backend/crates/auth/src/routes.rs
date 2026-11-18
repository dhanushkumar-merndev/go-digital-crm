//! `/auth/v1/*`, the GoTrue endpoints the CRM's clients call (checked against every
//! `supabase.auth.*` use in web, mobile and the functions).

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::error::{API_VERSION, API_VERSION_HEADER, AuthError, AuthResult};
use crate::service::{AuthService, ClientInfo};

/// Fixed-window counter per (bucket, IP). In memory, so per crm-api copy; Caddy in front
/// adds the shared limit. Good enough for brute-force protection on a password form.
#[derive(Default)]
pub struct Limiter {
    windows: Mutex<HashMap<(&'static str, IpAddr), (Instant, u32)>>,
}

impl Limiter {
    fn allow(&self, bucket: &'static str, ip: Option<IpAddr>, per_minute: u32) -> bool {
        let Some(ip) = ip else { return true };
        let Ok(mut windows) = self.windows.lock() else {
            return true;
        };
        let now = Instant::now();
        if windows.len() > 50_000 {
            windows.retain(|_, (start, _)| now.duration_since(*start).as_secs() < 60);
        }
        let entry = windows.entry((bucket, ip)).or_insert((now, 0));
        if now.duration_since(entry.0).as_secs() >= 60 {
            *entry = (now, 0);
        }
        entry.1 += 1;
        entry.1 <= per_minute
    }
}

#[derive(Clone)]
pub struct AuthState {
    pub service: Arc<AuthService>,
    pub limiter: Arc<Limiter>,
}

pub fn router(state: AuthState) -> Router {
    Router::new()
        .route("/.well-known/jwks.json", get(jwks))
        .route("/settings", get(settings))
        .route(
            "/health",
            get(|| async { Json(json!({"name": "GoTrue", "description": "gdm-crm auth"})) }),
        )
        .route("/token", post(token))
        .route("/user", get(get_user).put(update_user))
        .route("/logout", post(logout))
        .route("/recover", post(recover))
        .route("/verify", get(verify_get).post(verify_post))
        .route("/factors", post(enroll))
        .route("/factors/{id}", delete(unenroll))
        .route("/factors/{id}/challenge", post(challenge))
        .route("/factors/{id}/verify", post(verify_factor))
        .route("/invite", post(invite))
        .route("/admin/generate_link", post(generate_link))
        .route("/admin/users", post(admin_create_user))
        .route(
            "/admin/users/{id}",
            get(admin_get_user)
                .put(admin_update_user)
                .delete(admin_delete_user),
        )
        .route("/admin/users/{id}/factors", get(admin_list_factors))
        .route(
            "/admin/users/{id}/factors/{factor_id}",
            delete(admin_delete_factor),
        )
        .with_state(state)
}

pub fn bearer(headers: &HeaderMap) -> Option<&str> {
    let value = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let token = value
        .strip_prefix("Bearer ")
        .or_else(|| value.strip_prefix("bearer "))?
        .trim();
    (!token.is_empty()).then_some(token)
}

/// Caddy sets `X-Forwarded-For` to the real client (it ignores the incoming header from
/// untrusted peers), so the first entry is the client.
pub fn client_info(headers: &HeaderMap) -> ClientInfo {
    let ip = headers
        .get("x-forwarded-for")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(',').next())
        .and_then(|value| value.trim().parse().ok())
        .or_else(|| {
            headers
                .get("x-real-ip")
                .and_then(|value| value.to_str().ok())
                .and_then(|v| v.parse().ok())
        });
    let user_agent = headers
        .get(header::USER_AGENT)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    ClientInfo { ip, user_agent }
}

fn ok(value: Value) -> Response {
    let mut response = Json(value).into_response();
    let headers = response.headers_mut();
    headers.insert(API_VERSION_HEADER, HeaderValue::from_static(API_VERSION));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn no_content() -> Response {
    let mut response = StatusCode::NO_CONTENT.into_response();
    response
        .headers_mut()
        .insert(API_VERSION_HEADER, HeaderValue::from_static(API_VERSION));
    response
}

fn result(value: AuthResult<Value>) -> Response {
    match value {
        Ok(value) => ok(value),
        Err(error) => error.into_response(),
    }
}

fn str_field<'a>(body: &'a Value, name: &str) -> &'a str {
    body.get(name).and_then(Value::as_str).unwrap_or("")
}

fn parse_id(value: &str, what: &'static str) -> AuthResult<Uuid> {
    Uuid::parse_str(value).map_err(|_| AuthError::new(StatusCode::NOT_FOUND, what, "Not found"))
}

async fn jwks(State(state): State<AuthState>) -> Response {
    let mut response = Json(state.service.keys.jwks().clone()).into_response();
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=600"),
    );
    response
}

async fn settings() -> Response {
    ok(json!({
        "external": {"email": true, "phone": false},
        "disable_signup": true,
        "mailer_autoconfirm": false,
        "phone_autoconfirm": false,
        "sms_provider": "",
        "saml_enabled": false
    }))
}

#[derive(Deserialize)]
struct GrantQuery {
    grant_type: String,
}

async fn token(
    State(state): State<AuthState>,
    Query(query): Query<GrantQuery>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let client = client_info(&headers);
    let outcome = match query.grant_type.as_str() {
        "password" => {
            if !state.limiter.allow("password", client.ip, 30) {
                return AuthError::rate_limited().into_response();
            }
            state
                .service
                .password_grant(
                    str_field(&body, "email"),
                    str_field(&body, "password"),
                    &client,
                )
                .await
        }
        "refresh_token" => {
            if !state.limiter.allow("refresh", client.ip, 600) {
                return AuthError::rate_limited().into_response();
            }
            state
                .service
                .refresh_grant(str_field(&body, "refresh_token"))
                .await
        }
        "pkce" => {
            state
                .service
                .pkce_grant(
                    str_field(&body, "auth_code"),
                    str_field(&body, "code_verifier"),
                    &client,
                )
                .await
        }
        _ => Err(AuthError::new(
            StatusCode::BAD_REQUEST,
            "unsupported_grant_type",
            "unsupported_grant_type",
        )),
    };
    result(outcome)
}

async fn get_user(State(state): State<AuthState>, headers: HeaderMap) -> Response {
    result(state.service.get_user(bearer(&headers)).await)
}

async fn update_user(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    result(state.service.update_user(bearer(&headers), &body).await)
}

#[derive(Deserialize)]
struct LogoutQuery {
    scope: Option<String>,
}

async fn logout(
    State(state): State<AuthState>,
    Query(query): Query<LogoutQuery>,
    headers: HeaderMap,
) -> Response {
    match state
        .service
        .logout(bearer(&headers), query.scope.as_deref().unwrap_or("global"))
        .await
    {
        Ok(()) => no_content(),
        Err(error) => error.into_response(),
    }
}

#[derive(Deserialize)]
struct RedirectQuery {
    redirect_to: Option<String>,
}

async fn recover(
    State(state): State<AuthState>,
    Query(query): Query<RedirectQuery>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if !state.limiter.allow("recover", client_info(&headers).ip, 5) {
        return AuthError::rate_limited().into_response();
    }
    let redirect = query
        .redirect_to
        .as_deref()
        .or_else(|| body.get("redirect_to").and_then(Value::as_str));
    let outcome = state
        .service
        .recover(
            str_field(&body, "email"),
            redirect,
            body.get("code_challenge").and_then(Value::as_str),
            body.get("code_challenge_method").and_then(Value::as_str),
        )
        .await;
    match outcome {
        Ok(()) => ok(json!({})),
        Err(error) => error.into_response(),
    }
}

#[derive(Deserialize)]
struct VerifyQuery {
    token: String,
    #[serde(rename = "type")]
    kind: String,
    redirect_to: Option<String>,
}

async fn verify_get(
    State(state): State<AuthState>,
    Query(query): Query<VerifyQuery>,
    headers: HeaderMap,
) -> Response {
    let target = state
        .service
        .verify_link_redirect(
            &query.kind,
            &query.token,
            query.redirect_to.as_deref(),
            &client_info(&headers),
        )
        .await;
    Redirect::to(&target).into_response()
}

async fn verify_post(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if !state.limiter.allow("verify", client_info(&headers).ip, 30) {
        return AuthError::rate_limited().into_response();
    }
    let token = body
        .get("token_hash")
        .and_then(Value::as_str)
        .or_else(|| body.get("token").and_then(Value::as_str))
        .unwrap_or("");
    result(
        state
            .service
            .verify_token_hash(str_field(&body, "type"), token, &client_info(&headers))
            .await,
    )
}

async fn enroll(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    result(state.service.enroll_factor(bearer(&headers), &body).await)
}

async fn challenge(
    State(state): State<AuthState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let outcome = match parse_id(&id, "mfa_factor_not_found") {
        Ok(id) => {
            state
                .service
                .challenge_factor(bearer(&headers), id, &client_info(&headers))
                .await
        }
        Err(error) => Err(error),
    };
    result(outcome)
}

async fn verify_factor(
    State(state): State<AuthState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if !state
        .limiter
        .allow("mfa_verify", client_info(&headers).ip, 30)
    {
        return AuthError::rate_limited().into_response();
    }
    let outcome = match parse_id(&id, "mfa_factor_not_found") {
        Ok(id) => {
            state
                .service
                .verify_factor(bearer(&headers), id, &body)
                .await
        }
        Err(error) => Err(error),
    };
    result(outcome)
}

async fn unenroll(
    State(state): State<AuthState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let outcome = match parse_id(&id, "mfa_factor_not_found") {
        Ok(id) => state.service.unenroll_factor(bearer(&headers), id).await,
        Err(error) => Err(error),
    };
    result(outcome)
}

// ------------------------------------------------------------------- admin

macro_rules! admin {
    ($state:expr, $headers:expr) => {
        if let Err(error) = $state.service.require_service_role(bearer(&$headers)) {
            return error.into_response();
        }
    };
}

async fn invite(
    State(state): State<AuthState>,
    Query(query): Query<RedirectQuery>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    admin!(state, headers);
    let data = body.get("data").cloned().unwrap_or_else(|| json!({}));
    let redirect = query
        .redirect_to
        .as_deref()
        .or_else(|| body.get("redirect_to").and_then(Value::as_str));
    result(
        state
            .service
            .admin_invite(str_field(&body, "email"), &data, redirect)
            .await,
    )
}

async fn generate_link(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    admin!(state, headers);
    result(state.service.admin_generate_link(&body).await)
}

async fn admin_create_user(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    admin!(state, headers);
    result(state.service.admin_create_user(&body).await)
}

async fn admin_get_user(
    State(state): State<AuthState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    admin!(state, headers);
    let outcome = match parse_id(&id, "user_not_found") {
        Ok(id) => state.service.admin_get_user(id).await,
        Err(error) => Err(error),
    };
    result(outcome)
}

async fn admin_update_user(
    State(state): State<AuthState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    admin!(state, headers);
    let outcome = match parse_id(&id, "user_not_found") {
        Ok(id) => state.service.admin_update_user(id, &body).await,
        Err(error) => Err(error),
    };
    result(outcome)
}

async fn admin_delete_user(
    State(state): State<AuthState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> Response {
    admin!(state, headers);
    let soft = body
        .as_ref()
        .and_then(|Json(body)| body.get("should_soft_delete"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let outcome = match parse_id(&id, "user_not_found") {
        Ok(id) => state.service.admin_delete_user(id, soft).await,
        Err(error) => Err(error),
    };
    result(outcome)
}

async fn admin_list_factors(
    State(state): State<AuthState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    admin!(state, headers);
    let outcome = match parse_id(&id, "user_not_found") {
        Ok(id) => state.service.admin_list_factors(id).await,
        Err(error) => Err(error),
    };
    result(outcome)
}

async fn admin_delete_factor(
    State(state): State<AuthState>,
    Path((id, factor_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    admin!(state, headers);
    let outcome = match (
        parse_id(&id, "user_not_found"),
        parse_id(&factor_id, "mfa_factor_not_found"),
    ) {
        (Ok(id), Ok(factor_id)) => state.service.admin_delete_factor(id, factor_id).await,
        (Err(error), _) | (_, Err(error)) => Err(error),
    };
    result(outcome)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limiter_counts_per_bucket_and_ip() {
        let limiter = Limiter::default();
        let ip: IpAddr = "10.0.0.1".parse().unwrap();
        assert!((0..3).all(|_| limiter.allow("a", Some(ip), 3)));
        assert!(!limiter.allow("a", Some(ip), 3));
        assert!(limiter.allow("b", Some(ip), 3));
        assert!(limiter.allow("a", Some("10.0.0.2".parse().unwrap()), 3));
    }

    #[test]
    fn reads_bearer_and_forwarded_ip() {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer abc"),
        );
        headers.insert(
            "x-forwarded-for",
            HeaderValue::from_static("203.0.113.9, 10.0.0.1"),
        );
        assert_eq!(bearer(&headers), Some("abc"));
        assert_eq!(
            client_info(&headers).ip,
            Some("203.0.113.9".parse().unwrap())
        );
    }
}
