//! Every task the worker runs, registered against `jobs::spec::TASKS`.

use std::sync::Arc;
use std::time::Duration;

use jobs::{ClaimedJob, JobCtx, JobError, JobResult, Registry};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::deps::{Deps, Failure};

pub mod admin_alerts;
pub mod ai_brand_guide;
pub mod ai_call;
pub mod ai_image;
pub mod email_account;
pub mod google_ads;
pub mod marketing;
pub mod meta_ads;
pub mod minute;
pub mod outbox;
pub mod owner_desk;
pub mod platform_alerts;
pub mod portal_inbox;
pub mod provider_events;
pub mod push;
pub mod recording;
pub mod report;
pub mod report_email;
pub mod retention;
pub mod social_comments;
pub mod voice_escalation;

/// One step of a pass: its result, or the failure text reported in its place.
pub type StepResult = Result<Value, Failure>;

/// `Promise.allSettled` reporting: a failed step shows `{ failed: reason }`.
pub fn settle(result: StepResult) -> Value {
    result.unwrap_or_else(|failure| json!({ "failed": failure }))
}

/// JavaScript truthiness of an RPC result (`if (!data) throw ...`).
pub fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().is_some_and(|n| n != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

pub fn registry(deps: Arc<Deps>) -> Registry {
    let mut registry = Registry::default();
    {
        let deps = Arc::clone(&deps);
        registry.register("minute-dispatch", move |ctx, _job| {
            let deps = Arc::clone(&deps);
            async move { minute::run(&ctx, &deps).await }
        });
    }
    {
        let deps = Arc::clone(&deps);
        registry.register("retention-purge", move |ctx, _job| {
            let deps = Arc::clone(&deps);
            async move { retention::run(&ctx, &deps).await }
        });
    }
    {
        let deps = Arc::clone(&deps);
        registry.register("provider-recording-ingest", move |ctx, job| {
            let deps = Arc::clone(&deps);
            async move { recording::run(&ctx, &deps, &job).await }
        });
    }
    {
        let deps = Arc::clone(&deps);
        registry.register("provider-event-dispatch-now", move |ctx, job| {
            let deps = Arc::clone(&deps);
            async move { provider_events::run_now(&ctx, &deps, &job).await }
        });
    }
    {
        let deps = Arc::clone(&deps);
        // `request_report_export` queues this so the file is ready in seconds, not on the next
        // minute pass (which still sweeps up anything left queued).
        registry.register("report-export-now", move |ctx, _job| {
            let deps = Arc::clone(&deps);
            async move { report::run(&ctx, &deps).await.map_err(JobError::retry) }
        });
    }
    {
        let deps = Arc::clone(&deps);
        registry.register("portal-inbox-sync", move |ctx, job| {
            let deps = Arc::clone(&deps);
            async move { portal_inbox::run(&ctx, &deps, &job).await }
        });
    }
    {
        let deps = Arc::clone(&deps);
        registry.register("meta-ads-sync", move |ctx, job| {
            let deps = Arc::clone(&deps);
            async move { meta_ads::run(&ctx, &deps, &job).await }
        });
    }
    {
        let deps = Arc::clone(&deps);
        registry.register("google-ads-sync", move |ctx, job| {
            let deps = Arc::clone(&deps);
            async move { google_ads::run(&ctx, &deps, &job).await }
        });
    }
    registry.register("lead-bulk-import", |ctx, job| async move {
        lead_bulk_import(&ctx, &job).await
    });
    registry
}

fn valid_uuid(value: &str) -> Option<Uuid> {
    // The TS regex: RFC 4122 variant, version 1 to 8.
    let id = Uuid::parse_str(value).ok()?;
    let version_ok = (1..=8).contains(&id.get_version_num());
    let variant_ok = id.get_variant() == uuid::Variant::RFC4122;
    (version_ok && variant_ok && value.len() == 36).then_some(id)
}

/// `trigger/lead-bulk-import.ts`: the import is processed in the database; on failure
/// the import is marked for retry and the job is retried.
async fn lead_bulk_import(ctx: &JobCtx, job: &ClaimedJob) -> JobResult {
    let import_id = job
        .payload
        .get("importId")
        .and_then(Value::as_str)
        .and_then(valid_uuid)
        .ok_or_else(|| JobError::permanent("LEAD_BULK_IMPORT_ID_INVALID"))?;
    match ctx
        .rpc(
            "process_lead_bulk_import",
            json!({ "target_import_id": import_id }),
        )
        .await
    {
        Ok(data) => Ok(data),
        Err(error) => {
            ctx.rpc(
                "retry_lead_bulk_import",
                json!({
                    "target_import_id": import_id,
                    "target_safe_error_code": "BULK_IMPORT_PROCESSING_RETRY",
                }),
            )
            .await?;
            Err(error)
        }
    }
}

/// `auto-call-dialer.ts`: the dispatcher function runs only when someone has Auto call
/// on, or a dialled job may need its timeout sweep.
pub async fn auto_call(ctx: &JobCtx) -> StepResult {
    let mut tx = ctx.service_tx().await.map_err(|error| error.to_string())?;
    let active: bool = sqlx::query_scalar(
        "select exists (select 1 from public.auto_call_dialers \
                         where enabled and paused_reason is null) \
             or exists (select 1 from public.auto_call_campaigns \
                         where status = 'RUNNING') \
             or exists (select 1 from public.auto_call_jobs \
                         where status in ('DIALING', 'IN_CALL'))",
    )
    .fetch_one(&mut *tx)
    .await
    .map_err(|error| error.to_string())?;
    tx.commit().await.map_err(|error| error.to_string())?;
    if !active {
        return Ok(json!({ "skipped": "NO_ACTIVE_DIALERS" }));
    }
    ctx.call_function("auto-call-dispatch", &json!({}), Duration::from_secs(50))
        .await
        .map_err(|error| match error {
            JobError::Retry(text) | JobError::Permanent(text) => text
                .rsplit(": ")
                .next()
                .unwrap_or("AUTO_CALL_DISPATCH_FAILED")
                .to_owned(),
        })
}

pub async fn support_session_expiry(ctx: &JobCtx) -> StepResult {
    let data = ctx
        .rpc("expire_support_sessions", json!({}))
        .await
        .map_err(|error| error.to_string())?;
    Ok(json!({ "expired_sessions": if data.is_null() { json!(0) } else { data } }))
}

/// Finished calls on the built-in voice server (staff click-to-call, incoming IVR, voicemail,
/// AI agent on an incoming call) become CRM call rows with the lead matched by number.
/// See `backend/db/platform/96_voice_calls.sql`.
pub async fn voice_call_sync(ctx: &JobCtx) -> StepResult {
    ctx.rpc("sync_voice_server_calls", json!({ "target_limit": 200 }))
        .await
        .map_err(|error| error.to_string())
}

/// Credits a Super Admin allocated with an end date are reversed once it passes (the
/// unspent part, never more than the balance). Append-only; see
/// `backend/db/migrations/202612070004_super_admin_commercial.sql`.
pub async fn credit_expiry(ctx: &JobCtx) -> StepResult {
    let data = ctx
        .rpc("expire_platform_credits", json!({}))
        .await
        .map_err(|error| error.to_string())?;
    Ok(json!({ "expired_allocations": if data.is_null() { json!(0) } else { data } }))
}

/// Once a month each dealership gets the Credits its plan promises (migration 202612280010). The
/// database keeps one grant per dealership and month, so asking again adds nothing.
/// Bills appear 10 days before they are due; the Business Owner is reminded, never blocked.
pub async fn platform_bills(ctx: &JobCtx) -> StepResult {
    let made = ctx
        .rpc("make_platform_bills", json!({}))
        .await
        .map_err(|error| error.to_string())?;
    let reminded = ctx
        .rpc("remind_platform_bills", json!({}))
        .await
        .map_err(|error| error.to_string())?;
    Ok(json!({ "made": made, "reminded": reminded }))
}

pub async fn plan_credits(ctx: &JobCtx) -> StepResult {
    ctx.rpc("grant_monthly_plan_credits", json!({}))
        .await
        .map_err(|error| error.to_string())
}

/// Counts the work done in each module today and yesterday (migration 202612280010).
pub async fn module_usage(ctx: &JobCtx) -> StepResult {
    ctx.rpc("record_module_usage", json!({}))
        .await
        .map_err(|error| error.to_string())
}

/// Asks whoever ordered a car whether it has arrived, on its expected date and again two
/// days later (migration 202612090048). Repeats are ignored by the database.
pub async fn stock_order_reminders(ctx: &JobCtx) -> StepResult {
    let queued = ctx
        .rpc("queue_stock_order_reminders", json!({}))
        .await
        .map_err(|error| error.to_string())?;
    Ok(json!({ "queued": queued }))
}

/// Accessories: once a morning (IST), tell each branch's desk about items at or under the
/// reorder level with no supplier order open (migration 202612200005). The database decides the
/// hour and ignores repeats for the day.
pub async fn accessories_reorder(ctx: &JobCtx) -> StepResult {
    ctx.rpc("run_accessories_reorder_alerts", json!({}))
        .await
        .map_err(|error| error.to_string())
}

/// Digital Marketing: once an hour, sources that went quiet and approvals waiting too long
/// (migration 202612210004). The database dedupes per source and day.
pub async fn marketing_alerts(ctx: &JobCtx) -> StepResult {
    ctx.rpc("run_marketing_source_alerts", json!({}))
        .await
        .map_err(|error| error.to_string())
}

/// Customer Relationship: birthday, anniversary, first service and insurance renewal calls.
pub async fn care_calls(ctx: &JobCtx) -> StepResult {
    ctx.rpc("run_customer_relationship_calls", json!({}))
        .await
        .map_err(|error| error.to_string())
}

/// Customer Relationship: cases past their deadline go to the Manager, then the Sales Manager.
pub async fn care_deadlines(ctx: &JobCtx) -> StepResult {
    ctx.rpc("run_customer_care_deadlines", json!({}))
        .await
        .map_err(|error| error.to_string())
}

/// Automation Rules set up by the dealership's admins: follow-ups, tasks and notifications.
pub async fn admin_automations(ctx: &JobCtx) -> StepResult {
    ctx.rpc("run_admin_automations", json!({ "target_limit": 500 }))
        .await
        .map_err(|error| error.to_string())
}

pub async fn comparison_expiry(ctx: &JobCtx) -> StepResult {
    let data = ctx
        .rpc("expire_vehicle_comparison_ai", json!({}))
        .await
        .map_err(|error| error.to_string())?;
    Ok(json!({ "refunded": if data.is_null() { json!(0) } else { data } }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn import_ids_follow_the_ts_regex() {
        assert!(valid_uuid("3f1c2a4e-9b7d-4c1e-8a2b-1234567890ab").is_some());
        assert!(valid_uuid("00000000-0000-0000-0000-000000000000").is_none());
        assert!(valid_uuid("3f1c2a4e9b7d4c1e8a2b1234567890ab").is_none());
        assert_eq!(settle(Err("X".into())), json!({ "failed": "X" }));
    }
}
