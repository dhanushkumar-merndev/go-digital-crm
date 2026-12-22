//! The marketing step of the per-minute pass. Port of `trigger/marketing-dispatch.ts`
//! and the queues it runs: drip, review requests, bulk campaigns, social posts, drip
//! auto-match, event drip matches and CRM alerts.
//!
//! Every stored error code matches the TypeScript job it replaces, because the UI shows
//! them. A send failure is written back through the queue's own retry RPC, which decides
//! from the attempt count whether to try again; nothing here retries on its own.

use platform::outbound::ObservedSend;
use std::sync::Arc;

use chrono::{Timelike, Utc};
use integrations::{brevo, digitaladd, msg91, whatsapp_cloud};
use jobs::JobCtx;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::deps::{Deps, Failure, stored_code, worker_id};
use crate::tasks::{StepResult, email_account, settle};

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

/// Drip email goes only from the dealership's own Brevo (product decision 2026-12-04):
/// with none connected it is refused, never sent on the platform account.
async fn drip_email(ctx: &JobCtx, deps: &Deps, message: &Outgoing) -> Result<String, Failure> {
    let account = message
        .connected_account_id
        .ok_or_else(|| "DRIP_EMAIL_NOT_CONNECTED".to_owned())?;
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
    let api_key =
        email_account::connection_key(ctx, deps, account, message.organization_id, "DRIP").await?;
    send_brevo(ctx, deps, "DRIP", &api_key, message, "customer-drip").await
}

/// The connected SMS provider sends it: MSG91 fills its own template from the template id,
/// DigitalAdd is sent the panel's registered text with the variables filled in.
async fn drip_sms(ctx: &JobCtx, deps: &Deps, message: &Outgoing) -> Result<String, Failure> {
    let account = message
        .connected_account_id
        .ok_or_else(|| "DRIP_SMS_NOT_CONNECTED".to_owned())?;
    let mut tx = ctx.service_tx().await.map_err(|error| error.to_string())?;
    let provider_key: Option<String> = sqlx::query_scalar(
        "select provider_key from public.connected_accounts \
         where id = $1 and organization_id = $2 and status = 'CONNECTED' and deleted_at is null",
    )
    .bind(account)
    .bind(message.organization_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|_| "DRIP_SMS_NOT_CONNECTED".to_owned())?;
    tx.commit().await.map_err(|error| error.to_string())?;
    let template_id = message.template_provider_id.as_deref().unwrap_or("");
    let recipient = message.recipient.as_deref().unwrap_or("");
    match provider_key.as_deref() {
        Some(digitaladd::PROVIDER_KEY) => {
            let credential: digitaladd::DigitalAddCredential = deps
                .credential(
                    ctx,
                    account,
                    message.organization_id,
                    "DRIP_SMS_CREDENTIAL_NOT_FOUND",
                )
                .await?;
            digitaladd::send_template_sms(
                &ctx.http,
                &deps.digitaladd_base_url,
                &credential,
                &account.to_string(),
                template_id,
                recipient,
                &message.variables,
            )
            .await
            .map_err(|error| error.code)
        }
        Some("msg91") => {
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
                template_id,
                recipient,
                &message.variables,
            )
            .await
            .map_err(|error| error.code)
        }
        _ => Err("DRIP_SMS_NOT_CONNECTED".into()),
    }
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
    "REVIEW_SMS_SENDER_INVALID",
    "REVIEW_SMS_ENTITY_INVALID",
    "REVIEW_SMS_ACCOUNT_INACTIVE",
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
    campaign_id: Uuid,
    channel: String,
    template_provider_id: Option<String>,
    #[serde(default)]
    template_variables: Option<Map<String, Value>>,
    recipient: Option<String>,
    connected_account_id: Option<Uuid>,
    lease_token: String,
}

/// Bulk email goes from the dealership's own Brevo when the claim resolved one and the
/// template carries its Brevo id; otherwise from the platform account with the CRM
/// template's own subject and body, checked against and charged from Credits.
async fn bulk_deliver(
    ctx: &JobCtx,
    deps: &Deps,
    message: &Outgoing,
    campaign_id: Uuid,
) -> Result<String, Failure> {
    if message.recipient.as_deref().is_none_or(str::is_empty) {
        return Err("BULK_RECIPIENT_MISSING".into());
    }
    let has_provider_id = message
        .template_provider_id
        .as_deref()
        .is_some_and(|id| !id.trim().is_empty());
    match message.channel.as_str() {
        "WHATSAPP" if has_provider_id => {
            send_whatsapp(ctx, deps, "BULK", WhatsAppCodes::Collapsed, message).await
        }
        "WHATSAPP" => Err("BULK_TEMPLATE_NOT_APPROVED".into()),
        "EMAIL" => {
            if let (Some(account), true) = (message.connected_account_id, has_provider_id) {
                let api_key = email_account::connection_key(
                    ctx,
                    deps,
                    account,
                    message.organization_id,
                    "BULK",
                )
                .await?;
                return send_brevo(ctx, deps, "BULK", &api_key, message, "bulk-campaign").await;
            }
            let template_id = approved_campaign_template(ctx, message.organization_id, campaign_id)
                .await?
                .ok_or_else(|| "BULK_TEMPLATE_NOT_APPROVED".to_owned())?;
            let email = email_account::platform_email(
                ctx,
                deps,
                message.organization_id,
                template_id,
                &message.variables,
                "BULK",
            )
            .await?;
            email_account::check_credits(ctx, message.organization_id, 1, "BULK").await?;
            let recipient = message.recipient.as_deref().unwrap_or("");
            let sent = brevo::send_html(
                &ctx.http,
                &deps.brevo_base_url,
                &email.as_html(
                    recipient,
                    &["go-digital-crm", "bulk-campaign", "platform-email"],
                    &message.reference,
                ),
            )
            .await
            .map_err(|failure| email_failure("BULK", failure))?;
            email_account::charge(ctx, message.organization_id, "BULK", &message.reference).await;
            Ok(sent)
        }
        _ => Err("BULK_SMS_PROVIDER_NOT_CONFIGURED".into()),
    }
}

async fn approved_campaign_template(
    ctx: &JobCtx,
    organization_id: Uuid,
    campaign_id: Uuid,
) -> Result<Option<Uuid>, Failure> {
    let mut tx = ctx.service_tx().await.map_err(|error| error.to_string())?;
    let template: Option<Uuid> = sqlx::query_scalar(
        "select template_row.id from public.bulk_campaigns campaign_row \
         join public.templates template_row on template_row.id = campaign_row.template_id \
         where campaign_row.id = $1 and campaign_row.organization_id = $2 \
           and template_row.deleted_at is null and upper(template_row.status) = 'APPROVED'",
    )
    .bind(campaign_id)
    .bind(organization_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|error| error.to_string())?;
    tx.commit().await.map_err(|error| error.to_string())?;
    Ok(template)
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
        let outcome = match bulk_deliver(ctx, deps, &message, row.campaign_id).await {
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
pub(crate) struct MetaCredential {
    pub access_token: String,
    #[serde(default)]
    pub page_id: Option<String>,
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
        .send_observed("meta-graph")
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

/// The post's first media file as the adapters need it: a 15-minute signed GET plus
/// what `object_files` records about it.
async fn social_media(
    ctx: &JobCtx,
    deps: &Deps,
    post: &SocialRow,
) -> Result<Option<integrations::social::Media>, Failure> {
    let Some(id) = post
        .media_object_file_ids
        .as_deref()
        .and_then(<[Uuid]>::first)
        .copied()
    else {
        return Ok(None);
    };
    let mut tx = ctx.service_tx().await.map_err(|error| error.to_string())?;
    let file: Option<(String, String, String, Option<i64>)> = sqlx::query_as(
        "select bucket, object_key, mime_type, size_bytes from public.object_files \
         where id = $1 and organization_id = $2 and deleted_at is null",
    )
    .bind(id)
    .bind(post.organization_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|error| error.to_string())?;
    tx.commit().await.map_err(|error| error.to_string())?;
    let (bucket, key, mime, size) = file.ok_or_else(|| "SOCIAL_MEDIA_NOT_FOUND".to_owned())?;
    Ok(Some(integrations::social::Media {
        url: deps
            .storage()?
            .presign(platform::s3::Method::Get, Some(&bucket), &key, 900, &[]),
        mime,
        size: size.and_then(|size| u64::try_from(size).ok()),
    }))
}

/// LinkedIn, YouTube and X tokens expire within hours or weeks. The credential is refreshed
/// when close to expiry and the new one stored before the post goes out.
pub(crate) async fn fresh_credential(
    ctx: &JobCtx,
    deps: &Deps,
    provider: integrations::oauth::Provider,
    account: Uuid,
    organization_id: Uuid,
) -> Result<integrations::oauth::Credential, Failure> {
    let current: integrations::oauth::Credential = deps
        .credential(ctx, account, organization_id, "SOCIAL_CREDENTIAL_NOT_FOUND")
        .await?;
    let (credential, refreshed) = integrations::oauth::OAuthClient::new(&ctx.http)
        .refresh_credential(provider, current)
        .await?;
    if refreshed {
        let cipher = deps
            .cipher
            .as_ref()
            .ok_or_else(|| "INTEGRATION_ENCRYPTION_KEY_MISSING".to_owned())?;
        let payload = cipher
            .encrypt_json_bytes(&credential)
            .map_err(|_| "INTEGRATION_CREDENTIAL_ENCRYPT_FAILED".to_owned())?;
        let expires_at = credential
            .get("expires_at")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let mut tx = ctx.service_tx().await.map_err(|error| error.to_string())?;
        sqlx::query(
            "update public.integration_credentials \
             set encrypted_payload = $1, expires_at = $2::timestamptz, updated_at = now() \
             where connected_account_id = $3 and organization_id = $4",
        )
        .bind(payload)
        .bind(expires_at)
        .bind(account)
        .bind(organization_id)
        .execute(&mut *tx)
        .await
        .map_err(|error| error.to_string())?;
        tx.commit().await.map_err(|error| error.to_string())?;
    }
    Ok(credential)
}

/// LinkedIn, YouTube and X, through `integrations::social`.
async fn publish_social(
    ctx: &JobCtx,
    deps: &Deps,
    post: &SocialRow,
    account: Uuid,
) -> Result<String, Failure> {
    use integrations::oauth::Provider;
    use integrations::social;
    let provider = match post.platform.as_str() {
        "LINKEDIN" => Provider::LinkedIn,
        "YOUTUBE" => Provider::YouTube,
        _ => Provider::X,
    };
    let credential = fresh_credential(ctx, deps, provider, account, post.organization_id).await?;
    let token = credential
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|token| !token.is_empty())
        .ok_or_else(|| "SOCIAL_RECONNECT_REQUIRED".to_owned())?;
    let media = social_media(ctx, deps, post).await?;
    let endpoints = &deps.social;
    match provider {
        Provider::LinkedIn => {
            let author = credential
                .get("external_account_id")
                .and_then(Value::as_str)
                .filter(|urn| urn.starts_with("urn:li:organization:"))
                .ok_or_else(|| "LINKEDIN_PAGE_NOT_CONFIGURED".to_owned())?;
            let version = deps
                .linkedin_api_version
                .as_deref()
                .ok_or_else(|| "LINKEDIN_NOT_CONFIGURED".to_owned())?;
            social::linkedin_post(
                &ctx.http,
                endpoints,
                version,
                token,
                author,
                &post.content,
                media.as_ref(),
            )
            .await
        }
        Provider::YouTube => {
            let video = media.ok_or_else(|| "SOCIAL_VIDEO_REQUIRED".to_owned())?;
            social::youtube_upload(&ctx.http, endpoints, token, &post.content, &video).await
        }
        _ => social::x_post(&ctx.http, endpoints, token, &post.content, media.as_ref()).await,
    }
}

/// The Business Profile location a post goes to: the mapping for its branch, else the
/// only mapped location (the publish request already refused anything else).
async fn gbp_location(
    ctx: &JobCtx,
    post_id: Uuid,
    account: Uuid,
) -> Result<(String, String), Failure> {
    let mut tx = ctx.service_tx().await.map_err(|error| error.to_string())?;
    let row: Option<(Option<String>, Option<String>)> = sqlx::query_as(
        "with locations as ( \
           select mapping_row.mapping_metadata ->> 'parent_id' as account_name, \
             mapping_row.external_resource_id as location_name, post_row.branch_id \
           from public.social_posts post_row \
           join public.integration_branch_mappings mapping_row \
             on mapping_row.organization_id = post_row.organization_id \
             and mapping_row.connected_account_id = $2 \
             and mapping_row.external_resource_type = 'GBP_LOCATION' \
             and mapping_row.deleted_at is null \
           where post_row.id = $1 \
             and (post_row.branch_id is null or mapping_row.branch_id = post_row.branch_id) \
         ) \
         select account_name, location_name from locations \
         where (select count(distinct location_name) from locations) = 1 \
           or branch_id is not null \
         order by location_name limit 1",
    )
    .bind(post_id)
    .bind(account)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|error| error.to_string())?;
    tx.commit().await.map_err(|error| error.to_string())?;
    match row {
        Some((Some(account_name), Some(location_name))) => Ok((account_name, location_name)),
        _ => Err("SOCIAL_GBP_LOCATION_NOT_MAPPED".to_owned()),
    }
}

/// Google Business Profile: one STANDARD local post; Google fetches the photo from a
/// 15-minute signed URL.
async fn publish_gbp(
    ctx: &JobCtx,
    deps: &Deps,
    post: &SocialRow,
    account: Uuid,
) -> Result<String, Failure> {
    let credential = fresh_credential(
        ctx,
        deps,
        integrations::oauth::Provider::GoogleBusinessProfile,
        account,
        post.organization_id,
    )
    .await?;
    let token = credential
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|token| !token.is_empty())
        .ok_or_else(|| "SOCIAL_RECONNECT_REQUIRED".to_owned())?;
    let (account_name, location_name) = gbp_location(ctx, post.id, account).await?;
    let photo = match post
        .media_object_file_ids
        .as_deref()
        .and_then(<[Uuid]>::first)
    {
        Some(id) => Some(signed_media_url(ctx, deps, post.organization_id, *id).await?),
        None => None,
    };
    integrations::social::gbp_local_post(
        &ctx.http,
        &deps.social,
        token,
        &account_name,
        &location_name,
        &post.content,
        photo.as_deref(),
    )
    .await
}

async fn publish(ctx: &JobCtx, deps: &Deps, post: &SocialRow) -> Result<String, Failure> {
    let account = post
        .connected_account_id
        .ok_or_else(|| "SOCIAL_CONNECTION_NOT_AVAILABLE".to_owned())?;
    if matches!(post.platform.as_str(), "LINKEDIN" | "YOUTUBE" | "X") {
        return publish_social(ctx, deps, post, account).await;
    }
    if post.platform == "GOOGLE_BUSINESS_PROFILE" {
        return publish_gbp(ctx, deps, post, account).await;
    }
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
    let (published, retried) = publish_claimed(ctx, deps, &claimed).await?;
    Ok(
        json!({ "released": count(released), "claimed": claimed.len(), "published": published, "retried": retried }),
    )
}

/// Publishes leased posts: each one is completed with the provider's post ID or put back
/// for a retry with a safe error code. Returns (published, retried).
async fn publish_claimed(
    ctx: &JobCtx,
    deps: &Deps,
    claimed: &[SocialRow],
) -> Result<(usize, usize), Failure> {
    let (mut published, mut retried) = (0, 0);
    for post in claimed {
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
    Ok((published, retried))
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
#[derive(Deserialize)]
struct MetricsRow {
    id: Uuid,
    organization_id: Uuid,
    platform: String,
    connected_account_id: Uuid,
    provider_post_id: String,
    published_at: chrono::DateTime<Utc>,
}

async fn graph_get(ctx: &JobCtx, url: String, token: &str) -> Result<Value, Failure> {
    let response = ctx
        .http
        .get(url)
        .bearer_auth(token)
        .timeout(std::time::Duration::from_secs(30))
        .send_observed("meta-graph")
        .await
        .map_err(|_| "SOCIAL_PROVIDER_UNAVAILABLE".to_owned())?;
    match response.status().as_u16() {
        200..=299 => Ok(response.json().await.unwrap_or(Value::Null)),
        401 => Err("SOCIAL_RECONNECT_REQUIRED".into()),
        403 => Err("SOCIAL_METRICS_PERMISSION_MISSING".into()),
        404 => Err("SOCIAL_POST_NOT_FOUND_AT_PROVIDER".into()),
        429 => Err("SOCIAL_PROVIDER_RATE_LIMITED".into()),
        500..=599 => Err("SOCIAL_PROVIDER_UNAVAILABLE".into()),
        // Meta answers a missing permission with 400 and error code 10/200.
        _ => Err("SOCIAL_METRICS_NOT_AVAILABLE".into()),
    }
}

/// The lifetime value of one Graph insights metric, when the post has it.
fn insight(body: &Value, name: &str) -> Option<u64> {
    body.get("data")?
        .as_array()?
        .iter()
        .find(|item| item.get("name").and_then(Value::as_str) == Some(name))
        .and_then(|item| integrations::social::count_at(item, "/values/0/value"))
}

/// Facebook and Instagram. Counts come from the post itself; views come from insights,
/// which need `read_insights` / `instagram_manage_insights`, so a refused insights read
/// keeps the counts.
async fn meta_metrics(
    ctx: &JobCtx,
    deps: &Deps,
    row: &MetricsRow,
) -> Result<integrations::social::Metrics, Failure> {
    use integrations::social::{Metrics, count_at};
    let credential: MetaCredential = deps
        .credential(
            ctx,
            row.connected_account_id,
            row.organization_id,
            "SOCIAL_CREDENTIAL_NOT_FOUND",
        )
        .await?;
    let id = &row.provider_post_id;
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit() || b == b'_') {
        return Err("SOCIAL_METRICS_NOT_AVAILABLE".into());
    }
    let token = credential.access_token.as_str();
    if row.platform == "INSTAGRAM" {
        let counts = graph_get(
            ctx,
            format!("{}?fields=like_count,comments_count", deps.graph_url(id)?),
            token,
        )
        .await?;
        let insights = graph_get(
            ctx,
            format!(
                "{}?metric=views,shares",
                deps.graph_url(&format!("{id}/insights"))?
            ),
            token,
        )
        .await
        .unwrap_or(Value::Null);
        return Ok(Metrics {
            likes: count_at(&counts, "/like_count"),
            comments: count_at(&counts, "/comments_count"),
            shares: insight(&insights, "shares"),
            views: insight(&insights, "views"),
            clicks: None,
        });
    }
    let counts = graph_get(
        ctx,
        format!(
            "{}?fields=shares,reactions.summary(total_count).limit(0),\
             comments.summary(total_count).limit(0)",
            deps.graph_url(id)?
        ),
        token,
    )
    .await?;
    let insights = graph_get(
        ctx,
        format!(
            "{}?metric=post_media_view",
            deps.graph_url(&format!("{id}/insights"))?
        ),
        token,
    )
    .await
    .unwrap_or(Value::Null);
    Ok(Metrics {
        likes: count_at(&counts, "/reactions/summary/total_count"),
        comments: count_at(&counts, "/comments/summary/total_count"),
        shares: count_at(&counts, "/shares/count").or(Some(0)),
        views: insight(&insights, "post_media_view"),
        clicks: None,
    })
}

async fn post_metrics(
    ctx: &JobCtx,
    deps: &Deps,
    row: &MetricsRow,
) -> Result<integrations::social::Metrics, Failure> {
    use integrations::oauth::Provider;
    use integrations::social;
    let provider = match row.platform.as_str() {
        "FACEBOOK" | "INSTAGRAM" => return meta_metrics(ctx, deps, row).await,
        "LINKEDIN" => Provider::LinkedIn,
        "YOUTUBE" => Provider::YouTube,
        "X" => Provider::X,
        "GOOGLE_BUSINESS_PROFILE" => Provider::GoogleBusinessProfile,
        _ => return Err("SOCIAL_METRICS_NOT_AVAILABLE".into()),
    };
    let credential = fresh_credential(
        ctx,
        deps,
        provider,
        row.connected_account_id,
        row.organization_id,
    )
    .await?;
    let token = credential
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|token| !token.is_empty())
        .ok_or_else(|| "SOCIAL_RECONNECT_REQUIRED".to_owned())?;
    let endpoints = &deps.social;
    let id = row.provider_post_id.as_str();
    match provider {
        Provider::LinkedIn => {
            let version = deps
                .linkedin_api_version
                .as_deref()
                .ok_or_else(|| "LINKEDIN_NOT_CONFIGURED".to_owned())?;
            social::linkedin_metrics(&ctx.http, endpoints, version, token, id).await
        }
        Provider::YouTube => social::youtube_metrics(&ctx.http, endpoints, token, id).await,
        Provider::X => social::x_metrics(&ctx.http, endpoints, token, id).await,
        _ => social::gbp_metrics(&ctx.http, endpoints, token, id, row.published_at).await,
    }
}

/// Reads likes, comments, shares and views back for published posts that are due
/// (claim_social_posts_for_metrics decides how often), and stores them or a safe code.
pub async fn social_metrics(ctx: &JobCtx, deps: &Deps) -> StepResult {
    let claimed: Vec<MetricsRow> = rows(
        rpc(
            ctx,
            "claim_social_posts_for_metrics",
            json!({ "target_batch_size": 20 }),
        )
        .await?,
    )?;
    let (mut read, mut failed) = (0, 0);
    for row in &claimed {
        let (metrics, code) = match post_metrics(ctx, deps, row).await {
            Ok(metrics) => {
                read += 1;
                (json!(metrics), Value::Null)
            }
            Err(failure) => {
                failed += 1;
                (
                    json!({}),
                    json!(stored_code(&failure, "SOCIAL_METRICS_NOT_AVAILABLE")),
                )
            }
        };
        rpc(
            ctx,
            "record_social_post_metrics",
            json!({ "target_post_id": row.id, "target_metrics": metrics, "target_error_code": code }),
        )
        .await?;
    }
    Ok(json!({ "claimed": claimed.len(), "read": read, "failed": failed }))
}

pub async fn dispatch(ctx: &JobCtx, deps: &Arc<Deps>) -> StepResult {
    let run_auto_match = Utc::now().minute() == 7;
    let run_metrics = Utc::now().minute() % 5 == 3;
    let event_match = event_matches(ctx).await;
    let (drip, reviews, bulk, social, auto, alerts, metrics) = tokio::join!(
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
        async {
            if run_metrics {
                Some(social_metrics(ctx, deps).await)
            } else {
                None
            }
        },
    );
    Ok(json!({
        "event_match": settle(event_match),
        "drip": settle(drip),
        "reviews": settle(reviews),
        "bulk": settle(bulk),
        "social": settle(social),
        "auto_match": auto.map_or(json!("skipped"), settle),
        "alerts": settle(alerts),
        "social_metrics": metrics.map_or(json!("skipped"), settle),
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

    const TEST_KEY: &str = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";

    /// The worker context on the test database, and the demo client admin (who may manage
    /// integrations). None when WORKER_TEST_DATABASE_URL is unset.
    async fn test_ctx() -> Option<(JobCtx, Uuid, Uuid)> {
        let Some(url) = platform::config::optional("WORKER_TEST_DATABASE_URL") else {
            eprintln!("WORKER_TEST_DATABASE_URL not set; skipping");
            return None;
        };
        let db = db::Db::connect(
            &url,
            None,
            &db::PoolSettings {
                max_connections: 4,
                acquire_timeout: std::time::Duration::from_secs(10),
            },
        )
        .await
        .expect("connect");
        let ctx = JobCtx {
            catalog: Arc::new(
                gateway::Catalog::load(db.primary.clone())
                    .await
                    .expect("catalog"),
            ),
            db: db.clone(),
            http: integrations::http_client().expect("http"),
            api_url: "http://127.0.0.1:9".into(),
            service_key: "unused".into(),
        };
        let (organization_id, user_id): (Uuid, Uuid) = sqlx::query_as(
            "select p.organization_id, p.id from public.profiles p \
             join public.organizations o on o.id = p.organization_id \
             where o.slug = 'go-digital-demo-test' and p.email like 'client-admin@%' limit 1",
        )
        .fetch_one(&db.primary)
        .await
        .expect("demo organization");
        Some((ctx, organization_id, user_id))
    }

    fn test_deps(base: &str) -> Deps {
        Deps {
            cipher: Some(platform::crypto::SecretCipher::from_base64url(TEST_KEY).expect("key")),
            storage: None,
            graph_version: Some("v99.0".into()),
            graph_base_url: base.into(),
            template_language: None,
            brevo_api_key: None,
            mail_from_email: None,
            brevo_base_url: format!("{base}/v3"),
            msg91_flow_url: format!("{base}/msg91/flow"),
            digitaladd_base_url: base.into(),
            social: integrations::social::Endpoints {
                linkedin_api: base.into(),
                x_api: base.into(),
                youtube_upload: base.into(),
                youtube_api: base.into(),
                gbp_api: base.into(),
            },
            linkedin_api_version: Some("202611".into()),
            fcm: None,
            app_base_url: None,
        }
    }

    /// A connected account with a credential encrypted under the test key, written as the
    /// worker's service role (connected accounts are guarded for everyone else).
    async fn add_account(
        tx: &mut sqlx::Transaction<'static, sqlx::Postgres>,
        organization_id: Uuid,
        user_id: Uuid,
        provider: &str,
        credential: &Value,
    ) -> Uuid {
        let payload = platform::crypto::SecretCipher::from_base64url(TEST_KEY)
            .expect("key")
            .encrypt_json_bytes(credential)
            .expect("encrypt");
        let id: Uuid = sqlx::query_scalar(
            "insert into public.connected_accounts \
             (organization_id, provider_key, display_name, scope_mode, status, created_by) \
             values ($1, $2, 'worker test', 'ALL_BRANCHES', 'CONNECTED', $3) returning id",
        )
        .bind(organization_id)
        .bind(provider)
        .bind(user_id)
        .fetch_one(&mut **tx)
        .await
        .expect("account");
        sqlx::query(
            "insert into public.integration_credentials \
             (organization_id, connected_account_id, encrypted_payload, key_version, \
              replaced_by) values ($1, $2, $3, 1, $4)",
        )
        .bind(organization_id)
        .bind(id)
        .bind(payload)
        .bind(user_id)
        .execute(&mut **tx)
        .await
        .expect("credential");
        id
    }

    async fn remove_accounts(
        tx: &mut sqlx::Transaction<'static, sqlx::Postgres>,
        accounts: &[Uuid],
    ) {
        sqlx::query(
            "delete from public.integration_credentials where connected_account_id = any($1)",
        )
        .bind(accounts)
        .execute(&mut **tx)
        .await
        .expect("cleanup credentials");
        sqlx::query("delete from public.connected_accounts where id = any($1)")
            .bind(accounts)
            .execute(&mut **tx)
            .await
            .expect("cleanup accounts");
    }

    /// Drip, review and bulk sends share `deliver`: WhatsApp template, Brevo email, MSG91
    /// and DigitalAdd SMS, each from a stored credential to a local fake, plus the refusals
    /// that never reach a provider. Needs WORKER_TEST_DATABASE_URL; skipped otherwise.
    #[tokio::test]
    async fn drip_delivery_channels_on_fakes() {
        use axum::{
            Router,
            extract::{Path, Query},
            http::HeaderMap,
            http::StatusCode,
            response::IntoResponse,
            routing::{get, post},
        };
        let Some((ctx, organization_id, user_id)) = test_ctx().await else {
            return;
        };
        fn header(headers: &HeaderMap, name: &str) -> String {
            headers
                .get(name)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_owned()
        }
        let app = Router::new()
            .route(
                "/{version}/{phone}/messages",
                post(
                    |Path((version, phone)): Path<(String, String)>,
                     headers: HeaderMap,
                     body: String| async move {
                        if header(&headers, "authorization") != "Bearer wa-token" {
                            return (
                                StatusCode::UNAUTHORIZED,
                                axum::Json(json!({ "error": { "code": 190 } })),
                            )
                                .into_response();
                        }
                        let ok = version == "v99.0"
                            && phone == "PN1"
                            && body.contains("\"to\":\"919845012345\"")
                            && body.contains("delivery_update")
                            && body.contains("Ravi");
                        if !ok {
                            return StatusCode::BAD_REQUEST.into_response();
                        }
                        axum::Json(json!({ "messages": [{ "id": "wamid.1" }] })).into_response()
                    },
                ),
            )
            .route(
                "/v3/smtp/email",
                post(|headers: HeaderMap, body: String| async move {
                    if header(&headers, "api-key") != "brevo-key"
                        || header(&headers, "idempotency-key").is_empty()
                        || !body.contains("ravi@example.com")
                    {
                        return StatusCode::UNAUTHORIZED.into_response();
                    }
                    (
                        StatusCode::CREATED,
                        axum::Json(json!({ "messageId": "<m1@brevo>" })),
                    )
                        .into_response()
                }),
            )
            .route(
                "/msg91/flow",
                post(|headers: HeaderMap, body: String| async move {
                    if header(&headers, "authkey") != "sms-key" || !body.contains("919845012345") {
                        return StatusCode::UNAUTHORIZED.into_response();
                    }
                    axum::Json(json!({ "type": "success", "message": "req-1" })).into_response()
                }),
            )
            .route(
                "/api/v2/Template",
                get(
                    |Query(query): Query<std::collections::HashMap<String, String>>| async move {
                        if query.get("ApiKey").map(String::as_str) != Some("da-key")
                            || query.get("ClientId").map(String::as_str) != Some("da-client")
                        {
                            return axum::Json(json!({ "ErrorCode": 7, "Data": null }));
                        }
                        axum::Json(json!({ "ErrorCode": 0, "Data": [{
                        "dltTemplateId": "1207160000000000002",
                        "messageTemplate": "Hi {#var#}, your car is ready.",
                        "isApproved": true, "isActive": true
                    }] }))
                    },
                ),
            )
            .route(
                "/api/v2/SendSMS",
                post(|axum::Json(body): axum::Json<Value>| async move {
                    let ok = body["ApiKey"] == "da-key"
                        && body["ClientId"] == "da-client"
                        && body["MobileNumbers"] == "919845012345"
                        && body["Message"] == "Hi Ravi, your car is ready."
                        && body["TemplateId"] == "1207160000000000002"
                        && body["PrincipleEntityId"] == "1201160000000000001"
                        && body["SenderId"] == "GODIGI";
                    if !ok {
                        return axum::Json(json!({ "ErrorCode": 24, "Data": null }));
                    }
                    axum::Json(json!({ "ErrorCode": 0, "Data": [{
                        "MobileNumber": "919845012345", "MessageId": "da-1"
                    }] }))
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let base = format!("http://{}", listener.local_addr().expect("addr"));
        tokio::spawn(async move { axum::serve(listener, app).await.ok() });
        let deps = test_deps(&base);

        let mut tx = ctx.service_tx().await.expect("service tx");
        let mut account = async |provider: &str, credential: Value| {
            add_account(&mut tx, organization_id, user_id, provider, &credential).await
        };
        let whatsapp = account(
            "whatsapp_cloud",
            json!({ "access_token": "wa-token", "phone_number_id": "PN1" }),
        )
        .await;
        let stale_whatsapp = account(
            "whatsapp_cloud",
            json!({ "access_token": "revoked", "phone_number_id": "PN1" }),
        )
        .await;
        let brevo = account("brevo", json!({ "api_key": "brevo-key" })).await;
        let msg91 = account("msg91", json!({ "authkey": "sms-key" })).await;
        let digitaladd = account(
            "digitaladd",
            json!({
                "api_key": "da-key", "client_id": "da-client",
                "sender_id": "GODIGI", "entity_id": "1201160000000000001"
            }),
        )
        .await;
        tx.commit().await.expect("setup commit");

        let mut variables = Map::new();
        variables.insert("name".into(), json!("Ravi"));
        let message =
            |channel: &str, template: Option<&str>, recipient: &str, account: Option<Uuid>| {
                Outgoing {
                    organization_id,
                    channel: channel.into(),
                    template_provider_id: template.map(str::to_owned),
                    variables: variables.clone(),
                    recipient: Some(recipient.into()),
                    connected_account_id: account,
                    reference: Uuid::new_v4().to_string(),
                    template_language: None,
                    template_components: None,
                }
            };
        let phone = "+91 98450 12345";
        let mut results = Vec::new();
        for outgoing in [
            message("WHATSAPP", Some("delivery_update"), phone, Some(whatsapp)),
            message("EMAIL", Some("12"), "ravi@example.com", Some(brevo)),
            message("SMS", Some("flow-1"), "98450 12345", Some(msg91)),
            message(
                "WHATSAPP",
                Some("delivery_update"),
                phone,
                Some(stale_whatsapp),
            ),
            message("WHATSAPP", None, phone, Some(whatsapp)),
            message("WHATSAPP", Some("delivery_update"), "12", Some(whatsapp)),
            message("EMAIL", Some("12"), "not-an-email", Some(brevo)),
            message("WHATSAPP", Some("delivery_update"), phone, None),
            message(
                "SMS",
                Some("1207160000000000002"),
                "98450 12345",
                Some(digitaladd),
            ),
            message(
                "SMS",
                Some("1207160000000000009"),
                "98450 12345",
                Some(digitaladd),
            ),
        ] {
            results.push(deliver(&ctx, &deps, &outgoing).await);
        }

        let mut tx = ctx.service_tx().await.expect("service tx");
        remove_accounts(
            &mut tx,
            &[whatsapp, stale_whatsapp, brevo, msg91, digitaladd],
        )
        .await;
        tx.commit().await.expect("cleanup commit");

        assert_eq!(results[0], Ok("wamid.1".into()));
        assert_eq!(results[1], Ok("<m1@brevo>".into()));
        assert_eq!(results[2], Ok("req-1".into()));
        assert!(
            results[3]
                .as_ref()
                .is_err_and(|code| code.starts_with("DRIP_WHATSAPP_")),
            "{:?}",
            results[3]
        );
        assert_eq!(results[4], Err("DRIP_TEMPLATE_NOT_APPROVED".into()));
        assert_eq!(results[5], Err("DRIP_RECIPIENT_INVALID".into()));
        assert_eq!(results[6], Err("DRIP_RECIPIENT_INVALID".into()));
        assert_eq!(results[7], Err("DRIP_WHATSAPP_NOT_CONNECTED".into()));
        // DigitalAdd: the panel's own template text, filled; an unknown DLT id is refused.
        assert_eq!(results[8], Ok("da-1".into()));
        assert_eq!(results[9], Err("DRIP_SMS_TEMPLATE_INVALID".into()));
    }

    /// The publish pass for LinkedIn, X and YouTube against a local fake, on the real
    /// database: published posts store the provider's ID, failures go back for a retry with
    /// a safe code. Posts are pre-leased so a running worker never picks them up, and every
    /// row is removed afterwards. Needs WORKER_TEST_DATABASE_URL; skipped otherwise.
    #[tokio::test]
    async fn social_publish_pass_on_fakes() {
        use axum::{
            Router, http::HeaderMap, http::StatusCode, response::IntoResponse, routing::post,
        };
        let Some((ctx, organization_id, user_id)) = test_ctx().await else {
            return;
        };
        let authorized = |headers: &HeaderMap| {
            headers.get("authorization").and_then(|v| v.to_str().ok()) == Some("Bearer tok")
        };
        let app = Router::new()
            .route(
                "/rest/posts",
                post(move |headers: HeaderMap, body: String| async move {
                    if !authorized(&headers) || !body.contains("urn:li:organization:42") {
                        return StatusCode::UNAUTHORIZED.into_response();
                    }
                    (StatusCode::CREATED, [("x-restli-id", "urn:li:share:99")]).into_response()
                }),
            )
            .route(
                "/2/tweets",
                post(move |headers: HeaderMap, body: String| async move {
                    if !authorized(&headers) {
                        return StatusCode::UNAUTHORIZED.into_response();
                    }
                    if body.contains("reject me") {
                        return (StatusCode::BAD_REQUEST, "duplicate").into_response();
                    }
                    (
                        StatusCode::CREATED,
                        axum::Json(json!({ "data": { "id": "T1" } })),
                    )
                        .into_response()
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let base = format!("http://{}", listener.local_addr().expect("addr"));
        tokio::spawn(async move { axum::serve(listener, app).await.ok() });
        let deps = test_deps(&base);
        let credential = json!({
            "access_token": "tok",
            "external_account_id": "urn:li:organization:42",
            "expires_at": "2099-01-01T00:00:00Z",
        });

        let mut tx = ctx.service_tx().await.expect("service tx");
        let mut accounts = Vec::new();
        for provider in ["linkedin", "x", "youtube"] {
            accounts
                .push(add_account(&mut tx, organization_id, user_id, provider, &credential).await);
        }
        let cases = [
            ("LINKEDIN", accounts[0], "New Elevate offer"),
            ("X", accounts[1], "Test drive this weekend"),
            ("X", accounts[1], "reject me"),
            ("YOUTUBE", accounts[2], "Walkaround video"),
        ];
        let mut claimed = Vec::new();
        for (platform, account, content) in cases {
            let lease_token = format!("worker-test:{}", Uuid::new_v4());
            let id: Uuid = sqlx::query_scalar(
                "insert into public.social_posts \
                 (organization_id, connected_account_id, platform, content, status, \
                  created_by, lease_token, attempts) \
                 values ($1, $2, $3, $4, 'PUBLISH_REQUESTED', $5, $6, 1) returning id",
            )
            .bind(organization_id)
            .bind(account)
            .bind(platform)
            .bind(content)
            .bind(user_id)
            .bind(&lease_token)
            .fetch_one(&mut *tx)
            .await
            .expect("post");
            claimed.push(SocialRow {
                id,
                organization_id,
                platform: platform.into(),
                content: content.into(),
                connected_account_id: Some(account),
                media_object_file_ids: None,
                lease_token,
            });
        }
        tx.commit().await.expect("setup commit");

        let outcome = publish_claimed(&ctx, &deps, &claimed).await;
        let ids: Vec<Uuid> = claimed.iter().map(|post| post.id).collect();
        let rows: Vec<(Uuid, String, Option<String>, Option<String>, Option<String>)> =
            sqlx::query_as(
                "select id, status, provider_post_id, safe_error_code, lease_token \
                 from public.social_posts where id = any($1)",
            )
            .bind(&ids)
            .fetch_all(&ctx.db.primary)
            .await
            .expect("rows");
        let mut tx = ctx.service_tx().await.expect("service tx");
        sqlx::query("delete from public.social_posts where id = any($1)")
            .bind(&ids)
            .execute(&mut *tx)
            .await
            .expect("cleanup posts");
        remove_accounts(&mut tx, &accounts).await;
        tx.commit().await.expect("cleanup commit");

        let row = |index: usize| {
            rows.iter()
                .find(|row| row.0 == ids[index])
                .cloned()
                .expect("post row")
        };
        assert_eq!(outcome, Ok((2, 2)));
        assert_eq!(
            (row(0).1, row(0).2),
            ("PUBLISHED".into(), Some("urn:li:share:99".into()))
        );
        assert_eq!(
            (row(1).1, row(1).2),
            ("PUBLISHED".into(), Some("T1".into()))
        );
        for (index, code) in [(2, None), (3, Some("SOCIAL_VIDEO_REQUIRED"))] {
            let (_, status, provider_id, safe_code, lease) = row(index);
            assert_eq!(status, "PUBLISH_REQUESTED", "row {index} waits for a retry");
            assert!(
                provider_id.is_none() && lease.is_none(),
                "row {index} released"
            );
            let safe_code = safe_code.expect("safe code stored");
            assert!(
                code.is_none_or(|code| code == safe_code),
                "row {index}: {safe_code}"
            );
        }
    }
}
