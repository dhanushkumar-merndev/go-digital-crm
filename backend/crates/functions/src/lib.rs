//! `/functions/v1/{name}`: the 80 former Edge Functions.
//!
//! Every name keeps its URL and its `{ok, data, error, request_id}` envelope. The gateway
//! check hosted Supabase did (`verify_jwt`) happens here first: only the names in
//! [`PUBLIC_FUNCTIONS`] answer without a valid token, and an unknown name is a 404, so a new function is protected until it is listed.
//!
//! Every function runs as a Rust handler from [`Registry`]. The few left out on purpose
//! ([`NOT_IN_RUST`]: TeleCMI and PIOPIY, replaced by the built-in voice server) are 404s.

use std::collections::HashMap;
use std::sync::Arc;

use axum::Router;
use axum::extract::{Path, Request, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use bytes::Bytes;
use db::{Db, RequestContext};
use futures::future::BoxFuture;
use gateway::ApiKeys;
use platform::envelope::{ApiError, RequestId};

pub mod ai_features;
pub mod ai_providers;
pub mod cache;
pub mod check;
pub mod common;
pub mod connect;
pub mod connections;
pub mod core;
pub mod dashboard;
pub mod files;
pub mod images;
pub mod kit;
pub mod leads;
pub mod meta_ads;
pub mod meta_connect;
pub mod oauth_flow;
pub mod owner_ai;
pub mod personal_whatsapp;
pub mod platform_admins;
pub mod platform_health;
pub mod portal_connect;
pub mod portal_webhooks;
pub mod provider_sync;
pub mod provider_webhooks;
pub mod sales_dashboard;
pub mod send_email;
pub mod send_message;
pub mod super_admin;
pub mod tenant_user_access;
pub mod user_invite;
pub mod users;
pub mod vehicle_catalog;
pub mod voice_bridge;
pub mod voice_reports;
pub mod website;
pub mod website_leads;
pub mod whatsapp_templates;

/// Functions that answer without a CRM token. Each verifies its own caller (provider
/// signature, signed link, Turnstile, per-call token). Everything else needs a token.
pub const PUBLIC_FUNCTIONS: &[&str] = &[
    "integration-oauth-callback",
    "lead-api",
    "mobile-link-exchange",
    "provider-ai-agent-result",
    "provider-voice-ai-event",
    "provider-webhook-ai-voice",
    "provider-webhook-cardekho",
    "provider-webhook-carwale",
    "provider-webhook-generic",
    "provider-webhook-indiamart",
    "provider-webhook-justdial",
    "provider-webhook-meta",
    "provider-webhook-whatsapp",
    "public-feedback-logo",
    "public-review-rephrase",
    "website-chat-lead",
    "website-widget-config",
];

/// Functions the Rust backend does not carry, by owner decision (2026-11-14): TeleCMI and
/// PIOPIY calling, replaced by the built-in voice server. They answer 404 even where the
/// Deno runtime still has them, so a provider webhook or an old app build fails plainly
/// instead of reaching code that is not maintained here. Equal to the `skipped` entries of
/// `port-ledger.toml` (checked by a test).
pub const NOT_IN_RUST: &[&str] = &[
    "ai-agent-call-context",
    "call-provider-start",
    "integration-connect-piopiy",
    "integration-connect-telecmi",
    "integration-telecmi-agents",
    "integration-telecmi-list-agents",
    "integration-telecmi-provision-agent",
    "integration-telecmi-remove-agent",
    "provider-call-flow-telecmi",
    "provider-ivr-piopiy",
    "provider-webhook-piopiy",
    "provider-webhook-telecmi",
];

const MAX_BODY_BYTES: usize = 20 * 1024 * 1024;

/// What a Rust handler receives.
pub struct FnRequest {
    pub name: String,
    pub method: axum::http::Method,
    pub headers: HeaderMap,
    pub path_rest: String,
    pub query: Option<String>,
    pub body: Bytes,
    /// `None` only for public functions called without a token.
    pub ctx: Option<RequestContext>,
    pub request_id: RequestId,
}

pub type Handler = Arc<dyn Fn(FnState, FnRequest) -> BoxFuture<'static, Response> + Send + Sync>;

#[derive(Default, Clone)]
pub struct Registry {
    handlers: HashMap<&'static str, Handler>,
}

impl Registry {
    pub fn register(&mut self, name: &'static str, handler: Handler) {
        self.handlers.insert(name, handler);
    }

    pub fn ported(&self) -> Vec<&'static str> {
        let mut names: Vec<&'static str> = self.handlers.keys().copied().collect();
        names.sort_unstable();
        names
    }
}

#[derive(Clone)]
pub struct FnState {
    pub db: Db,
    pub keys: ApiKeys,
    pub http: reqwest::Client,
    pub registry: Arc<Registry>,
    /// The database functions, for the handlers' own RPC calls.
    pub catalog: Arc<gateway::Catalog>,
    /// In-process `/auth/v1`, for `auth.getUser()` and the admin calls.
    pub auth: Arc<auth::AuthService>,
    /// Tigris. `None` when `TIGRIS_*` is unset, which fails file functions closed.
    pub presigner: Option<platform::s3::Presigner>,
    /// `APP_BASE_URL`, where invitation links land.
    pub app_base_url: Option<String>,
    /// `INTEGRATION_ENCRYPTION_KEY`, for stored connector secrets. `None` fails the
    /// functions that need it, as the TS threw `INTEGRATION_ENCRYPTION_KEY_MISSING`.
    pub cipher: Option<platform::crypto::SecretCipher>,
}

impl Registry {
    /// Every function ported to Rust.
    pub fn ported_handlers() -> Self {
        let mut registry = Self::default();
        core::register(&mut registry);
        files::register(&mut registry);
        users::register(&mut registry);
        dashboard::register(&mut registry);
        sales_dashboard::register(&mut registry);
        website_leads::register(&mut registry);
        connect::register(&mut registry);
        portal_connect::register(&mut registry);
        portal_webhooks::register(&mut registry);
        personal_whatsapp::register(&mut registry);
        images::register(&mut registry);
        ai_providers::register(&mut registry);
        ai_features::register(&mut registry);
        owner_ai::register(&mut registry);
        whatsapp_templates::register(&mut registry);
        provider_sync::register(&mut registry);
        send_email::register(&mut registry);
        send_message::register(&mut registry);
        user_invite::register(&mut registry);
        voice_bridge::register(&mut registry);
        provider_webhooks::register(&mut registry);
        meta_connect::register(&mut registry);
        meta_ads::register(&mut registry);
        connections::register(&mut registry);
        oauth_flow::register(&mut registry);
        leads::register(&mut registry);
        voice_reports::register(&mut registry);
        vehicle_catalog::register(&mut registry);
        super_admin::register(&mut registry);
        platform_health::register(&mut registry);
        platform_admins::register(&mut registry);
        tenant_user_access::register(&mut registry);
        registry
    }
}

pub fn router(state: FnState) -> Router {
    Router::new()
        .route("/{name}", any(dispatch_root))
        .route("/{name}/{*rest}", any(dispatch_nested))
        .with_state(state)
}

async fn dispatch_root(
    State(state): State<FnState>,
    Path(name): Path<String>,
    request: Request,
) -> Response {
    dispatch(state, name, String::new(), request).await
}

async fn dispatch_nested(
    State(state): State<FnState>,
    Path((name, rest)): Path<(String, String)>,
    request: Request,
) -> Response {
    dispatch(state, name, rest, request).await
}

/// Per-caller limits on the functions that send messages, spend credits, hand out file
/// links or call a provider (AGENTS.md section 38): (function, requests, window seconds).
/// Keyed by the signed-in user; service calls from our own services are not limited.
const CALLER_LIMITS: &[(&str, i64, i32)] = &[
    ("ai-image-generate", 20, 60),
    ("ai-provider-test", 10, 60),
    ("catalog-image-presign", 60, 60),
    ("catalog-image-urls", 120, 60),
    ("call-recording-result", 120, 60),
    ("integration-connect-digitaladd", 10, 60),
    ("integration-connect-meta-ads", 10, 60),
    ("integration-connect-msg91", 10, 60),
    ("integration-test", 10, 60),
    ("mobile-link-create", 10, 60),
    ("presign-download", 120, 60),
    ("presign-upload", 120, 60),
    ("send-email", 30, 60),
    ("send-message", 60, 60),
    ("vehicle-comparison-ai", 20, 60),
];

/// Per-address limits on public functions that have no limit of their own.
const ADDRESS_LIMITS: &[(&str, i64, i32)] = &[("mobile-link-exchange", 10, 60)];

struct Refused {
    error: ApiError,
    retry_after_seconds: u64,
}

impl Refused {
    fn with_request_id(mut self, request_id: &RequestId) -> Self {
        self.error = self.error.with_request_id(request_id);
        self
    }

    fn into_response_with_retry(self) -> Response {
        let mut response = self.error.into_response();
        if let Ok(value) = axum::http::HeaderValue::from_str(&self.retry_after_seconds.to_string())
        {
            response
                .headers_mut()
                .insert(axum::http::header::RETRY_AFTER, value);
        }
        response
    }
}

async fn caller_limit(
    state: &FnState,
    name: &str,
    ctx: Option<&RequestContext>,
    headers: &HeaderMap,
) -> Option<Refused> {
    let (bucket, limit, window) = if let Some((_, limit, window)) = CALLER_LIMITS
        .iter()
        .find(|(function, _, _)| *function == name)
    {
        let ctx = ctx?;
        if ctx.role == db::DbRole::ServiceRole {
            return None;
        }
        let subject = serde_json::from_str::<serde_json::Value>(&ctx.claims)
            .ok()?
            .get("sub")?
            .as_str()?
            .to_owned();
        (format!("fn:{name}:user:{subject}"), *limit, *window)
    } else if let Some((_, limit, window)) = ADDRESS_LIMITS
        .iter()
        .find(|(function, _, _)| *function == name)
    {
        let ip =
            platform::net::client_ip_from_headers(headers).unwrap_or(platform::net::UNKNOWN_CLIENT);
        if platform::net::rate_limit_exempt(ip) {
            return None;
        }
        (format!("fn:{name}:ip:{ip}"), *limit, *window)
    } else {
        return None;
    };
    match website_leads::consume_rate_limit(state, &bucket, limit, window).await {
        Ok(limited) if !limited.allowed => Some(Refused {
            error: ApiError::rate_limited(),
            retry_after_seconds: u64::try_from(limited.retry_after_ms)
                .unwrap_or(0)
                .div_ceil(1000)
                .max(1),
        }),
        Ok(_) => None,
        // The counter could not be read; the function's own database work would fail the
        // same way, so let it answer rather than hide the cause behind a 429.
        Err(_) => None,
    }
}

fn is_known(state: &FnState, name: &str) -> bool {
    if NOT_IN_RUST.contains(&name) {
        return false;
    }
    state.registry.handlers.contains_key(name)
}

async fn dispatch(state: FnState, name: String, rest: String, request: Request) -> Response {
    let request_id = RequestId::from_headers(request.headers());
    if !is_known(&state, &name) {
        return ApiError::not_found("FUNCTION_NOT_FOUND", "Function not found")
            .with_request_id(&request_id)
            .into_response();
    }
    let public = PUBLIC_FUNCTIONS.contains(&name.as_str());
    // A public function still gets the caller's context when a valid token is sent.
    let ctx = match state.keys.resolve(request.headers()) {
        Ok(ctx) => Some(ctx),
        Err(_) if public => None,
        Err(_) => {
            return ApiError::unauthorized()
                .with_request_id(&request_id)
                .into_response();
        }
    };

    if let Some(refused) = caller_limit(&state, &name, ctx.as_ref(), request.headers()).await {
        return refused
            .with_request_id(&request_id)
            .into_response_with_retry();
    }

    let (parts, body) = request.into_parts();
    let body = match axum::body::to_bytes(body, MAX_BODY_BYTES).await {
        Ok(body) => body,
        Err(_) => {
            return ApiError::new(
                StatusCode::PAYLOAD_TOO_LARGE,
                "PAYLOAD_TOO_LARGE",
                "Request body is too large",
            )
            .with_request_id(&request_id)
            .into_response();
        }
    };
    let fn_request = FnRequest {
        name: name.clone(),
        method: parts.method,
        headers: parts.headers,
        path_rest: rest,
        query: parts.uri.query().map(str::to_owned),
        body,
        ctx,
        request_id: request_id.clone(),
    };

    match state.registry.handlers.get(name.as_str()).cloned() {
        Some(handler) => handler(state, fn_request).await,
        None => ApiError::not_found("FUNCTION_NOT_FOUND", "Function not found")
            .with_request_id(&request_id)
            .into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_list_is_sorted_and_unique() {
        let mut sorted = PUBLIC_FUNCTIONS.to_vec();
        sorted.sort_unstable();
        sorted.dedup();
        assert_eq!(sorted, PUBLIC_FUNCTIONS);
    }

    #[test]
    fn not_in_rust_matches_the_ledger() {
        let ledger = include_str!("../../../port-ledger.toml");
        let mut skipped: Vec<&str> = ledger
            .split("[[")
            .filter(|entry| entry.contains("status = \"skipped\""))
            .filter_map(|entry| {
                let source = entry.split("source = \"").nth(1)?.split('"').next()?;
                source
                    .strip_prefix("supabase/functions/")?
                    .strip_suffix("/index.ts")
            })
            .collect();
        skipped.sort_unstable();
        assert_eq!(skipped, NOT_IN_RUST);
        assert!(
            NOT_IN_RUST
                .iter()
                .all(|name| !PUBLIC_FUNCTIONS.contains(name))
        );
    }

    #[test]
    fn every_public_function_has_a_rust_handler() {
        let registry = Registry::ported_handlers();
        let missing: Vec<&str> = PUBLIC_FUNCTIONS
            .iter()
            .copied()
            .filter(|name| !registry.handlers.contains_key(name))
            .collect();
        assert!(missing.is_empty(), "public but not ported: {missing:?}");
    }
}
