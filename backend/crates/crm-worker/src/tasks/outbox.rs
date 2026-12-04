//! Provider outbox step of the per-minute pass. Port of `trigger/provider-outbox.ts`:
//! retries of e-mails and WhatsApp messages that failed at send time, and the check
//! that a message whose send result was unknown has since been reconciled.

use std::time::Duration;

use integrations::{brevo, whatsapp_cloud};
use jobs::JobCtx;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::deps::{Deps, Failure};
use crate::tasks::{StepResult, email_account};

#[derive(Deserialize)]
struct OutboxEvent {
    id: Uuid,
    organization_id: Uuid,
    event_type: String,
    aggregate_id: Uuid,
    #[serde(default)]
    attempts: i32,
}

fn sql_error(error: sqlx::Error) -> Failure {
    error.to_string()
}

async fn retry_email(ctx: &JobCtx, deps: &Deps, event: &OutboxEvent) -> Result<(), Failure> {
    let mut tx = ctx.service_tx().await.map_err(|error| error.to_string())?;
    #[allow(clippy::type_complexity)]
    let (
        id,
        application_message_id,
        template_id,
        recipient,
        status,
        variables,
        requested_by,
        sent_via,
    ): (
        Uuid,
        String,
        Option<String>,
        String,
        String,
        Option<Value>,
        Option<Uuid>,
        Option<String>,
    ) = sqlx::query_as(
        "select id, application_message_id::text, template_id::text, recipient, status::text, \
                template_variables, requested_by, sent_via \
         from public.email_messages where id = $1 and organization_id = $2",
    )
    .bind(event.aggregate_id)
    .bind(event.organization_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(sql_error)?;
    tx.commit().await.map_err(sql_error)?;
    if ["ACCEPTED", "DELIVERED", "FAILED"].contains(&status.as_str()) {
        return Ok(());
    }
    if !["RETRY", "PENDING"].contains(&status.as_str()) {
        return Err("EMAIL_NOT_RETRYABLE".into());
    }
    let variables = variables.unwrap_or(Value::Null);
    let template = template_id.as_deref().map(str::trim).unwrap_or("");
    // Since 202612040001 template_id is the CRM template and sent_via names the account
    // the first attempt used; a retry goes through the same one. Older rows hold a Brevo
    // template id and went on the platform account, uncharged.
    let provider_id = match sent_via.as_deref() {
        Some("PLATFORM") => {
            let template =
                Uuid::parse_str(template).map_err(|_| "BREVO_RETRY_REJECTED".to_owned())?;
            let empty = serde_json::Map::new();
            let email = email_account::platform_email(
                ctx,
                deps,
                event.organization_id,
                template,
                variables.as_object().unwrap_or(&empty),
                "EMAIL",
            )
            .await?;
            email_account::check_credits(ctx, event.organization_id, 1, "EMAIL").await?;
            let sent = brevo::send_html(
                &ctx.http,
                &deps.brevo_base_url,
                &email.as_html(
                    &recipient,
                    &["go-digital-crm", "platform-email"],
                    &application_message_id,
                ),
            )
            .await
            .map_err(|_| "BREVO_RETRY_REJECTED".to_owned())?;
            email_account::charge(ctx, event.organization_id, "SEND_EMAIL", &id.to_string()).await;
            sent
        }
        Some("DEALER") => {
            let template =
                Uuid::parse_str(template).map_err(|_| "BREVO_RETRY_REJECTED".to_owned())?;
            let api_key = email_account::dealer_key(ctx, deps, event.organization_id, "EMAIL")
                .await?
                .ok_or_else(|| "EMAIL_PROVIDER_NOT_CONNECTED".to_owned())?;
            let mut tx = ctx.service_tx().await.map_err(|error| error.to_string())?;
            let brevo_id: Option<String> = sqlx::query_scalar(
                "select provider_template_id from public.templates \
                 where id = $1 and organization_id = $2 and channel = 'EMAIL'",
            )
            .bind(template)
            .bind(event.organization_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(sql_error)?
            .flatten();
            tx.commit().await.map_err(sql_error)?;
            let brevo_id = brevo_id
                .and_then(|value| value.trim().parse::<i64>().ok())
                .ok_or_else(|| "BREVO_RETRY_REJECTED".to_owned())?;
            send_template(
                ctx,
                deps,
                &api_key,
                &recipient,
                brevo_id,
                &variables,
                &application_message_id,
            )
            .await?
        }
        _ => {
            let api_key = deps
                .brevo_api_key
                .clone()
                .ok_or_else(|| "BREVO_API_KEY_MISSING".to_owned())?;
            let brevo_id = template
                .parse::<i64>()
                .map_err(|_| "BREVO_RETRY_REJECTED".to_owned())?;
            send_template(
                ctx,
                deps,
                &api_key,
                &recipient,
                brevo_id,
                &variables,
                &application_message_id,
            )
            .await?
        }
    };

    let mut tx = ctx.service_tx().await.map_err(|error| error.to_string())?;
    sqlx::query(
        "update public.email_messages set status = 'ACCEPTED', provider_message_id = $2, \
           accepted_at = now(), error_code = null, error_message = null where id = $1",
    )
    .bind(id)
    .bind(&provider_id)
    .execute(&mut *tx)
    .await
    .map_err(sql_error)?;
    tx.commit().await.map_err(sql_error)?;
    // Best effort, as in the TS: the send already happened.
    if let Ok(mut tx) = ctx.service_tx().await {
        let inserted = sqlx::query(
            "insert into public.audit_logs (organization_id, actor_id, action, resource_type, \
               resource_id, metadata) values ($1, $2, 'email.retry_accepted', 'email_message', $3, $4)",
        )
        .bind(event.organization_id)
        .bind(requested_by)
        .bind(id.to_string())
        .bind(json!({ "outbox_event_id": event.id }))
        .execute(&mut *tx)
        .await;
        if inserted.is_ok() {
            let _ = tx.commit().await;
        }
    }
    Ok(())
}

async fn send_template(
    ctx: &JobCtx,
    deps: &Deps,
    api_key: &str,
    recipient: &str,
    template_id: i64,
    params: &Value,
    idempotency_key: &str,
) -> Result<String, Failure> {
    brevo::send_template(
        &ctx.http,
        &deps.brevo_base_url,
        &brevo::TemplateEmail {
            api_key,
            recipient,
            template_id,
            params,
            tags: &["go-digital-crm"],
            idempotency_key,
        },
    )
    .await
    .map_err(|_| "BREVO_RETRY_REJECTED".to_owned())
}

async fn enqueue_reconciliation(
    ctx: &JobCtx,
    event: &OutboxEvent,
    connection_id: Uuid,
    application_message_id: &str,
) -> Result<(), Failure> {
    let mut tx = ctx.service_tx().await.map_err(|error| error.to_string())?;
    let inserted = sqlx::query(
        "insert into public.domain_outbox (organization_id, event_type, aggregate_type, \
           aggregate_id, payload, next_attempt_at) \
         values ($1, 'message.status.reconcile', 'conversation_message', $2, $3, \
                 now() + interval '2 minutes')",
    )
    .bind(event.organization_id)
    .bind(event.aggregate_id)
    .bind(
        json!({ "connection_id": connection_id, "application_message_id": application_message_id }),
    )
    .execute(&mut *tx)
    .await;
    match inserted {
        Ok(_) => tx.commit().await.map_err(sql_error),
        // Already queued.
        Err(sqlx::Error::Database(error)) if error.code().as_deref() == Some("23505") => Ok(()),
        Err(error) => Err(sql_error(error)),
    }
}

async fn exec(ctx: &JobCtx, sql: &str, id: Uuid) -> Result<(), Failure> {
    let mut tx = ctx.service_tx().await.map_err(|error| error.to_string())?;
    sqlx::query(sql)
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(sql_error)?;
    tx.commit().await.map_err(sql_error)
}

async fn retry_whatsapp(ctx: &JobCtx, deps: &Deps, event: &OutboxEvent) -> Result<(), Failure> {
    let mut tx = ctx.service_tx().await.map_err(|error| error.to_string())?;
    let (id, conversation_id, application_message_id, body, status, metadata, attempt_count): (
        Uuid,
        Uuid,
        String,
        Option<String>,
        String,
        Option<Value>,
        Option<i32>,
    ) = sqlx::query_as(
        "select id, conversation_id, application_message_id::text, body, delivery_status::text, \
                metadata, attempt_count \
         from public.conversation_messages where id = $1 and organization_id = $2",
    )
    .bind(event.aggregate_id)
    .bind(event.organization_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(sql_error)?;
    let (connection_id, external_contact): (Uuid, Option<String>) = sqlx::query_as(
        "select connection_id, external_contact from public.conversations \
         where id = $1 and organization_id = $2",
    )
    .bind(conversation_id)
    .bind(event.organization_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(sql_error)?;
    tx.commit().await.map_err(sql_error)?;

    if ["SENT", "DELIVERED", "READ", "FAILED"].contains(&status.as_str()) {
        return Ok(());
    }
    if status == "PENDING" || status == "PENDING_RECONCILIATION" {
        return enqueue_reconciliation(ctx, event, connection_id, &application_message_id).await;
    }
    if status != "RETRY" {
        return Err("WHATSAPP_MESSAGE_NOT_RETRYABLE".into());
    }
    let credential: whatsapp_cloud::WhatsAppCredential = deps
        .credential(
            ctx,
            connection_id,
            event.organization_id,
            "CREDENTIAL_NOT_FOUND",
        )
        .await?;
    let recipient = whatsapp_cloud::digits(external_contact.as_deref().unwrap_or(""));
    if !(7..=20).contains(&recipient.len()) {
        return Err("WHATSAPP_RECIPIENT_INVALID".into());
    }
    let metadata = metadata.unwrap_or_else(|| json!({}));
    let provider_body = if metadata.get("message_type").and_then(Value::as_str) == Some("template")
    {
        json!({
            "messaging_product": "whatsapp",
            "recipient_type": "individual",
            "to": recipient,
            "type": "template",
            "template": {
                "name": metadata.get("template_name"),
                "language": { "code": metadata.get("language_code") },
                "components": metadata.get("components").cloned().unwrap_or_else(|| json!([])),
            },
            "biz_opaque_callback_data": application_message_id,
        })
    } else {
        json!({
            "messaging_product": "whatsapp",
            "recipient_type": "individual",
            "to": recipient,
            "type": "text",
            "text": { "preview_url": false, "body": body },
            "biz_opaque_callback_data": application_message_id,
        })
    };
    let mut tx = ctx.service_tx().await.map_err(|error| error.to_string())?;
    sqlx::query(
        "update public.conversation_messages set delivery_status = 'PENDING', \
           attempt_count = $2, last_attempt_at = now(), safe_error_code = null \
         where id = $1 and delivery_status = 'RETRY'",
    )
    .bind(id)
    .bind(attempt_count.unwrap_or(0) + 1)
    .execute(&mut *tx)
    .await
    .map_err(sql_error)?;
    tx.commit().await.map_err(sql_error)?;

    let client = whatsapp_cloud::WhatsAppCloud::new(ctx.http.clone(), deps.graph_version()?)
        .with_base_url(deps.graph_base_url.clone());
    let sent = client
        .post_message(&credential, &provider_body, Duration::from_secs(60))
        .await;
    let (status, payload) = match sent {
        Ok(answer) => answer,
        Err(_) => {
            // No answer: it may have been sent. Park it for reconciliation.
            let _ = exec(
                ctx,
                "update public.conversation_messages set delivery_status = 'PENDING_RECONCILIATION', \
                   safe_error_code = 'SEND_RESULT_UNKNOWN' where id = $1 and provider_status_at is null",
                id,
            )
            .await;
            enqueue_reconciliation(ctx, event, connection_id, &application_message_id).await?;
            return Err("network error".into());
        }
    };
    let provider_id = payload
        .pointer("/messages/0/id")
        .and_then(Value::as_str)
        .filter(|_| (200..300).contains(&status));
    let Some(provider_id) = provider_id else {
        exec(
            ctx,
            "update public.conversation_messages set delivery_status = 'RETRY', \
               safe_error_code = 'WHATSAPP_PROVIDER_REJECTED' where id = $1 and provider_status_at is null",
            id,
        )
        .await?;
        return Err("WHATSAPP_RETRY_REJECTED".into());
    };
    let mut tx = ctx.service_tx().await.map_err(|error| error.to_string())?;
    sqlx::query(
        "update public.conversation_messages set delivery_status = 'SENT', \
           provider_message_id = $2, safe_error_code = null \
         where id = $1 and provider_status_at is null",
    )
    .bind(id)
    .bind(provider_id)
    .execute(&mut *tx)
    .await
    .map_err(sql_error)?;
    tx.commit().await.map_err(sql_error)
}

async fn reconcile_whatsapp(ctx: &JobCtx, event: &OutboxEvent) -> Result<(), Failure> {
    let mut tx = ctx.service_tx().await.map_err(|error| error.to_string())?;
    let (status, provider_id): (String, Option<String>) = sqlx::query_as(
        "select delivery_status::text, provider_message_id from public.conversation_messages \
         where id = $1 and organization_id = $2",
    )
    .bind(event.aggregate_id)
    .bind(event.organization_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(sql_error)?;
    tx.commit().await.map_err(sql_error)?;
    if provider_id.is_some_and(|id| !id.is_empty())
        || ["SENT", "DELIVERED", "READ", "FAILED"].contains(&status.as_str())
    {
        return Ok(());
    }
    Err("WHATSAPP_STATUS_NOT_RECONCILED".into())
}

async fn dispatch(ctx: &JobCtx, deps: &Deps, event: &OutboxEvent) -> Result<(), Failure> {
    match event.event_type.as_str() {
        "email.send.retry" => retry_email(ctx, deps, event).await,
        "message.send.retry" => retry_whatsapp(ctx, deps, event).await,
        "message.status.reconcile" => reconcile_whatsapp(ctx, event).await,
        _ => Err("UNSUPPORTED_OUTBOX_EVENT".into()),
    }
}

pub fn retry_delay(attempts: i32) -> i64 {
    (30_i64 * 2_i64.pow(attempts.clamp(0, 7) as u32)).min(3600)
}

pub async fn run(ctx: &JobCtx, deps: &Deps) -> StepResult {
    let worker = format!("crm-worker:{}", Uuid::new_v4());
    let rows = ctx
        .rpc(
            "claim_domain_outbox",
            json!({ "target_worker_id": worker, "target_batch_size": 50 }),
        )
        .await
        .map_err(|error| error.to_string())?;
    let events: Vec<OutboxEvent> = match rows {
        Value::Null => Vec::new(),
        other => serde_json::from_value(other).map_err(|error| format!("claim rows: {error}"))?,
    };
    let (mut completed, mut retried) = (0, 0);
    for event in &events {
        let outcome = match dispatch(ctx, deps, event).await {
            Ok(()) => ctx
                .rpc(
                    "complete_domain_outbox",
                    json!({ "target_event_id": event.id, "target_worker_id": worker }),
                )
                .await
                .map(|_| ())
                .map_err(|error| error.to_string()),
            Err(failure) => Err(failure),
        };
        match outcome {
            Ok(()) => completed += 1,
            Err(failure) => {
                tracing::debug!(event = %event.id, %failure, "outbox event retried");
                let code = if failure == "UNSUPPORTED_OUTBOX_EVENT" {
                    "UNSUPPORTED_OUTBOX_EVENT"
                } else {
                    "PROVIDER_OUTBOX_RETRY"
                };
                ctx.rpc(
                    "retry_domain_outbox",
                    json!({
                        "target_event_id": event.id,
                        "target_worker_id": worker,
                        "target_safe_error_code": code,
                        "target_delay_seconds": retry_delay(event.attempts),
                    }),
                )
                .await
                .map_err(|error| error.to_string())?;
                retried += 1;
            }
        }
    }
    Ok(json!({ "claimed": events.len(), "completed": completed, "retried": retried }))
}

#[cfg(test)]
mod tests {
    #[test]
    fn delay_doubles_to_an_hour() {
        assert_eq!(super::retry_delay(0), 30);
        assert_eq!(super::retry_delay(3), 240);
        assert_eq!(super::retry_delay(7), 3600);
        assert_eq!(super::retry_delay(20), 3600);
    }
}
