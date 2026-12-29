//! `minute-dispatch`: every per-minute queue in one pass. Port of
//! `trigger/minute-dispatch.ts`.
//!
//! Each step is settled on its own. The queues are unrelated, so a provider outage in
//! one must never stop transcription, image generation or the outbox; a failure is
//! reported in the result and listed under `failures`, never thrown out of the pass.

use std::sync::Arc;

use chrono::{Timelike, Utc};
use futures::future::{BoxFuture, FutureExt};
use jobs::{JobCtx, JobResult};
use serde_json::{Map, Value, json};

use crate::deps::Deps;
use crate::tasks::{self, StepResult, marketing};

fn idle() -> BoxFuture<'static, StepResult> {
    async { Ok(json!("skipped")) }.boxed()
}

pub async fn run(ctx: &JobCtx, deps: &Arc<Deps>) -> JobResult {
    // Sweeps that only recover stuck rows wait minutes by design, so they run on a
    // slower beat inside this pass.
    let minute = Utc::now().minute();
    let steps: Vec<(&str, BoxFuture<'_, StepResult>)> = vec![
        ("call_processing", super::ai_call::run(ctx, deps).boxed()),
        (
            "brand_guides",
            super::ai_brand_guide::run(ctx, deps).boxed(),
        ),
        ("image_generation", super::ai_image::run(ctx, deps).boxed()),
        (
            "voice_escalation",
            super::voice_escalation::run(ctx).boxed(),
        ),
        ("auto_call", tasks::auto_call(ctx).boxed()),
        (
            "provider_events",
            super::provider_events::run(ctx, deps, None).boxed(),
        ),
        ("provider_outbox", super::outbox::run(ctx, deps).boxed()),
        ("voice_calls", tasks::voice_call_sync(ctx).boxed()),
        ("marketing", marketing::dispatch(ctx, deps).boxed()),
        ("admin_automations", tasks::admin_automations(ctx).boxed()),
        (
            "social_comments",
            tasks::social_comments::dispatch(ctx, deps).boxed(),
        ),
        ("portal_inbox", super::portal_inbox::due(ctx).boxed()),
        ("meta_ads", super::meta_ads::due(ctx).boxed()),
        ("google_ads", super::google_ads::due(ctx).boxed()),
        (
            "marketing_alerts",
            if minute == 37 {
                tasks::marketing_alerts(ctx).boxed()
            } else {
                idle()
            },
        ),
        (
            "comparison_expiry",
            if minute % 5 == 1 {
                tasks::comparison_expiry(ctx).boxed()
            } else {
                idle()
            },
        ),
        (
            "credit_expiry",
            if minute % 10 == 3 {
                tasks::credit_expiry(ctx).boxed()
            } else {
                idle()
            },
        ),
        (
            "plan_credits",
            if minute % 10 == 8 {
                tasks::plan_credits(ctx).boxed()
            } else {
                idle()
            },
        ),
        (
            "platform_bills",
            if minute % 30 == 6 {
                tasks::platform_bills(ctx).boxed()
            } else {
                idle()
            },
        ),
        (
            "module_usage",
            if minute == 41 {
                tasks::module_usage(ctx).boxed()
            } else {
                idle()
            },
        ),
        (
            "support_session_expiry",
            tasks::support_session_expiry(ctx).boxed(),
        ),
        ("report_export", super::report::run(ctx, deps).boxed()),
        ("web_push", super::push::run(ctx, deps).boxed()),
        ("report_email", super::report_email::run(ctx, deps).boxed()),
        ("admin_alerts", super::admin_alerts::run(ctx, deps).boxed()),
        ("owner_desk", super::owner_desk::run(ctx, deps).boxed()),
        (
            "platform_alerts",
            super::platform_alerts::run(ctx, deps).boxed(),
        ),
        (
            "stock_order_reminders",
            if minute % 30 == 11 {
                tasks::stock_order_reminders(ctx).boxed()
            } else {
                idle()
            },
        ),
        (
            "accessories_reorder",
            if minute % 30 == 23 {
                tasks::accessories_reorder(ctx).boxed()
            } else {
                idle()
            },
        ),
        (
            "care_calls",
            if minute % 30 == 17 {
                tasks::care_calls(ctx).boxed()
            } else {
                idle()
            },
        ),
        (
            "care_deadlines",
            if minute % 15 == 4 {
                tasks::care_deadlines(ctx).boxed()
            } else {
                idle()
            },
        ),
    ];
    let (names, futures): (Vec<&str>, Vec<_>) = steps.into_iter().unzip();
    let outcomes = futures::future::join_all(futures).await;

    let mut result = Map::new();
    let mut failures = Vec::new();
    for (name, outcome) in names.into_iter().zip(outcomes) {
        if let Err(reason) = &outcome {
            failures.push(Value::String(format!("{name}: {reason}")));
        }
        result.insert(name.to_owned(), tasks::settle(outcome));
    }
    // A persistently failing queue stays visible instead of hiding in a run that
    // always succeeds.
    if !failures.is_empty() {
        result.insert("failures".into(), Value::Array(failures));
    }
    Ok(Value::Object(result))
}
