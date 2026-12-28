//! Business Owner alerts and the daily picture email (migration 202612280004). Every fifteen
//! minutes the database works out what is new for each owner; every minute the emails it
//! queued go out from the platform account. Our own mail: never charged to the dealership.

use std::sync::Arc;

use chrono::{Timelike, Utc};
use jobs::JobCtx;
use serde_json::{Value, json};

use crate::deps::Deps;
use crate::tasks::StepResult;
use crate::tasks::report_email::{Queue, send_queue};

const OWNER_MAIL: Queue = Queue {
    claim: "claim_owner_emails",
    complete: "complete_owner_email",
    id_arg: "target_email_id",
    sender_name: "Go Digital CRM",
    tag: "owner-email",
};

pub async fn run(ctx: &JobCtx, deps: &Arc<Deps>) -> StepResult {
    let mut found = Value::Null;
    if Utc::now().minute() % 15 == 6 {
        found = ctx
            .rpc("run_owner_alerts", json!({}))
            .await
            .map_err(|error| error.to_string())?;
    }
    let mail = send_queue(ctx, deps, &OWNER_MAIL).await?;
    Ok(json!({ "found": found, "mail": mail }))
}
