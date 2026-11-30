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
use sqlx::PgPool;
use uuid::Uuid;

use crate::error::{API_VERSION, API_VERSION_HEADER, AuthError, AuthResult};
use crate::service::{AuthService, ClientInfo};

/// Rate limits for the auth endpoints. With a pool (every crm-api copy), counters live in
/// `cache.consume_window`, so all copies share one limit and a restart does not reset it;
/// if that counter cannot be read the request is refused, never waved through. Without a
/// pool (unit tests) a per-process window stands in.
#[derive(Default)]
pub struct Limiter {
    pool: Option<PgPool>,
    local: Mutex<HashMap<String, (Instant, u32)>>,
}

impl Limiter {
    pub fn shared(pool: PgPool) -> Self {
        Self {
            pool: Some(pool),
            local: Mutex::default(),
        }
    }

    /// One rule per client address. Addresses in `RATE_LIMIT_EXEMPT_CIDRS` (our own
    /// containers) pass; a request with no address shares one bucket instead of passing.
    pub async fn check_ip(
        &self,
        bucket: &str,
        ip: Option<IpAddr>,
        limit: u32,
        window_seconds: u32,
    ) -> Result<(), AuthError> {
        let ip = ip.unwrap_or(platform::net::UNKNOWN_CLIENT);
        if platform::net::rate_limit_exempt(ip) {
            return Ok(());
        }
        self.check(&format!("{bucket}:ip:{ip}"), limit, window_seconds)
            .await
    }

    /// One rule for any key (an email hash, a user id). Never exempt.
    pub async fn check(&self, key: &str, limit: u32, window_seconds: u32) -> Result<(), AuthError> {
        let window_ms = i32::try_from(window_seconds.saturating_mul(1000)).unwrap_or(i32::MAX);
        let (used, retry_after_ms) = match &self.pool {
            Some(pool) => match Self::consume(pool, key, window_ms).await {
                Ok((used, retry)) => (u32::try_from(used).unwrap_or(u32::MAX), retry),
                Err(error) => {
                    tracing::error!(%error, "auth rate limit unavailable; refusing");
                    return Err(AuthError::rate_limited().with_retry_after(5));
                }
            },
            None => self.local_window(key, window_seconds),
        };
        if used <= limit {
            Ok(())
        } else {
            let seconds = u64::try_from(retry_after_ms).unwrap_or(0).div_ceil(1000);
            Err(AuthError::rate_limited().with_retry_after(seconds))
        }
    }

    /// The cache schema belongs to `service_role`, not to the crm-api login.
    async fn consume(pool: &PgPool, key: &str, window_ms: i32) -> Result<(i32, i64), sqlx::Error> {
        let mut tx = pool.begin().await?;
        sqlx::query("set local role service_role")
            .execute(&mut *tx)
            .await?;
        let row = sqlx::query_as("select used, retry_after_ms from cache.consume_window($1, $2)")
            .bind(format!("auth-rl:{key}"))
            .bind(window_ms)
            .fetch_one(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(row)
    }

    fn local_window(&self, key: &str, window_seconds: u32) -> (u32, i64) {
        let Ok(mut windows) = self.local.lock() else {
            return (u32::MAX, 1000);
        };
        let now = Instant::now();
        let window = u64::from(window_seconds);
        if windows.len() > 50_000 {
            windows.retain(|_, (start, _)| now.duration_since(*start).as_secs() < window);
        }
        let entry = windows.entry(key.to_owned()).or_insert((now, 0));
        if now.duration_since(entry.0).as_secs() >= window {
            *entry = (now, 0);
        }
        entry.1 += 1;
        let left = window.saturating_sub(now.duration_since(entry.0).as_secs());
        (entry.1, i64::try_from(left * 1000).unwrap_or(i64::MAX))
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

/// crm-api's edge middleware rewrites `X-Forwarded-For` to the one trusted client address
/// (`platform::net::trusted_client_ip`), so the first entry is the client.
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

/// Password sign-in, per address: a burst limit and an hourly one. The per-account limit
/// runs inside `password_grant`.
async fn password_limits(state: &AuthState, client: &ClientInfo) -> Result<(), AuthError> {
    state
        .limiter
        .check_ip("password", client.ip, 10, 60)
        .await?;
    state
        .limiter
        .check_ip("password-hour", client.ip, 100, 3600)
        .await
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
            if let Err(error) = password_limits(&state, &client).await {
                return error.into_response();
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
            if let Err(error) = state.limiter.check_ip("refresh", client.ip, 120, 60).await {
                return error.into_response();
            }
            state
                .service
                .refresh_grant(str_field(&body, "refresh_token"))
                .await
        }
        "pkce" => {
            if let Err(error) = state.limiter.check_ip("pkce", client.ip, 30, 60).await {
                return error.into_response();
            }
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
    if let Err(error) = state
        .limiter
        .check_ip("recover", client_info(&headers).ip, 5, 3600)
        .await
    {
        return error.into_response();
    }
    // Three emails an hour per address typed, known or not. Over that, the reply is the
    // same empty success, so this cannot be used to find out which emails have accounts.
    let email_key =
        platform::crypto::sha256_hex(str_field(&body, "email").trim().to_lowercase().as_bytes());
    if state
        .limiter
        .check(&format!("recover-email:{email_key}"), 3, 3600)
        .await
        .is_err()
    {
        return ok(json!({}));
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
    if let Err(error) = state
        .limiter
        .check_ip("verify", client_info(&headers).ip, 20, 60)
        .await
    {
        return error.into_response();
    }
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
    if let Err(error) = state
        .limiter
        .check_ip("verify", client_info(&headers).ip, 20, 60)
        .await
    {
        return error.into_response();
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
    if let Err(error) = state
        .limiter
        .check_ip("mfa_challenge", client_info(&headers).ip, 20, 60)
        .await
    {
        return error.into_response();
    }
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
    if let Err(error) = state
        .limiter
        .check_ip("mfa_verify", client_info(&headers).ip, 10, 60)
        .await
    {
        return error.into_response();
    }
    let outcome = match parse_id(&id, "mfa_factor_not_found") {
        Ok(id) => {
            state
                .service
                .verify_factor(bearer(&headers), id, &body, &client_info(&headers))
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

    #[tokio::test]
    async fn limiter_counts_per_key() {
        let limiter = Limiter::default();
        for _ in 0..3 {
            assert!(limiter.check("a", 3, 60).await.is_ok());
        }
        let refused = limiter.check("a", 3, 60).await.unwrap_err();
        assert_eq!(refused.status, StatusCode::TOO_MANY_REQUESTS);
        assert!(refused.retry_after.is_some_and(|seconds| seconds >= 1));
        assert!(limiter.check("b", 3, 60).await.is_ok());
    }

    #[tokio::test]
    async fn public_addresses_are_limited_and_missing_ones_share_a_bucket() {
        let limiter = Limiter::default();
        let public: IpAddr = "203.0.113.9".parse().unwrap();
        for _ in 0..2 {
            assert!(limiter.check_ip("p", Some(public), 2, 60).await.is_ok());
        }
        assert!(limiter.check_ip("p", Some(public), 2, 60).await.is_err());
        for _ in 0..2 {
            assert!(limiter.check_ip("p", None, 2, 60).await.is_ok());
        }
        assert!(limiter.check_ip("p", None, 2, 60).await.is_err());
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
