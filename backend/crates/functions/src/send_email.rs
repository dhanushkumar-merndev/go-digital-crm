//! `send-email`: one approved Brevo transactional template to one recipient, for a user
//! with `email.send`. The caller's `idempotency_key` names the message: a repeat returns
//! the stored outcome, a `RETRY` (or a `PENDING` attempt older than two minutes) is
//! claimed and sent again, and the same key also goes to Brevo so it never sends twice.
//! A result that is not known (the provider call failed midway) is stored as `RETRY`
//! and handed to the outbox retry.
//!
//! The Brevo base URL comes from `BREVO_API_URL` (the real host by default).
//!
//! Which Brevo account sends (product decision 2026-12-04): the dealership's own, when it
//! has connected one and the template carries its Brevo template id, at no cost to us.
//! Otherwise our account sends the CRM template's own subject and body in the dealership's
//! name, after checking its Credits, and `charge_platform_email` bills it once accepted.
//! `email_messages.sent_via` keeps the account, so a retry goes through the same one.
//!
//! Difference from the TS: a repeat key is checked against the stored recipient, template
//! and variables instead of only the request hash. The hash ordered variables with
//! `localeCompare`, which has no exact equivalent here; comparing the stored fields gives
//! the same answer for every row, including rows hosted wrote. The hash is still stored.

use platform::outbound::ObservedSend;
use std::time::Duration;

use axum::http::StatusCode;
use axum::response::Response;
use chrono::{DateTime, Utc};
use platform::crypto::sha256_base64url;
use platform::envelope::RequestId;
use serde_json::{Map, Value, json};
use sqlx::Row;
use uuid::Uuid;

use crate::check::{self, Checked, Invalid};
use crate::common::{Broken, audit};
use crate::connections::{decrypt, stored_credential};
use crate::core::{service_tx, truthy, unauthenticated};
use crate::kit::{self, auth_user, fail, json_body, ok, post_only, rpc};
use crate::{FnRequest, FnState, Registry};

pub fn register(registry: &mut Registry) {
    registry.register("send-email", kit::handler(send_email));
}

const ACCEPTED: StatusCode = StatusCode::ACCEPTED;
const PROVIDER_TIMEOUT: Duration = Duration::from_secs(30);

struct Input {
    organization_id: String,
    recipient: String,
    /// The CRM template (`public.templates.id`).
    template_id: String,
    variables: Map<String, Value>,
    idempotency_key: String,
}

fn input(body: &Value) -> Checked<Input> {
    let object = check::object(body)?;
    let organization_id = check::uuid_field(object, "organization_id")?;
    let recipient = check::required(object, "recipient")?
        .as_str()
        .filter(|text| check::is_email(text))
        .ok_or(Invalid)?
        .to_owned();
    let template_id = check::uuid_field(object, "template_id")?;
    let variables = check::required(object, "variables")?
        .as_object()
        .ok_or(Invalid)?;
    let valid = variables.len() <= 100
        && variables.iter().all(|(key, value)| {
            check::js_len(key) <= 100 && value.as_str().is_some_and(|v| check::js_len(v) <= 2000)
        });
    if !valid {
        return Err(Invalid);
    }
    Ok(Input {
        organization_id,
        recipient,
        template_id,
        variables: variables.clone(),
        idempotency_key: check::uuid_field(object, "idempotency_key")?,
    })
}

/// The stored `request_hash`: the request with its variables as sorted pairs.
fn request_hash(input: &Input) -> String {
    let mut pairs: Vec<(&String, &Value)> = input.variables.iter().collect();
    pairs.sort_by(|(left, _), (right, _)| {
        left.to_lowercase()
            .cmp(&right.to_lowercase())
            .then_with(|| left.cmp(right))
    });
    let pairs: Vec<Value> = pairs.into_iter().map(|(k, v)| json!([k, v])).collect();
    sha256_base64url(
        &json!({
            "organization_id": input.organization_id,
            "recipient": input.recipient.to_lowercase(),
            "template_id": input.template_id.to_lowercase(),
            "variables": pairs,
        })
        .to_string(),
    )
}

struct Existing {
    id: String,
    status: String,
    provider_message_id: Option<String>,
    template_id: String,
    recipient: String,
    variables: Value,
    attempt_count: i32,
    last_attempt_at: Option<DateTime<Utc>>,
    sent_via: Option<String>,
}

impl Existing {
    fn same_request(&self, input: &Input) -> bool {
        self.template_id.eq_ignore_ascii_case(&input.template_id)
            && self.recipient == input.recipient.to_lowercase()
            && self.variables == Value::Object(input.variables.clone())
    }
}

/// An approved email template of the organization.
struct EmailTemplate {
    /// The dealership's Brevo template id, when it was approved with one.
    brevo_id: Option<i64>,
    name: String,
    subject: Option<String>,
    body: Option<String>,
}

async fn approved_template(
    state: &FnState,
    input: &Input,
) -> Result<Option<EmailTemplate>, sqlx::Error> {
    let mut tx = service_tx(state).await?;
    let row = sqlx::query(
        "select provider_template_id, name, content ->> 'subject', content ->> 'body' \
         from public.templates \
         where id = $2::uuid and organization_id = $1::uuid and channel = 'EMAIL' \
           and status = 'APPROVED' and deleted_at is null",
    )
    .bind(&input.organization_id)
    .bind(&input.template_id)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    let nonblank = |value: Option<String>| value.filter(|text| !text.trim().is_empty());
    Ok(row.map(|row| EmailTemplate {
        brevo_id: row
            .get::<Option<String>, _>(0)
            .and_then(|id| id.trim().parse::<i64>().ok())
            .filter(|id| *id > 0),
        name: row.get(1),
        subject: nonblank(row.get(2)),
        body: nonblank(row.get(3)),
    }))
}

/// The API key of the dealership's own connected Brevo, if it has one.
async fn dealer_brevo_key(
    state: &FnState,
    organization_id: &str,
) -> Result<Option<String>, Broken> {
    let mut tx = service_tx(state).await?;
    let account: Option<String> = sqlx::query_scalar(
        "select id::text from public.connected_accounts \
         where organization_id = $1::uuid and provider_key = 'brevo' \
           and status = 'CONNECTED' and deleted_at is null \
         order by created_at, id limit 1",
    )
    .bind(organization_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(account) = account else {
        tx.commit().await?;
        return Ok(None);
    };
    let stored = stored_credential(&mut tx, organization_id, &account).await?;
    tx.commit().await?;
    let Some((payload, _)) = stored else {
        return Ok(None);
    };
    Ok(decrypt(state, &payload)?
        .get("api_key")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|key| !key.is_empty())
        .map(str::to_owned))
}

/// The account a send goes through.
enum Route {
    Dealer {
        api_key: String,
        brevo_template_id: i64,
    },
    Platform {
        api_key: String,
        sender_email: String,
        sender_name: String,
        subject: String,
        html: String,
    },
}

impl Route {
    fn sent_via(&self) -> &'static str {
        match self {
            Route::Dealer { .. } => "DEALER",
            Route::Platform { .. } => "PLATFORM",
        }
    }
}

/// Why no route could be chosen.
enum NoRoute {
    /// Platform email would be used, but the template has no body to send.
    NotSendable,
    /// The account this message used before is no longer available, or ours is unset.
    NotConfigured,
}

/// The dealership's own Brevo when it has one and the template has its Brevo id;
/// otherwise ours. `stored` is the account an earlier attempt of this message used.
fn choose_route(
    template: &EmailTemplate,
    dealer_key: Option<String>,
    platform: Option<(String, String)>,
    organization_name: &str,
    variables: &Map<String, Value>,
    stored: Option<&str>,
) -> Result<Route, NoRoute> {
    let dealer = match (dealer_key, template.brevo_id) {
        (Some(api_key), Some(brevo_template_id)) => Some(Route::Dealer {
            api_key,
            brevo_template_id,
        }),
        _ => None,
    };
    if stored == Some("DEALER") || (stored.is_none() && dealer.is_some()) {
        return dealer.ok_or(NoRoute::NotConfigured);
    }
    let body = template.body.as_deref().ok_or(NoRoute::NotSendable)?;
    let (api_key, sender_email) = platform.ok_or(NoRoute::NotConfigured)?;
    let subject = integrations::brevo::render_subject(
        template.subject.as_deref().unwrap_or(&template.name),
        variables,
    );
    Ok(Route::Platform {
        api_key,
        sender_email,
        sender_name: organization_name.chars().take(70).collect(),
        subject: if subject.is_empty() {
            template.name.clone()
        } else {
            subject
        },
        html: integrations::brevo::render_html(body, variables),
    })
}

/// Our Brevo key and sender address, when both are set.
fn platform_account() -> Option<(String, String)> {
    let key = std::env::var("BREVO_API_KEY").ok()?.trim().to_owned();
    let from = std::env::var("MAIL_FROM_EMAIL").ok()?.trim().to_owned();
    (!key.is_empty() && integrations::brevo::valid_email(&from)).then_some((key, from))
}

async fn organization_name(state: &FnState, organization_id: &str) -> Result<String, sqlx::Error> {
    let mut tx = service_tx(state).await?;
    let name: Option<String> =
        sqlx::query_scalar("select name from public.organizations where id = $1::uuid")
            .bind(organization_id)
            .fetch_optional(&mut *tx)
            .await?;
    tx.commit().await?;
    Ok(name.unwrap_or_default())
}

enum Credits {
    Enough,
    Insufficient,
}

async fn check_credits(state: &FnState, organization_id: &str) -> Result<Credits, sqlx::Error> {
    let mut tx = service_tx(state).await?;
    let checked = sqlx::query("select public.check_platform_email_credits($1::uuid, 1)")
        .bind(organization_id)
        .execute(&mut *tx)
        .await;
    match checked {
        Ok(_) => {
            tx.commit().await?;
            Ok(Credits::Enough)
        }
        Err(sqlx::Error::Database(error)) if error.message().contains("INSUFFICIENT_CREDITS") => {
            Ok(Credits::Insufficient)
        }
        Err(error) => Err(error),
    }
}

/// Bills one accepted platform email. A repeat for the same message charges nothing.
async fn charge(state: &FnState, organization_id: &str, message_id: &str) {
    let write = async {
        let mut tx = service_tx(state).await?;
        sqlx::query("select public.charge_platform_email($1::uuid, 'SEND_EMAIL', $2)")
            .bind(organization_id)
            .bind(message_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await
    };
    if let Err(error) = write.await {
        tracing::warn!(%error, message_id, "platform email could not be charged");
    }
}

async fn existing(state: &FnState, input: &Input) -> Result<Option<Existing>, sqlx::Error> {
    let mut tx = service_tx(state).await?;
    let row = sqlx::query(
        "select id::text, status, provider_message_id, template_id, recipient, \
                template_variables, attempt_count, last_attempt_at, sent_via \
         from public.email_messages \
         where organization_id = $1::uuid and application_message_id = $2::uuid",
    )
    .bind(&input.organization_id)
    .bind(&input.idempotency_key)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(row.map(|row| Existing {
        id: row.get(0),
        status: row.get(1),
        provider_message_id: row.get(2),
        template_id: row.get(3),
        recipient: row.get(4),
        variables: row.get(5),
        attempt_count: row.get(6),
        last_attempt_at: row.get(7),
        sent_via: row.get(8),
    }))
}

/// Claims a `RETRY` or stale `PENDING` message for this attempt; `None` when another
/// request claimed it first.
async fn claim(
    state: &FnState,
    existing: &Existing,
    sent_via: &str,
) -> Result<Option<String>, sqlx::Error> {
    let mut tx = service_tx(state).await?;
    let claimed: Option<String> = sqlx::query_scalar(
        "update public.email_messages set status = 'PENDING', error_code = null, \
           error_message = null, attempt_count = $3, last_attempt_at = now(), sent_via = $4 \
         where id = $1::uuid and status = $2 returning id::text",
    )
    .bind(&existing.id)
    .bind(&existing.status)
    .bind(existing.attempt_count + 1)
    .bind(sent_via)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(claimed)
}

enum Created {
    Message(String),
    Duplicate,
    RateLimited,
}

async fn create(
    state: &FnState,
    input: &Input,
    actor: Uuid,
    hash: &str,
    sent_via: &str,
) -> Result<Created, sqlx::Error> {
    let mut tx = service_tx(state).await?;
    let recent: i64 = sqlx::query_scalar(
        "select count(*) from public.email_messages \
         where organization_id = $1::uuid and requested_by = $2 \
           and created_at >= now() - interval '60 seconds'",
    )
    .bind(&input.organization_id)
    .bind(actor)
    .fetch_one(&mut *tx)
    .await?;
    if recent >= 10 {
        tx.commit().await?;
        return Ok(Created::RateLimited);
    }
    let inserted = sqlx::query_scalar::<_, String>(
        "insert into public.email_messages (organization_id, application_message_id, \
           template_id, recipient, requested_by, status, request_hash, template_variables, \
           attempt_count, last_attempt_at, sent_via) \
         values ($1::uuid, $2::uuid, $3, $4, $5, 'PENDING', $6, $7, 1, now(), $8) \
         returning id::text",
    )
    .bind(&input.organization_id)
    .bind(&input.idempotency_key)
    .bind(input.template_id.to_lowercase())
    .bind(input.recipient.to_lowercase())
    .bind(actor)
    .bind(hash)
    .bind(Value::Object(input.variables.clone()))
    .bind(sent_via)
    .fetch_one(&mut *tx)
    .await;
    match inserted {
        Ok(id) => {
            tx.commit().await?;
            Ok(Created::Message(id))
        }
        Err(sqlx::Error::Database(error)) if error.code().as_deref() == Some("23505") => {
            Ok(Created::Duplicate)
        }
        Err(error) => Err(error),
    }
}

async fn queue_retry(state: &FnState, organization_id: &str, message_id: &str, key: &str) {
    let write = async {
        let mut tx = service_tx(state).await?;
        sqlx::query(
            "insert into public.domain_outbox \
               (organization_id, event_type, aggregate_type, aggregate_id, payload) \
             values ($1::uuid, 'email.send.retry', 'email_message', $2::uuid, $3)",
        )
        .bind(organization_id)
        .bind(message_id)
        .bind(json!({ "application_message_id": key }))
        .execute(&mut *tx)
        .await?;
        tx.commit().await
    };
    if let Err(error) = write.await {
        tracing::warn!(%error, "email retry could not be queued");
    }
}

/// The provider answer: `Ok(message id)`, or the HTTP status with Brevo's error code.
/// `Err(None)` means no answer at all.
async fn brevo_send(
    state: &FnState,
    route: &Route,
    input: &Input,
) -> Result<Result<String, (u16, Option<String>)>, ()> {
    let (api_key, payload) = match route {
        Route::Dealer {
            api_key,
            brevo_template_id,
        } => (
            api_key.as_str(),
            json!({
                "to": [{ "email": input.recipient }],
                "templateId": brevo_template_id,
                "params": input.variables,
                "tags": ["go-digital-crm"],
            }),
        ),
        Route::Platform {
            api_key,
            sender_email,
            sender_name,
            subject,
            html,
        } => (
            api_key.as_str(),
            integrations::brevo::html_payload(&integrations::brevo::HtmlEmail {
                api_key,
                recipient: &input.recipient,
                sender_email,
                sender_name,
                subject,
                html,
                tags: &["go-digital-crm", "platform-email"],
                idempotency_key: &input.idempotency_key,
            }),
        ),
    };
    let base = std::env::var("BREVO_API_URL")
        .ok()
        .filter(|url| !url.trim().is_empty())
        .unwrap_or_else(|| "https://api.brevo.com/v3".into());
    let response = state
        .http
        .post(format!("{}/smtp/email", base.trim().trim_end_matches('/')))
        .header("accept", "application/json")
        .header("api-key", api_key)
        .header("idempotency-key", &input.idempotency_key)
        .json(&payload)
        .timeout(PROVIDER_TIMEOUT)
        .send_observed("brevo")
        .await
        .map_err(|_| ())?;
    let status = response.status();
    let body: Option<Value> = response.json::<Value>().await.ok();
    let message_id = body
        .as_ref()
        .and_then(|body| body.get("messageId"))
        .filter(|id| truthy(id))
        .map(|id| match id {
            Value::String(text) => text.clone(),
            other => other.to_string(),
        });
    match message_id {
        Some(id) if status.is_success() => Ok(Ok(id)),
        _ => {
            let code = body
                .as_ref()
                .and_then(|body| body.get("code"))
                .filter(|code| !code.is_null())
                .map(|code| match code {
                    Value::String(text) => text.clone(),
                    other => other.to_string(),
                });
            Ok(Err((status.as_u16(), code)))
        }
    }
}

async fn send_email(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(refused) = post_only(&request, &request_id) {
        return refused;
    }
    let mut active: Option<(String, String, String)> = None;
    match run(&state, &request, &mut active).await {
        Ok(response) => response,
        Err(Broken) => match active {
            Some((message_id, organization_id, key)) => {
                let marked = async {
                    let mut tx = service_tx(&state).await?;
                    sqlx::query(
                        "update public.email_messages set status = 'RETRY', \
                           error_code = 'EMAIL_SEND_RESULT_UNKNOWN' where id = $1::uuid",
                    )
                    .bind(&message_id)
                    .execute(&mut *tx)
                    .await?;
                    tx.commit().await
                };
                let _ = marked.await;
                queue_retry(&state, &organization_id, &message_id, &key).await;
                ok(
                    json!({
                        "message_id": message_id,
                        "provider_message_id": null,
                        "status": "RETRY",
                        "duplicate": false,
                    }),
                    ACCEPTED,
                    &request_id,
                )
            }
            None => fail(
                "EMAIL_SEND_FAILED",
                "The email could not be sent. Use the reference ID when contacting support.",
                StatusCode::INTERNAL_SERVER_ERROR,
                &request_id,
            ),
        },
    }
}

async fn run(
    state: &FnState,
    request: &FnRequest,
    active: &mut Option<(String, String, String)>,
) -> Result<Response, Broken> {
    let request_id: &RequestId = &request.request_id;
    let body = json_body(&request.body).ok_or(Broken)?;
    let Ok(input) = input(&body) else {
        return Ok(fail(
            "INVALID_PAYLOAD",
            "Email request is invalid.",
            StatusCode::UNPROCESSABLE_ENTITY,
            request_id,
        ));
    };
    let Some(user) = auth_user(state, request).await else {
        return Ok(unauthenticated(request_id));
    };
    let permitted = rpc(
        state,
        request,
        "authorize_action",
        json!({
            "target_organization_id": input.organization_id,
            "target_permission": "email.send",
            "target_branch_id": null,
        }),
    )
    .await;
    if !permitted.as_ref().is_ok_and(truthy) {
        return Ok(fail(
            "PERMISSION_DENIED",
            "You cannot send this email.",
            StatusCode::FORBIDDEN,
            request_id,
        ));
    }
    // A failed lookup reads as "not approved".
    let Some(template) = approved_template(state, &input).await.ok().flatten() else {
        return Ok(fail(
            "EMAIL_TEMPLATE_NOT_APPROVED",
            "Select an approved transactional email template.",
            StatusCode::UNPROCESSABLE_ENTITY,
            request_id,
        ));
    };
    let hash = request_hash(&input);
    // A failed lookup read as "no earlier message".
    let earlier = existing(state, &input).await.ok().flatten();
    let dealer_key = dealer_brevo_key(state, &input.organization_id).await?;
    let organization_name = organization_name(state, &input.organization_id).await?;
    let route = match choose_route(
        &template,
        dealer_key,
        platform_account(),
        &organization_name,
        &input.variables,
        earlier.as_ref().and_then(|e| e.sent_via.as_deref()),
    ) {
        Ok(route) => route,
        Err(NoRoute::NotSendable) => {
            return Ok(fail(
                "EMAIL_TEMPLATE_NOT_SENDABLE",
                "This template has no email body. Add one, or connect your own Brevo and \
                 approve the template with its Brevo template ID.",
                StatusCode::UNPROCESSABLE_ENTITY,
                request_id,
            ));
        }
        Err(NoRoute::NotConfigured) => {
            return Ok(fail(
                "EMAIL_PROVIDER_NOT_CONFIGURED",
                "Transactional email is not configured.",
                StatusCode::SERVICE_UNAVAILABLE,
                request_id,
            ));
        }
    };
    let mut message: Option<String> = None;
    if let Some(existing) = earlier {
        if !existing.same_request(&input) {
            return Ok(fail(
                "IDEMPOTENCY_PAYLOAD_MISMATCH",
                "This email key was already used for a different request.",
                StatusCode::CONFLICT,
                request_id,
            ));
        }
        let stale_pending = existing.status == "PENDING"
            && existing
                .last_attempt_at
                .is_some_and(|at| at < Utc::now() - chrono::Duration::minutes(2));
        if existing.status == "RETRY" || stale_pending {
            if matches!(route, Route::Platform { .. })
                && matches!(
                    check_credits(state, &input.organization_id).await?,
                    Credits::Insufficient
                )
            {
                return Ok(insufficient_credits(request_id));
            }
            message = claim(state, &existing, route.sent_via())
                .await
                .ok()
                .flatten();
        }
        if message.is_none() {
            return Ok(ok(
                json!({
                    "message_id": existing.id,
                    "provider_message_id": existing.provider_message_id,
                    "status": existing.status,
                    "duplicate": true,
                }),
                ACCEPTED,
                request_id,
            ));
        }
    }
    if message.is_none()
        && matches!(route, Route::Platform { .. })
        && matches!(
            check_credits(state, &input.organization_id).await?,
            Credits::Insufficient
        )
    {
        return Ok(insufficient_credits(request_id));
    }
    let message_id = match message {
        Some(id) => id,
        None => match create(state, &input, user.id, &hash, route.sent_via()).await? {
            Created::Message(id) => id,
            Created::Duplicate => {
                return Ok(ok(
                    json!({ "duplicate": true, "status": "PENDING" }),
                    ACCEPTED,
                    request_id,
                ));
            }
            Created::RateLimited => {
                return Ok(fail(
                    "EMAIL_RATE_LIMITED",
                    "Too many emails were requested. Try again in one minute.",
                    StatusCode::TOO_MANY_REQUESTS,
                    request_id,
                ));
            }
        },
    };
    *active = Some((
        message_id.clone(),
        input.organization_id.clone(),
        input.idempotency_key.clone(),
    ));

    let sent = brevo_send(state, &route, &input)
        .await
        .map_err(|_| Broken)?;
    let provider_message_id = match sent {
        Ok(id) => id,
        Err((status, code)) => {
            let retryable = status == 429 || status >= 500;
            let mut tx = service_tx(state).await?;
            sqlx::query(
                "update public.email_messages set status = $2, error_code = $3, \
                   error_message = 'Transactional email provider rejected the request.' \
                 where id = $1::uuid",
            )
            .bind(&message_id)
            .bind(if retryable { "RETRY" } else { "FAILED" })
            .bind(code.unwrap_or_else(|| status.to_string()))
            .execute(&mut *tx)
            .await?;
            tx.commit().await?;
            if retryable {
                queue_retry(
                    state,
                    &input.organization_id,
                    &message_id,
                    &input.idempotency_key,
                )
                .await;
            }
            *active = None;
            return Ok(ok(
                json!({
                    "message_id": message_id,
                    "provider_message_id": null,
                    "status": if retryable { "RETRY" } else { "FAILED" },
                    "duplicate": false,
                }),
                if retryable {
                    ACCEPTED
                } else {
                    StatusCode::UNPROCESSABLE_ENTITY
                },
                request_id,
            ));
        }
    };
    let mut tx = service_tx(state).await?;
    sqlx::query(
        "update public.email_messages set status = 'ACCEPTED', provider_message_id = $2, \
           accepted_at = now(), error_code = null, error_message = null where id = $1::uuid",
    )
    .bind(&message_id)
    .bind(&provider_message_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    if matches!(route, Route::Platform { .. }) {
        charge(state, &input.organization_id, &message_id).await;
    }
    audit(
        state,
        &input.organization_id,
        user.id,
        "email.accepted",
        ("email_message", &message_id),
        request_id,
        json!({ "template_id": input.template_id, "sent_via": route.sent_via() }),
    )
    .await;
    *active = None;
    Ok(ok(
        json!({
            "message_id": message_id,
            "application_message_id": input.idempotency_key,
            "provider_message_id": provider_message_id,
            "status": "ACCEPTED",
            "duplicate": false,
        }),
        ACCEPTED,
        request_id,
    ))
}

fn insufficient_credits(request_id: &RequestId) -> Response {
    fail(
        "INSUFFICIENT_CREDITS",
        "Not enough Credits to send this email. Add Credits, or connect your own Brevo \
         under Integrations to send at no credit cost.",
        StatusCode::CONFLICT,
        request_id,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn body() -> Value {
        json!({
            "organization_id": "c55ef8d7-eda8-434d-911b-7927d38ce6e3",
            "recipient": "Ravi@Example.in",
            "template_id": "5a4d8e7b-23c6-4c4f-9a3e-0e1f4b3c2d10",
            "variables": { "name": "Ravi", "model": "City" },
            "idempotency_key": "a63c5607-ff04-4d58-9ae8-51dc23c6f100",
        })
    }

    #[test]
    fn reads_the_request() {
        assert!(input(&body()).is_ok());
        for (key, value) in [
            ("recipient", json!(" ravi@example.in")),
            ("template_id", json!(12)),
            ("template_id", json!("12")),
            ("variables", json!({ "n": 1 })),
            ("variables", json!({ "n": "x".repeat(2001) })),
            ("variables", json!([])),
            ("idempotency_key", json!("nope")),
        ] {
            let mut bad = body();
            bad[key] = value;
            assert!(input(&bad).is_err(), "{key}");
        }
        let mut many = body();
        many["variables"] = Value::Object((0..101).map(|i| (i.to_string(), json!("v"))).collect());
        assert!(input(&many).is_err());
    }

    #[test]
    fn a_repeat_matches_the_stored_fields() {
        let input = input(&body()).ok();
        let Some(input) = input else {
            panic!("valid body")
        };
        let stored = Existing {
            id: "m".into(),
            status: "ACCEPTED".into(),
            provider_message_id: None,
            template_id: "5A4D8E7B-23C6-4C4F-9A3E-0E1F4B3C2D10".into(),
            recipient: "ravi@example.in".into(),
            variables: json!({ "model": "City", "name": "Ravi" }),
            attempt_count: 1,
            last_attempt_at: None,
            sent_via: None,
        };
        assert!(stored.same_request(&input));
        let other = Existing {
            variables: json!({ "model": "Elevate", "name": "Ravi" }),
            ..stored
        };
        assert!(!other.same_request(&input));
        assert_eq!(request_hash(&input), request_hash(&input));
    }

    fn template(brevo_id: Option<i64>, body: Option<&str>) -> EmailTemplate {
        EmailTemplate {
            brevo_id,
            name: "Booking confirmed".into(),
            subject: Some("Your {{model}} booking".into()),
            body: body.map(str::to_owned),
        }
    }

    fn vars() -> Map<String, Value> {
        json!({ "model": "City" })
            .as_object()
            .cloned()
            .unwrap_or_default()
    }

    fn platform() -> Option<(String, String)> {
        Some(("pk".into(), "no-reply@dealercrm.in".into()))
    }

    #[test]
    fn the_dealership_brevo_goes_first() {
        let route = choose_route(
            &template(Some(7), Some("Hi")),
            Some("dk".into()),
            platform(),
            "Royal Honda",
            &vars(),
            None,
        );
        assert!(matches!(
            route,
            Ok(Route::Dealer {
                brevo_template_id: 7,
                ..
            })
        ));
    }

    #[test]
    fn without_its_own_brevo_ours_sends_the_crm_body() {
        let route = choose_route(
            &template(Some(7), Some("Hi {{model}}")),
            None,
            platform(),
            "Royal Honda",
            &vars(),
            None,
        );
        let Ok(Route::Platform {
            subject,
            html,
            sender_name,
            ..
        }) = route
        else {
            panic!("platform route")
        };
        assert_eq!(subject, "Your City booking");
        assert!(html.contains("Hi City"));
        assert_eq!(sender_name, "Royal Honda");
    }

    #[test]
    fn a_template_without_its_brevo_id_goes_on_ours() {
        let route = choose_route(
            &template(None, Some("Hi")),
            Some("dk".into()),
            platform(),
            "R",
            &vars(),
            None,
        );
        assert!(matches!(route, Ok(Route::Platform { .. })));
    }

    #[test]
    fn no_body_and_no_dealer_route_is_not_sendable() {
        let route = choose_route(&template(None, None), None, platform(), "R", &vars(), None);
        assert!(matches!(route, Err(NoRoute::NotSendable)));
    }

    #[test]
    fn a_retry_keeps_the_account_it_used() {
        let gone = choose_route(
            &template(Some(7), Some("Hi")),
            None,
            platform(),
            "R",
            &vars(),
            Some("DEALER"),
        );
        assert!(matches!(gone, Err(NoRoute::NotConfigured)));
        let ours = choose_route(
            &template(Some(7), Some("Hi")),
            Some("dk".into()),
            platform(),
            "R",
            &vars(),
            Some("PLATFORM"),
        );
        assert!(matches!(ours, Ok(Route::Platform { .. })));
    }
}
