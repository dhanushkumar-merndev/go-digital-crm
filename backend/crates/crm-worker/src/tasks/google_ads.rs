//! `google-ads-sync` and the per-minute `google_ads` step. Once a day, or soon after someone
//! presses "Sync now", each connected Google Ads account's last 30 days of daily campaign metrics
//! are read for every customer the connection chose and written through `apply_google_ads_metrics`,
//! which updates rows in place. Failures are kept in `marketing_ad_syncs`; a refused token stops
//! nothing else (lead forms keep arriving on the same connection).
//!
//! Without `GOOGLE_ADS_API_VERSION` nothing is called: the run records
//! `GOOGLE_ADS_API_VERSION_MISSING`, which the Ads page explains.

use chrono::{Duration, Utc};
use integrations::google_ads::{self, GoogleAdsCall};
use integrations::oauth::Provider;
use jobs::{ClaimedJob, JobCtx, JobError, JobResult};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::deps::Deps;
use crate::tasks::StepResult;
use crate::tasks::marketing::fresh_credential;

/// Days of history re-read each run, so Google's late conversions land.
const WINDOW_DAYS: i64 = 30;

struct Payload {
    connection_id: Uuid,
    organization_id: Uuid,
    customer_ids: Vec<String>,
    login_customer_id: Option<String>,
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
            customer_ids: value
                .get("customerIds")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .filter_map(google_ads::normalize_customer_id)
                        .collect()
                })
                .unwrap_or_default(),
            login_customer_id: value
                .get("loginCustomerId")
                .and_then(Value::as_str)
                .and_then(google_ads::normalize_customer_id),
        })
    }
}

/// One step of the per-minute pass: start a run for every Google Ads account that is due.
pub async fn due(ctx: &JobCtx) -> StepResult {
    let spec = jobs::spec::find("google-ads-sync")
        .ok_or_else(|| "GOOGLE_ADS_SYNC_SPEC_MISSING".to_owned())?;
    let data = ctx
        .rpc(
            "claim_due_google_ad_accounts",
            json!({ "target_limit": 10 }),
        )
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
            "customerIds": row.get("customer_ids").cloned().unwrap_or_else(|| json!([])),
            "loginCustomerId": row.get("login_customer_id"),
        });
        let key = format!(
            "google-ads:{}:{}",
            text("connection_id"),
            text("claimed_at")
        );
        queue
            .enqueue(spec, &payload, Some(&key), None)
            .await
            .map_err(|error| error.to_string())?;
    }
    Ok(json!({ "claimed": rows.len() }))
}

/// The `google-ads-sync` task.
pub async fn run(ctx: &JobCtx, deps: &Deps, job: &ClaimedJob) -> JobResult {
    let payload = Payload::parse(&job.payload)
        .ok_or_else(|| JobError::permanent("GOOGLE_ADS_PAYLOAD_INVALID"))?;
    match sync(ctx, deps, &payload).await {
        Ok(result) => Ok(result),
        Err(code) => {
            tracing::warn!(connection = %payload.connection_id, code, "google ads sync failed");
            let recorded = ctx
                .rpc(
                    "record_google_ads_sync_failure",
                    json!({
                        "target_organization_id": payload.organization_id,
                        "target_connection_id": payload.connection_id,
                        "target_error_code": code,
                    }),
                )
                .await;
            if let Err(error) = recorded {
                tracing::warn!(?error, "google ads: failure not recorded");
            }
            // The next daily pass retries; a job retry would only spend quota twice.
            Ok(json!({ "failed": code }))
        }
    }
}

fn setting(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

async fn sync(ctx: &JobCtx, deps: &Deps, payload: &Payload) -> Result<Value, String> {
    let Some(version) = setting("GOOGLE_ADS_API_VERSION") else {
        return Err("GOOGLE_ADS_API_VERSION_MISSING".into());
    };
    if payload.customer_ids.is_empty() {
        return Err("GOOGLE_ADS_CUSTOMER_NOT_CHOSEN".into());
    }
    let credential = fresh_credential(
        ctx,
        deps,
        Provider::GoogleAds,
        payload.connection_id,
        payload.organization_id,
    )
    .await?;
    let access_token = credential
        .get("access_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .ok_or_else(|| "GOOGLE_ADS_CREDENTIAL_MISSING".to_owned())?
        .to_owned();
    let call = GoogleAdsCall {
        base: setting("GOOGLE_ADS_BASE_URL")
            .unwrap_or_else(|| "https://googleads.googleapis.com".into()),
        version,
        access_token,
        developer_token: setting("GOOGLE_ADS_DEVELOPER_TOKEN"),
        login_customer_id: payload.login_customer_id.clone(),
    };
    // Account days; a day of slack each side covers the account's time zone.
    let until = (Utc::now() + Duration::days(1)).date_naive().to_string();
    let since = (Utc::now() - Duration::days(WINDOW_DAYS))
        .date_naive()
        .to_string();
    let mut rows = Vec::new();
    for customer in &payload.customer_ids {
        let mut days = google_ads::campaign_days(&ctx.http, &call, customer, &since, &until)
            .await
            .map_err(|error| error.safe_code().to_owned())?;
        rows.append(&mut days);
    }
    let applied = ctx
        .rpc(
            "apply_google_ads_metrics",
            json!({
                "target_organization_id": payload.organization_id,
                "target_connection_id": payload.connection_id,
                "target_rows": rows,
            }),
        )
        .await
        .map_err(|error| format!("GOOGLE_ADS_SAVE_FAILED: {error}"))?;
    Ok(json!({ "synced": applied }))
}
