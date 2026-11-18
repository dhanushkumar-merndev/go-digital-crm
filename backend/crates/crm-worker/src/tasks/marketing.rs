//! The marketing step of the per-minute pass. Port of `trigger/marketing-dispatch.ts`
//! and the queues it runs: drip, review requests, bulk campaigns, social posts, drip
//! auto-match, event drip matches and CRM alerts.
//!
//! Every stored error code matches the TypeScript job it replaces, because the UI shows
//! them. A send failure is written back through the queue's own retry RPC, which decides
//! from the attempt count whether to try again; nothing here retries on its own.

use std::sync::Arc;

use chrono::{Timelike, Utc};
use integrations::{brevo, msg91, whatsapp_cloud};
use jobs::JobCtx;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::deps::{Deps, Failure, stored_code, worker_id};
use crate::tasks::{StepResult, settle};

async fn rpc(ctx: &JobCtx, name: &str, args: Value) -> Result<Value, Failure> {
    ctx.rpc(name, args).await.map_err(|error| error.to_string())
}

fn rows<T: serde::de::DeserializeOwned>(value: Value) -> Result<Vec<T>, Failure> {
    match value {
        Value::Null => Ok(Vec::new()),
        other => serde_json::from_value(other).map_err(|error| format!("claim rows: {error}")),
    }
}

fn count(value: Value) -> Value {
    if value.is_null() { json!(0) } else { value }
}

// ---------------------------------------------------------------------------------
// Shared delivery (drip-dispatch.ts `deliver`, also used by review requests)
// ---------------------------------------------------------------------------------

/// One message on its way out, whichever queue it came from.
struct Outgoing {
    organization_id: Uuid,
    channel: String,
    template_provider_id: Option<String>,
    variables: Map<String, Value>,
    recipient: Option<String>,
    connected_account_id: Option<Uuid>,
    /// WhatsApp callback data and Brevo idempotency key.
    reference: String,
    template_language: Option<String>,
    /// Set by review requests; drips build body parameters from the variables.
    template_components: Option<Value>,
}

fn body_parameters(variables: &Map<String, Value>) -> Value {
    let parameters: Vec<Value> = whatsapp_cloud::ordered_variables(variables)
        .into_iter()
        .map(|text| json!({ "type": "text", "text": text }))
        .collect();
    if parameters.is_empty() {
        json!([])
    } else {
        json!([{ "type": "body", "parameters": parameters }])
    }
}

/// Which codes a queue stores for a WhatsApp failure.
#[derive(Clone, Copy)]
enum WhatsAppCodes {
    /// Drip and review: Graph codes 100 and 132xxx are named.
    Detailed,
    /// Bulk: everything except 429 is REJECTED.
    Collapsed,
}

fn whatsapp_failure(
    prefix: &str,
    failure: whatsapp_cloud::SendFailure,
    codes: WhatsAppCodes,
) -> Failure {
    use whatsapp_cloud::SendFailure as F;
    match (failure, codes) {
        // fetch() threw: not a code, so the queue stores its fallback.
        (F::Network, _) => "network error".into(),
        (F::RecipientInvalid, _) => format!("{prefix}_RECIPIENT_INVALID"),
        (F::RateLimited, _) => format!("{prefix}_WHATSAPP_RATE_LIMITED"),
        (F::InvalidParameter, WhatsAppCodes::Detailed) => {
            format!("{prefix}_WHATSAPP_INVALID_PARAMETER")
        }
        (F::TemplateMismatch, WhatsAppCodes::Detailed) => {
            format!("{prefix}_WHATSAPP_TEMPLATE_MISMATCH")
        }
        _ => format!("{prefix}_WHATSAPP_REJECTED"),
    }
}

async fn send_whatsapp(
    ctx: &JobCtx,
    deps: &Deps,
    prefix: &str,
    codes: WhatsAppCodes,
    message: &Outgoing,
) -> Result<String, Failure> {
    let account = message
        .connected_account_id
        .ok_or_else(|| format!("{prefix}_WHATSAPP_NOT_CONNECTED"))?;
    let credential: whatsapp_cloud::WhatsAppCredential = deps
        .credential(
            ctx,
            account,
            message.organization_id,
            &format!("{prefix}_WHATSAPP_CREDENTIAL_NOT_FOUND"),
        )
        .await?;
    let recipient = message.recipient.as_deref().unwrap_or("");
    if !(7..=20).contains(&whatsapp_cloud::digits(recipient).len()) {
        return Err(format!("{prefix}_RECIPIENT_INVALID"));
    }
    let client = whatsapp_cloud::WhatsAppCloud::new(ctx.http.clone(), deps.graph_version()?)
        .with_base_url(deps.graph_base_url.clone());
    let components = message
        .template_components
        .clone()
        .unwrap_or_else(|| body_parameters(&message.variables));
    client
        .send_template(
            &credential,
            &whatsapp_cloud::TemplateMessage {
                recipient,
                template_name: message.template_provider_id.as_deref().unwrap_or(""),
                language: deps.template_language(message.template_language.as_deref()),
                components,
                callback_data: &message.reference,
            },
        )
        .await
        .map_err(|failure| whatsapp_failure(prefix, failure, codes))
}

fn email_failure(prefix: &str, failure: brevo::SendFailure) -> Failure {
    match failure {
        brevo::SendFailure::Network => "network error".into(),
        brevo::SendFailure::RecipientInvalid => format!("{prefix}_RECIPIENT_INVALID"),
        brevo::SendFailure::RateLimited => format!("{prefix}_EMAIL_RATE_LIMITED"),
        brevo::SendFailure::Rejected => format!("{prefix}_EMAIL_REJECTED"),
    }
}

async fn send_brevo(
    ctx: &JobCtx,
    deps: &Deps,
    prefix: &str,
    api_key: &str,
    message: &Outgoing,
    tag: &str,
) -> Result<String, Failure> {
    let recipient = message.recipient.as_deref().unwrap_or("");
    if !brevo::valid_email(recipient) {
        return Err(format!("{prefix}_RECIPIENT_INVALID"));
    }
    // `Number(id)` in the TS: a non-numeric template is refused by Brevo.
    let Ok(template_id) = message
        .template_provider_id
        .as_deref()
        .unwrap_or("")
        .trim()
        .parse::<i64>()
    else {
        return Err(format!("{prefix}_EMAIL_REJECTED"));
    };
    brevo::send_template(
        &ctx.http,
        &deps.brevo_base_url,
        &brevo::TemplateEmail {
            api_key,
            recipient,
            template_id,
            params: &Value::Object(message.variables.clone()),
            tags: &["go-digital-crm", tag],
            idempotency_key: &message.reference,
        },
    )
    .await
    .map_err(|failure| email_failure(prefix, failure))
}

async fn drip_email(ctx: &JobCtx, deps: &Deps, message: &Outgoing) -> Result<String, Failure> {
    let api_key = match message.connected_account_id {
        Some(account) => {
            let mut tx = ctx.service_tx().await.map_err(|error| error.to_string())?;
            let status: Option<String> = sqlx::query_scalar(
                "select status::text from public.connected_accounts \
                 where id = $1 and organization_id = $2 and provider_key = 'brevo' \
                   and deleted_at is null",
            )
            .bind(account)
            .bind(message.organization_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|_| "DRIP_EMAIL_NOT_CONNECTED".to_owned())?;
            tx.commit().await.map_err(|error| error.to_string())?;
            if status.as_deref() != Some("CONNECTED") {
                return Err("DRIP_EMAIL_NOT_CONNECTED".into());
            }
            #[derive(Deserialize)]
            struct BrevoCredential {
                #[serde(default)]
                api_key: String,
            }
            let credential: BrevoCredential = deps
                .credential(
                    ctx,
                    account,
                    message.organization_id,
                    "DRIP_EMAIL_CREDENTIAL_NOT_FOUND",
                )
                .await?;
            if credential.api_key.trim().is_empty() {
                return Err("DRIP_EMAIL_CREDENTIAL_INVALID".into());
            }
            credential.api_key
        }
        None => deps
            .brevo_api_key
            .clone()
            .ok_or_else(|| "BREVO_API_KEY_MISSING".to_owned())?,
    };
    send_brevo(ctx, deps, "DRIP", &api_key, message, "customer-drip").await
}

async fn drip_sms(ctx: &JobCtx, deps: &Deps, message: &Outgoing) -> Result<String, Failure> {
    let account = message
        .connected_account_id
        .ok_or_else(|| "DRIP_SMS_NOT_CONNECTED".to_owned())?;
    let credential: msg91::Msg91Credential = deps
        .credential(
            ctx,
            account,
            message.organization_id,
            "DRIP_SMS_CREDENTIAL_NOT_FOUND",
        )
        .await?;
    msg91::send_template_sms(
        &ctx.http,
        &deps.msg91_flow_url,
        &credential,
        message.template_provider_id.as_deref().unwrap_or(""),
        message.recipient.as_deref().unwrap_or(""),
        &message.variables,
    )
    .await
    .map_err(|error| error.code)
}

/// `deliver` in drip-dispatch.ts.
async fn deliver(ctx: &JobCtx, deps: &Deps, message: &Outgoing) -> Result<String, Failure> {
    if message
        .template_provider_id
        .as_deref()
        .is_none_or(str::is_empty)
    {
        return Err("DRIP_TEMPLATE_NOT_APPROVED".into());
    }
    if message.recipient.as_deref().is_none_or(str::is_empty) {
        return Err("DRIP_RECIPIENT_MISSING".into());
    }
    match message.channel.as_str() {
        "WHATSAPP" => send_whatsapp(ctx, deps, "DRIP", WhatsAppCodes::Detailed, message).await,
        "EMAIL" => drip_email(ctx, deps, message).await,
        "SMS" => drip_sms(ctx, deps, message).await,
        _ => Err("DRIP_CHANNEL_UNSUPPORTED".into()),
    }
}

// ---------------------------------------------------------------------------------
// Drip
// ---------------------------------------------------------------------------------

#[derive(Deserialize)]
struct DripRow {
    id: Uuid,
    organization_id: Uuid,
    channel: String,
    template_provider_id: Option<String>,
    #[serde(default)]
    template_variables: Option<Map<String, Value>>,
    recipient: Option<String>,
    connected_account_id: Option<Uuid>,
    application_message_id: Uuid,
    lease_token: String,
}

pub async fn drip(ctx: &JobCtx, deps: &Deps) -> StepResult {
    let released = rpc(
        ctx,
        "release_stalled_drip_messages",
        json!({ "target_stale_minutes": 15 }),
    )
    .await
    .unwrap_or(Value::Null);
    let claimed: Vec<DripRow> = rows(
        rpc(
            ctx,
            "claim_due_drip_messages",
            json!({ "target_worker_id": worker_id("drip-dispatch"), "target_batch_size": 20 }),
        )
        .await?,
    )?;
    let (mut sent, mut retried) = (0, 0);
    for row in &claimed {
        let message = Outgoing {
            organization_id: row.organization_id,
            channel: row.channel.clone(),
            template_provider_id: row.template_provider_id.clone(),
            variables: row.template_variables.clone().unwrap_or_default(),
            recipient: row.recipient.clone(),
            connected_account_id: row.connected_account_id,
            reference: row.application_message_id.to_string(),
            template_language: None,
            template_components: None,
        };
        let outcome = match deliver(ctx, deps, &message).await {
            Ok(provider_id) => rpc(
                ctx,
                "complete_drip_message",
                json!({
                    "target_message_id": row.id,
                    "target_lease_token": row.lease_token,
                    "target_provider_message_id": provider_id,
                }),
            )
            .await
            .map(|_| ()),
            Err(failure) => Err(failure),
        };
        match outcome {
            Ok(()) => sent += 1,
            Err(failure) => {
                rpc(
                    ctx,
                    "retry_drip_message",
                    json!({
                        "target_message_id": row.id,
                        "target_lease_token": row.lease_token,
                        "target_safe_error_code": stored_code(&failure, "DRIP_SEND_RETRY"),
                    }),
                )
                .await?;
                retried += 1;
            }
        }
    }
    Ok(
        json!({ "released": count(released), "claimed": claimed.len(), "sent": sent, "retried": retried }),
    )
}

// ---------------------------------------------------------------------------------
// Review requests
// ---------------------------------------------------------------------------------

/// A retry cannot fix these until a person changes the template, connection,
/// credential or recipient (review-request-dispatch.ts `permanentFailures`).
const REVIEW_PERMANENT: &[&str] = &[
    "REVIEW_TEMPLATE_NOT_APPROVED",
    "REVIEW_RECIPIENT_MISSING",
    "REVIEW_RECIPIENT_INVALID",
    "REVIEW_WHATSAPP_NOT_CONNECTED",
    "REVIEW_WHATSAPP_CREDENTIAL_NOT_FOUND",
    "REVIEW_WHATSAPP_REJECTED",
    "REVIEW_WHATSAPP_INVALID_PARAMETER",
    "REVIEW_WHATSAPP_TEMPLATE_MISMATCH",
    "REVIEW_SMS_NOT_CONNECTED",
    "REVIEW_SMS_CREDENTIAL_NOT_FOUND",
    "REVIEW_SMS_RECIPIENT_INVALID",
    "REVIEW_SMS_TEMPLATE_INVALID",
    "REVIEW_SMS_AUTH_FAILED",
    "REVIEW_SMS_IP_NOT_ALLOWED",
    "REVIEW_SMS_REJECTED",
    "REVIEW_EMAIL_NOT_CONNECTED",
    "REVIEW_EMAIL_CREDENTIAL_NOT_FOUND",
    "REVIEW_EMAIL_CREDENTIAL_INVALID",
    "REVIEW_EMAIL_REJECTED",
    "INTEGRATION_CREDENTIAL_INVALID",
    "INTEGRATION_CREDENTIAL_VERSION_UNSUPPORTED",
];

#[derive(Deserialize)]
struct ReviewRow {
    id: Uuid,
    organization_id: Uuid,
    channel: String,
    template_provider_id: Option<String>,
    template_language: Option<String>,
    #[serde(default)]
    template_fields: Option<Vec<String>>,
    template_parameter_format: Option<String>,
    #[serde(default)]
    template_variables: Option<Map<String, Value>>,
    recipient: Option<String>,
    connected_account_id: Option<Uuid>,
    application_message_id: Uuid,
    lease_token: String,
}

/// Fields are stored as `header:1` / `body:name`, already in Meta's order; same
/// construction as send-message.
fn review_components(row: &ReviewRow) -> Value {
    let named = row.template_parameter_format.as_deref() == Some("NAMED");
    let fields = row.template_fields.as_deref().unwrap_or_default();
    let variables = row.template_variables.clone().unwrap_or_default();
    let parameters_for = |prefix: &str| -> Vec<Value> {
        fields
            .iter()
            .filter_map(|key| key.strip_prefix(prefix).map(|name| (key, name)))
            .map(|(key, name)| {
                let text = match variables.get(key) {
                    Some(Value::String(text)) => text.clone(),
                    None | Some(Value::Null) => String::new(),
                    Some(other) => other.to_string(),
                };
                if named {
                    json!({ "type": "text", "parameter_name": name, "text": text })
                } else {
                    json!({ "type": "text", "text": text })
                }
            })
            .collect()
    };
    let mut components = Vec::new();
    let header = parameters_for("header:");
    if !header.is_empty() {
        components.push(json!({ "type": "header", "parameters": header }));
    }
    let body = parameters_for("body:");
    if !body.is_empty() {
        components.push(json!({ "type": "body", "parameters": body }));
    }
    Value::Array(components)
}

pub async fn reviews(ctx: &JobCtx, deps: &Deps) -> StepResult {
    let claimed: Vec<ReviewRow> = rows(
        rpc(
            ctx,
            "claim_due_review_requests",
            json!({ "target_worker_id": worker_id("review-dispatch"), "target_batch_size": 20 }),
        )
        .await?,
    )?;
    let (mut sent, mut retried, mut failed) = (0, 0, 0);
    for row in &claimed {
        let whatsapp = row.channel == "WHATSAPP";
        let message = Outgoing {
            organization_id: row.organization_id,
            channel: row.channel.clone(),
            template_provider_id: row.template_provider_id.clone(),
            variables: row.template_variables.clone().unwrap_or_default(),
            recipient: row.recipient.clone(),
            connected_account_id: row.connected_account_id,
            reference: row.application_message_id.to_string(),
            template_language: if whatsapp {
                row.template_language.clone()
            } else {
                None
            },
            template_components: whatsapp.then(|| review_components(row)),
        };
        let outcome = match deliver(ctx, deps, &message).await {
            Ok(provider_id) => rpc(
                ctx,
                "complete_review_request",
                json!({
                    "target_request_id": row.id,
                    "target_lease_token": row.lease_token,
                    "target_provider_message_id": provider_id,
                }),
            )
            .await
            .map(|_| ()),
            Err(failure) => Err(failure),
        };
        match outcome {
            Ok(()) => sent += 1,
            Err(failure) => {
                let raw = stored_code(&failure, "REVIEW_SEND_RETRY");
                let code = match raw.strip_prefix("DRIP_") {
                    Some(rest) => format!("REVIEW_{rest}"),
                    None => raw,
                };
                let status = rpc(
                    ctx,
                    "fail_review_request",
                    json!({
                        "target_request_id": row.id,
                        "target_lease_token": row.lease_token,
                        "target_safe_error_code": code,
                        "target_permanent": REVIEW_PERMANENT.contains(&code.as_str()),
                    }),
                )
                .await?;
                if status.as_str() == Some("FAILED") {
                    failed += 1;
                } else {
                    retried += 1;
                }
            }
        }
    }
    Ok(json!({ "claimed": claimed.len(), "sent": sent, "retried": retried, "failed": failed }))
}

// ---------------------------------------------------------------------------------
// Bulk campaigns
// ---------------------------------------------------------------------------------

#[derive(Deserialize)]
struct BulkRow {
    id: Uuid,
    organization_id: Uuid,
    channel: String,
    template_provider_id: Option<String>,
    #[serde(default)]
    template_variables: Option<Map<String, Value>>,
    recipient: Option<String>,
    connected_account_id: Option<Uuid>,
    lease_token: String,
}

async fn bulk_deliver(ctx: &JobCtx, deps: &Deps, message: &Outgoing) -> Result<String, Failure> {
    if message
        .template_provider_id
        .as_deref()
        .is_none_or(str::is_empty)
    {
        return Err("BULK_TEMPLATE_NOT_APPROVED".into());
    }
    if message.recipient.as_deref().is_none_or(str::is_empty) {
        return Err("BULK_RECIPIENT_MISSING".into());
    }
    match message.channel.as_str() {
        "WHATSAPP" => send_whatsapp(ctx, deps, "BULK", WhatsAppCodes::Collapsed, message).await,
        "EMAIL" => {
            // Bulk email always goes out on the platform Brevo account.
            let api_key = deps
                .brevo_api_key
                .clone()
                .ok_or_else(|| "BREVO_API_KEY_MISSING".to_owned())?;
            send_brevo(ctx, deps, "BULK", &api_key, message, "bulk-campaign").await
        }
        _ => Err("BULK_SMS_PROVIDER_NOT_CONFIGURED".into()),
    }
}

pub async fn bulk(ctx: &JobCtx, deps: &Deps) -> StepResult {
    let released = rpc(
        ctx,
        "release_stalled_bulk_messages",
        json!({ "target_stale_minutes": 15 }),
    )
    .await
    .unwrap_or(Value::Null);
    let claimed: Vec<BulkRow> = rows(
        rpc(
            ctx,
            "claim_due_bulk_messages",
            json!({ "target_worker_id": worker_id("bulk-campaign-dispatch"), "target_batch_size": 50 }),
        )
        .await?,
    )?;
    let (mut sent, mut retried) = (0, 0);
    for row in &claimed {
        let message = Outgoing {
            organization_id: row.organization_id,
            channel: row.channel.clone(),
            template_provider_id: row.template_provider_id.clone(),
            variables: row.template_variables.clone().unwrap_or_default(),
            recipient: row.recipient.clone(),
            connected_account_id: row.connected_account_id,
            reference: row.id.to_string(),
            template_language: None,
            template_components: None,
        };
        let outcome = match bulk_deliver(ctx, deps, &message).await {
            Ok(provider_id) => rpc(
                ctx,
                "complete_bulk_message",
                json!({
                    "target_recipient_id": row.id,
                    "target_lease_token": row.lease_token,
                    "target_provider_message_id": provider_id,
                }),
            )
            .await
            .map(|_| ()),
            Err(failure) => Err(failure),
        };
        match outcome {
            Ok(()) => sent += 1,
            Err(failure) => {
                rpc(
                    ctx,
                    "retry_bulk_message",
                    json!({
                        "target_recipient_id": row.id,
                        "target_lease_token": row.lease_token,
                        "target_safe_error_code": stored_code(&failure, "BULK_SEND_RETRY"),
                    }),
                )
                .await?;
                retried += 1;
            }
        }
    }
    Ok(
        json!({ "released": count(released), "claimed": claimed.len(), "sent": sent, "retried": retried }),
    )
}

// ---------------------------------------------------------------------------------
// Social posts
// ---------------------------------------------------------------------------------

#[derive(Deserialize)]
struct SocialRow {
    id: Uuid,
    organization_id: Uuid,
    platform: String,
    content: String,
    connected_account_id: Option<Uuid>,
    #[serde(default)]
    media_object_file_ids: Option<Vec<Uuid>>,
    lease_token: String,
}

#[derive(Deserialize)]
struct MetaCredential {
    access_token: String,
    #[serde(default)]
    page_id: Option<String>,
    #[serde(default)]
    instagram_account_id: Option<String>,
}

/// Meta fetches the image itself, so a private object gets a 15-minute signed URL,
/// minted per publish and never stored.
async fn signed_media_url(
    ctx: &JobCtx,
    deps: &Deps,
    organization_id: Uuid,
    object_file_id: Uuid,
) -> Result<String, Failure> {
    let mut tx = ctx.service_tx().await.map_err(|error| error.to_string())?;
    let file: Option<(String, String)> = sqlx::query_as(
        "select bucket, object_key from public.object_files where id = $1 and organization_id = $2",
    )
    .bind(object_file_id)
    .bind(organization_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|error| error.to_string())?;
    tx.commit().await.map_err(|error| error.to_string())?;
    let (bucket, key) = file.ok_or_else(|| "SOCIAL_MEDIA_NOT_FOUND".to_owned())?;
    Ok(deps
        .storage()?
        .presign(platform::s3::Method::Get, Some(&bucket), &key, 900, &[]))
}

async fn graph_post(ctx: &JobCtx, url: String, body: Value) -> Result<(u16, Value), Failure> {
    let response = ctx
        .http
        .post(url)
        .json(&body)
        .timeout(std::time::Duration::from_secs(60))
        .send()
        .await
        .map_err(|_| "network error".to_owned())?;
    let status = response.status().as_u16();
    Ok((status, response.json().await.unwrap_or(Value::Null)))
}

fn rate_limited_or_rejected(status: u16) -> Failure {
    if status == 429 {
        "SOCIAL_PROVIDER_RATE_LIMITED".into()
    } else {
        "SOCIAL_PROVIDER_REJECTED".into()
    }
}

async fn publish(ctx: &JobCtx, deps: &Deps, post: &SocialRow) -> Result<String, Failure> {
    let account = post
        .connected_account_id
        .ok_or_else(|| "SOCIAL_CONNECTION_NOT_AVAILABLE".to_owned())?;
    let credential: MetaCredential = deps
        .credential(
            ctx,
            account,
            post.organization_id,
            "SOCIAL_CREDENTIAL_NOT_FOUND",
        )
        .await?;
    let media_url = match post
        .media_object_file_ids
        .as_deref()
        .and_then(<[Uuid]>::first)
    {
        Some(id) => Some(signed_media_url(ctx, deps, post.organization_id, *id).await?),
        None => None,
    };
    if post.platform == "INSTAGRAM" {
        let ig = credential
            .instagram_account_id
            .as_deref()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| "SOCIAL_INSTAGRAM_NOT_CONFIGURED".to_owned())?;
        let media_url = media_url.ok_or_else(|| "SOCIAL_IMAGE_REQUIRED".to_owned())?;
        let (status, payload) = graph_post(
            ctx,
            deps.graph_url(&format!("{ig}/media"))?,
            json!({ "image_url": media_url, "caption": post.content, "access_token": credential.access_token }),
        )
        .await?;
        let container = payload
            .get("id")
            .and_then(Value::as_str)
            .filter(|_| (200..300).contains(&status));
        let container = container.ok_or_else(|| "SOCIAL_PROVIDER_REJECTED".to_owned())?;
        let (status, payload) = graph_post(
            ctx,
            deps.graph_url(&format!("{ig}/media_publish"))?,
            json!({ "creation_id": container, "access_token": credential.access_token }),
        )
        .await?;
        return match payload.get("id").and_then(Value::as_str) {
            Some(id) if (200..300).contains(&status) => Ok(id.to_owned()),
            _ => Err(rate_limited_or_rejected(status)),
        };
    }
    let page = credential
        .page_id
        .as_deref()
        .filter(|id| !id.is_empty())
        .ok_or_else(|| "SOCIAL_PAGE_NOT_CONFIGURED".to_owned())?;
    let (endpoint, body) = match &media_url {
        Some(url) => (
            format!("{page}/photos"),
            json!({ "url": url, "caption": post.content, "access_token": credential.access_token }),
        ),
        None => (
            format!("{page}/feed"),
            json!({ "message": post.content, "access_token": credential.access_token }),
        ),
    };
    let (status, payload) = graph_post(ctx, deps.graph_url(&endpoint)?, body).await?;
    let id = payload
        .get("post_id")
        .and_then(Value::as_str)
        .or_else(|| payload.get("id").and_then(Value::as_str));
    match id {
        Some(id) if (200..300).contains(&status) => Ok(id.to_owned()),
        _ => Err(rate_limited_or_rejected(status)),
    }
}

pub async fn social(ctx: &JobCtx, deps: &Deps) -> StepResult {
    let released = rpc(
        ctx,
        "release_stalled_social_posts",
        json!({ "target_stale_minutes": 20 }),
    )
    .await
    .unwrap_or(Value::Null);
    let claimed: Vec<SocialRow> = rows(
        rpc(
            ctx,
            "claim_due_social_posts",
            json!({ "target_worker_id": worker_id("social-post-publish"), "target_batch_size": 5 }),
        )
        .await?,
    )?;
    let (mut published, mut retried) = (0, 0);
    for post in &claimed {
        let outcome = match publish(ctx, deps, post).await {
            Ok(provider_id) => rpc(
                ctx,
                "complete_social_post",
                json!({
                    "target_post_id": post.id,
                    "target_lease_token": post.lease_token,
                    "target_provider_post_id": provider_id,
                }),
            )
            .await
            .map(|_| ()),
            Err(failure) => Err(failure),
        };
        match outcome {
            Ok(()) => published += 1,
            Err(failure) => {
                rpc(
                    ctx,
                    "retry_social_post",
                    json!({
                        "target_post_id": post.id,
                        "target_lease_token": post.lease_token,
                        "target_safe_error_code": stored_code(&failure, "SOCIAL_PUBLISH_RETRY"),
                    }),
                )
                .await?;
                retried += 1;
            }
        }
    }
    Ok(
        json!({ "released": count(released), "claimed": claimed.len(), "published": published, "retried": retried }),
    )
}

// ---------------------------------------------------------------------------------
// Set-based steps
// ---------------------------------------------------------------------------------

pub async fn event_matches(ctx: &JobCtx) -> StepResult {
    let data = rpc(
        ctx,
        "run_event_drip_matches",
        json!({ "target_limit": 500 }),
    )
    .await?;
    Ok(if data.is_null() {
        json!({ "enrolled": 0, "messages": 0, "cancelled": 0 })
    } else {
        data
    })
}

pub async fn auto_match(ctx: &JobCtx) -> StepResult {
    let data = rpc(
        ctx,
        "run_all_drip_auto_matches",
        json!({ "target_limit": 500 }),
    )
    .await?;
    Ok(if data.is_null() {
        json!({ "enrolled": 0, "messages": 0, "skipped": 0 })
    } else {
        data
    })
}

pub async fn crm_alerts(ctx: &JobCtx) -> StepResult {
    rpc(
        ctx,
        "dispatch_crm_alerts",
        json!({ "target_batch_size": 200 }),
    )
    .await
    .map_err(|_| "CRM_ALERT_DISPATCH_FAILED".to_owned())
}

/// `runMarketingDispatch`: event matches first, so a new lead's first message is
/// claimed in the same pass, then every queue at once, each settled on its own.
pub async fn dispatch(ctx: &JobCtx, deps: &Arc<Deps>) -> StepResult {
    let run_auto_match = Utc::now().minute() == 7;
    let event_match = event_matches(ctx).await;
    let (drip, reviews, bulk, social, auto, alerts) = tokio::join!(
        drip(ctx, deps),
        reviews(ctx, deps),
        bulk(ctx, deps),
        social(ctx, deps),
        async {
            if run_auto_match {
                Some(auto_match(ctx).await)
            } else {
                None
            }
        },
        crm_alerts(ctx),
    );
    Ok(json!({
        "event_match": settle(event_match),
        "drip": settle(drip),
        "reviews": settle(reviews),
        "bulk": settle(bulk),
        "social": settle(social),
        "auto_match": auto.map_or(json!("skipped"), settle),
        "alerts": settle(alerts),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whatsapp_codes_per_queue() {
        use whatsapp_cloud::SendFailure as F;
        assert_eq!(
            whatsapp_failure("DRIP", F::InvalidParameter, WhatsAppCodes::Detailed),
            "DRIP_WHATSAPP_INVALID_PARAMETER"
        );
        assert_eq!(
            whatsapp_failure("BULK", F::InvalidParameter, WhatsAppCodes::Collapsed),
            "BULK_WHATSAPP_REJECTED"
        );
        assert_eq!(
            whatsapp_failure("BULK", F::RateLimited, WhatsAppCodes::Collapsed),
            "BULK_WHATSAPP_RATE_LIMITED"
        );
        assert_eq!(
            stored_code(
                &whatsapp_failure("DRIP", F::Network, WhatsAppCodes::Detailed),
                "DRIP_SEND_RETRY"
            ),
            "DRIP_SEND_RETRY"
        );
    }

    #[test]
    fn review_components_follow_meta_order() {
        let row: ReviewRow = serde_json::from_value(json!({
            "id": Uuid::nil(), "organization_id": Uuid::nil(), "channel": "WHATSAPP",
            "template_provider_id": "review_ask", "template_language": "en",
            "template_fields": ["header:1", "body:name", "body:link"],
            "template_parameter_format": "NAMED",
            "template_variables": { "header:1": "Go Honda", "body:name": "Ravi" },
            "recipient": "919845012345", "connected_account_id": null,
            "application_message_id": Uuid::nil(), "lease_token": "t"
        }))
        .expect("row");
        assert_eq!(
            review_components(&row),
            json!([
                { "type": "header", "parameters": [{ "type": "text", "parameter_name": "1", "text": "Go Honda" }] },
                { "type": "body", "parameters": [
                    { "type": "text", "parameter_name": "name", "text": "Ravi" },
                    { "type": "text", "parameter_name": "link", "text": "" }
                ] }
            ])
        );
        assert_eq!(body_parameters(&Map::new()), json!([]));
    }
}
