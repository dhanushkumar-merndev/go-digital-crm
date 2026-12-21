//! Google Ads API reads for a dealership's ad accounts: daily campaign spend, impressions,
//! clicks and conversions, through `googleAds:searchStream` and one GAQL query. Read-only.
//!
//! The API version comes from `GOOGLE_ADS_API_VERSION` (crm-worker reads it), never from code,
//! so an upgrade is a setting (AGENTS §1). Google retired developer tokens on 2026-09-09; one is
//! sent only when a deployment still sets `GOOGLE_ADS_DEVELOPER_TOKEN` (see `oauth.rs`).
//! `login-customer-id` names the manager account when the dealership's accounts sit under one.
//! Money comes back in micros (`costMicros`); the database turns it into currency units.

use std::time::Duration;

use platform::outbound::ObservedSend;
use serde_json::{Value, json};

const TIMEOUT: Duration = Duration::from_secs(60);

/// Where and how to call: `https://googleads.googleapis.com`, `v26`, the access token.
#[derive(Debug, Clone)]
pub struct GoogleAdsCall {
    pub base: String,
    pub version: String,
    pub access_token: String,
    pub developer_token: Option<String>,
    pub login_customer_id: Option<String>,
}

/// A failed call, reduced to what the CRM acts on.
#[derive(Debug, Clone, PartialEq)]
pub struct GoogleAdsError {
    pub http_status: u16,
    pub status: Option<String>,
}

impl GoogleAdsError {
    fn unreachable() -> Self {
        Self {
            http_status: 0,
            status: None,
        }
    }

    /// The CRM's stable code for this failure.
    pub fn safe_code(&self) -> &'static str {
        match (self.http_status, self.status.as_deref()) {
            (0, _) => "GOOGLE_ADS_UNREACHABLE",
            // A Cloud project with only Test access cannot read real accounts (v25 and later).
            (_, Some("CLOUD_PROJECT_NOT_APPROVED")) => "GOOGLE_ADS_PROJECT_NOT_APPROVED",
            // A manager (MCC) account has no campaigns of its own to report on.
            (_, Some("METRICS_FOR_MANAGER")) => "GOOGLE_ADS_MANAGER_ACCOUNT",
            (401, _) | (_, Some("UNAUTHENTICATED")) => "GOOGLE_ADS_TOKEN_INVALID",
            (403, _) | (_, Some("PERMISSION_DENIED")) => "GOOGLE_ADS_PERMISSION_DENIED",
            (429, _) | (_, Some("RESOURCE_EXHAUSTED")) => "GOOGLE_ADS_RATE_LIMITED",
            (404, _) | (_, Some("NOT_FOUND")) => "GOOGLE_ADS_ACCOUNT_NOT_FOUND",
            (400, _) | (_, Some("INVALID_ARGUMENT")) => "GOOGLE_ADS_REQUEST_INVALID",
            (status, _) if status >= 500 => "GOOGLE_ADS_PROVIDER_ERROR",
            _ => "GOOGLE_ADS_REQUEST_FAILED",
        }
    }

    /// Failures only an admin can fix; retrying them only spends quota.
    pub fn needs_admin(&self) -> bool {
        matches!(
            self.safe_code(),
            "GOOGLE_ADS_TOKEN_INVALID"
                | "GOOGLE_ADS_PERMISSION_DENIED"
                | "GOOGLE_ADS_ACCOUNT_NOT_FOUND"
                | "GOOGLE_ADS_PROJECT_NOT_APPROVED"
                | "GOOGLE_ADS_MANAGER_ACCOUNT"
        )
    }
}

/// Digits only; Google shows customer ids as `123-456-7890`.
pub fn normalize_customer_id(raw: &str) -> Option<String> {
    let digits: String = raw.chars().filter(char::is_ascii_digit).collect();
    (6..=12).contains(&digits.len()).then_some(digits)
}

fn is_date(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() == 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes
            .iter()
            .enumerate()
            .all(|(index, byte)| index == 4 || index == 7 || byte.is_ascii_digit())
}

/// The GAQL for daily campaign metrics between two dates (inclusive, account time zone).
pub fn campaign_days_query(since: &str, until: &str) -> Option<String> {
    (is_date(since) && is_date(until)).then(|| {
        format!(
            "SELECT campaign.id, campaign.name, campaign.status, segments.date, \
             metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions \
             FROM campaign WHERE segments.date BETWEEN '{since}' AND '{until}'"
        )
    })
}

/// int64 fields come back as JSON strings; small ones sometimes as numbers.
fn integer(value: Option<&Value>) -> i64 {
    match value {
        Some(Value::String(text)) => text.trim().parse().unwrap_or(0),
        Some(Value::Number(number)) => number.as_i64().unwrap_or(0),
        _ => 0,
    }
    .max(0)
}

fn decimal(value: Option<&Value>) -> f64 {
    let number = match value {
        Some(Value::String(text)) => text.trim().parse().unwrap_or(0.0),
        Some(Value::Number(number)) => number.as_f64().unwrap_or(0.0),
        _ => 0.0,
    };
    if number.is_finite() {
        number.max(0.0)
    } else {
        0.0
    }
}

/// One row per campaign and day, in the shape `apply_google_ads_metrics` reads. Rows without a
/// campaign id or a date are dropped. Accepts the REST camelCase names and snake_case ones.
pub fn metric_rows(customer_id: &str, batches: &Value) -> Vec<Value> {
    let batches: Vec<&Value> = match batches {
        Value::Array(items) => items.iter().collect(),
        other => vec![other],
    };
    let mut rows = Vec::new();
    for batch in batches {
        let Some(results) = batch.get("results").and_then(Value::as_array) else {
            continue;
        };
        for result in results {
            let campaign = result.get("campaign");
            let metrics = result.get("metrics");
            let id = match campaign.and_then(|item| item.get("id")) {
                Some(Value::String(text)) => text.trim().to_owned(),
                Some(Value::Number(number)) => number.to_string(),
                _ => continue,
            };
            let date = result
                .get("segments")
                .and_then(|item| item.get("date"))
                .and_then(Value::as_str)
                .unwrap_or_default();
            if id.is_empty() || !id.chars().all(|c| c.is_ascii_digit()) || !is_date(date) {
                continue;
            }
            let field = |camel: &str, snake: &str| {
                metrics.and_then(|item| item.get(camel).or_else(|| item.get(snake)))
            };
            rows.push(json!({
                "customer_id": customer_id,
                "campaign_id": id,
                "campaign_name": campaign.and_then(|item| item.get("name")).and_then(Value::as_str),
                "status": campaign.and_then(|item| item.get("status")).and_then(Value::as_str),
                "date": date,
                "cost_micros": integer(field("costMicros", "cost_micros")),
                "impressions": integer(field("impressions", "impressions")),
                "clicks": integer(field("clicks", "clicks")),
                "conversions": decimal(field("conversions", "conversions")),
            }));
        }
    }
    rows
}

fn error_status(body: &Value) -> Option<String> {
    let error = match body {
        Value::Array(items) => items.first().and_then(|item| item.get("error")),
        other => other.get("error"),
    }?;
    error
        .get("status")
        .and_then(Value::as_str)
        .map(str::to_owned)
}

/// Daily campaign metrics for one customer between two dates.
pub async fn campaign_days(
    http: &reqwest::Client,
    call: &GoogleAdsCall,
    customer_id: &str,
    since: &str,
    until: &str,
) -> Result<Vec<Value>, GoogleAdsError> {
    let customer = normalize_customer_id(customer_id).ok_or(GoogleAdsError {
        http_status: 400,
        status: Some("INVALID_ARGUMENT".into()),
    })?;
    let query = campaign_days_query(since, until).ok_or(GoogleAdsError {
        http_status: 400,
        status: Some("INVALID_ARGUMENT".into()),
    })?;
    let url = format!(
        "{}/{}/customers/{customer}/googleAds:searchStream",
        call.base.trim_end_matches('/'),
        call.version.trim()
    );
    let mut request = http
        .post(url)
        .timeout(TIMEOUT)
        .bearer_auth(&call.access_token)
        .json(&json!({ "query": query }));
    if let Some(token) = call
        .developer_token
        .as_deref()
        .filter(|token| !token.trim().is_empty())
    {
        request = request.header("developer-token", token.trim());
    }
    if let Some(login) = call
        .login_customer_id
        .as_deref()
        .and_then(normalize_customer_id)
    {
        request = request.header("login-customer-id", login);
    }
    let response = request
        .send_observed("google-ads")
        .await
        .map_err(|_| GoogleAdsError::unreachable())?;
    let status = response.status().as_u16();
    let body: Value = response.json().await.unwrap_or(Value::Null);
    if !(200..300).contains(&status) {
        let text = body.to_string();
        return Err(GoogleAdsError {
            http_status: status,
            status: if text.contains("CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION") {
                Some("CLOUD_PROJECT_NOT_APPROVED".to_owned())
            } else if text.contains("REQUESTED_METRICS_FOR_MANAGER") {
                Some("METRICS_FOR_MANAGER".to_owned())
            } else {
                error_status(&body)
            },
        });
    }
    if !matches!(body, Value::Array(_) | Value::Object(_)) {
        return Err(GoogleAdsError {
            http_status: 502,
            status: None,
        });
    }
    Ok(metric_rows(&customer, &body))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Json, Router, http::StatusCode, routing::post};

    fn batches() -> Value {
        json!([{ "results": [
            { "campaign": { "resourceName": "customers/1/campaigns/111", "id": "111", "name": "Nexon Diwali",
                            "status": "ENABLED" },
              "metrics": { "costMicros": "1234560000", "impressions": "2000", "clicks": "40", "conversions": 3.5 },
              "segments": { "date": "2026-12-09" } },
            { "campaign": { "id": "112", "name": "Brand" },
              "metrics": { "cost_micros": 5000000, "clicks": "2" },
              "segments": { "date": "2026-12-09" } },
            { "campaign": { "name": "no id" }, "segments": { "date": "2026-12-09" } },
            { "campaign": { "id": "113" }, "segments": { "date": "not a date" } }
          ] }, { "results": [] }])
    }

    #[test]
    fn reads_rows_from_batches() {
        let rows = metric_rows("1234567890", &batches());
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["campaign_id"], "111");
        assert_eq!(rows[0]["cost_micros"], 1_234_560_000_i64);
        assert_eq!(rows[0]["conversions"], 3.5);
        assert_eq!(rows[0]["customer_id"], "1234567890");
        assert_eq!(rows[1]["cost_micros"], 5_000_000_i64);
        assert_eq!(rows[1]["impressions"], 0);
    }

    #[test]
    fn builds_the_query_and_ids() {
        assert!(
            campaign_days_query("2026-11-10", "2026-12-10")
                .unwrap()
                .contains("BETWEEN '2026-11-10'")
        );
        assert!(campaign_days_query("2026-11-10'; drop", "2026-12-10").is_none());
        assert_eq!(
            normalize_customer_id("123-456-7890").as_deref(),
            Some("1234567890")
        );
        assert_eq!(normalize_customer_id("12"), None);
    }

    #[test]
    fn classifies_errors() {
        let error = |http_status: u16, status: Option<&str>| GoogleAdsError {
            http_status,
            status: status.map(str::to_owned),
        };
        assert_eq!(error(401, None).safe_code(), "GOOGLE_ADS_TOKEN_INVALID");
        assert!(error(401, None).needs_admin());
        assert_eq!(
            error(403, Some("PERMISSION_DENIED")).safe_code(),
            "GOOGLE_ADS_PERMISSION_DENIED"
        );
        assert_eq!(error(429, None).safe_code(), "GOOGLE_ADS_RATE_LIMITED");
        assert!(!error(429, None).needs_admin());
        assert_eq!(error(503, None).safe_code(), "GOOGLE_ADS_PROVIDER_ERROR");
        assert_eq!(
            GoogleAdsError::unreachable().safe_code(),
            "GOOGLE_ADS_UNREACHABLE"
        );
        let not_approved = error(403, Some("CLOUD_PROJECT_NOT_APPROVED"));
        assert_eq!(not_approved.safe_code(), "GOOGLE_ADS_PROJECT_NOT_APPROVED");
        assert!(not_approved.needs_admin());
        let manager = error(400, Some("METRICS_FOR_MANAGER"));
        assert_eq!(manager.safe_code(), "GOOGLE_ADS_MANAGER_ACCOUNT");
        assert!(manager.needs_admin());
    }

    async fn serve(status: StatusCode, body: Value) -> String {
        let app = Router::new().route(
            "/v26/customers/{customer}/googleAds:searchStream",
            post(move || {
                let body = body.clone();
                async move { (status, Json(body)) }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        format!("http://{address}")
    }

    fn call(base: String) -> GoogleAdsCall {
        GoogleAdsCall {
            base,
            version: "v26".into(),
            access_token: "token".into(),
            developer_token: None,
            login_customer_id: Some("999-000-1111".into()),
        }
    }

    #[tokio::test]
    async fn reads_a_stream() {
        let base = serve(StatusCode::OK, batches()).await;
        let rows = campaign_days(
            &reqwest::Client::new(),
            &call(base),
            "123-456-7890",
            "2026-12-01",
            "2026-12-10",
        )
        .await
        .expect("rows");
        assert_eq!(rows.len(), 2);
    }

    #[tokio::test]
    async fn maps_refusals_and_limits() {
        let http = reqwest::Client::new();
        let refused = serve(
            StatusCode::UNAUTHORIZED,
            json!({ "error": { "code": 401, "status": "UNAUTHENTICATED" } }),
        )
        .await;
        let error = campaign_days(
            &http,
            &call(refused),
            "1234567890",
            "2026-12-01",
            "2026-12-10",
        )
        .await
        .unwrap_err();
        assert_eq!(error.safe_code(), "GOOGLE_ADS_TOKEN_INVALID");
        let limited = serve(
            StatusCode::TOO_MANY_REQUESTS,
            json!([{ "error": { "code": 429, "status": "RESOURCE_EXHAUSTED" } }]),
        )
        .await;
        let error = campaign_days(
            &http,
            &call(limited),
            "1234567890",
            "2026-12-01",
            "2026-12-10",
        )
        .await
        .unwrap_err();
        assert_eq!(error.safe_code(), "GOOGLE_ADS_RATE_LIMITED");
        let broken = serve(StatusCode::BAD_GATEWAY, Value::Null).await;
        let error = campaign_days(
            &http,
            &call(broken),
            "1234567890",
            "2026-12-01",
            "2026-12-10",
        )
        .await
        .unwrap_err();
        assert_eq!(error.safe_code(), "GOOGLE_ADS_PROVIDER_ERROR");
        let malformed = serve(StatusCode::OK, json!("not batches")).await;
        let error = campaign_days(
            &http,
            &call(malformed),
            "1234567890",
            "2026-12-01",
            "2026-12-10",
        )
        .await
        .unwrap_err();
        assert_eq!(error.http_status, 502);
    }
}
