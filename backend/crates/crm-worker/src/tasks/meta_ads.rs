//! `meta-ads-sync` and the per-minute `meta_ads` step. Every 3 hours each connected Meta ad
//! account's last 30 days of daily campaign insights, its campaigns and its funds are read and
//! written through `apply_meta_ad_insights`, which updates rows in place. A refused token or
//! permission stops the connection until an admin saves it again; anything else retries on the
//! next pass.

use chrono::{Duration, Utc};
use integrations::meta_ads::{self, Graph, MetaAdsCredential};
use jobs::{ClaimedJob, JobCtx, JobError, JobResult};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::deps::Deps;
use crate::tasks::StepResult;

/// Days of history re-read each run, so Meta's late corrections land.
const WINDOW_DAYS: i64 = 30;

struct Payload {
    connection_id: Uuid,
    organization_id: Uuid,
}

impl Payload {
    fn parse(value: &Value) -> Option<Self> {
        let id = |key: &str| {
            value
                .get(key)
                .and_then(Value::as_str)
                .and_then(|text| Uuid::parse_str(text).ok())
        };
        Some(Self {
            connection_id: id("connectionId")?,
            organization_id: id("organizationId")?,
        })
    }
}

/// One step of the per-minute pass: start a run for every ad account that is due.
pub async fn due(ctx: &JobCtx) -> StepResult {
    let spec =
        jobs::spec::find("meta-ads-sync").ok_or_else(|| "META_ADS_SYNC_SPEC_MISSING".to_owned())?;
    let data = ctx
        .rpc("claim_due_meta_ad_accounts", json!({ "target_limit": 10 }))
        .await
        .map_err(|error| error.to_string())?;
    let rows = data.as_array().cloned().unwrap_or_default();
    let queue = jobs::Queue::new(ctx.db.clone());
    for row in &rows {
        let text = |key: &str| match row.get(key) {
            Some(Value::String(text)) => text.clone(),
            Some(other) => other.to_string(),
            None => String::new(),
        };
        let payload = json!({
            "connectionId": row.get("connection_id"),
            "organizationId": row.get("organization_id"),
        });
        let key = format!("meta-ads:{}:{}", text("connection_id"), text("claimed_at"));
        queue
            .enqueue(spec, &payload, Some(&key), None)
            .await
            .map_err(|error| error.to_string())?;
    }
    Ok(json!({ "claimed": rows.len() }))
}

/// The `meta-ads-sync` task.
pub async fn run(ctx: &JobCtx, deps: &Deps, job: &ClaimedJob) -> JobResult {
    let payload = Payload::parse(&job.payload)
        .ok_or_else(|| JobError::permanent("META_ADS_PAYLOAD_INVALID"))?;
    match sync(ctx, deps, &payload).await {
        Ok(result) => {
            finish(
                ctx,
                payload.organization_id,
                payload.connection_id,
                Some(&result),
            )
            .await;
            Ok(result)
        }
        Err((code, stop)) => {
            tracing::warn!(connection = %payload.connection_id, code, "meta ads sync failed");
            let recorded = ctx
                .rpc(
                    "record_meta_ads_sync_failure",
                    json!({
                        "target_organization_id": payload.organization_id,
                        "target_connection_id": payload.connection_id,
                        "target_error_code": code,
                        "target_stop": stop,
                    }),
                )
                .await;
            if let Err(error) = recorded {
                tracing::warn!(?error, "meta ads: failure not recorded");
            }
            finish(ctx, payload.organization_id, payload.connection_id, None).await;
            // The next due pass retries; a job retry would only spend Meta's rate limit twice.
            Ok(json!({ "failed": code, "stopped": stop }))
        }
    }
}

/// Marks a read as ended, worked or not, so whoever pressed Sync now gets an answer.
pub(crate) async fn finish(
    ctx: &JobCtx,
    organization_id: Uuid,
    connection_id: Uuid,
    result: Option<&Value>,
) {
    let ended = ctx
        .rpc(
            "finish_marketing_ad_sync",
            json!({
                "target_organization_id": organization_id,
                "target_connection_id": connection_id,
                "target_campaigns": result.and_then(|result| result.pointer("/synced/campaigns")),
            }),
        )
        .await;
    if let Err(error) = ended {
        tracing::warn!(?error, "ad sync: end not recorded");
    }
}

async fn sync(ctx: &JobCtx, deps: &Deps, payload: &Payload) -> Result<Value, (String, bool)> {
    let graph = Graph {
        base: deps.graph_base_url.clone(),
        version: deps
            .graph_version()
            .map_err(|failure| (failure.to_string(), false))?
            .to_owned(),
    };
    let secret: Value = deps
        .credential(
            ctx,
            payload.connection_id,
            payload.organization_id,
            "META_ADS_CREDENTIAL_MISSING",
        )
        .await
        .map_err(|failure| {
            let code = failure.to_string();
            let stop = code == "META_ADS_CREDENTIAL_MISSING";
            (code, stop)
        })?;
    let text = |key: &str| {
        secret
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(str::to_owned)
    };
    let (Some(ad_account_id), Some(access_token)) = (text("ad_account_id"), text("access_token"))
    else {
        return Err(("META_ADS_CREDENTIAL_MISSING".into(), true));
    };
    let credential = MetaAdsCredential {
        ad_account_id,
        access_token,
        app_secret: text("app_secret"),
    };
    let failed =
        |error: meta_ads::MetaAdsError| (error.safe_code().to_owned(), error.needs_admin());

    let account = meta_ads::account(&ctx.http, &graph, &credential)
        .await
        .map_err(failed)?;
    let campaigns = meta_ads::campaigns(&ctx.http, &graph, &credential, &account.currency)
        .await
        .map_err(failed)?;
    // Days in UTC; Meta answers in the account's own days, a day of slack covers the offset.
    let until = (Utc::now() + Duration::days(1)).date_naive().to_string();
    let since = (Utc::now() - Duration::days(WINDOW_DAYS))
        .date_naive()
        .to_string();
    let rows = meta_ads::daily_insights(&ctx.http, &graph, &credential, &since, &until)
        .await
        .map_err(failed)?;
    // Unique reach is a nice-to-have; a refusal must not lose the spend.
    let reach = meta_ads::account_reach(&ctx.http, &graph, &credential, &since, &until)
        .await
        .ok()
        .flatten();

    let applied = ctx
        .rpc(
            "apply_meta_ad_insights",
            json!({
                "target_organization_id": payload.organization_id,
                "target_connection_id": payload.connection_id,
                "target_rows": rows,
                "target_campaigns": campaigns,
                "target_account": account.to_json(reach),
            }),
        )
        .await
        .map_err(|error| (format!("META_ADS_SAVE_FAILED: {error}"), false))?;

    // The ads inside each campaign come after the money is saved: a refusal or a limit here must
    // not lose the campaign numbers, and the next pass reads them again.
    let ads = match (
        meta_ads::ads(&ctx.http, &graph, &credential).await,
        meta_ads::ad_daily_insights(&ctx.http, &graph, &credential, &since, &until).await,
    ) {
        (Ok(ads), Ok(days)) => {
            save_ads(
                ctx,
                payload.organization_id,
                payload.connection_id,
                &ads,
                &days,
            )
            .await
        }
        (Err(error), _) | (_, Err(error)) => Err(error.safe_code().to_owned()),
    };
    if let Err(code) = &ads {
        tracing::warn!(connection = %payload.connection_id, code, "meta ads: ads not read");
    }
    Ok(json!({ "synced": applied, "ads": ads.unwrap_or(0) }))
}

/// Saves ads and their days in parts the database accepts. Returns how many ads there are.
pub(crate) async fn save_ads(
    ctx: &JobCtx,
    organization_id: Uuid,
    connection_id: Uuid,
    ads: &[Value],
    days: &[Value],
) -> Result<usize, String> {
    const PART: usize = 5_000;
    let parts = ads
        .chunks(PART)
        .map(|part| (part, &[][..]))
        .chain(days.chunks(PART).map(|part| (&[][..], part)));
    for (ads, days) in parts {
        ctx.rpc(
            "apply_marketing_ads",
            json!({
                "target_organization_id": organization_id,
                "target_connection_id": connection_id,
                "target_ads": ads,
                "target_rows": days,
            }),
        )
        .await
        .map_err(|error| format!("ADS_SAVE_FAILED: {error}"))?;
    }
    Ok(ads.len())
}
