//! Weekly and monthly report emails (migration 202612090046). Every ten minutes the
//! database queues the sends that are due (Monday 09:00 IST for last week, the 1st for last
//! month); every minute this claims a batch, each already rendered by
//! `render_report_email`, and sends it from the platform account. Our own mail: never
//! charged to the dealership. Off when the Brevo key or the sender address is unset.

use std::sync::Arc;

use chrono::{Timelike, Utc};
use futures::stream::{self, StreamExt};
use integrations::brevo::{self, HtmlEmail, SendFailure};
use jobs::JobCtx;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::deps::Deps;
use crate::tasks::StepResult;

#[derive(Deserialize)]
struct Due {
    id: Uuid,
    recipient: String,
    subject: String,
    html: String,
}

/// Stored code and whether the send is tried again later.
fn failure_code(failure: SendFailure) -> (&'static str, bool) {
    match failure {
        SendFailure::RecipientInvalid => ("RECIPIENT_INVALID", false),
        SendFailure::Network => ("BREVO_UNREACHABLE", true),
        SendFailure::RateLimited => ("BREVO_RATE_LIMITED", true),
        SendFailure::Rejected => ("BREVO_REJECTED", false),
    }
}

/// One kind of our own platform mail: the RPCs that hand it out and take the result back.
pub(super) struct Queue {
    pub claim: &'static str,
    pub complete: &'static str,
    pub id_arg: &'static str,
    pub sender_name: &'static str,
    pub tag: &'static str,
}

const REPORTS: Queue = Queue {
    claim: "claim_report_emails",
    complete: "complete_report_email",
    id_arg: "target_run_id",
    sender_name: "Go Digital CRM reports",
    tag: "report-email",
};

/// The Brevo key and sender address, when platform mail is switched on.
pub(super) fn sender(deps: &Deps) -> Option<(&str, &str)> {
    let key = deps.brevo_api_key.as_deref().map(str::trim)?;
    let from = deps.mail_from_email.as_deref().map(str::trim)?;
    (!key.is_empty() && brevo::valid_email(from)).then_some((key, from))
}

pub async fn run(ctx: &JobCtx, deps: &Arc<Deps>) -> StepResult {
    if sender(deps).is_none() {
        return Ok(json!("skipped"));
    }
    let mut queued = Value::Null;
    if Utc::now().minute() % 10 == 7 {
        queued = ctx
            .rpc("queue_due_report_emails", json!({}))
            .await
            .map_err(|error| error.to_string())?;
        ctx.rpc("recover_report_emails", json!({}))
            .await
            .map_err(|error| error.to_string())?;
    }
    let sent = send_queue(ctx, deps, &REPORTS).await?;
    Ok(json!({ "queued": queued, "mail": sent }))
}

/// Claims a batch, sends it from the platform account and records each result.
pub(super) async fn send_queue(ctx: &JobCtx, deps: &Arc<Deps>, queue: &Queue) -> StepResult {
    let Some((api_key, from)) = sender(deps) else {
        return Ok(json!("skipped"));
    };
    let claimed = ctx
        .rpc(
            queue.claim,
            json!({ "target_batch_size": 20, "target_app_base_url": deps.app_base_url }),
        )
        .await
        .map_err(|error| error.to_string())?;
    let due: Vec<Due> = match claimed {
        Value::Null => Vec::new(),
        other => serde_json::from_value(other).map_err(|error| format!("claim rows: {error}"))?,
    };
    let sends: Vec<(Uuid, String, String, String)> = due
        .into_iter()
        .map(|row| (row.id, row.recipient, row.subject, row.html))
        .collect();
    let claimed_count = sends.len();
    let outcomes: Vec<(Uuid, Result<String, SendFailure>)> = stream::iter(sends)
        .map(
            |(id, recipient, subject, html): (Uuid, String, String, String)| async move {
                let key = format!("{}-{id}", queue.tag);
                let email = HtmlEmail {
                    api_key,
                    recipient: &recipient,
                    sender_email: from,
                    sender_name: queue.sender_name,
                    subject: &subject,
                    html: &html,
                    tags: &["go-digital-crm", queue.tag],
                    idempotency_key: &key,
                };
                (
                    id,
                    brevo::send_html(&ctx.http, &deps.brevo_base_url, &email).await,
                )
            },
        )
        .buffer_unordered(4)
        .collect()
        .await;

    let mut sent = 0;
    let mut failed = Vec::new();
    for (id, outcome) in outcomes {
        let mut args = match outcome {
            Ok(message_id) => {
                sent += 1;
                json!({ "target_message_id": message_id })
            }
            Err(failure) => {
                let (code, retryable) = failure_code(failure);
                failed.push(code);
                json!({ "target_error": code, "target_retryable": retryable })
            }
        };
        args[queue.id_arg] = json!(id);
        ctx.rpc(queue.complete, args)
            .await
            .map_err(|error| error.to_string())?;
    }
    failed.sort_unstable();
    failed.dedup();
    Ok(json!({ "claimed": claimed_count, "sent": sent, "failures": failed }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_temporary_failures_are_retried() {
        assert_eq!(
            failure_code(SendFailure::Network),
            ("BREVO_UNREACHABLE", true)
        );
        assert_eq!(
            failure_code(SendFailure::RateLimited),
            ("BREVO_RATE_LIMITED", true)
        );
        assert!(!failure_code(SendFailure::Rejected).1);
        assert!(!failure_code(SendFailure::RecipientInvalid).1);
    }
}
