//! AI voice escalation step of the per-minute pass. Port of
//! `trigger/ai-voice-escalation.ts`: claim escalations, prepare and authorise each
//! (credits are reserved by the database), hand the call to the voice gateway, then
//! complete. A gateway acceptance is never retried: if completing it fails, it is
//! recovered so the customer is not called twice.

use platform::outbound::ObservedSend;
use std::time::Duration;

use jobs::JobCtx;
use platform::config::optional;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::deps::{Failure, stored_code, worker_id};
use crate::tasks::{StepResult, truthy};

#[derive(Deserialize)]
struct Claimed {
    id: Uuid,
    lease_token: String,
}

#[derive(Deserialize, Default)]
struct Prepared {
    #[serde(default)]
    eligible: bool,
    organization_id: Option<String>,
    call_id: Option<String>,
    lead_id: Option<String>,
    external_agent_id: Option<String>,
    language: Option<String>,
    credit_cost: Option<f64>,
    customer_phone: Option<String>,
    idempotency_key: Option<String>,
    context: Option<Value>,
}

#[derive(Deserialize, Default)]
struct Authorization {
    #[serde(default)]
    authorized: bool,
    reservation_id: Option<String>,
}

fn required(name: &str) -> Result<String, Failure> {
    optional(name).ok_or_else(|| format!("{name}_MISSING"))
}

fn present(value: &Option<String>) -> bool {
    value.as_deref().is_some_and(|text| !text.is_empty())
}

enum Outcome {
    Dispatched,
    Skipped,
}

/// The gateway accepted the call: from here a failure is recovered, never retried.
struct Accepted {
    provider_call_id: String,
    reservation_id: String,
}

async fn escalate(ctx: &JobCtx, job: &Claimed) -> Result<Outcome, (Failure, Option<Accepted>)> {
    let lease = json!({ "target_job_id": job.id, "target_lease_token": job.lease_token });
    let prepared: Prepared = ctx
        .rpc("prepare_ai_voice_escalation", lease.clone())
        .await
        .map_err(|error| (error.to_string(), None))
        .map(|value| serde_json::from_value(value).unwrap_or_default())?;
    if !prepared.eligible {
        return Ok(Outcome::Skipped);
    }
    let valid = present(&prepared.organization_id)
        && present(&prepared.call_id)
        && present(&prepared.external_agent_id)
        && present(&prepared.customer_phone)
        && present(&prepared.idempotency_key)
        && prepared.credit_cost.is_some_and(|cost| cost != 0.0);
    if !valid {
        return Err(("AI_VOICE_PREPARE_INVALID".into(), None));
    }
    let authorization: Authorization = match ctx
        .rpc("authorize_ai_voice_escalation", lease.clone())
        .await
    {
        Ok(value) => serde_json::from_value(value).unwrap_or_default(),
        Err(error) if error.to_string().contains("INSUFFICIENT_CREDITS") => {
            return Err(("INSUFFICIENT_CREDITS".into(), None));
        }
        Err(_) => return Err(("AI_VOICE_AUTHORIZATION_FAILED".into(), None)),
    };
    if !authorization.authorized {
        return Ok(Outcome::Skipped);
    }
    let reservation_id = authorization
        .reservation_id
        .filter(|id| !id.is_empty())
        .ok_or_else(|| ("AI_CREDIT_RESERVATION_FAILED".to_owned(), None))?;

    let setup = || -> Result<(String, String, String), Failure> {
        Ok((
            required("PUBLIC_EDGE_FUNCTION_BASE_URL")?,
            required("AI_VOICE_GATEWAY_URL")?,
            required("AI_VOICE_GATEWAY_TOKEN")?,
        ))
    };
    let (callback_base, gateway_url, gateway_token) = setup().map_err(|code| (code, None))?;
    let response = ctx
        .http
        .post(gateway_url)
        .bearer_auth(gateway_token)
        .header(
            "idempotency-key",
            prepared.idempotency_key.as_deref().unwrap_or(""),
        )
        .json(&json!({
            "external_agent_id": prepared.external_agent_id,
            "to": prepared.customer_phone,
            "language": prepared.language,
            "context": prepared.context,
            "metadata": {
                "organization_id": prepared.organization_id,
                "crm_call_id": prepared.call_id,
                "lead_id": prepared.lead_id,
            },
            "callback_url": format!("{}/provider-webhook-ai-voice", callback_base.trim_end_matches('/')),
        }))
        .timeout(Duration::from_secs(30))
        .send_observed("voice-server")
        .await
        .map_err(|_| ("network error".to_owned(), None))?;
    let status = response.status();
    let result: Value = response.json().await.unwrap_or(Value::Null);
    let call_id = result
        .get("call_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty());
    let refused = result.get("accepted") == Some(&Value::Bool(false));
    let Some(call_id) = call_id.filter(|_| status.is_success() && !refused) else {
        let code = if status.as_u16() == 429 {
            "AI_VOICE_RATE_LIMITED"
        } else {
            "AI_VOICE_REJECTED"
        };
        return Err((code.into(), None));
    };
    let accepted = Accepted {
        provider_call_id: call_id.to_owned(),
        reservation_id,
    };
    match ctx
        .rpc(
            "complete_ai_voice_escalation",
            json!({
                "target_job_id": job.id,
                "target_lease_token": job.lease_token,
                "target_provider_call_id": accepted.provider_call_id,
                "target_credit_reservation_id": accepted.reservation_id,
            }),
        )
        .await
    {
        Ok(value) if truthy(&value) => Ok(Outcome::Dispatched),
        _ => Err(("AI_VOICE_LEASE_LOST".into(), Some(accepted))),
    }
}

pub async fn run(ctx: &JobCtx) -> StepResult {
    let rows = ctx
        .rpc(
            "claim_ai_voice_escalations",
            json!({ "target_worker_id": worker_id("ai-voice-escalation"), "target_batch_size": 5 }),
        )
        .await
        .map_err(|error| error.to_string())?;
    let jobs: Vec<Claimed> = match rows {
        Value::Null => Vec::new(),
        other => serde_json::from_value(other).map_err(|error| format!("claim rows: {error}"))?,
    };
    let (mut dispatched, mut skipped, mut retried) = (0, 0, 0);
    for job in &jobs {
        match escalate(ctx, job).await {
            Ok(Outcome::Dispatched) => dispatched += 1,
            Ok(Outcome::Skipped) => skipped += 1,
            Err((_, Some(accepted))) => {
                let recovered = ctx
                    .rpc(
                        "recover_ai_voice_gateway_acceptance",
                        json!({
                            "target_job_id": job.id,
                            "target_provider_call_id": accepted.provider_call_id,
                            "target_credit_reservation_id": accepted.reservation_id,
                        }),
                    )
                    .await;
                if !recovered.as_ref().is_ok_and(truthy) {
                    return Err("AI_VOICE_ACCEPTED_STATE_UNCERTAIN".into());
                }
                dispatched += 1;
            }
            Err((failure, None)) => {
                ctx.rpc(
                    "retry_ai_voice_escalation",
                    json!({
                        "target_job_id": job.id,
                        "target_lease_token": job.lease_token,
                        "target_safe_error_code": stored_code(&failure, "AI_VOICE_GATEWAY_RETRY"),
                    }),
                )
                .await
                .map_err(|error| error.to_string())?;
                retried += 1;
            }
        }
    }
    Ok(
        json!({ "claimed": jobs.len(), "dispatched": dispatched, "skipped": skipped, "retried": retried }),
    )
}
