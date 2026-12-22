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
            "SELECT campaign.id, campaign.name, campaign.status, \
             campaign.advertising_channel_type, campaign_budget.amount_micros, segments.date, \
             metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions \
             FROM campaign WHERE segments.date BETWEEN '{since}' AND '{until}'"
        )
    })
}

/// The GAQL for daily metrics of each ad. Performance Max campaigns have no ads to list here.
pub fn ad_days_query(since: &str, until: &str) -> Option<String> {
    (is_date(since) && is_date(until)).then(|| {
        format!(
            "SELECT campaign.id, ad_group_ad.ad.id, ad_group_ad.ad.name, ad_group_ad.ad.type, \
             ad_group_ad.ad.final_urls, ad_group_ad.ad.responsive_search_ad.headlines, \
             ad_group_ad.status, segments.date, metrics.cost_micros, metrics.impressions, \
             metrics.clicks, metrics.conversions \
             FROM ad_group_ad WHERE segments.date BETWEEN '{since}' AND '{until}'"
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
                "channel_type": campaign
                    .and_then(|item| {
                        item.get("advertisingChannelType")
                            .or_else(|| item.get("advertising_channel_type"))
                    })
                    .and_then(Value::as_str),
                "budget_micros": integer(
                    result
                        .get("campaignBudget")
                        .or_else(|| result.get("campaign_budget"))
                        .and_then(|item| {
                            item.get("amountMicros").or_else(|| item.get("amount_micros"))
                        }),
                ),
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

/// The ads and their days, shaped for `apply_marketing_ads`. A search ad has no name of its own, so
/// its first headline names it.
pub fn ad_rows(batches: &Value) -> (Vec<Value>, Vec<Value>) {
    let batches: Vec<&Value> = match batches {
        Value::Array(items) => items.iter().collect(),
        other => vec![other],
    };
    let digits = |value: Option<&Value>| {
        match value {
            Some(Value::String(text)) => Some(text.trim().to_owned()),
            Some(Value::Number(number)) => Some(number.to_string()),
            _ => None,
        }
        .filter(|id| !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_digit()))
    };
    let either = |item: &Value, camel: &str, snake: &str| -> Option<Value> {
        item.get(camel).or_else(|| item.get(snake)).cloned()
    };
    let mut ads: Vec<Value> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut days = Vec::new();
    for result in batches
        .into_iter()
        .filter_map(|batch| batch.get("results").and_then(Value::as_array))
        .flatten()
    {
        let Some(group_ad) = either(result, "adGroupAd", "ad_group_ad") else {
            continue;
        };
        let Some(ad) = group_ad.get("ad") else {
            continue;
        };
        let (Some(campaign_id), Some(ad_id)) =
            (digits(result.pointer("/campaign/id")), digits(ad.get("id")))
        else {
            continue;
        };
        let date = result
            .pointer("/segments/date")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if !is_date(date) {
            continue;
        }
        if seen.insert((campaign_id.clone(), ad_id.clone())) {
            let headline = either(ad, "responsiveSearchAd", "responsive_search_ad")
                .as_ref()
                .and_then(|search| search.pointer("/headlines/0/text"))
                .and_then(Value::as_str)
                .map(str::to_owned);
            let name = ad
                .get("name")
                .and_then(Value::as_str)
                .filter(|name| !name.trim().is_empty())
                .map(str::to_owned)
                .or(headline);
            ads.push(json!({
                "id": ad_id,
                "campaign_id": campaign_id,
                "name": name,
                "type": ad.get("type"),
                "status": group_ad.get("status"),
                "preview_url": either(ad, "finalUrls", "final_urls")
                    .as_ref()
                    .and_then(|urls| urls.get(0))
                    .and_then(Value::as_str),
            }));
        }
        let metrics = result.get("metrics").cloned().unwrap_or(Value::Null);
        days.push(json!({
            "ad_id": ad_id,
            "campaign_id": campaign_id,
            "date": date,
            "spend": format!(
                "{:.2}",
                integer(either(&metrics, "costMicros", "cost_micros").as_ref()) as f64 / 1e6
            ),
            "impressions": integer(metrics.get("impressions")),
            "clicks": integer(metrics.get("clicks")),
            "results": decimal(metrics.get("conversions")),
        }));
    }
    (ads, days)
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

/// Runs one GAQL query against a customer through `googleAds:searchStream`.
async fn search_stream(
    http: &reqwest::Client,
    call: &GoogleAdsCall,
    customer: &str,
    query: &str,
) -> Result<Value, GoogleAdsError> {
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
    Ok(body)
}

fn invalid_argument() -> GoogleAdsError {
    GoogleAdsError {
        http_status: 400,
        status: Some("INVALID_ARGUMENT".into()),
    }
}

/// Daily campaign metrics for one customer between two dates.
pub async fn campaign_days(
    http: &reqwest::Client,
    call: &GoogleAdsCall,
    customer_id: &str,
    since: &str,
    until: &str,
) -> Result<Vec<Value>, GoogleAdsError> {
    let customer = normalize_customer_id(customer_id).ok_or_else(invalid_argument)?;
    let query = campaign_days_query(since, until).ok_or_else(invalid_argument)?;
    let body = search_stream(http, call, &customer, &query).await?;
    Ok(metric_rows(&customer, &body))
}

/// The ads of one customer and their daily metrics between two dates.
pub async fn ad_days(
    http: &reqwest::Client,
    call: &GoogleAdsCall,
    customer_id: &str,
    since: &str,
    until: &str,
) -> Result<(Vec<Value>, Vec<Value>), GoogleAdsError> {
    let customer = normalize_customer_id(customer_id).ok_or_else(invalid_argument)?;
    let query = ad_days_query(since, until).ok_or_else(invalid_argument)?;
    Ok(ad_rows(
        &search_stream(http, call, &customer, &query).await?,
    ))
}

/// Most ad accounts read under one manager account.
const MAX_CLIENT_ACCOUNTS: usize = 50;

/// The enabled ad accounts (not managers) anywhere under a manager account, read from
/// `customer_client`. Send the manager's id as `login_customer_id`. A manager with no ad accounts
/// under it gives an empty list, which the sync records as read with nothing spent.
pub async fn client_accounts(
    http: &reqwest::Client,
    call: &GoogleAdsCall,
    manager_id: &str,
) -> Result<Vec<String>, GoogleAdsError> {
    let manager = normalize_customer_id(manager_id).ok_or_else(invalid_argument)?;
    let body = search_stream(
        http,
        call,
        &manager,
        "SELECT customer_client.id, customer_client.manager, customer_client.status, \
         customer_client.level FROM customer_client \
         WHERE customer_client.manager = FALSE AND customer_client.status = 'ENABLED'",
    )
    .await?;
    Ok(client_ids(&manager, &body))
}

/// Client account ids from `customer_client` batches, without the manager itself, managers or
/// repeats.
pub fn client_ids(manager: &str, batches: &Value) -> Vec<String> {
    let batches: Vec<&Value> = match batches {
        Value::Array(items) => items.iter().collect(),
        other => vec![other],
    };
    let mut ids: Vec<String> = Vec::new();
    for result in batches
        .into_iter()
        .filter_map(|batch| batch.get("results").and_then(Value::as_array))
        .flatten()
    {
        let Some(client) = result
            .get("customerClient")
            .or_else(|| result.get("customer_client"))
        else {
            continue;
        };
        if client.get("manager").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        let id = match client.get("id") {
            Some(Value::String(text)) => normalize_customer_id(text),
            Some(Value::Number(number)) => normalize_customer_id(&number.to_string()),
            _ => None,
        };
        if let Some(id) = id.filter(|id| id != manager && !ids.contains(id)) {
            ids.push(id);
        }
        if ids.len() >= MAX_CLIENT_ACCOUNTS {
            break;
        }
    }
    ids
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
    fn reads_client_accounts_under_a_manager() {
        let body = json!([{ "results": [
            { "customerClient": { "id": "2692066421", "manager": true, "level": "0" } },
            { "customerClient": { "id": "1112223333", "manager": false, "level": "1" } },
            { "customerClient": { "id": 4445556666_i64, "manager": false, "level": "2" } },
            { "customerClient": { "id": "1112223333", "manager": false, "level": "1" } },
            { "customerClient": { "id": "7778889999", "manager": true, "level": "1" } }
        ] }]);
        assert_eq!(
            client_ids("2692066421", &body),
            vec!["1112223333".to_owned(), "4445556666".to_owned()]
        );
        assert!(client_ids("2692066421", &json!([{ "results": [] }])).is_empty());
        assert!(client_ids("2692066421", &json!([{}])).is_empty());
    }

    #[test]
    fn reads_ads_and_their_days() {
        let day = |date: &str, cost: &str| {
            json!({ "campaign": { "id": "111" }, "segments": { "date": date },
                "adGroupAd": { "status": "ENABLED", "ad": { "id": "55", "type": "RESPONSIVE_SEARCH_AD",
                    "finalUrls": ["https://dealer.example/nexon"],
                    "responsiveSearchAd": { "headlines": [{ "text": "Book a Nexon test drive" }] } } },
                "metrics": { "costMicros": cost, "impressions": "90", "clicks": "4", "conversions": 1.5 } })
        };
        let (ads, days) = ad_rows(&json!([{ "results": [
            day("2026-12-09", "12340000"), day("2026-12-10", "1000000"),
            { "campaign": { "id": "111" }, "segments": { "date": "2026-12-09" } }
        ] }]));
        assert_eq!(ads.len(), 1);
        assert_eq!(ads[0]["name"], "Book a Nexon test drive");
        assert_eq!(ads[0]["preview_url"], "https://dealer.example/nexon");
        assert_eq!(days.len(), 2);
        assert_eq!(days[0]["spend"], "12.34");
        assert_eq!(days[0]["results"], 1.5);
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
    async fn lists_ad_accounts_under_a_manager() {
        let base = serve(
            StatusCode::OK,
            json!([{ "results": [
                { "customerClient": { "id": "1112223333", "manager": false, "level": "1" } }
            ] }]),
        )
        .await;
        let clients = client_accounts(&reqwest::Client::new(), &call(base), "999-000-1111")
            .await
            .expect("clients");
        assert_eq!(clients, vec!["1112223333".to_owned()]);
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
