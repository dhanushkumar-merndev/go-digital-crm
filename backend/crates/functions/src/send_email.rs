//! `send-email`: one approved Brevo transactional template to one recipient, for a user
//! with `email.send`. The caller's `idempotency_key` names the message: a repeat returns
//! the stored outcome, a `RETRY` (or a `PENDING` attempt older than two minutes) is
//! claimed and sent again, and the same key also goes to Brevo so it never sends twice.
//! A result that is not known (the provider call failed midway) is stored as `RETRY`
//! and handed to the outbox retry.
//!
//! The Brevo base URL comes from `BREVO_API_URL` (the real host by default).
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
    template_id: i64,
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
    let template_id = check::int_field(object, "template_id")?;
    if template_id <= 0 {
        return Err(Invalid);
    }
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
            "template_id": input.template_id,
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
}

impl Existing {
    fn same_request(&self, input: &Input) -> bool {
        self.template_id == input.template_id.to_string()
            && self.recipient == input.recipient.to_lowercase()
            && self.variables == Value::Object(input.variables.clone())
    }
}

async fn approved_template(state: &FnState, input: &Input) -> Result<bool, sqlx::Error> {
    let mut tx = service_tx(state).await?;
    let count: i64 = sqlx::query_scalar(
        "select count(*) from (select 1 from public.templates \
          where organization_id = $1::uuid and channel = 'EMAIL' and provider_template_id = $2 \
            and status = 'APPROVED' limit 2) t",
    )
    .bind(&input.organization_id)
    .bind(input.template_id.to_string())
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    // `maybeSingle`: two matches are an error, read as "not approved".
    Ok(count == 1)
}

async fn existing(state: &FnState, input: &Input) -> Result<Option<Existing>, sqlx::Error> {
    let mut tx = service_tx(state).await?;
    let row = sqlx::query(
        "select id::text, status, provider_message_id, template_id, recipient, \
                template_variables, attempt_count, last_attempt_at \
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
    }))
}

/// Claims a `RETRY` or stale `PENDING` message for this attempt; `None` when another
/// request claimed it first.
async fn claim(state: &FnState, existing: &Existing) -> Result<Option<String>, sqlx::Error> {
    let mut tx = service_tx(state).await?;
    let claimed: Option<String> = sqlx::query_scalar(
        "update public.email_messages set status = 'PENDING', error_code = null, \
           error_message = null, attempt_count = $3, last_attempt_at = now() \
         where id = $1::uuid and status = $2 returning id::text",
    )
    .bind(&existing.id)
    .bind(&existing.status)
    .bind(existing.attempt_count + 1)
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
           attempt_count, last_attempt_at) \
         values ($1::uuid, $2::uuid, $3, $4, $5, 'PENDING', $6, $7, 1, now()) returning id::text",
    )
    .bind(&input.organization_id)
    .bind(&input.idempotency_key)
    .bind(input.template_id.to_string())
    .bind(input.recipient.to_lowercase())
    .bind(actor)
    .bind(hash)
    .bind(Value::Object(input.variables.clone()))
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
    api_key: &str,
    input: &Input,
) -> Result<Result<String, (u16, Option<String>)>, ()> {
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
        .json(&json!({
            "to": [{ "email": input.recipient }],
            "templateId": input.template_id,
            "params": input.variables,
            "tags": ["go-digital-crm"],
        }))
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
    let Some(api_key) = std::env::var("BREVO_API_KEY")
        .ok()
        .map(|key| key.trim().to_owned())
        .filter(|key| !key.is_empty())
    else {
        return Ok(fail(
            "EMAIL_PROVIDER_NOT_CONFIGURED",
            "Transactional email is not configured.",
            StatusCode::SERVICE_UNAVAILABLE,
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
    // A failed lookup read as "not approved" in the TS.
    if !approved_template(state, &input).await.unwrap_or(false) {
        return Ok(fail(
            "EMAIL_TEMPLATE_NOT_APPROVED",
            "Select an approved transactional email template.",
            StatusCode::UNPROCESSABLE_ENTITY,
            request_id,
        ));
    }
    let hash = request_hash(&input);
    // A failed lookup read as "no earlier message".
    let mut message: Option<String> = None;
    if let Some(existing) = existing(state, &input).await.ok().flatten() {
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
            message = claim(state, &existing).await.ok().flatten();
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
    let message_id = match message {
        Some(id) => id,
        None => match create(state, &input, user.id, &hash).await? {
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

    let sent = brevo_send(state, &api_key, &input)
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
    audit(
        state,
        &input.organization_id,
        user.id,
        "email.accepted",
        ("email_message", &message_id),
        request_id,
        json!({ "template_id": input.template_id }),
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

#[cfg(test)]
mod tests {
    use super::*;

    fn body() -> Value {
        json!({
            "organization_id": "c55ef8d7-eda8-434d-911b-7927d38ce6e3",
            "recipient": "Ravi@Example.in",
            "template_id": 12,
            "variables": { "name": "Ravi", "model": "City" },
            "idempotency_key": "a63c5607-ff04-4d58-9ae8-51dc23c6f100",
        })
    }

    #[test]
    fn reads_the_request() {
        assert!(input(&body()).is_ok());
        for (key, value) in [
            ("recipient", json!(" ravi@example.in")),
            ("template_id", json!(0)),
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
            template_id: "12".into(),
            recipient: "ravi@example.in".into(),
            variables: json!({ "model": "City", "name": "Ravi" }),
            attempt_count: 1,
            last_attempt_at: None,
        };
        assert!(stored.same_request(&input));
        let other = Existing {
            variables: json!({ "model": "Elevate", "name": "Ravi" }),
            ..stored
        };
        assert!(!other.same_request(&input));
        assert_eq!(request_hash(&input), request_hash(&input));
    }
}
