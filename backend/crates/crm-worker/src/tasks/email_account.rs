//! Which Brevo account a dealership's email goes through (product decision 2026-12-04).
//!
//! The dealership's own connected Brevo first, at no cost to us. Without one, send-email
//! retries and bulk email go on the platform account with the CRM template's own subject
//! and body, checked against and charged from Credits (`check_platform_email_credits`,
//! `charge_platform_email`). Drip email never falls back to the platform account.

use integrations::brevo;
use jobs::JobCtx;
use serde::Deserialize;
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::deps::{Deps, Failure};

#[derive(Deserialize)]
struct BrevoCredential {
    #[serde(default)]
    api_key: String,
}

/// The API key of a Brevo connection, or the stored failure code.
pub async fn connection_key(
    ctx: &JobCtx,
    deps: &Deps,
    connected_account_id: Uuid,
    organization_id: Uuid,
    prefix: &str,
) -> Result<String, Failure> {
    let credential: BrevoCredential = deps
        .credential(
            ctx,
            connected_account_id,
            organization_id,
            &format!("{prefix}_EMAIL_CREDENTIAL_NOT_FOUND"),
        )
        .await?;
    let key = credential.api_key.trim();
    if key.is_empty() {
        return Err(format!("{prefix}_EMAIL_CREDENTIAL_INVALID"));
    }
    Ok(key.to_owned())
}

/// The dealership's connected Brevo key, if it has one.
pub async fn dealer_key(
    ctx: &JobCtx,
    deps: &Deps,
    organization_id: Uuid,
    prefix: &str,
) -> Result<Option<String>, Failure> {
    let mut tx = ctx.service_tx().await.map_err(|error| error.to_string())?;
    let account: Option<Uuid> = sqlx::query_scalar(
        "select id from public.connected_accounts \
         where organization_id = $1 and provider_key = 'brevo' and status = 'CONNECTED' \
           and deleted_at is null order by created_at, id limit 1",
    )
    .bind(organization_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|error| error.to_string())?;
    tx.commit().await.map_err(|error| error.to_string())?;
    match account {
        Some(account) => connection_key(ctx, deps, account, organization_id, prefix)
            .await
            .map(Some),
        None => Ok(None),
    }
}

/// A platform email ready to send: our key and sender, the dealership's name, the CRM
/// template rendered with the variables.
pub struct PlatformEmail {
    pub api_key: String,
    pub sender_email: String,
    pub sender_name: String,
    pub subject: String,
    pub html: String,
}

impl PlatformEmail {
    pub fn as_html<'a>(
        &'a self,
        recipient: &'a str,
        tags: &'a [&'a str],
        key: &'a str,
    ) -> brevo::HtmlEmail<'a> {
        brevo::HtmlEmail {
            api_key: &self.api_key,
            recipient,
            sender_email: &self.sender_email,
            sender_name: &self.sender_name,
            subject: &self.subject,
            html: &self.html,
            tags,
            idempotency_key: key,
        }
    }
}

/// Builds the platform email for one CRM template. `prefix` names the stored codes.
pub async fn platform_email(
    ctx: &JobCtx,
    deps: &Deps,
    organization_id: Uuid,
    template_id: Uuid,
    variables: &Map<String, Value>,
    prefix: &str,
) -> Result<PlatformEmail, Failure> {
    let api_key = deps
        .brevo_api_key
        .clone()
        .filter(|key| !key.trim().is_empty())
        .ok_or_else(|| "BREVO_API_KEY_MISSING".to_owned())?;
    let sender_email = deps
        .mail_from_email
        .clone()
        .filter(|from| brevo::valid_email(from))
        .ok_or_else(|| "MAIL_FROM_EMAIL_MISSING".to_owned())?;
    let mut tx = ctx.service_tx().await.map_err(|error| error.to_string())?;
    let row: Option<(String, Option<String>, Option<String>, String)> = sqlx::query_as(
        "select template_row.name, template_row.content ->> 'subject', \
                template_row.content ->> 'body', org_row.name \
         from public.templates template_row \
         join public.organizations org_row on org_row.id = template_row.organization_id \
         where template_row.id = $1 and template_row.organization_id = $2 \
           and template_row.channel = 'EMAIL' and template_row.deleted_at is null",
    )
    .bind(template_id)
    .bind(organization_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|error| error.to_string())?;
    tx.commit().await.map_err(|error| error.to_string())?;
    let (name, subject, body, organization_name) =
        row.ok_or_else(|| format!("{prefix}_TEMPLATE_NOT_APPROVED"))?;
    let body = body
        .filter(|body| !body.trim().is_empty())
        .ok_or_else(|| format!("{prefix}_EMAIL_TEMPLATE_NOT_SENDABLE"))?;
    let subject = brevo::render_subject(
        subject
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(&name),
        variables,
    );
    Ok(PlatformEmail {
        api_key,
        sender_email,
        sender_name: organization_name.chars().take(70).collect(),
        subject: if subject.is_empty() { name } else { subject },
        html: brevo::render_html(&body, variables),
    })
}

/// `Err("<prefix>_INSUFFICIENT_CREDITS")` when the wallet cannot pay for `count` emails.
pub async fn check_credits(
    ctx: &JobCtx,
    organization_id: Uuid,
    count: i32,
    prefix: &str,
) -> Result<(), Failure> {
    let mut tx = ctx.service_tx().await.map_err(|error| error.to_string())?;
    let checked = sqlx::query("select public.check_platform_email_credits($1, $2)")
        .bind(organization_id)
        .bind(count)
        .execute(&mut *tx)
        .await;
    match checked {
        Ok(_) => tx.commit().await.map_err(|error| error.to_string()),
        Err(sqlx::Error::Database(error)) if error.message().contains("INSUFFICIENT_CREDITS") => {
            Err(format!("{prefix}_INSUFFICIENT_CREDITS"))
        }
        Err(error) => Err(error.to_string()),
    }
}

/// Bills one accepted platform email; a repeat of the same message charges nothing. The
/// email is already out, so a failure is logged rather than failing the send.
pub async fn charge(ctx: &JobCtx, organization_id: Uuid, source: &str, message_ref: &str) {
    let write = async {
        let mut tx = ctx.service_tx().await.map_err(|error| error.to_string())?;
        sqlx::query("select public.charge_platform_email($1, $2, $3)")
            .bind(organization_id)
            .bind(source)
            .bind(message_ref)
            .execute(&mut *tx)
            .await
            .map_err(|error| error.to_string())?;
        tx.commit().await.map_err(|error| error.to_string())
    };
    if let Err(error) = write.await {
        tracing::warn!(%error, %organization_id, message_ref, "platform email could not be charged");
    }
}
