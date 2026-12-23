//! Alerts for the dealership's own admins (migration 202612240004). Every five minutes the
//! database compares what is broken now with what it already announced; every minute the
//! emails it queued for serious problems go out from the platform account, never charged.

use std::sync::Arc;

use chrono::{Timelike, Utc};
use jobs::JobCtx;
use serde_json::{Value, json};

use crate::deps::Deps;
use crate::tasks::StepResult;
use crate::tasks::report_email::{Queue, send_queue};

const ALERTS: Queue = Queue {
    claim: "claim_admin_alert_emails",
    complete: "complete_admin_alert_email",
    id_arg: "target_email_id",
    sender_name: "Go Digital CRM alerts",
    tag: "admin-alert",
};

pub async fn run(ctx: &JobCtx, deps: &Arc<Deps>) -> StepResult {
    let mut found = Value::Null;
    if Utc::now().minute() % 5 == 2 {
        found = ctx
            .rpc("detect_admin_incidents", json!({}))
            .await
            .map_err(|error| error.to_string())?;
    }
    let mail = send_queue(ctx, deps, &ALERTS).await?;
    Ok(json!({ "found": found, "mail": mail }))
}
