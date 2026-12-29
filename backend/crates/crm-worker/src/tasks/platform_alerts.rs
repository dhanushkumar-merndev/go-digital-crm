//! My Alerts for the Super Admin (migration 202612280013). Every five minutes the database compares
//! which dealerships need attention now with what it already told; every minute the emails it queued
//! go out from the platform account.

use std::sync::Arc;

use chrono::{Timelike, Utc};
use jobs::JobCtx;
use serde_json::{Value, json};

use crate::deps::Deps;
use crate::tasks::StepResult;
use crate::tasks::report_email::{Queue, send_queue};

const EMAILS: Queue = Queue {
    claim: "claim_platform_emails",
    complete: "complete_platform_email",
    id_arg: "target_email_id",
    sender_name: "Go Digital CRM",
    tag: "platform-alert",
};

pub async fn run(ctx: &JobCtx, deps: &Arc<Deps>) -> StepResult {
    let mut found = Value::Null;
    if Utc::now().minute() % 5 == 4 {
        found = ctx
            .rpc("detect_platform_incidents", json!({}))
            .await
            .map_err(|error| error.to_string())?;
    }
    let mail = send_queue(ctx, deps, &EMAILS).await?;
    Ok(json!({ "found": found, "mail": mail }))
}
