//! Browser push for notification-centre alerts. Each minute: claim the alerts created in
//! the last 15 minutes (claim_push_notifications already drops muted types, inactive
//! users and users with no registered browser), send one FCM push per device, and revoke
//! the tokens FCM reports as unregistered. Off when Firebase or APP_BASE_URL is unset.

use std::collections::HashSet;
use std::sync::Arc;

use futures::stream::{self, StreamExt};
use integrations::fcm::{Push, SendError};
use jobs::JobCtx;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::deps::Deps;
use crate::tasks::StepResult;

/// Resource types the CRM can open from a link (src/lib/navigation/record-links.ts).
const OPENABLE: [&str; 19] = [
    "lead",
    "customer",
    "followup",
    "stock_order",
    "finance_case",
    "insurance_case",
    "rto_case",
    "delivery_case",
    "exchange_case",
    "customer_care_case",
    "care_call",
    "accessory_job",
    "accessory_order",
    "accessory_sale",
    "social_post_group",
    "marketing_approval",
    "marketing_source_alert",
    "social_comment",
    "approval",
];

#[derive(Deserialize)]
struct Due {
    id: Uuid,
    event_type: String,
    title: String,
    body: String,
    resource_type: Option<String>,
    resource_id: Option<Uuid>,
    tokens: Vec<String>,
}

/// `{base}/?open=lead:<uuid>`; the home page signs the user in and routes to the record.
pub fn push_link(base: &str, resource_type: Option<&str>, resource_id: Option<Uuid>) -> String {
    match (resource_type, resource_id) {
        (Some(kind), Some(id)) if OPENABLE.contains(&kind) => format!("{base}/?open={kind}:{id}"),
        _ => format!("{base}/"),
    }
}

pub async fn run(ctx: &JobCtx, deps: &Arc<Deps>) -> StepResult {
    let (Some(fcm), Some(base)) = (deps.fcm.as_ref(), deps.app_base_url.as_deref()) else {
        return Ok(json!("skipped"));
    };
    let claimed = ctx
        .rpc(
            "claim_push_notifications",
            json!({ "target_batch_size": 200 }),
        )
        .await
        .map_err(|error| error.to_string())?;
    let due: Vec<Due> = match claimed {
        Value::Null => Vec::new(),
        other => serde_json::from_value(other).map_err(|error| format!("claim rows: {error}"))?,
    };
    let sends: Vec<(String, String, usize)> = due
        .iter()
        .enumerate()
        .flat_map(|(index, row)| {
            let link = push_link(base, row.resource_type.as_deref(), row.resource_id);
            row.tokens
                .iter()
                .map(move |token| (token.clone(), link.clone(), index))
        })
        .collect();
    let due_ref = &due;
    let outcomes: Vec<(String, Result<(), SendError>)> = stream::iter(sends)
        .map(|(token, link, index): (String, String, usize)| async move {
            let row = &due_ref[index];
            let id = row.id.to_string();
            let push = Push {
                title: &row.title,
                body: &row.body,
                link: &link,
                notification_id: &id,
                event_type: &row.event_type,
            };
            let outcome = fcm.send(&ctx.http, &token, &push).await;
            (token, outcome)
        })
        .buffer_unordered(8)
        .collect()
        .await;

    let mut sent = 0;
    let mut failed = Vec::new();
    let mut dead = HashSet::new();
    for (token, outcome) in outcomes {
        match outcome {
            Ok(()) => sent += 1,
            Err(SendError::Unregistered) => {
                dead.insert(token);
            }
            Err(SendError::Failed(code)) => failed.push(code),
        }
    }
    let dead: Vec<String> = dead.into_iter().collect();
    if !dead.is_empty() {
        ctx.rpc(
            "revoke_push_tokens",
            json!({ "target_tokens": dead, "target_reason": "UNREGISTERED" }),
        )
        .await
        .map_err(|error| error.to_string())?;
    }
    failed.sort();
    failed.dedup();
    Ok(json!({
        "notifications": due.len(),
        "sent": sent,
        "revoked": dead.len(),
        "failures": failed,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links_open_known_records_only() {
        let id = Uuid::nil();
        assert_eq!(
            push_link("https://crm.example", Some("lead"), Some(id)),
            format!("https://crm.example/?open=lead:{id}")
        );
        assert_eq!(
            push_link(
                "https://crm.example",
                Some("vehicle_catalog_entries"),
                Some(id)
            ),
            "https://crm.example/"
        );
        assert_eq!(
            push_link("https://crm.example", None, None),
            "https://crm.example/"
        );
    }
}
