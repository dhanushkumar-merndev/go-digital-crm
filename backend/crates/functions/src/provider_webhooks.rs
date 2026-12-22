//! `provider-webhook-meta` and `provider-webhook-whatsapp`: Meta's signed callbacks for
//! Lead Ads and the WhatsApp Business Platform. Each verifies the `GET` subscription
//! handshake, checks the `x-hub-signature-256` HMAC of the raw body, routes every event
//! to the tenant connection that owns its Page or phone number, and stores it once in
//! `provider_events`. The worker's provider-event dispatcher does the rest.
//!
//! Two webhook routes beside the platform app:
//! - Meta: a dealership on its own Meta app is addressed by `?route_token=`, whose
//!   hash sits in the connection config; its stored app secret and verify token apply.
//! - WhatsApp: a dealership on its own Meta app is addressed by `?connection=<id>`.
//!
//! Difference from the TS: the WhatsApp function applied the new receipts itself after
//! answering (`EdgeRuntime.waitUntil`) and only woke the Trigger.dev worker when that
//! failed. Here the receipts go straight to `provider-event-dispatch-now`; the worker
//! wakes on the queue's NOTIFY, claims them with the same lease and runs the same
//! domain calls, so a customer message still lands within about a second and there is
//! one code path instead of two.

use axum::http::{HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use chrono::{DateTime, Utc};
use integrations::js;
use integrations::social_comments::meta_webhook_comments;
use platform::crypto::{constant_time_eq, hmac_sha256_hex, sha256_base64url};
use platform::envelope::RequestId;
use serde_json::{Map, Value, json};
use sqlx::Row;
use std::collections::{HashMap, HashSet};

use crate::common::{Broken, declared_too_large, parse_text_body, query_param};
use crate::core::service_tx;
use crate::kit::{self, fail, ok};
use crate::{FnRequest, FnState, Registry};

const MAX_BODY_BYTES: usize = 1_000_000;
const MAX_EVENTS: usize = 100;

pub fn register(registry: &mut Registry) {
    registry.register("provider-webhook-meta", kit::handler(meta));
    registry.register("provider-webhook-whatsapp", kit::handler(whatsapp));
}

// ------------------------------------------------------------------ shared

fn challenge_response(challenge: &str) -> Response {
    let mut response = (StatusCode::OK, challenge.to_owned()).into_response();
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    response
}

fn param(request: &FnRequest, name: &str) -> Option<String> {
    query_param(request.query.as_deref(), name)
}

/// The two payload-size checks: the declared length, then the decoded text.
fn too_large(request: &FnRequest) -> bool {
    declared_too_large(&request.headers, MAX_BODY_BYTES)
        || String::from_utf8_lossy(&request.body).len() > MAX_BODY_BYTES
}

fn payload_too_large(request_id: &RequestId) -> Response {
    fail(
        "PAYLOAD_TOO_LARGE",
        "The webhook payload is too large.",
        StatusCode::PAYLOAD_TOO_LARGE,
        request_id,
    )
}

fn signature_header(request: &FnRequest) -> String {
    request
        .headers
        .get("x-hub-signature-256")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_owned()
}

fn signature_valid(secret: &str, signature: &str, body: &[u8]) -> bool {
    !secret.is_empty()
        && signature.starts_with("sha256=")
        && constant_time_eq(
            signature.as_bytes(),
            format!("sha256={}", hmac_sha256_hex(secret.as_bytes(), body)).as_bytes(),
        )
}

/// The TS decoded the raw body as text before hashing it, so the HMAC and the payload
/// hash cover that decoded text.
fn body_text(request: &FnRequest) -> String {
    String::from_utf8_lossy(&request.body).into_owned()
}

/// A connection's stored credential, decrypted. `Ok(None)` when it has none.
async fn credential(
    state: &FnState,
    organization_id: &str,
    connection_id: &str,
) -> Result<Option<Map<String, Value>>, Broken> {
    let mut tx = service_tx(state).await?;
    let payload: Option<Option<Vec<u8>>> = sqlx::query_scalar(
        "select encrypted_payload from public.integration_credentials \
         where organization_id = $1::uuid and connected_account_id = $2::uuid limit 1",
    )
    .bind(organization_id)
    .bind(connection_id)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    let Some(Some(payload)) = payload else {
        return Ok(None);
    };
    let cipher = state.cipher.as_ref().ok_or(Broken)?;
    cipher.decrypt_json(&payload).map(Some).map_err(|_| Broken)
}

fn credential_text(credential: &Map<String, Value>, key: &str) -> Option<String> {
    credential
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

#[derive(Clone)]
struct AssetRoute {
    organization_id: String,
    connection_id: String,
}

/// `resolveProviderAssetRoutes`: each Page or phone number to the one active connection
/// that maps it. Two live connections mapping the same asset is an error.
async fn asset_routes(
    state: &FnState,
    provider_key: &str,
    resource_type: &str,
    resource_ids: &[String],
) -> Result<HashMap<String, AssetRoute>, Broken> {
    let mut unique: Vec<String> = Vec::new();
    for id in resource_ids {
        if !unique.contains(id) {
            unique.push(id.clone());
        }
    }
    if unique.is_empty() {
        return Ok(HashMap::new());
    }
    if unique.len() > MAX_EVENTS {
        return Err(Broken);
    }
    let mut tx = service_tx(state).await?;
    let rows = sqlx::query(
        "select m.organization_id::text, m.connected_account_id::text, m.external_resource_id \
         from public.integration_branch_mappings m \
         join public.connected_accounts c \
           on c.id = m.connected_account_id \
          and c.organization_id = m.organization_id \
          and c.provider_key = $1 and c.status = 'CONNECTED' and c.deleted_at is null \
         where m.external_resource_type = $2 and m.deleted_at is null \
           and m.external_resource_id = any($3)",
    )
    .bind(provider_key)
    .bind(resource_type)
    .bind(&unique)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let mut routes = HashMap::new();
    for row in rows {
        let resource: String = row.get(2);
        let route = AssetRoute {
            organization_id: row.get(0),
            connection_id: row.get(1),
        };
        if routes.insert(resource, route).is_some() {
            return Err(Broken);
        }
    }
    Ok(routes)
}

/// `recordUnmappedProviderAssets`: a signed event for an asset no tenant owns. Only a
/// hash of the ids is kept.
async fn record_unmapped(
    state: &FnState,
    service: &str,
    resource_type: &str,
    resource_ids: &[String],
) -> Result<(), Broken> {
    let mut unique: Vec<String> = resource_ids
        .iter()
        .cloned()
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    if unique.is_empty() {
        return Ok(());
    }
    // JS `sort()` compares UTF-16 code units; the ids are ASCII digits.
    unique.sort();
    let mut tx = service_tx(state).await?;
    sqlx::query(
        "insert into public.error_logs (organization_id, service, safe_code, safe_message, sanitized_context) \
         values (null, $1, 'PROVIDER_ASSET_UNMAPPED', \
                 'A signed provider event did not match an active tenant asset route.', $2)",
    )
    .bind(service)
    .bind(json!({
        "resource_type": resource_type,
        "resource_count": unique.len(),
        "resource_set_hash": sha256_base64url(&serde_json::to_string(&unique).map_err(|_| Broken)?),
    }))
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

struct Receipt {
    organization_id: String,
    connection_id: String,
    provider_event_id: String,
    event_type: &'static str,
    payload: Value,
}

/// The upsert with `ignoreDuplicates`: returns the ids of the rows that were new.
async fn store_receipts(
    state: &FnState,
    receipts: &[Receipt],
    payload_hash: &str,
) -> Result<Vec<String>, Broken> {
    let rows: Vec<Value> = receipts
        .iter()
        .map(|receipt| {
            json!({
                "organization_id": receipt.organization_id,
                "connected_account_id": receipt.connection_id,
                "provider_event_id": receipt.provider_event_id,
                "event_type": receipt.event_type,
                "payload": receipt.payload,
            })
        })
        .collect();
    let mut tx = service_tx(state).await?;
    let ids: Vec<String> = sqlx::query_scalar(
        "insert into public.provider_events \
           (organization_id, connected_account_id, provider_event_id, event_type, payload_hash, payload, status) \
         select (e.item->>'organization_id')::uuid, (e.item->>'connected_account_id')::uuid, \
                e.item->>'provider_event_id', e.item->>'event_type', $2, e.item->'payload', 'RECEIVED' \
         from jsonb_array_elements($1) with ordinality as e(item, position) \
         order by e.position \
         on conflict (organization_id, connected_account_id, provider_event_id) do nothing \
         returning id::text",
    )
    .bind(Value::Array(rows))
    .bind(payload_hash)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(ids)
}

fn accepted(data: Value, request_id: &RequestId) -> Response {
    ok(data, StatusCode::OK, request_id)
}

// ------------------------------------------------------------------ provider-webhook-meta

#[derive(Debug, Clone, PartialEq)]
struct MetaLeadEvent {
    event_id: String,
    lead_id: String,
    page_id: String,
    form_id: Option<String>,
    occurred_at: Option<String>,
}

impl MetaLeadEvent {
    fn to_json(&self) -> Value {
        let mut event = Map::new();
        event.insert("eventId".into(), json!(self.event_id));
        event.insert("leadId".into(), json!(self.lead_id));
        event.insert("pageId".into(), json!(self.page_id));
        if let Some(form_id) = &self.form_id {
            event.insert("formId".into(), json!(form_id));
        }
        if let Some(occurred_at) = &self.occurred_at {
            event.insert("occurredAt".into(), json!(occurred_at));
        }
        Value::Object(event)
    }
}

/// `extractMetaLeadEvents`: the `leadgen` changes of a `page` callback.
fn extract_meta_lead_events(payload: &Value) -> Vec<MetaLeadEvent> {
    let mut events = Vec::new();
    let Some(root) = payload.as_object() else {
        return events;
    };
    if root.get("object").and_then(Value::as_str) != Some("page") {
        return events;
    }
    let Some(entries) = root.get("entry").and_then(Value::as_array) else {
        return events;
    };
    for entry in entries {
        let Some(entry) = entry.as_object() else {
            continue;
        };
        let Some(changes) = entry.get("changes").and_then(Value::as_array) else {
            continue;
        };
        for change in changes {
            let change = change.as_object();
            let value = js::record(change.and_then(|change| change.get("value")));
            let field = |key: &str| js::text(value.and_then(|value| value.get(key)));
            let lead_id = field("leadgen_id");
            let page_id = field("page_id").or_else(|| js::text(entry.get("id")));
            let is_leadgen = change
                .and_then(|change| change.get("field"))
                .and_then(Value::as_str)
                == Some("leadgen");
            let (true, Some(lead_id), Some(page_id)) = (is_leadgen, lead_id, page_id) else {
                continue;
            };
            // `typeof created_time === 'number'`, then falsy 0 counts as missing.
            let occurred_at = value
                .and_then(|value| value.get("created_time"))
                .and_then(Value::as_f64)
                .filter(|seconds| seconds.is_finite() && *seconds != 0.0)
                .and_then(|seconds| {
                    DateTime::<Utc>::from_timestamp_millis((seconds * 1000.0) as i64)
                })
                .map(js::iso);
            events.push(MetaLeadEvent {
                event_id: format!("leadgen:{lead_id}"),
                lead_id,
                page_id,
                form_id: field("form_id"),
                occurred_at,
            });
        }
    }
    events
}

/// One Messenger or Instagram Direct message from a `page` or `instagram` callback.
#[derive(Debug, Clone, PartialEq)]
struct MetaMessageEvent {
    /// `fb-message:<mid>` or `ig-message:<mid>`: the receipt's idempotency key.
    event_id: String,
    channel: &'static str,
    /// The Page ID (Messenger) or the Instagram professional account ID.
    account_id: String,
    provider_payload: Value,
    /// A delivery or read receipt for the Page's own messages, not a customer message.
    status: bool,
}

impl MetaMessageEvent {
    fn resource_type(&self) -> &'static str {
        if self.channel == MESSENGER {
            "META_PAGE"
        } else {
            "INSTAGRAM_ACCOUNT"
        }
    }

    fn event_type(&self) -> &'static str {
        match (self.channel == MESSENGER, self.status) {
            (true, false) => "META_MESSENGER_INBOUND",
            (false, false) => "META_INSTAGRAM_INBOUND",
            (true, true) => "META_MESSENGER_STATUS",
            (false, true) => "META_INSTAGRAM_STATUS",
        }
    }
}

const MESSENGER: &str = "FACEBOOK_MESSENGER";
const INSTAGRAM: &str = "INSTAGRAM_MESSAGING";

/// The customer's messages in `entry[].messaging[]`, plus the delivery and read receipts
/// for the Page's own messages (Messenger `delivery` / `read` with a watermark, Instagram
/// `read` with a message id). Echoes of our own sends, deleted messages and postbacks are
/// skipped: only a message a customer wrote opens or extends the reply window.
fn extract_meta_messages(payload: &Value) -> Vec<MetaMessageEvent> {
    let mut events = Vec::new();
    let Some(root) = payload.as_object() else {
        return events;
    };
    let (channel, prefix) = match root.get("object").and_then(Value::as_str) {
        Some("page") => (MESSENGER, "fb-message"),
        Some("instagram") => (INSTAGRAM, "ig-message"),
        _ => return events,
    };
    let Some(entries) = root.get("entry").and_then(Value::as_array) else {
        return events;
    };
    let numeric = |value: Option<&Value>| {
        js::text(value).filter(|id| id.len() <= 40 && id.bytes().all(|b| b.is_ascii_digit()))
    };
    for entry in entries {
        let Some(entry) = entry.as_object() else {
            continue;
        };
        let Some(items) = entry.get("messaging").and_then(Value::as_array) else {
            continue;
        };
        for item in items {
            let Some(item) = item.as_object() else {
                continue;
            };
            let receipt = item
                .get("delivery")
                .map(|body| ("delivery", body))
                .or_else(|| item.get("read").map(|body| ("read", body)));
            if let Some((kind, body)) = receipt {
                let account = numeric(entry.get("id"))
                    .or_else(|| numeric(item.get("recipient").and_then(|r| r.get("id"))));
                let sender = numeric(item.get("sender").and_then(|s| s.get("id")));
                let mark = body
                    .get("watermark")
                    .and_then(Value::as_i64)
                    .map(|watermark| watermark.to_string())
                    .or_else(|| js::text(body.get("mid")).filter(|mid| mid.len() <= 400));
                if let (Some(account), Some(sender), Some(mark)) = (account, sender, mark)
                    && sender != account
                {
                    let short = if channel == MESSENGER { "fb" } else { "ig" };
                    events.push(MetaMessageEvent {
                        event_id: format!("{short}-{kind}:{sender}:{mark}"),
                        channel,
                        account_id: account,
                        provider_payload: Value::Object(item.clone()),
                        status: true,
                    });
                }
                continue;
            }
            let Some(message) = item.get("message").and_then(Value::as_object) else {
                continue;
            };
            let flag = |key: &str| message.get(key).and_then(Value::as_bool) == Some(true);
            if flag("is_echo") || flag("is_deleted") {
                continue;
            }
            // The entry is the Page or Instagram account; a message it sent (an echo) has
            // it as the sender.
            let account = numeric(entry.get("id"))
                .or_else(|| numeric(item.get("recipient").and_then(|r| r.get("id"))));
            let sender = numeric(item.get("sender").and_then(|s| s.get("id")));
            let mid = js::text(message.get("mid")).filter(|mid| mid.len() <= 400);
            let (Some(account), Some(sender), Some(mid)) = (account, sender, mid) else {
                continue;
            };
            if sender == account {
                continue;
            }
            events.push(MetaMessageEvent {
                event_id: format!("{prefix}:{mid}"),
                channel,
                account_id: account,
                provider_payload: Value::Object(item.clone()),
                status: false,
            });
        }
    }
    events
}

struct MetaDirect {
    connection_id: String,
    organization_id: String,
    app_secret: String,
    page_id: String,
    /// The Page's linked Instagram professional account, when Instagram DMs are on.
    instagram_account_id: Option<String>,
    verify_token: String,
}

/// `directRoute`: the one connected META_DIRECT connection whose route hash matches.
async fn meta_direct_route(
    state: &FnState,
    route_token: &str,
) -> Result<Option<MetaDirect>, Broken> {
    let route_hash = sha256_base64url(route_token);
    let mut tx = service_tx(state).await?;
    let rows = sqlx::query(
        "select id::text, organization_id::text from public.connected_accounts \
         where provider_key = 'meta' and status = 'CONNECTED' and deleted_at is null \
           and connection_config @> $1 \
         limit 2",
    )
    .bind(json!({ "connection_type": "META_DIRECT", "webhook_route_hash": route_hash }))
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let [row] = rows.as_slice() else {
        return Ok(None);
    };
    let (connection_id, organization_id): (String, String) = (row.get(0), row.get(1));
    let Some(stored) = credential(state, &organization_id, &connection_id).await? else {
        return Ok(None);
    };
    if stored.get("connection_type").and_then(Value::as_str) != Some("META_DIRECT") {
        return Ok(None);
    }
    let (Some(app_secret), Some(page_id), Some(verify_token)) = (
        credential_text(&stored, "app_secret"),
        credential_text(&stored, "page_id"),
        credential_text(&stored, "webhook_verify_token"),
    ) else {
        return Ok(None);
    };
    Ok(Some(MetaDirect {
        connection_id,
        organization_id,
        app_secret,
        page_id,
        instagram_account_id: credential_text(&stored, "instagram_account_id"),
        verify_token,
    }))
}

/// `logRejection`: only for a resolved tenant route, because the endpoint is public and
/// must not let anonymous callers write rows. Best effort.
async fn log_meta_rejection(
    state: &FnState,
    route: Option<&MetaDirect>,
    code: &str,
    context: Value,
) {
    let Some(route) = route else {
        return;
    };
    let mut sanitized = Map::new();
    sanitized.insert("connected_account_id".into(), json!(route.connection_id));
    if let Value::Object(context) = context {
        sanitized.extend(context);
    }
    let write = async {
        let mut tx = service_tx(state).await?;
        sqlx::query(
            "insert into public.error_logs (organization_id, service, safe_code, safe_message, sanitized_context) \
             values ($1::uuid, 'provider-webhook-meta', $2, 'Meta webhook request was rejected.', $3)",
        )
        .bind(&route.organization_id)
        .bind(code)
        .bind(Value::Object(sanitized))
        .execute(&mut *tx)
        .await?;
        tx.commit().await
    };
    if let Err(error) = write.await {
        tracing::warn!(%error, code, "meta webhook rejection log failed");
    }
}

fn meta_failed(request_id: &RequestId) -> Response {
    fail(
        "META_WEBHOOK_FAILED",
        "The provider webhook could not be accepted.",
        StatusCode::INTERNAL_SERVER_ERROR,
        request_id,
    )
}

fn route_invalid(status: StatusCode, request_id: &RequestId) -> Response {
    fail(
        "WEBHOOK_ROUTE_INVALID",
        "Webhook route is invalid.",
        status,
        request_id,
    )
}

fn verification_failed(request_id: &RequestId) -> Response {
    fail(
        "WEBHOOK_VERIFICATION_FAILED",
        "Webhook verification failed.",
        StatusCode::FORBIDDEN,
        request_id,
    )
}

fn invalid_signature(request_id: &RequestId) -> Response {
    fail(
        "INVALID_SIGNATURE",
        "Webhook signature is invalid.",
        StatusCode::UNAUTHORIZED,
        request_id,
    )
}

fn method_not_allowed(request_id: &RequestId) -> Response {
    fail(
        "METHOD_NOT_ALLOWED",
        "Only GET and POST are supported.",
        StatusCode::METHOD_NOT_ALLOWED,
        request_id,
    )
}

fn too_many_events(request_id: &RequestId) -> Response {
    fail(
        "TOO_MANY_EVENTS",
        "The webhook event batch is too large.",
        StatusCode::PAYLOAD_TOO_LARGE,
        request_id,
    )
}

async fn meta(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    let route_token = param(&request, "route_token")
        .map(|token| token.trim().to_owned())
        .unwrap_or_default();
    let resolve = || async {
        if route_token.is_empty() {
            Ok(None)
        } else {
            meta_direct_route(&state, &route_token).await
        }
    };

    if request.method == Method::GET {
        let direct = match resolve().await {
            Ok(direct) => direct,
            Err(Broken) => return meta_failed(&request_id),
        };
        if !route_token.is_empty() && direct.is_none() {
            return route_invalid(StatusCode::FORBIDDEN, &request_id);
        }
        let mode = param(&request, "hub.mode");
        let token = param(&request, "hub.verify_token").unwrap_or_default();
        let challenge = param(&request, "hub.challenge").filter(|value| !value.is_empty());
        let expected = direct
            .as_ref()
            .map(|direct| direct.verify_token.clone())
            .or_else(|| std::env::var("META_WEBHOOK_VERIFY_TOKEN").ok())
            .unwrap_or_default();
        return match challenge {
            Some(challenge)
                if mode.as_deref() == Some("subscribe")
                    && !expected.is_empty()
                    && constant_time_eq(token.as_bytes(), expected.as_bytes()) =>
            {
                challenge_response(&challenge)
            }
            _ => {
                log_meta_rejection(
                    &state,
                    direct.as_ref(),
                    "WEBHOOK_VERIFICATION_FAILED",
                    json!({ "mode": mode }),
                )
                .await;
                verification_failed(&request_id)
            }
        };
    }
    if request.method != Method::POST {
        return method_not_allowed(&request_id);
    }
    if too_large(&request) {
        return payload_too_large(&request_id);
    }
    let raw = body_text(&request);
    let signature = signature_header(&request);
    let direct = match resolve().await {
        Ok(direct) => direct,
        Err(Broken) => return meta_failed(&request_id),
    };
    if !route_token.is_empty() && direct.is_none() {
        return route_invalid(StatusCode::FORBIDDEN, &request_id);
    }
    let app_secret = direct
        .as_ref()
        .map(|direct| direct.app_secret.clone())
        .or_else(|| std::env::var("META_APP_SECRET").ok())
        .unwrap_or_default();
    if !signature_valid(&app_secret, &signature, raw.as_bytes()) {
        log_meta_rejection(
            &state,
            direct.as_ref(),
            "INVALID_SIGNATURE",
            json!({ "signature_present": !signature.is_empty() }),
        )
        .await;
        return invalid_signature(&request_id);
    }

    match meta_accept(&state, &raw, direct.as_ref(), &request_id).await {
        Ok(response) => response,
        Err(Broken) => {
            log_meta_rejection(&state, direct.as_ref(), "META_WEBHOOK_FAILED", json!({})).await;
            meta_failed(&request_id)
        }
    }
}

/// Facebook and Instagram comments go straight to the Comments & Reviews list, which keeps a
/// comment delivered twice once. Returns how many were new and how many had no connection.
async fn accept_meta_comments(
    state: &FnState,
    comments: Vec<(String, Value)>,
    direct: Option<&MetaDirect>,
) -> Result<(i64, usize), Broken> {
    let (mut added, mut unmapped) = (0, 0);
    for (platform, resource_type) in [
        ("FACEBOOK", "META_PAGE"),
        ("INSTAGRAM", "INSTAGRAM_ACCOUNT"),
    ] {
        let rows: Vec<&(String, Value)> = comments
            .iter()
            .filter(|(_, row)| row["platform"] == platform)
            .collect();
        let ids: Vec<String> = rows.iter().map(|(account, _)| account.clone()).collect();
        let routes = asset_routes(state, "meta", resource_type, &ids).await?;
        let mut batches: HashMap<(&str, &str), Vec<&Value>> = HashMap::new();
        let mut unknown = Vec::new();
        for (account, row) in rows {
            match routes.get(account) {
                Some(route)
                    if direct.is_none_or(|direct| direct.connection_id == route.connection_id) =>
                {
                    batches
                        .entry((&route.organization_id, &route.connection_id))
                        .or_default()
                        .push(row);
                }
                _ => unknown.push(account.clone()),
            }
        }
        for ((organization_id, connection_id), batch) in batches {
            let result = kit::service_rpc(
                state,
                "ingest_social_comments",
                json!({
                    "target_organization_id": organization_id,
                    "target_connection_id": connection_id,
                    "target_comments": batch,
                }),
            )
            .await
            .map_err(|_| Broken)?;
            added += result["added"].as_i64().unwrap_or(0);
        }
        record_unmapped(state, "provider-webhook-meta", resource_type, &unknown).await?;
        unmapped += unknown.len();
    }
    Ok((added, unmapped))
}

async fn meta_accept(
    state: &FnState,
    raw: &str,
    direct: Option<&MetaDirect>,
    request_id: &RequestId,
) -> Result<Response, Broken> {
    let payload = parse_text_body(raw.as_bytes(), usize::MAX).map_err(|_| Broken)?;
    let events = extract_meta_lead_events(&payload);
    let messages = extract_meta_messages(&payload);
    let comments = meta_webhook_comments(&payload);
    let event_count = events.len() + messages.len() + comments.len();
    if event_count > MAX_EVENTS {
        return Ok(too_many_events(request_id));
    }
    if event_count == 0 {
        return Ok(accepted(
            json!({ "accepted": true, "queued": 0 }),
            request_id,
        ));
    }
    // A dealership callback is signed with that dealership's app secret, so it may only
    // carry its own Page and its own Instagram account.
    if let Some(direct) = direct {
        let foreign_lead = events.iter().any(|event| event.page_id != direct.page_id);
        let foreign_message = messages.iter().any(|message| {
            if message.channel == MESSENGER {
                message.account_id != direct.page_id
            } else {
                direct.instagram_account_id.as_deref() != Some(message.account_id.as_str())
            }
        });
        let foreign_comment = comments.iter().any(|(account, _)| {
            *account != direct.page_id
                && direct.instagram_account_id.as_deref() != Some(account.as_str())
        });
        if foreign_lead || foreign_message || foreign_comment {
            log_meta_rejection(
                state,
                Some(direct),
                "WEBHOOK_ROUTE_MISMATCH",
                json!({ "event_count": event_count }),
            )
            .await;
            return Ok(fail(
                "WEBHOOK_ROUTE_MISMATCH",
                "Webhook route does not match this Page.",
                StatusCode::FORBIDDEN,
                request_id,
            ));
        }
    }
    let (comments_added, comments_unmapped) = accept_meta_comments(state, comments, direct).await?;
    if events.is_empty() && messages.is_empty() {
        return Ok(accepted(
            json!({ "accepted": true, "queued": comments_added, "unmapped": comments_unmapped }),
            request_id,
        ));
    }
    let page_ids: Vec<String> = events
        .iter()
        .map(|event| event.page_id.clone())
        .chain(
            messages
                .iter()
                .filter(|message| message.channel == MESSENGER)
                .map(|message| message.account_id.clone()),
        )
        .collect();
    let instagram_ids: Vec<String> = messages
        .iter()
        .filter(|message| message.channel == INSTAGRAM)
        .map(|message| message.account_id.clone())
        .collect();
    let page_routes = if page_ids.is_empty() {
        HashMap::new()
    } else {
        asset_routes(state, "meta", "META_PAGE", &page_ids).await?
    };
    let instagram_routes = if instagram_ids.is_empty() {
        HashMap::new()
    } else {
        asset_routes(state, "meta", "INSTAGRAM_ACCOUNT", &instagram_ids).await?
    };
    if let Some(direct) = direct
        && page_routes
            .values()
            .chain(instagram_routes.values())
            .any(|route| route.connection_id != direct.connection_id)
    {
        log_meta_rejection(
            state,
            Some(direct),
            "WEBHOOK_CONNECTION_MISMATCH",
            json!({ "event_count": event_count }),
        )
        .await;
        return Ok(fail(
            "WEBHOOK_CONNECTION_MISMATCH",
            "Webhook route does not match this connection.",
            StatusCode::FORBIDDEN,
            request_id,
        ));
    }
    let mut receipts: Vec<Receipt> = events
        .iter()
        .filter_map(|event| {
            page_routes.get(&event.page_id).map(|route| Receipt {
                organization_id: route.organization_id.clone(),
                connection_id: route.connection_id.clone(),
                provider_event_id: event.event_id.clone(),
                event_type: "META_LEADGEN",
                payload: json!({ "event": event.to_json() }),
            })
        })
        .collect();
    let lead_receipts = receipts.len();
    let mut unmapped_pages: Vec<String> = events
        .iter()
        .filter(|event| !page_routes.contains_key(&event.page_id))
        .map(|event| event.page_id.clone())
        .collect();
    let mut unmapped_instagram = Vec::new();
    for message in &messages {
        let routes = if message.channel == MESSENGER {
            &page_routes
        } else {
            &instagram_routes
        };
        match routes.get(&message.account_id) {
            Some(route) => receipts.push(Receipt {
                organization_id: route.organization_id.clone(),
                connection_id: route.connection_id.clone(),
                provider_event_id: message.event_id.clone(),
                event_type: message.event_type(),
                payload: json!({
                    "channel": message.channel,
                    "account_id": message.account_id,
                    "resource_type": message.resource_type(),
                    "provider_payload": message.provider_payload,
                }),
            }),
            None if message.channel == MESSENGER => {
                unmapped_pages.push(message.account_id.clone());
            }
            None => unmapped_instagram.push(message.account_id.clone()),
        }
    }
    record_unmapped(state, "provider-webhook-meta", "META_PAGE", &unmapped_pages).await?;
    record_unmapped(
        state,
        "provider-webhook-meta",
        "INSTAGRAM_ACCOUNT",
        &unmapped_instagram,
    )
    .await?;
    let unmapped = unmapped_pages.len() + unmapped_instagram.len();
    if receipts.is_empty() {
        return Ok(accepted(
            json!({ "accepted": true, "queued": 0, "unmapped": event_count }),
            request_id,
        ));
    }
    let inserted = store_receipts(state, &receipts, &sha256_base64url(raw)).await?;
    // Messages wake the dispatcher at once, as WhatsApp does; leads wait for the pass.
    let message_ids: HashSet<&str> = receipts[lead_receipts..]
        .iter()
        .map(|receipt| receipt.provider_event_id.as_str())
        .collect();
    if !message_ids.is_empty() && !inserted.is_empty() {
        dispatch_now(state, &inserted).await;
    }
    Ok(accepted(
        json!({
            "accepted": true,
            "queued": inserted.len(),
            "duplicates": receipts.len() - inserted.len(),
            "unmapped": unmapped,
        }),
        request_id,
    ))
}

// ------------------------------------------------------------------ provider-webhook-whatsapp

#[derive(Debug, Clone, PartialEq)]
struct WhatsAppMessage {
    event_id: String,
    phone_number_id: String,
    sender_name: Option<String>,
    provider_payload: Value,
}

#[derive(Debug, Clone, PartialEq)]
struct WhatsAppStatus {
    event_id: String,
    phone_number_id: String,
    provider_payload: Value,
}

/// `extractWhatsAppEvents`, keeping only what the receipt stores; the dispatcher reads
/// the rest back out of `provider_payload`.
fn extract_whatsapp_events(payload: &Value) -> (Vec<WhatsAppMessage>, Vec<WhatsAppStatus>) {
    let mut messages = Vec::new();
    let mut statuses = Vec::new();
    let Some(root) = payload.as_object() else {
        return (messages, statuses);
    };
    if root.get("object").and_then(Value::as_str) != Some("whatsapp_business_account") {
        return (messages, statuses);
    }
    let Some(entries) = root.get("entry").and_then(Value::as_array) else {
        return (messages, statuses);
    };
    for entry in entries {
        let Some(changes) = entry
            .as_object()
            .and_then(|entry| entry.get("changes"))
            .and_then(Value::as_array)
        else {
            continue;
        };
        for change in changes {
            let change = change.as_object();
            let value = js::record(change.and_then(|change| change.get("value")));
            let phone_number_id = js::text_or_number(
                js::record(value.and_then(|value| value.get("metadata")))
                    .and_then(|metadata| metadata.get("phone_number_id")),
            );
            let is_messages = change
                .and_then(|change| change.get("field"))
                .and_then(Value::as_str)
                == Some("messages");
            let (true, Some(value), Some(phone_number_id)) = (is_messages, value, phone_number_id)
            else {
                continue;
            };
            let mut names = HashMap::new();
            for contact in value
                .get("contacts")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                let contact = contact.as_object();
                let wa_id = js::text_or_number(contact.and_then(|contact| contact.get("wa_id")));
                let name = js::text_or_number(
                    js::record(contact.and_then(|contact| contact.get("profile")))
                        .and_then(|profile| profile.get("name")),
                );
                if let (Some(wa_id), Some(name)) = (wa_id, name) {
                    names.insert(wa_id, name);
                }
            }
            for message in value
                .get("messages")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                let Some(object) = message.as_object() else {
                    continue;
                };
                let (Some(id), Some(sender)) = (
                    js::text_or_number(object.get("id")),
                    js::text_or_number(object.get("from")),
                ) else {
                    continue;
                };
                messages.push(WhatsAppMessage {
                    event_id: format!("whatsapp-message:{id}"),
                    phone_number_id: phone_number_id.clone(),
                    sender_name: names.get(&sender).cloned(),
                    provider_payload: message.clone(),
                });
            }
            for status in value
                .get("statuses")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                let Some(object) = status.as_object() else {
                    continue;
                };
                let (Some(id), Some(_), Some(state)) = (
                    js::text_or_number(object.get("id")),
                    js::text_or_number(object.get("recipient_id")),
                    js::text_or_number(object.get("status")),
                ) else {
                    continue;
                };
                statuses.push(WhatsAppStatus {
                    event_id: format!("whatsapp-status:{id}:{state}"),
                    phone_number_id: phone_number_id.clone(),
                    provider_payload: status.clone(),
                });
            }
        }
    }
    (messages, statuses)
}

/// The TS `uuidPattern`: hex in the 8-4-4-4-12 shape, any version.
fn loose_uuid(value: &str) -> bool {
    let groups: Vec<&str> = value.split('-').collect();
    groups.len() == 5
        && groups.iter().zip([8, 4, 4, 4, 12]).all(|(group, length)| {
            group.len() == length && group.bytes().all(|b| b.is_ascii_hexdigit())
        })
}

struct DealershipRoute {
    connection_id: String,
    app_secret: String,
    verify_token: String,
}

/// `dealershipRoute`: a connection on its own Meta app (`webhook_mode = DEALERSHIP_APP`).
async fn dealership_route(
    state: &FnState,
    connection_id: &str,
) -> Result<Option<DealershipRoute>, Broken> {
    if !loose_uuid(connection_id) {
        return Ok(None);
    }
    let mut tx = service_tx(state).await?;
    let row = sqlx::query(
        "select id::text, organization_id::text from public.connected_accounts \
         where id = $1::uuid and provider_key = 'whatsapp_cloud' and status = 'CONNECTED' \
           and connection_config @> '{\"webhook_mode\":\"DEALERSHIP_APP\"}' and deleted_at is null",
    )
    .bind(connection_id)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let (id, organization_id): (String, String) = (row.get(0), row.get(1));
    let Some(stored) = credential(state, &organization_id, &id).await? else {
        return Ok(None);
    };
    let (Some(app_secret), Some(verify_token)) = (
        credential_text(&stored, "app_secret"),
        credential_text(&stored, "webhook_verify_token"),
    ) else {
        return Ok(None);
    };
    Ok(Some(DealershipRoute {
        connection_id: id,
        app_secret,
        verify_token,
    }))
}

fn whatsapp_failed(request_id: &RequestId) -> Response {
    fail(
        "WHATSAPP_WEBHOOK_FAILED",
        "The WhatsApp webhook could not be accepted.",
        StatusCode::INTERNAL_SERVER_ERROR,
        request_id,
    )
}

async fn whatsapp(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    let route_connection = param(&request, "connection")
        .map(|id| id.trim().to_owned())
        .unwrap_or_default();
    let load = || async {
        if route_connection.is_empty() {
            Ok(None)
        } else {
            dealership_route(&state, &route_connection).await
        }
    };

    if request.method == Method::GET {
        let route = match load().await {
            Ok(route) => route,
            Err(Broken) => return whatsapp_failed(&request_id),
        };
        if !route_connection.is_empty() && route.is_none() {
            return route_invalid(StatusCode::FORBIDDEN, &request_id);
        }
        let expected = route
            .as_ref()
            .map(|route| route.verify_token.clone())
            .or_else(|| std::env::var("WHATSAPP_WEBHOOK_VERIFY_TOKEN").ok())
            .unwrap_or_default();
        let supplied = param(&request, "hub.verify_token").unwrap_or_default();
        let challenge = param(&request, "hub.challenge").filter(|value| !value.is_empty());
        return match challenge {
            Some(challenge)
                if param(&request, "hub.mode").as_deref() == Some("subscribe")
                    && !expected.is_empty()
                    && constant_time_eq(supplied.as_bytes(), expected.as_bytes()) =>
            {
                challenge_response(&challenge)
            }
            _ => verification_failed(&request_id),
        };
    }
    if request.method != Method::POST {
        return method_not_allowed(&request_id);
    }
    if too_large(&request) {
        return payload_too_large(&request_id);
    }
    let raw = body_text(&request);
    let route = match load().await {
        Ok(route) => route,
        Err(Broken) => return whatsapp_failed(&request_id),
    };
    if !route_connection.is_empty() && route.is_none() {
        return route_invalid(StatusCode::UNAUTHORIZED, &request_id);
    }
    let app_secret = route
        .as_ref()
        .map(|route| route.app_secret.clone())
        .or_else(|| std::env::var("META_APP_SECRET").ok())
        .unwrap_or_default();
    if !signature_valid(&app_secret, &signature_header(&request), raw.as_bytes()) {
        return invalid_signature(&request_id);
    }
    match whatsapp_accept(&state, &raw, route.as_ref(), &request_id).await {
        Ok(response) => response,
        Err(Broken) => whatsapp_failed(&request_id),
    }
}

async fn whatsapp_accept(
    state: &FnState,
    raw: &str,
    dealership: Option<&DealershipRoute>,
    request_id: &RequestId,
) -> Result<Response, Broken> {
    let payload = parse_text_body(raw.as_bytes(), usize::MAX).map_err(|_| Broken)?;
    let (messages, statuses) = extract_whatsapp_events(&payload);
    let event_count = messages.len() + statuses.len();
    if event_count > MAX_EVENTS {
        return Ok(too_many_events(request_id));
    }
    if event_count == 0 {
        return Ok(accepted(
            json!({ "accepted": true, "queued": 0 }),
            request_id,
        ));
    }
    let phone_ids: Vec<String> = messages
        .iter()
        .map(|message| message.phone_number_id.clone())
        .chain(statuses.iter().map(|status| status.phone_number_id.clone()))
        .collect();
    let routes = asset_routes(state, "whatsapp_cloud", "WHATSAPP_PHONE_NUMBER", &phone_ids).await?;
    // A dealership callback is signed with that dealership's app secret, so it may only
    // deliver events for its own connection.
    let route_for = |phone_number_id: &str| {
        routes.get(phone_number_id).filter(|route| {
            dealership.is_none_or(|dealership| route.connection_id == dealership.connection_id)
        })
    };
    let mut receipts = Vec::new();
    for message in &messages {
        if let Some(route) = route_for(&message.phone_number_id) {
            let mut payload = Map::new();
            payload.insert("phone_number_id".into(), json!(message.phone_number_id));
            if let Some(name) = &message.sender_name {
                payload.insert("sender_name".into(), json!(name));
            }
            payload.insert("provider_payload".into(), message.provider_payload.clone());
            receipts.push(Receipt {
                organization_id: route.organization_id.clone(),
                connection_id: route.connection_id.clone(),
                provider_event_id: message.event_id.clone(),
                event_type: "WHATSAPP_INBOUND_MESSAGE",
                payload: Value::Object(payload),
            });
        }
    }
    for status in &statuses {
        if let Some(route) = route_for(&status.phone_number_id) {
            receipts.push(Receipt {
                organization_id: route.organization_id.clone(),
                connection_id: route.connection_id.clone(),
                provider_event_id: status.event_id.clone(),
                event_type: "WHATSAPP_MESSAGE_STATUS",
                payload: json!({
                    "phone_number_id": status.phone_number_id,
                    "provider_payload": status.provider_payload,
                }),
            });
        }
    }
    let unmapped: Vec<String> = phone_ids
        .iter()
        .filter(|id| !routes.contains_key(*id))
        .cloned()
        .collect();
    record_unmapped(
        state,
        "provider-webhook-whatsapp",
        "WHATSAPP_PHONE_NUMBER",
        &unmapped,
    )
    .await?;
    if receipts.is_empty() {
        return Ok(accepted(
            json!({ "accepted": true, "queued": 0, "unmapped": event_count }),
            request_id,
        ));
    }
    let inserted = store_receipts(state, &receipts, &sha256_base64url(raw)).await?;
    if !inserted.is_empty() {
        dispatch_now(state, &inserted).await;
    }
    Ok(accepted(
        json!({
            "accepted": true,
            "queued": inserted.len(),
            "duplicates": receipts.len() - inserted.len(),
            "unmapped": unmapped.len(),
        }),
        request_id,
    ))
}

/// Wakes the dispatcher for the new receipts. A failure only costs latency: the
/// per-minute pass still claims anything left `RECEIVED`.
async fn dispatch_now(state: &FnState, event_ids: &[String]) {
    let Some(task) = jobs::spec::find("provider-event-dispatch-now") else {
        return;
    };
    let mut sorted = event_ids.to_vec();
    sorted.sort();
    let key = match serde_json::to_string(&sorted) {
        Ok(text) => format!("provider-events:{}", sha256_base64url(&text)),
        Err(_) => return,
    };
    if let Err(error) = jobs::Queue::new(state.db.clone())
        .enqueue(task, &json!({ "eventIds": event_ids }), Some(&key), None)
        .await
    {
        tracing::warn!(%error, "WHATSAPP_IMMEDIATE_DISPATCH_NOT_QUEUED");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_messenger_and_instagram_messages() {
        let page = json!({
            "object": "page",
            "entry": [{ "id": "111", "time": 1, "messaging": [
                { "sender": { "id": "900" }, "recipient": { "id": "111" }, "timestamp": 1_765_000_000_000_i64,
                  "message": { "mid": "m1", "text": "Is Elevate available?" } },
                { "sender": { "id": "111" }, "recipient": { "id": "900" }, "timestamp": 1,
                  "message": { "mid": "m2", "text": "echo from page" } },
                { "sender": { "id": "901" }, "recipient": { "id": "111" }, "timestamp": 1,
                  "read": { "watermark": 1 } },
                { "sender": { "id": "902" }, "recipient": { "id": "111" }, "timestamp": 1,
                  "message": { "mid": "m3", "is_deleted": true } }
            ]}]
        });
        let all = extract_meta_messages(&page);
        let events: Vec<_> = all.iter().filter(|event| !event.status).collect();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].event_id, "fb-message:m1");
        assert_eq!(events[0].channel, MESSENGER);
        assert_eq!(events[0].account_id, "111");
        assert_eq!(events[0].event_type(), "META_MESSENGER_INBOUND");
        assert_eq!(events[0].resource_type(), "META_PAGE");

        let instagram = json!({
            "object": "instagram",
            "entry": [{ "id": "1784", "messaging": [
                { "sender": { "id": "555" }, "recipient": { "id": "1784" }, "timestamp": 1,
                  "message": { "mid": "ig1", "attachments": [{ "type": "image" }] } },
                { "sender": { "id": "1784" }, "recipient": { "id": "555" }, "timestamp": 1,
                  "message": { "mid": "ig2", "text": "our reply", "is_echo": true } }
            ]}]
        });
        let events = extract_meta_messages(&instagram);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].event_id, "ig-message:ig1");
        assert_eq!(events[0].resource_type(), "INSTAGRAM_ACCOUNT");
        assert_eq!(events[0].event_type(), "META_INSTAGRAM_INBOUND");

        // The read receipt from 901 is a status for the Page's own messages.
        let receipts: Vec<_> = all.iter().filter(|event| event.status).collect();
        assert_eq!(receipts.len(), 1);
        assert_eq!(receipts[0].event_id, "fb-read:901:1");
        assert_eq!(receipts[0].event_type(), "META_MESSENGER_STATUS");

        // Lead Ads callbacks carry no messages, and other objects are ignored.
        assert!(extract_meta_messages(&json!({ "object": "user", "entry": [] })).is_empty());
        let bad = json!({ "object": "page", "entry": [{ "id": "111", "messaging": [
            { "sender": { "id": "abc" }, "message": { "mid": "x", "text": "t" } }
        ]}]});
        assert!(extract_meta_messages(&bad).is_empty());
    }

    #[test]
    fn reads_messenger_and_instagram_receipts() {
        let page = json!({
            "object": "page",
            "entry": [{ "id": "111", "messaging": [
                { "sender": { "id": "900" }, "recipient": { "id": "111" },
                  "delivery": { "mids": ["m9"], "watermark": 1_765_000_000_500_i64 } },
                { "sender": { "id": "900" }, "recipient": { "id": "111" },
                  "read": { "watermark": 1_765_000_000_900_i64 } },
                // The Page's own receipt (sender is the Page) is ignored.
                { "sender": { "id": "111" }, "recipient": { "id": "900" },
                  "read": { "watermark": 5 } }
            ]}]
        });
        let events = extract_meta_messages(&page);
        let ids: Vec<_> = events.iter().map(|event| event.event_id.as_str()).collect();
        assert_eq!(
            ids,
            ["fb-delivery:900:1765000000500", "fb-read:900:1765000000900"]
        );
        assert!(
            events
                .iter()
                .all(|event| event.status && event.account_id == "111")
        );

        let instagram = json!({
            "object": "instagram",
            "entry": [{ "id": "1784", "messaging": [
                { "sender": { "id": "555" }, "recipient": { "id": "1784" },
                  "read": { "mid": "ig9" } }
            ]}]
        });
        let events = extract_meta_messages(&instagram);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].event_id, "ig-read:555:ig9");
        assert_eq!(events[0].event_type(), "META_INSTAGRAM_STATUS");
    }

    #[test]
    fn meta_events_follow_the_adapter() {
        let payload = json!({
            "object": "page",
            "entry": [
                { "id": "111", "changes": [
                    { "field": "leadgen", "value": { "leadgen_id": " 900 ", "form_id": "f1", "created_time": 1_700_000_000 } },
                    { "field": "leadgen", "value": { "leadgen_id": "901", "page_id": "222", "created_time": 0 } },
                    { "field": "feed", "value": { "leadgen_id": "902" } },
                    { "field": "leadgen", "value": { "leadgen_id": 903 } }
                ]},
                "not-an-object"
            ]
        });
        let events = extract_meta_lead_events(&payload);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].event_id, "leadgen:900");
        assert_eq!(events[0].page_id, "111");
        assert_eq!(
            events[0].occurred_at.as_deref(),
            Some("2023-11-14T22:13:20.000Z")
        );
        assert_eq!(
            events[0].to_json(),
            json!({ "eventId": "leadgen:900", "leadId": "900", "pageId": "111", "formId": "f1", "occurredAt": "2023-11-14T22:13:20.000Z" })
        );
        assert_eq!(events[1].page_id, "222");
        assert_eq!(events[1].occurred_at, None);
        assert!(extract_meta_lead_events(&json!({ "object": "user", "entry": [] })).is_empty());
    }

    #[test]
    fn whatsapp_events_follow_the_adapter() {
        let payload = json!({
            "object": "whatsapp_business_account",
            "entry": [{ "changes": [{ "field": "messages", "value": {
                "metadata": { "phone_number_id": 12345 },
                "contacts": [{ "wa_id": "919800000001", "profile": { "name": "Ravi" } }],
                "messages": [
                    { "id": "wamid.1", "from": "919800000001", "type": "text" },
                    { "id": "wamid.2" }
                ],
                "statuses": [
                    { "id": "wamid.9", "recipient_id": "919800000002", "status": "delivered" },
                    { "id": "wamid.8", "status": "read" }
                ]
            }}]}]
        });
        let (messages, statuses) = extract_whatsapp_events(&payload);
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].event_id, "whatsapp-message:wamid.1");
        assert_eq!(messages[0].phone_number_id, "12345");
        assert_eq!(messages[0].sender_name.as_deref(), Some("Ravi"));
        assert_eq!(statuses.len(), 1);
        assert_eq!(statuses[0].event_id, "whatsapp-status:wamid.9:delivered");
    }

    #[test]
    fn signature_needs_the_prefix_and_a_secret() {
        let body = b"{}";
        let good = format!("sha256={}", hmac_sha256_hex(b"s", body));
        assert!(signature_valid("s", &good, body));
        assert!(!signature_valid("", &good, body));
        assert!(!signature_valid("s", &good[7..], body));
        assert!(!signature_valid("t", &good, body));
    }
}
