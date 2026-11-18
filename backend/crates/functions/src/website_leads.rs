//! The website lead source: `website-widget-config` and `website-chat-lead` (the public
//! chat widget), `lead-api` (server-to-server intake with an API key), and the admin side,
//! `integration-connect-website` and `integration-website-api-key`. Shared lookups are
//! `_shared/website-lead.ts`; public rate limits are `_shared/rate-limit.ts`.

use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::response::Response;
use gateway::GatewayError;
use integrations::turnstile::{self, Outcome, TurnstileKeys};
use platform::crypto::{constant_time_eq, random_base64url, random_bytes, sha256_base64url};
use platform::envelope::RequestId;
use serde_json::{Map, Value, json};
use sqlx::Row;
use uuid::Uuid;

use crate::check::{self, Invalid, js_len, js_trim};
use crate::common::{
    Broken, Outcome500, audit, declared_too_large, env_first, parse_text_body,
    public_edge_base_url, query_param,
};
use crate::core::{service_tx, truthy};
use crate::kit::{self, auth_user, fail, fail_with, json_body, ok, post_only};
use crate::website::{self, AnswerContext, Branch, WEBSITE_PROVIDER_KEY, WidgetConfig};
use crate::{FnRequest, FnState, Registry, cache};

pub fn register(registry: &mut Registry) {
    registry.register("lead-api", kit::handler(lead_api));
    registry.register("website-widget-config", kit::handler(website_widget_config));
    registry.register("website-chat-lead", kit::handler(website_chat_lead));
    registry.register(
        "integration-website-api-key",
        kit::handler(integration_website_api_key),
    );
    registry.register(
        "integration-connect-website",
        kit::handler(integration_connect_website),
    );
}

const SERVER: StatusCode = StatusCode::INTERNAL_SERVER_ERROR;
const UNPROCESSABLE: StatusCode = StatusCode::UNPROCESSABLE_ENTITY;
const LEAD_API_MAX_BODY: usize = 16_000;
const MAX_ACTIVE_KEYS: i64 = 10;
const PREFIX_ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";

// ------------------------------------------------------------------ rate limits

pub(crate) struct Limited {
    pub allowed: bool,
    pub retry_after_ms: i64,
}

/// `consumeRateLimit`: the shared cache window first (no logged write per request); when
/// it fails the SQL fixed window in `consume_public_rate_limit` takes over, so a cache
/// failure never removes the limit.
pub(crate) async fn consume_rate_limit(
    state: &FnState,
    bucket: &str,
    limit: i64,
    window_seconds: i32,
) -> Result<Limited, GatewayError> {
    let key = format!(
        "public-rl:{}",
        cache::fingerprint(&Value::String(bucket.to_owned()))
    );
    if let Ok((count, retry_after_ms)) =
        cache::consume_window(state, &key, window_seconds.saturating_mul(1000)).await
    {
        return Ok(Limited {
            allowed: i64::from(count) <= limit,
            retry_after_ms,
        });
    }
    let data = kit::service_rpc(
        state,
        "consume_public_rate_limit",
        json!({ "target_bucket": key, "window_seconds": window_seconds, "max_hits": limit }),
    )
    .await?;
    Ok(Limited {
        allowed: data.get("allowed") == Some(&Value::Bool(true)),
        retry_after_ms: data
            .get("retry_after_ms")
            .and_then(check::js_number)
            .map_or(0, |ms| ms as i64),
    })
}

/// `consumeRateLimits`: every rule in order, stopping at the first that refuses.
pub(crate) async fn consume_rate_limits(
    state: &FnState,
    rules: &[(String, i64, i32)],
) -> Result<Limited, GatewayError> {
    for (bucket, limit, window) in rules {
        let result = consume_rate_limit(state, bucket, *limit, *window).await?;
        if !result.allowed {
            return Ok(result);
        }
    }
    Ok(Limited {
        allowed: true,
        retry_after_ms: 0,
    })
}

/// `clientIp`.
pub(crate) fn client_ip(headers: &HeaderMap) -> Option<String> {
    let header_text = |name: &str| {
        headers
            .get(name)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned)
    };
    header_text("x-forwarded-for")
        .and_then(|value| {
            value
                .split(',')
                .next()
                .map(|first| js_trim(first).to_owned())
        })
        .filter(|value| !value.is_empty())
        .or_else(|| header_text("cf-connecting-ip").filter(|value| !value.is_empty()))
        .or_else(|| header_text("x-real-ip"))
}

fn rate_limited(message: &str, limited: &Limited, request_id: &RequestId) -> Response {
    fail_with(
        "RATE_LIMITED",
        message,
        StatusCode::TOO_MANY_REQUESTS,
        request_id,
        Some(json!({ "retry_after_ms": limited.retry_after_ms })),
    )
}

// ------------------------------------------------------------------ shared lookups

pub(crate) struct Connection {
    pub id: String,
    pub organization_id: String,
    pub scope_mode: String,
    pub display_name: String,
    pub config: WidgetConfig,
}

/// `toConnection` over at most two rows; two is the error `maybeSingle()` raised.
fn to_connection(rows: Vec<sqlx::postgres::PgRow>) -> Result<Option<Connection>, Broken> {
    if rows.len() > 1 {
        return Err(Broken);
    }
    let Some(row) = rows.into_iter().next() else {
        return Ok(None);
    };
    let config: Value = row.try_get("connection_config")?;
    let Ok(widget) = website::parse_widget_config(config.get("widget")) else {
        return Ok(None);
    };
    Ok(Some(Connection {
        id: row.try_get("id")?,
        organization_id: row.try_get("organization_id")?,
        scope_mode: row.try_get("scope_mode")?,
        display_name: row.try_get("display_name")?,
        config: widget,
    }))
}

const CONNECTION_COLUMNS: &str = "select id::text as id, organization_id::text as organization_id, \
     scope_mode::text as scope_mode, display_name, connection_config \
     from public.connected_accounts \
     where provider_key = 'website' and status = 'CONNECTED' and deleted_at is null";

/// `loadWebsiteConnectionByPublicKey`. The public key only names which connection a chat
/// belongs to; it is not a secret.
async fn connection_by_public_key(
    state: &FnState,
    key: &str,
) -> Result<Option<Connection>, Broken> {
    let mut tx = service_tx(state).await?;
    let rows = sqlx::query(&format!(
        "{CONNECTION_COLUMNS} and connection_config->>'public_key' = $1 limit 2"
    ))
    .bind(key)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    to_connection(rows)
}

/// `loadWebsiteConnectionById`.
async fn connection_by_id(
    state: &FnState,
    organization_id: &str,
    connection_id: &str,
) -> Result<Option<Connection>, Broken> {
    let mut tx = service_tx(state).await?;
    let rows = sqlx::query(&format!(
        "{CONNECTION_COLUMNS} and id = $1::uuid and organization_id = $2::uuid limit 2"
    ))
    .bind(connection_id)
    .bind(organization_id)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    to_connection(rows)
}

/// `websiteConnectionBranches`: the showrooms a lead from this connection may land in;
/// `ingest_website_lead` checks it again.
async fn connection_branches(
    state: &FnState,
    connection: &Connection,
) -> Result<Vec<Branch>, Broken> {
    let mut tx = service_tx(state).await?;
    let mut branch_ids: Option<Vec<String>> = None;
    if connection.scope_mode != "ALL_BRANCHES" {
        let ids: Vec<String> = sqlx::query_scalar(
            "select branch_id::text from public.integration_branch_mappings \
             where organization_id = $1::uuid and connected_account_id = $2::uuid \
               and external_resource_type = 'CONNECTION_SCOPE' and deleted_at is null",
        )
        .bind(&connection.organization_id)
        .bind(&connection.id)
        .fetch_all(&mut *tx)
        .await?;
        if ids.is_empty() {
            tx.commit().await?;
            return Ok(Vec::new());
        }
        branch_ids = Some(ids);
    }
    let rows = sqlx::query(
        "select id::text as id, name, code from public.branches \
         where organization_id = $1::uuid and active = true and deleted_at is null \
           and ($2::text[] is null or id = any($2::text[]::uuid[])) \
         order by name limit 100",
    )
    .bind(&connection.organization_id)
    .bind(branch_ids)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    rows.into_iter()
        .map(|row| {
            Ok(Branch {
                id: row.try_get("id")?,
                name: row.try_get("name")?,
                code: row.try_get("code")?,
            })
        })
        .collect()
}

/// `websiteModelNames`.
async fn model_names(state: &FnState, organization_id: &str) -> Result<Vec<String>, Broken> {
    let mut tx = service_tx(state).await?;
    let names: Vec<String> = sqlx::query_scalar(
        "select name from public.vehicle_models \
         where organization_id = $1::uuid and active = true order by name limit 100",
    )
    .bind(organization_id)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let mut unique: Vec<String> = Vec::with_capacity(names.len());
    for name in names {
        if !unique.contains(&name) {
            unique.push(name);
        }
    }
    Ok(unique)
}

/// `crmBaseUrl`.
fn crm_base_url() -> String {
    env_first(&["PUBLIC_CRM_BASE_URL", "APP_BASE_URL"])
        .unwrap_or_default()
        .trim_end_matches('/')
        .to_owned()
}

/// `isCrmOrigin`: the chat iframe is served by the CRM, so browser submits carry its
/// origin. Non-browser callers can send any Origin, so this is a cheap first filter, not
/// the security boundary.
fn is_crm_origin(origin: Option<&str>) -> bool {
    let Some(origin) = origin else {
        return true;
    };
    if website::is_local_origin(origin) {
        return true;
    }
    let base = crm_base_url();
    if base.is_empty() {
        return true;
    }
    match reqwest::Url::parse(&base) {
        Ok(url) => url.origin().ascii_serialization() == origin,
        Err(_) => true,
    }
}

/// `websiteIngestFailure`: ingest errors as stable public codes, never database text.
fn ingest_failure(message: &str) -> Option<(&'static str, &'static str, StatusCode)> {
    if message.contains("INVALID_PROVIDER_LEAD_IDENTITY") {
        return Some((
            "INVALID_LEAD",
            "Name or phone number is invalid.",
            UNPROCESSABLE,
        ));
    }
    if message.contains("CONNECTION_BRANCH_NOT_MAPPED")
        || message.contains("ACTIVE_BRANCH_NOT_FOUND")
    {
        return Some((
            "BRANCH_NOT_ALLOWED",
            "That showroom is not available.",
            UNPROCESSABLE,
        ));
    }
    if message.contains("ACTIVE_CONNECTION_NOT_FOUND") {
        return Some((
            "CONNECTION_NOT_FOUND",
            "This lead source is not active.",
            StatusCode::NOT_FOUND,
        ));
    }
    None
}

// ------------------------------------------------------------------ lead-api

/// `^Bearer\s+(\S+)$`, case-insensitive.
fn bearer_token(headers: &HeaderMap) -> String {
    let Some(value) = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
    else {
        return String::new();
    };
    let Some(scheme) = value.get(..6).filter(|s| s.eq_ignore_ascii_case("bearer")) else {
        return String::new();
    };
    let rest = &value[scheme.len()..];
    let token = rest.trim_start_matches(check::is_js_space);
    if token.len() == rest.len() || token.is_empty() || token.chars().any(check::is_js_space) {
        return String::new();
    }
    token.to_owned()
}

/// Server-to-server lead intake: `Authorization: Bearer gdm_live_<prefix>_<secret>`. The
/// key is found by its public prefix and the secret compared as a SHA-256 digest, so the
/// database never holds a usable key.
async fn lead_api(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(refused) = post_only(&request, &request_id) {
        return refused;
    }
    let bearer = bearer_token(&request.headers);
    let Some(prefix) = website::lead_api_key_prefix(&bearer) else {
        return fail(
            "INVALID_API_KEY",
            "Send a valid API key as \"Authorization: Bearer <key>\".",
            StatusCode::UNAUTHORIZED,
            &request_id,
        );
    };
    if declared_too_large(&request.headers, LEAD_API_MAX_BODY) {
        return too_large("The request body is too large.", &request_id);
    }
    match lead_api_run(&state, &request, &bearer, &prefix).await {
        Ok(response) => response,
        Err(Broken) => fail(
            "LEAD_API_FAILED",
            "The lead could not be accepted. Use the reference ID when contacting support.",
            SERVER,
            &request_id,
        ),
    }
}

fn too_large(message: &str, request_id: &RequestId) -> Response {
    fail(
        "PAYLOAD_TOO_LARGE",
        message,
        StatusCode::PAYLOAD_TOO_LARGE,
        request_id,
    )
}

async fn lead_api_run(
    state: &FnState,
    request: &FnRequest,
    bearer: &str,
    prefix: &str,
) -> Outcome500 {
    let request_id = &request.request_id;
    let mut tx = service_tx(state).await?;
    let key_row = sqlx::query(
        "select id::text as id, organization_id::text as organization_id, \
                connected_account_id::text as connected_account_id, name, key_hash, \
                revoked_at is not null as revoked \
         from public.lead_api_keys where key_prefix = $1",
    )
    .bind(prefix)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    let supplied_hash = sha256_base64url(bearer);
    let key = match key_row {
        Some(row) => {
            let revoked: bool = row.try_get("revoked")?;
            let hash: String = row.try_get("key_hash")?;
            (!revoked && constant_time_eq(supplied_hash.as_bytes(), hash.as_bytes())).then_some(row)
        }
        None => None,
    };
    let Some(key) = key else {
        return Ok(fail(
            "INVALID_API_KEY",
            "The API key is invalid or revoked.",
            StatusCode::FORBIDDEN,
            request_id,
        ));
    };
    let key_id: String = key.try_get("id")?;
    let key_name: String = key.try_get("name")?;
    let organization_id: String = key.try_get("organization_id")?;
    let connection_id: String = key.try_get("connected_account_id")?;

    let limited = consume_rate_limit(state, &format!("lead-api:{key_id}"), 120, 60).await?;
    if !limited.allowed {
        return Ok(rate_limited(
            "Too many requests for this API key.",
            &limited,
            request_id,
        ));
    }
    let connection = connection_by_id(state, &organization_id, &connection_id).await?;
    let Some(connection) = connection.filter(|connection| connection.config.api_enabled) else {
        return Ok(fail(
            "API_DISABLED",
            "The Lead API is disabled for this key.",
            StatusCode::FORBIDDEN,
            request_id,
        ));
    };

    let body = match parse_text_body(&request.body, LEAD_API_MAX_BODY) {
        Ok(body) => body,
        Err(true) => return Ok(too_large("The request body is too large.", request_id)),
        Err(false) => {
            return Ok(fail(
                "INVALID_JSON",
                "Malformed JSON payload.",
                StatusCode::BAD_REQUEST,
                request_id,
            ));
        }
    };
    let lead = match website::parse_lead_api_payload(&body) {
        Ok(lead) => lead,
        Err(error) => return Ok(fail("INVALID_PAYLOAD", &error, UNPROCESSABLE, request_id)),
    };

    let branches = connection_branches(state, &connection).await?;
    let branch = match &lead.branch_code {
        Some(code) => {
            let code = code.to_lowercase();
            branches
                .iter()
                .find(|branch| branch.code.to_lowercase() == code)
        }
        None => branches.first(),
    };
    let Some(branch) = branch else {
        return Ok(if lead.branch_code.is_some() {
            fail(
                "BRANCH_NOT_ALLOWED",
                "branch_code is not a showroom this key can send leads to.",
                UNPROCESSABLE,
                request_id,
            )
        } else {
            fail(
                "NO_BRANCH_AVAILABLE",
                "This lead source has no active showroom.",
                StatusCode::CONFLICT,
                request_id,
            )
        });
    };

    // A blank Idempotency-Key header is no key: it used to collapse every such lead onto
    // the external id `api:` and report each one after the first as a duplicate.
    let idempotency_key = request
        .headers
        .get("idempotency-key")
        .and_then(|value| value.to_str().ok())
        .map(|value| website::js_slice(js_trim(value), 200))
        .filter(|value| !value.is_empty());
    let external_id = lead
        .external_lead_id
        .clone()
        .or(idempotency_key)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let source_detail = lead
        .source_detail
        .clone()
        .unwrap_or_else(|| format!("Lead API: {key_name}"));
    let mut answers = Vec::new();
    if let Some(city) = &lead.city {
        answers.push(json!({ "id": "city", "question": "City", "answer": city }));
    }
    if let Some(message) = &lead.message {
        answers.push(json!({ "id": "message", "question": "Message", "answer": message }));
    }
    let ingested = kit::service_rpc(
        state,
        "ingest_website_lead",
        json!({
            "target_organization_id": connection.organization_id,
            "target_connection_id": connection.id,
            "target_branch_id": branch.id,
            "target_external_lead_id": format!("api:{external_id}"),
            "target_source_detail": website::js_slice(&source_detail, 255),
            "target_campaign": lead.campaign,
            "target_customer_name": lead.customer_name,
            "target_phone": lead.phone,
            "target_normalized_phone": lead.phone,
            "target_email": lead.email,
            "target_interested_model": lead.interested_model,
            "target_requirements": Value::Object(lead.requirements.clone()),
            "target_raw_payload": { "channel": "API", "api_key_id": key_id, "answers": answers },
            "target_request_id": request_id.0,
        }),
    )
    .await;
    let data = match ingested {
        Ok(data) => data,
        Err(error) => {
            return match ingest_failure(&error.message) {
                Some((code, message, status)) => Ok(fail(code, message, status, request_id)),
                None => Err(Broken),
            };
        }
    };
    // `last_used_at` is a convenience; the TS ignored a failed update.
    if let Ok(mut tx) = service_tx(state).await {
        let updated =
            sqlx::query("update public.lead_api_keys set last_used_at = now() where id = $1::uuid")
                .bind(&key_id)
                .execute(&mut *tx)
                .await;
        if updated.is_ok() {
            let _ = tx.commit().await;
        }
    }
    let duplicate = data.get("duplicate") == Some(&Value::Bool(true));
    let lead_id = data.get("lead_id").cloned().unwrap_or(Value::Null);
    Ok(ok(
        json!({ "lead_id": lead_id, "duplicate": duplicate }),
        if duplicate {
            StatusCode::OK
        } else {
            StatusCode::CREATED
        },
        request_id,
    ))
}

// ------------------------------------------------------------------ website-widget-config

fn widget_not_found(request_id: &RequestId) -> Response {
    fail(
        "WIDGET_NOT_FOUND",
        "This chat widget is not available.",
        StatusCode::NOT_FOUND,
        request_id,
    )
}

/// Public, read-only presentation data for the chat iframe. `allowed_origins` goes out
/// because the embed page builds its CSP frame-ancestors and postMessage targets from it;
/// those are the dealer's own public websites. Routing, lead data and credentials never
/// leave the server.
async fn website_widget_config(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if request.method != Method::GET {
        return fail(
            "METHOD_NOT_ALLOWED",
            "Only GET is supported.",
            StatusCode::METHOD_NOT_ALLOWED,
            &request_id,
        );
    }
    let key = query_param(request.query.as_deref(), "key").unwrap_or_default();
    if !website::is_public_key(&key) {
        return widget_not_found(&request_id);
    }
    match widget_config_run(&state, &key, &request_id).await {
        Ok(response) => response,
        Err(Broken) => fail(
            "WIDGET_CONFIG_FAILED",
            "The chat widget could not be loaded.",
            SERVER,
            &request_id,
        ),
    }
}

async fn widget_config_run(state: &FnState, key: &str, request_id: &RequestId) -> Outcome500 {
    let connection = connection_by_public_key(state, key).await?;
    let Some(connection) = connection.filter(|connection| connection.config.widget_enabled) else {
        return Ok(widget_not_found(request_id));
    };
    let config = &connection.config;
    let needs_branches = config
        .questions
        .iter()
        .any(website::Question::is_branch_picker);
    let needs_models = config
        .questions
        .iter()
        .any(website::Question::is_model_picker);
    let branches = if needs_branches {
        connection_branches(state, &connection).await?
    } else {
        Vec::new()
    };
    let models = if needs_models {
        model_names(state, &connection.organization_id).await?
    } else {
        Vec::new()
    };
    let keys = TurnstileKeys::from_env();
    let data = json!({
        "title": config.title,
        "greeting": config.greeting,
        "success_message": config.success_message,
        "accent_color": config.accent_color,
        "allowed_origins": config.allowed_origins,
        "questions": config.questions_json(),
        "models": models,
        "branches": branches
            .iter()
            .map(|branch| json!({ "id": branch.id, "name": branch.name }))
            .collect::<Vec<_>>(),
        "turnstile_site_key": keys.public_site_key(),
    });
    let mut response = ok(data, StatusCode::OK, request_id);
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=300"),
    );
    Ok(response)
}

// ------------------------------------------------------------------ website-chat-lead

struct ChatInput {
    key: String,
    chat_id: String,
    answers: Value,
    turnstile_token: Option<String>,
    website: Option<String>,
    parent_origin: Option<String>,
    page_url: Option<String>,
}

fn chat_input(body: &Value) -> Result<ChatInput, Invalid> {
    let object = check::object(body)?;
    let key = check::string_field(object, "key", false, 0, usize::MAX)?;
    if !website::is_public_key(&key) {
        return Err(Invalid);
    }
    let answers = check::required(object, "answers")?;
    let record = answers.as_object().ok_or(Invalid)?;
    if record.keys().any(|key| js_len(key) > 40) {
        return Err(Invalid);
    }
    Ok(ChatInput {
        key,
        chat_id: check::uuid_field(object, "chat_id")?,
        answers: answers.clone(),
        turnstile_token: check::optional_string(object, "turnstile_token", false, 0, 2048)?,
        website: check::optional_string(object, "website", false, 0, 500)?,
        parent_origin: check::optional_string(object, "parent_origin", false, 0, 300)?,
        page_url: check::optional_string(object, "page_url", false, 0, 1000)?,
    })
}

async fn website_chat_lead(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(refused) = post_only(&request, &request_id) {
        return refused;
    }
    if declared_too_large(&request.headers, website::MAX_SUBMISSION_BYTES) {
        return too_large("The submission is too large.", &request_id);
    }
    match chat_lead_run(&state, &request).await {
        Ok(response) => response,
        Err(Broken) => fail(
            "WEBSITE_CHAT_FAILED",
            "We could not send your details. Please try again.",
            SERVER,
            &request_id,
        ),
    }
}

async fn chat_lead_run(state: &FnState, request: &FnRequest) -> Outcome500 {
    let request_id = &request.request_id;
    let body = match parse_text_body(&request.body, website::MAX_SUBMISSION_BYTES) {
        Ok(body) => body,
        Err(true) => return Ok(too_large("The submission is too large.", request_id)),
        Err(false) => {
            return Ok(fail(
                "INVALID_JSON",
                "Malformed JSON payload.",
                StatusCode::BAD_REQUEST,
                request_id,
            ));
        }
    };
    let Ok(input) = chat_input(&body) else {
        return Ok(fail(
            "INVALID_PAYLOAD",
            "The chat submission is invalid.",
            UNPROCESSABLE,
            request_id,
        ));
    };
    // Honeypot: a field no human sees. Bots get a normal-looking success, nothing stored.
    if input
        .website
        .as_deref()
        .is_some_and(|value| !value.is_empty())
    {
        return Ok(ok(
            json!({ "accepted": true, "duplicate": false }),
            StatusCode::CREATED,
            request_id,
        ));
    }
    let origin_refused = || {
        fail(
            "ORIGIN_NOT_ALLOWED",
            "This website cannot submit leads.",
            StatusCode::FORBIDDEN,
            request_id,
        )
    };
    let origin = request
        .headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok());
    if !is_crm_origin(origin) {
        return Ok(origin_refused());
    }

    let connection = connection_by_public_key(state, &input.key).await?;
    let Some(connection) = connection.filter(|connection| connection.config.widget_enabled) else {
        return Ok(widget_not_found(request_id));
    };
    let allowed_origins = &connection.config.allowed_origins;
    let parent_origin = input
        .parent_origin
        .as_deref()
        .filter(|value| !value.is_empty())
        .and_then(website::normalize_origin);
    if !allowed_origins.is_empty()
        && !parent_origin
            .as_ref()
            .is_some_and(|origin| allowed_origins.contains(origin))
    {
        return Ok(origin_refused());
    }

    let ip = client_ip(&request.headers).unwrap_or_else(|| "unknown".into());
    let limited = consume_rate_limits(
        state,
        &[
            (format!("chat:ip:{}:{ip}", connection.id), 5, 600),
            (format!("chat:ip:{ip}"), 20, 3600),
            (format!("chat:connection:{}", connection.id), 300, 3600),
        ],
    )
    .await?;
    if !limited.allowed {
        return Ok(rate_limited(
            "Too many submissions. Please try again later.",
            &limited,
            request_id,
        ));
    }

    let keys = TurnstileKeys::from_env();
    let base = crm_base_url_for_captcha();
    let endpoint = std::env::var("TURNSTILE_SITEVERIFY_URL")
        .unwrap_or_else(|_| turnstile::SITEVERIFY_URL.to_owned());
    let idempotency_key = Uuid::new_v4().to_string();
    let captcha = turnstile::verify(
        &state.http,
        turnstile::Verify {
            keys: &keys,
            token: input.turnstile_token.as_deref(),
            remote_ip: (ip != "unknown").then_some(ip.as_str()),
            expected_action: turnstile::WEBSITE_CHAT_ACTION,
            crm_base_url: base.as_deref(),
            idempotency_key: &idempotency_key,
            endpoint: &endpoint,
        },
    )
    .await;
    let captcha_enforced = match captcha {
        Outcome::Passed { enforced } => enforced,
        Outcome::Refused { code } => {
            return Ok(fail(
                code,
                "Please complete the verification and try again.",
                StatusCode::FORBIDDEN,
                request_id,
            ));
        }
    };

    let needs_models = connection
        .config
        .questions
        .iter()
        .any(website::Question::is_model_picker);
    let branches = connection_branches(state, &connection).await?;
    let models = if needs_models {
        model_names(state, &connection.organization_id).await?
    } else {
        Vec::new()
    };
    let Some(first_branch) = branches.first() else {
        return Ok(fail(
            "NO_BRANCH_AVAILABLE",
            "This lead source has no active showroom.",
            StatusCode::CONFLICT,
            request_id,
        ));
    };
    let context = AnswerContext {
        models: &models,
        branches: &branches,
    };
    let lead = match website::map_chat_answers(&connection.config, &input.answers, &context) {
        Ok(lead) => lead,
        Err((error, question_id)) => {
            return Ok(fail_with(
                "INVALID_ANSWER",
                &error,
                UNPROCESSABLE,
                request_id,
                Some(json!({ "question_id": question_id })),
            ));
        }
    };

    let ingested = kit::service_rpc(
        state,
        "ingest_website_lead",
        json!({
            "target_organization_id": connection.organization_id,
            "target_connection_id": connection.id,
            "target_branch_id": lead.branch_id.clone().unwrap_or_else(|| first_branch.id.clone()),
            "target_external_lead_id": format!("chat:{}", input.chat_id),
            "target_source_detail": website::js_slice(
                &format!("Website chat: {}", connection.display_name),
                255,
            ),
            "target_campaign": null,
            "target_customer_name": lead.customer_name,
            "target_phone": lead.phone,
            "target_normalized_phone": lead.phone,
            "target_email": lead.email,
            "target_interested_model": lead.interested_model,
            "target_requirements": Value::Object(lead.requirements),
            "target_raw_payload": {
                "channel": "CHAT",
                "answers": lead.transcript,
                "parent_origin": parent_origin,
                "page_url": input.page_url.map(|url| website::js_slice(&url, 1000)),
                "captcha_verified": captcha_enforced,
            },
            "target_request_id": request_id.0,
        }),
    )
    .await;
    match ingested {
        Ok(data) => Ok(ok(
            json!({ "accepted": true, "duplicate": data.get("duplicate") == Some(&Value::Bool(true)) }),
            StatusCode::CREATED,
            request_id,
        )),
        Err(error) => match ingest_failure(&error.message) {
            Some((code, message, status)) => Ok(fail(code, message, status, request_id)),
            None => Err(Broken),
        },
    }
}

/// The base the Turnstile hostname is checked against: `PUBLIC_CRM_BASE_URL ??
/// APP_BASE_URL`, untrimmed, as the TS read it.
fn crm_base_url_for_captcha() -> Option<String> {
    env_first(&["PUBLIC_CRM_BASE_URL", "APP_BASE_URL"])
}

// ------------------------------------------------------------------ integration-website-api-key

struct KeyInput {
    organization_id: String,
    connection_id: String,
    name: String,
}

fn key_input(body: &Value) -> Result<KeyInput, Invalid> {
    let object = check::object(body)?;
    Ok(KeyInput {
        organization_id: check::uuid_field(object, "organization_id")?,
        connection_id: check::uuid_field(object, "connection_id")?,
        name: check::string_field(object, "name", true, 2, 80)?,
    })
}

fn random_prefix(length: usize) -> String {
    random_bytes(length)
        .into_iter()
        .map(|byte| char::from(PREFIX_ALPHABET[usize::from(byte) % PREFIX_ALPHABET.len()]))
        .collect()
}

/// Issues a Lead API key. The plaintext goes out exactly once; only its SHA-256 digest is
/// stored, so a lost key is revoked and replaced, never shown.
async fn integration_website_api_key(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(refused) = post_only(&request, &request_id) {
        return refused;
    }
    match api_key_run(&state, &request).await {
        Ok(response) => response,
        Err(Broken) => fail(
            "API_KEY_CREATE_FAILED",
            "Could not create the API key.",
            SERVER,
            &request_id,
        ),
    }
}

async fn api_key_run(state: &FnState, request: &FnRequest) -> Outcome500 {
    let request_id = &request.request_id;
    let body = json_body(&request.body).ok_or(Broken)?;
    let Ok(input) = key_input(&body) else {
        return Ok(fail(
            "INVALID_PAYLOAD",
            "Give the key a name (2 to 80 characters).",
            UNPROCESSABLE,
            request_id,
        ));
    };
    let Some(user) = auth_user(state, request).await else {
        return Ok(fail(
            "UNAUTHENTICATED",
            "Authentication is required.",
            StatusCode::UNAUTHORIZED,
            request_id,
        ));
    };
    let permitted = kit::rpc(
        state,
        request,
        "authorize_integration_connection_action",
        json!({
            "target_organization_id": input.organization_id,
            "target_connection_id": input.connection_id,
            "target_permission": "integration.manage",
        }),
    )
    .await
    .is_ok_and(|value| truthy(&value));
    if !permitted {
        return Ok(fail(
            "PERMISSION_DENIED",
            "You cannot manage keys for this connection.",
            StatusCode::FORBIDDEN,
            request_id,
        ));
    }

    let mut tx = service_tx(state).await?;
    let exists: Option<String> = sqlx::query_scalar(
        "select id::text from public.connected_accounts \
         where id = $1::uuid and organization_id = $2::uuid and provider_key = $3 \
           and deleted_at is null",
    )
    .bind(&input.connection_id)
    .bind(&input.organization_id)
    .bind(WEBSITE_PROVIDER_KEY)
    .fetch_optional(&mut *tx)
    .await?;
    if exists.is_none() {
        return Ok(fail(
            "CONNECTION_NOT_FOUND",
            "The website connection was not found.",
            StatusCode::NOT_FOUND,
            request_id,
        ));
    }
    let active: i64 = sqlx::query_scalar(
        "select count(*) from public.lead_api_keys \
         where connected_account_id = $1::uuid and revoked_at is null",
    )
    .bind(&input.connection_id)
    .fetch_one(&mut *tx)
    .await?;
    if active >= MAX_ACTIVE_KEYS {
        return Ok(fail(
            "TOO_MANY_KEYS",
            &format!("Revoke an unused key first (limit {MAX_ACTIVE_KEYS} active keys)."),
            StatusCode::CONFLICT,
            request_id,
        ));
    }
    let prefix = random_prefix(10);
    let api_key = format!("gdm_live_{prefix}_{}", random_base64url(32));
    let inserted = sqlx::query(
        "insert into public.lead_api_keys \
           (organization_id, connected_account_id, name, key_prefix, key_hash, created_by) \
         values ($1::uuid, $2::uuid, $3, $4, $5, $6) \
         returning id::text as id, to_jsonb(created_at) as created_at",
    )
    .bind(&input.organization_id)
    .bind(&input.connection_id)
    .bind(&input.name)
    .bind(&prefix)
    .bind(sha256_base64url(&api_key))
    .bind(user.id)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    let key_id: String = inserted.try_get("id")?;
    let created_at: Value = inserted.try_get("created_at")?;

    audit(
        state,
        &input.organization_id,
        user.id,
        "integration.lead_api_key_created",
        ("lead_api_key", &key_id),
        request_id,
        json!({ "connection_id": input.connection_id, "key_prefix": prefix, "name": input.name }),
    )
    .await;

    Ok(ok(
        json!({
            "id": key_id,
            "name": input.name,
            "key_prefix": prefix,
            "created_at": created_at,
            "api_key": api_key,
            "endpoint": format!("{}/lead-api", public_edge_base_url()),
        }),
        StatusCode::CREATED,
        request_id,
    ))
}

// ------------------------------------------------------------------ integration-connect-website

const SCOPE_MODES: [&str; 3] = ["ONE_BRANCH", "SELECTED_BRANCHES", "ALL_BRANCHES"];

struct ConnectInput {
    organization_id: String,
    connection_id: Option<String>,
    display_name: String,
    scope_mode: String,
    branch_ids: Vec<String>,
    default_team_id: Option<String>,
    widget: Option<Value>,
}

fn connect_input(body: &Value) -> Result<ConnectInput, Invalid> {
    let object: &Map<String, Value> = check::object(body)?;
    let display_name = match object.get("display_name") {
        None => "Website chat & Lead API".to_owned(),
        Some(value) => check::string(value, true, 2, 120)?,
    };
    let scope_mode = match object.get("scope_mode") {
        None => "ALL_BRANCHES".to_owned(),
        Some(_) => check::one_of(object, "scope_mode", &SCOPE_MODES)?,
    };
    let branch_ids = check::uuid_list(object, "branch_ids", 100)?;
    let input = ConnectInput {
        organization_id: check::uuid_field(object, "organization_id")?,
        connection_id: object.get("connection_id").map(check::uuid).transpose()?,
        display_name,
        scope_mode,
        branch_ids,
        default_team_id: object.get("default_team_id").map(check::uuid).transpose()?,
        widget: object.get("widget").cloned(),
    };
    let mut unique = input.branch_ids.clone();
    unique.sort();
    unique.dedup();
    let count = input.branch_ids.len();
    let shaped = unique.len() == count
        && match input.scope_mode.as_str() {
            "ONE_BRANCH" => count == 1,
            "SELECTED_BRANCHES" => count >= 1,
            _ => count == 0,
        };
    shaped.then_some(input).ok_or(Invalid)
}

async fn integration_connect_website(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(refused) = post_only(&request, &request_id) {
        return refused;
    }
    match connect_run(&state, &request).await {
        Ok(response) => response,
        Err(Broken) => fail(
            "WEBSITE_CONNECT_FAILED",
            "Could not save the website connection.",
            SERVER,
            &request_id,
        ),
    }
}

async fn connect_run(state: &FnState, request: &FnRequest) -> Outcome500 {
    let request_id = &request.request_id;
    let body = json_body(&request.body).ok_or(Broken)?;
    let Ok(input) = connect_input(&body) else {
        return Ok(fail(
            "INVALID_PAYLOAD",
            "Website connection settings are invalid.",
            UNPROCESSABLE,
            request_id,
        ));
    };
    let widget = match website::parse_widget_config(input.widget.as_ref()) {
        Ok(widget) => widget,
        Err(error) => {
            return Ok(fail(
                "INVALID_WIDGET_CONFIG",
                &error,
                UNPROCESSABLE,
                request_id,
            ));
        }
    };
    let Some(user) = auth_user(state, request).await else {
        return Ok(fail(
            "UNAUTHENTICATED",
            "Authentication is required.",
            StatusCode::UNAUTHORIZED,
            request_id,
        ));
    };
    let scope_permitted = kit::rpc(
        state,
        request,
        "authorize_integration_scope",
        json!({
            "target_organization_id": input.organization_id,
            "target_permission": "integration.manage",
            "target_scope_mode": input.scope_mode,
            "target_branch_ids": input.branch_ids,
        }),
    )
    .await
    .is_ok_and(|value| truthy(&value));
    if !scope_permitted {
        return Ok(fail(
            "BRANCH_SCOPE_DENIED",
            "The connection scope exceeds your authority.",
            StatusCode::FORBIDDEN,
            request_id,
        ));
    }
    if let Some(connection_id) = &input.connection_id {
        let permitted = kit::rpc(
            state,
            request,
            "authorize_integration_connection_action",
            json!({
                "target_organization_id": input.organization_id,
                "target_connection_id": connection_id,
                "target_permission": "integration.manage",
            }),
        )
        .await
        .is_ok_and(|value| truthy(&value));
        if !permitted {
            return Ok(fail(
                "CONNECTION_SCOPE_DENIED",
                "You cannot change this connection.",
                StatusCode::FORBIDDEN,
                request_id,
            ));
        }
    }

    let mut tx = service_tx(state).await?;
    if let Some(team_id) = &input.default_team_id {
        let team_branch: Option<Option<String>> = sqlx::query_scalar(
            "select branch_id::text from public.teams \
             where id = $1::uuid and organization_id = $2::uuid and active = true",
        )
        .bind(team_id)
        .bind(&input.organization_id)
        .fetch_optional(&mut *tx)
        .await?;
        let in_scope = match team_branch {
            None => false,
            Some(branch) => {
                input.scope_mode == "ALL_BRANCHES"
                    || branch.is_some_and(|branch| input.branch_ids.contains(&branch))
            }
        };
        if !in_scope {
            return Ok(fail(
                "TEAM_OUT_OF_SCOPE",
                "The default team must belong to a showroom in this connection.",
                UNPROCESSABLE,
                request_id,
            ));
        }
    }

    let mut existing_config = Value::Object(Map::new());
    if let Some(connection_id) = &input.connection_id {
        let existing: Option<Value> = sqlx::query_scalar(
            "select connection_config from public.connected_accounts \
             where id = $1::uuid and organization_id = $2::uuid and provider_key = $3",
        )
        .bind(connection_id)
        .bind(&input.organization_id)
        .bind(WEBSITE_PROVIDER_KEY)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(existing) = existing else {
            return Ok(fail(
                "CONNECTION_NOT_FOUND",
                "The website connection was not found.",
                StatusCode::NOT_FOUND,
                request_id,
            ));
        };
        existing_config = existing;
    }
    // Reconnecting keeps the key, so the snippet already on the dealer's site keeps working.
    let public_key = existing_config
        .get("public_key")
        .and_then(Value::as_str)
        .filter(|key| website::is_public_key(key))
        .map_or_else(|| format!("wpk_{}", random_base64url(24)), str::to_owned);
    let connection_config = json!({
        "public_key": public_key,
        "lead_source": "Website",
        "default_team_id": input.default_team_id,
        "widget": widget.to_json(),
    });

    let connection_id = if let Some(connection_id) = &input.connection_id {
        sqlx::query(
            "update public.connected_accounts set display_name = $2, \
               scope_mode = $3::public.branch_scope_mode, status = 'CONNECTED', \
               connection_config = $4, default_team_id = $5::uuid, last_tested_at = now(), \
               last_error_code = null, deleted_at = null \
             where id = $1::uuid",
        )
        .bind(connection_id)
        .bind(&input.display_name)
        .bind(&input.scope_mode)
        .bind(&connection_config)
        .bind(&input.default_team_id)
        .execute(&mut *tx)
        .await?;
        connection_id.clone()
    } else {
        sqlx::query_scalar(
            "insert into public.connected_accounts \
               (organization_id, provider_key, display_name, scope_mode, status, \
                external_account_id, connection_config, default_team_id, created_by, \
                last_tested_at) \
             values ($1::uuid, $2, $3, $4::public.branch_scope_mode, 'CONNECTED', $5, $6, \
                     $7::uuid, $8, now()) \
             returning id::text",
        )
        .bind(&input.organization_id)
        .bind(WEBSITE_PROVIDER_KEY)
        .bind(&input.display_name)
        .bind(&input.scope_mode)
        .bind(&public_key)
        .bind(&connection_config)
        .bind(&input.default_team_id)
        .bind(user.id)
        .fetch_one(&mut *tx)
        .await?
    };

    sqlx::query(
        "update public.integration_branch_mappings set deleted_at = now() \
         where organization_id = $1::uuid and connected_account_id = $2::uuid \
           and external_resource_type = 'CONNECTION_SCOPE' and deleted_at is null",
    )
    .bind(&input.organization_id)
    .bind(&connection_id)
    .execute(&mut *tx)
    .await?;
    if input.scope_mode != "ALL_BRANCHES" {
        sqlx::query(
            "insert into public.integration_branch_mappings \
               (organization_id, connected_account_id, branch_id, external_resource_type, \
                external_resource_id, deleted_at) \
             select $1::uuid, $2::uuid, branch::uuid, 'CONNECTION_SCOPE', branch, null \
             from unnest($3::text[]) as branch \
             on conflict (connected_account_id, branch_id, external_resource_type, \
                          external_resource_id) \
             do update set organization_id = excluded.organization_id, deleted_at = null",
        )
        .bind(&input.organization_id)
        .bind(&connection_id)
        .bind(&input.branch_ids)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;

    audit(
        state,
        &input.organization_id,
        user.id,
        if input.connection_id.is_some() {
            "integration.reconnected"
        } else {
            "integration.connected"
        },
        ("connected_account", &connection_id),
        request_id,
        json!({
            "provider_key": WEBSITE_PROVIDER_KEY,
            "scope_mode": input.scope_mode,
            "widget_enabled": widget.widget_enabled,
            "api_enabled": widget.api_enabled,
            "question_count": widget.questions.len(),
            "allowed_origins": widget.allowed_origins,
        }),
    )
    .await;

    let crm_base = crm_base_url();
    Ok(ok(
        json!({
            "connection_id": connection_id,
            "status": "CONNECTED",
            "public_key": public_key,
            "embed_snippet": (!crm_base.is_empty())
                .then(|| website::embed_snippet(&crm_base, &public_key)),
            "lead_api_url": format!("{}/lead-api", public_edge_base_url()),
        }),
        StatusCode::OK,
        request_id,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bearer_follows_the_regex() {
        let headers = |value: &str| {
            let mut map = HeaderMap::new();
            map.insert(
                header::AUTHORIZATION,
                HeaderValue::from_str(value).unwrap_or(HeaderValue::from_static("")),
            );
            map
        };
        assert_eq!(bearer_token(&headers("bearer   abc")), "abc");
        assert_eq!(bearer_token(&headers("Bearerabc")), "");
        assert_eq!(bearer_token(&headers("Bearer a b")), "");
        assert_eq!(bearer_token(&HeaderMap::new()), "");
    }

    #[test]
    fn connect_input_follows_the_schema() {
        let base = json!({ "organization_id": "7f3c2a10-1111-4222-8333-444455556666" });
        let input = connect_input(&base).map_err(|_| "invalid");
        assert!(
            input
                .as_ref()
                .is_ok_and(|input| input.scope_mode == "ALL_BRANCHES"
                    && input.display_name == "Website chat & Lead API")
        );
        let mut one = base.clone();
        one["scope_mode"] = json!("ONE_BRANCH");
        assert!(
            connect_input(&one).is_err(),
            "one branch needs exactly one id"
        );
        one["branch_ids"] = json!(["7f3c2a10-1111-4222-8333-444455556666"]);
        assert!(connect_input(&one).is_ok());
        let mut null_team = base.clone();
        null_team["default_team_id"] = Value::Null;
        assert!(connect_input(&null_team).is_err(), "null fails .optional()");
    }

    #[test]
    fn chat_input_follows_the_schema() {
        let body = json!({
            "key": "wpk_abcdefghijklmnopqrstuvwxyz",
            "chat_id": "7f3c2a10-1111-4222-8333-444455556666",
            "answers": { "customer_name": "Ravi" },
        });
        assert!(chat_input(&body).is_ok());
        let mut array = body.clone();
        array["answers"] = json!([]);
        assert!(chat_input(&array).is_err());
        let mut long_key = body.clone();
        long_key["answers"] = json!({ "x".repeat(41): 1 });
        assert!(chat_input(&long_key).is_err());
    }
}
