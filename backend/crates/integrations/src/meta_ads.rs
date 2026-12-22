//! Meta Marketing API reads for a dealership's ad account: the account itself (name, currency,
//! status and funds), its campaigns, and daily campaign insights. Read-only (`ads_read`).
//!
//! Shared by crm-api (the connection check) and crm-worker (the 3-hourly sync). Money comes back
//! in two forms: insights `spend` is a decimal string in whole currency units, while the account's
//! `amount_spent`, `balance` and `spend_cap` and a campaign's budgets are in the currency's minor
//! unit ("cents for USD"), so those are divided by the currency's offset here.

use std::time::Duration;

use platform::outbound::ObservedSend;
use serde_json::{Map, Value, json};

const TIMEOUT: Duration = Duration::from_secs(30);
/// Pages followed per listing before stopping; a dealership's account has far fewer.
const MAX_PAGES: usize = 40;

/// What a connection stores, decrypted.
#[derive(Debug, Clone)]
pub struct MetaAdsCredential {
    /// Digits only, without the `act_` prefix.
    pub ad_account_id: String,
    pub access_token: String,
    pub app_secret: Option<String>,
}

/// Where to send requests: `https://graph.facebook.com` and e.g. `v27.0`.
#[derive(Debug, Clone)]
pub struct Graph {
    pub base: String,
    pub version: String,
}

/// A refused or failed Graph call, reduced to what the CRM acts on.
#[derive(Debug, Clone, PartialEq)]
pub struct MetaAdsError {
    pub http_status: u16,
    pub code: Option<i64>,
    pub subcode: Option<i64>,
}

impl MetaAdsError {
    fn unreachable() -> Self {
        Self {
            http_status: 0,
            code: None,
            subcode: None,
        }
    }

    /// The CRM's stable code for this failure.
    pub fn safe_code(&self) -> &'static str {
        match (self.http_status, self.code) {
            (0, _) => "META_ADS_UNREACHABLE",
            (_, Some(190)) => "META_ADS_TOKEN_INVALID",
            (_, Some(10 | 200..=299 | 3)) => "META_ADS_PERMISSION_DENIED",
            (_, Some(4 | 17 | 32 | 613 | 80000..=80014)) => "META_ADS_RATE_LIMITED",
            (_, Some(100 | 803)) => "META_ADS_ACCOUNT_NOT_FOUND",
            (_, Some(2635)) => "META_ADS_VERSION_UNSUPPORTED",
            (status, _) if status >= 500 => "META_ADS_PROVIDER_ERROR",
            _ => "META_ADS_REQUEST_FAILED",
        }
    }

    /// Failures only the admin can fix; retrying them only burns rate limit.
    pub fn needs_admin(&self) -> bool {
        matches!(
            self.safe_code(),
            "META_ADS_TOKEN_INVALID" | "META_ADS_PERMISSION_DENIED" | "META_ADS_ACCOUNT_NOT_FOUND"
        )
    }

    /// Plain words for the person saving the connection.
    pub fn message(&self) -> &'static str {
        match self.safe_code() {
            "META_ADS_UNREACHABLE" => "Meta did not answer. Try again in a minute.",
            "META_ADS_TOKEN_INVALID" => {
                "Meta refused the access token. Generate a new system user token and try again."
            }
            "META_ADS_PERMISSION_DENIED" => {
                "Meta refused access to this ad account. Give the token's system user access to the \
                 ad account, and check the token has ads_read. A client's ad account may need \
                 advanced access for ads_read through Meta App Review."
            }
            "META_ADS_RATE_LIMITED" => {
                "Meta is limiting requests right now. Try again in a few minutes."
            }
            "META_ADS_ACCOUNT_NOT_FOUND" => {
                "Meta could not find this ad account for the token. Check the ad account ID."
            }
            "META_ADS_VERSION_UNSUPPORTED" => "The Graph API version is no longer supported.",
            _ => "Meta could not read this ad account. Try again later.",
        }
    }
}

/// The ad account as the CRM shows it. Money in whole currency units.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct AccountInfo {
    pub name: Option<String>,
    pub currency: String,
    pub timezone: Option<String>,
    pub account_status: Option<i64>,
    pub amount_spent: Option<f64>,
    pub balance: Option<f64>,
    pub spend_cap: Option<f64>,
    pub is_prepay_account: Option<bool>,
    pub funding_display: Option<String>,
}

impl AccountInfo {
    pub fn to_json(&self, reach_30d: Option<u64>) -> Value {
        json!({
            "name": self.name,
            "currency": self.currency,
            "timezone": self.timezone,
            "account_status": self.account_status,
            "amount_spent": self.amount_spent,
            "balance": self.balance,
            "spend_cap": self.spend_cap,
            "is_prepay_account": self.is_prepay_account,
            "funding_display": self.funding_display,
            "reach_30d": reach_30d,
        })
    }
}

/// Minor units per whole unit. Meta's zero-decimal currencies have an offset of 1.
pub fn currency_offset(currency: &str) -> f64 {
    match currency {
        "CLP" | "COP" | "CRC" | "HUF" | "ISK" | "IDR" | "JPY" | "KRW" | "PYG" | "TWD" | "VND" => {
            1.0
        }
        _ => 100.0,
    }
}

fn number(value: Option<&Value>) -> Option<f64> {
    match value? {
        Value::Number(number) => number.as_f64(),
        Value::String(text) => text.trim().parse::<f64>().ok(),
        _ => None,
    }
    .filter(|number| number.is_finite())
}

fn text(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

fn proof(credential: &MetaAdsCredential) -> Option<String> {
    credential
        .app_secret
        .as_deref()
        .filter(|secret| !secret.trim().is_empty())
        .map(|secret| {
            platform::crypto::hmac_sha256_hex(
                secret.trim().as_bytes(),
                credential.access_token.as_bytes(),
            )
        })
}

fn graph_error(status: u16, body: &Value) -> MetaAdsError {
    let error = body.get("error");
    MetaAdsError {
        http_status: status,
        code: error.and_then(|e| e.get("code")).and_then(Value::as_i64),
        subcode: error
            .and_then(|e| e.get("error_subcode"))
            .and_then(Value::as_i64),
    }
}

/// One GET. `path` is relative to the version, e.g. `act_123/insights`; a full `next` URL from a
/// previous page is used as given.
async fn get(
    client: &reqwest::Client,
    graph: &Graph,
    credential: &MetaAdsCredential,
    path_or_next: &str,
    query: &[(&str, String)],
) -> Result<Value, MetaAdsError> {
    let mut url = if path_or_next.starts_with("https://") || path_or_next.starts_with("http://") {
        reqwest::Url::parse(path_or_next).map_err(|_| MetaAdsError::unreachable())?
    } else {
        let mut url = reqwest::Url::parse(&format!(
            "{}/{}/{}",
            graph.base.trim_end_matches('/'),
            graph.version.trim_matches('/'),
            path_or_next
        ))
        .map_err(|_| MetaAdsError::unreachable())?;
        {
            let mut pairs = url.query_pairs_mut();
            for (key, value) in query {
                pairs.append_pair(key, value);
            }
            if let Some(proof) = proof(credential) {
                pairs.append_pair("appsecret_proof", &proof);
            }
        }
        url
    };
    // Paging links carry Meta's own query; the token goes in the header, never in a URL.
    url.query_pairs_mut().finish();
    let response = client
        .get(url)
        .bearer_auth(&credential.access_token)
        .timeout(TIMEOUT)
        .send_observed("meta-ads")
        .await
        .map_err(|_| MetaAdsError::unreachable())?;
    let status = response.status().as_u16();
    let body = response.json::<Value>().await.unwrap_or(Value::Null);
    if !(200..300).contains(&status) || body.get("error").is_some() {
        return Err(graph_error(status, &body));
    }
    Ok(body)
}

/// Every row of a paged listing.
async fn all_pages(
    client: &reqwest::Client,
    graph: &Graph,
    credential: &MetaAdsCredential,
    path: &str,
    query: &[(&str, String)],
) -> Result<Vec<Value>, MetaAdsError> {
    let mut rows = Vec::new();
    let mut page = get(client, graph, credential, path, query).await?;
    for _ in 0..MAX_PAGES {
        if let Some(data) = page.get("data").and_then(Value::as_array) {
            rows.extend(data.iter().cloned());
        }
        let Some(next) = page.pointer("/paging/next").and_then(Value::as_str) else {
            break;
        };
        page = get(client, graph, credential, next, &[]).await?;
    }
    Ok(rows)
}

/// The account: name, currency, status and funds.
pub async fn account(
    client: &reqwest::Client,
    graph: &Graph,
    credential: &MetaAdsCredential,
) -> Result<AccountInfo, MetaAdsError> {
    let path = format!("act_{}", credential.ad_account_id);
    let basic = get(
        client,
        graph,
        credential,
        &path,
        &[(
            "fields",
            "name,currency,timezone_name,account_status,amount_spent,balance,spend_cap".into(),
        )],
    )
    .await?;
    let currency = text(basic.get("currency"))
        .filter(|code| code.len() == 3 && code.bytes().all(|b| b.is_ascii_uppercase()))
        .unwrap_or_else(|| "INR".into());
    let offset = currency_offset(&currency);
    let money = |key: &str| number(basic.get(key)).map(|minor| minor / offset);
    // Prepay status and the payment method need more access on the account than ads_read; when
    // Meta refuses them the rest of the account still shows.
    let funding = get(
        client,
        graph,
        credential,
        &path,
        &[("fields", "is_prepay_account,funding_source_details".into())],
    )
    .await
    .unwrap_or(Value::Null);
    Ok(AccountInfo {
        name: text(basic.get("name")),
        timezone: text(basic.get("timezone_name")),
        account_status: basic.get("account_status").and_then(Value::as_i64),
        amount_spent: money("amount_spent"),
        balance: money("balance"),
        spend_cap: money("spend_cap").filter(|cap| *cap > 0.0),
        is_prepay_account: funding.get("is_prepay_account").and_then(Value::as_bool),
        funding_display: text(funding.pointer("/funding_source_details/display_string"))
            .map(|display| display.chars().take(200).collect()),
        currency,
    })
}

/// Every campaign with its objective, delivery status, launch time and budget (whole units).
pub async fn campaigns(
    client: &reqwest::Client,
    graph: &Graph,
    credential: &MetaAdsCredential,
    currency: &str,
) -> Result<Vec<Value>, MetaAdsError> {
    let offset = currency_offset(currency);
    let rows = all_pages(
        client,
        graph,
        credential,
        &format!("act_{}/campaigns", credential.ad_account_id),
        &[
            (
                "fields",
                "id,name,objective,status,effective_status,created_time,start_time,stop_time,daily_budget,lifetime_budget"
                    .into(),
            ),
            ("limit", "200".into()),
        ],
    )
    .await?;
    Ok(rows
        .iter()
        .filter_map(|row| {
            let id = text(row.get("id"))?;
            let budget = |key: &str| number(row.get(key)).filter(|v| *v > 0.0).map(|v| v / offset);
            Some(json!({
                "id": id,
                "name": text(row.get("name")),
                "objective": text(row.get("objective")),
                "effective_status": text(row.get("effective_status")).or_else(|| text(row.get("status"))),
                "created_time": text(row.get("created_time")),
                "start_time": text(row.get("start_time")),
                "stop_time": text(row.get("stop_time")),
                "daily_budget": budget("daily_budget"),
                "lifetime_budget": budget("lifetime_budget"),
            }))
        })
        .collect())
}

/// Leads Meta counts for a row: its own `lead` action, else the on-Facebook form total.
fn leads(row: &Map<String, Value>) -> u64 {
    let actions = row.get("actions").and_then(Value::as_array);
    let find = |kind: &str| {
        actions?
            .iter()
            .find(|action| action.get("action_type").and_then(Value::as_str) == Some(kind))
            .and_then(|action| number(action.get("value")))
    };
    find("lead")
        .or_else(|| find("onsite_conversion.lead_grouped"))
        .unwrap_or(0.0)
        .max(0.0) as u64
}

/// One row per campaign per day in [since, until] (YYYY-MM-DD in the account's timezone), shaped
/// for `apply_meta_ad_insights`.
pub async fn daily_insights(
    client: &reqwest::Client,
    graph: &Graph,
    credential: &MetaAdsCredential,
    since: &str,
    until: &str,
) -> Result<Vec<Value>, MetaAdsError> {
    let rows = all_pages(
        client,
        graph,
        credential,
        &format!("act_{}/insights", credential.ad_account_id),
        &[
            ("level", "campaign".into()),
            ("time_increment", "1".into()),
            ("time_range", json!({ "since": since, "until": until }).to_string()),
            (
                "fields",
                "campaign_id,campaign_name,spend,impressions,clicks,inline_link_clicks,reach,actions,date_start"
                    .into(),
            ),
            ("limit", "500".into()),
        ],
    )
    .await?;
    Ok(insight_rows(&rows))
}

/// The pure part of `daily_insights`, for tests.
pub fn insight_rows(rows: &[Value]) -> Vec<Value> {
    rows.iter()
        .filter_map(|row| {
            let object = row.as_object()?;
            let whole = |key: &str| number(object.get(key)).unwrap_or(0.0).max(0.0);
            Some(json!({
                "campaign_id": text(object.get("campaign_id"))?,
                "campaign_name": text(object.get("campaign_name")),
                "date": text(object.get("date_start"))?,
                "spend": format!("{:.2}", whole("spend")),
                "impressions": whole("impressions") as u64,
                "clicks": whole("clicks") as u64,
                "link_clicks": whole("inline_link_clicks") as u64,
                "reach": whole("reach") as u64,
                "leads": leads(object),
            }))
        })
        .collect()
}

/// Every ad with its delivery status, picture and preview link, shaped for `apply_marketing_ads`.
/// The picture is a signed link that expires, so each sync replaces it.
pub async fn ads(
    client: &reqwest::Client,
    graph: &Graph,
    credential: &MetaAdsCredential,
) -> Result<Vec<Value>, MetaAdsError> {
    let rows = all_pages(
        client,
        graph,
        credential,
        &format!("act_{}/ads", credential.ad_account_id),
        &[
            (
                "fields",
                "id,name,campaign_id,effective_status,created_time,updated_time,\
                 preview_shareable_link,creative{id,thumbnail_url,image_url,title,body}"
                    .into(),
            ),
            ("limit", "200".into()),
        ],
    )
    .await?;
    let mut ads = ad_rows(&rows);
    large_pictures(client, graph, credential, &mut ads).await;
    Ok(ads)
}

/// Meta answers a 64-pixel picture unless the creative itself is asked for a size, so the ads
/// without a full image are asked again in groups of 50, running ones first. A refusal keeps
/// the small picture.
async fn large_pictures(
    client: &reqwest::Client,
    graph: &Graph,
    credential: &MetaAdsCredential,
    ads: &mut [Value],
) {
    const GROUP: usize = 50;
    const GROUPS: usize = 6;
    let mut wanted: Vec<(bool, String)> = ads
        .iter()
        .filter(|ad| ad["large_picture"] == json!(false))
        .filter_map(|ad| Some((ad["status"] != "ACTIVE", text(ad.get("creative_id"))?)))
        .collect();
    wanted.sort();
    wanted.dedup();
    for group in wanted.chunks(GROUP).take(GROUPS) {
        let ids: Vec<&str> = group.iter().map(|(_, id)| id.as_str()).collect();
        let query = [
            ("ids", ids.join(",")),
            ("fields", "thumbnail_url".to_owned()),
            ("thumbnail_width", "600".to_owned()),
            ("thumbnail_height", "600".to_owned()),
        ];
        let Ok(found) = get(client, graph, credential, "", &query).await else {
            return;
        };
        use_large_pictures(ads, &found);
    }
}

/// The pure part of `large_pictures`, for tests.
fn use_large_pictures(ads: &mut [Value], found: &Value) {
    for ad in ads {
        let picture = ad["creative_id"]
            .as_str()
            .and_then(|id| text(found.get(id).and_then(|row| row.get("thumbnail_url"))));
        if let Some(picture) = picture {
            ad["thumbnail_url"] = json!(picture);
        }
    }
}

/// The pure part of `ads`, for tests.
pub fn ad_rows(rows: &[Value]) -> Vec<Value> {
    rows.iter()
        .filter_map(|row| {
            let image = text(row.pointer("/creative/image_url"));
            Some(json!({
                "id": text(row.get("id"))?,
                "campaign_id": text(row.get("campaign_id"))?,
                "creative_id": text(row.pointer("/creative/id")),
                "large_picture": image.is_some(),
                "text": text(row.pointer("/creative/body"))
                    .or_else(|| text(row.pointer("/creative/title"))),
                "name": text(row.get("name")),
                "status": text(row.get("effective_status")),
                "thumbnail_url": image
                    .or_else(|| text(row.pointer("/creative/thumbnail_url"))),
                "preview_url": text(row.get("preview_shareable_link")),
                "created_time": text(row.get("created_time")),
                "updated_time": text(row.get("updated_time")),
            }))
        })
        .collect()
}

/// One row per ad per day in [since, until], shaped for `apply_marketing_ads`.
pub async fn ad_daily_insights(
    client: &reqwest::Client,
    graph: &Graph,
    credential: &MetaAdsCredential,
    since: &str,
    until: &str,
) -> Result<Vec<Value>, MetaAdsError> {
    let rows = all_pages(
        client,
        graph,
        credential,
        &format!("act_{}/insights", credential.ad_account_id),
        &[
            ("level", "ad".into()),
            ("time_increment", "1".into()),
            (
                "time_range",
                json!({ "since": since, "until": until }).to_string(),
            ),
            (
                "fields",
                "ad_id,campaign_id,spend,impressions,clicks,reach,actions,date_start".into(),
            ),
            ("limit", "500".into()),
        ],
    )
    .await?;
    Ok(ad_insight_rows(&rows))
}

/// The pure part of `ad_daily_insights`, for tests.
pub fn ad_insight_rows(rows: &[Value]) -> Vec<Value> {
    rows.iter()
        .filter_map(|row| {
            let object = row.as_object()?;
            let whole = |key: &str| number(object.get(key)).unwrap_or(0.0).max(0.0);
            Some(json!({
                "ad_id": text(object.get("ad_id"))?,
                "campaign_id": text(object.get("campaign_id"))?,
                "date": text(object.get("date_start"))?,
                "spend": format!("{:.2}", whole("spend")),
                "impressions": whole("impressions") as u64,
                "clicks": whole("clicks") as u64,
                "reach": whole("reach") as u64,
                "results": leads(object),
            }))
        })
        .collect()
}

/// Unique reach for the whole account over [since, until]; daily reach cannot be summed.
pub async fn account_reach(
    client: &reqwest::Client,
    graph: &Graph,
    credential: &MetaAdsCredential,
    since: &str,
    until: &str,
) -> Result<Option<u64>, MetaAdsError> {
    let page = get(
        client,
        graph,
        credential,
        &format!("act_{}/insights", credential.ad_account_id),
        &[
            ("level", "account".into()),
            (
                "time_range",
                json!({ "since": since, "until": until }).to_string(),
            ),
            ("fields", "reach".into()),
        ],
    )
    .await?;
    Ok(page
        .pointer("/data/0/reach")
        .and_then(|reach| number(Some(reach)))
        .map(|reach| reach.max(0.0) as u64))
}

/// The ad account ID as the CRM stores it: digits only, from `123` or `act_123`.
pub fn normalize_ad_account_id(value: &str) -> Option<String> {
    let trimmed = value.trim();
    let digits = trimmed.strip_prefix("act_").unwrap_or(trimmed);
    (5..=32)
        .contains(&digits.len())
        .then_some(digits)
        .filter(|digits| digits.bytes().all(|b| b.is_ascii_digit()))
        .map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_daily_rows_and_leads() {
        let rows = vec![
            json!({ "campaign_id": "120", "campaign_name": "Kushaq", "date_start": "2026-12-09",
                    "spend": "1234.5", "impressions": "2000", "clicks": "40", "inline_link_clicks": "30",
                    "reach": "1500", "actions": [
                        { "action_type": "link_click", "value": "30" },
                        { "action_type": "lead", "value": "7" } ] }),
            json!({ "campaign_id": "121", "date_start": "2026-12-09", "spend": "10",
                    "actions": [ { "action_type": "onsite_conversion.lead_grouped", "value": "2" } ] }),
            json!({ "campaign_name": "no id", "date_start": "2026-12-09" }),
        ];
        let out = insight_rows(&rows);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0]["spend"], "1234.50");
        assert_eq!(out[0]["leads"], 7);
        assert_eq!(out[0]["link_clicks"], 30);
        assert_eq!(out[1]["leads"], 2);
        assert_eq!(out[1]["impressions"], 0);
    }

    #[test]
    fn reads_ads_and_their_days() {
        let mut ads = ad_rows(&[
            json!({ "id": "900", "campaign_id": "120", "name": "Reel 1", "effective_status": "ACTIVE",
                    "created_time": "2026-12-01T10:00:00+0530", "preview_shareable_link": "https://fb.me/x",
                    "creative": { "id": "7", "thumbnail_url": "https://scontent.example/t.jpg",
                                  "body": "Zero down payment" } }),
            json!({ "id": "901", "name": "no campaign" }),
        ]);
        assert_eq!(ads.len(), 1);
        assert_eq!(ads[0]["thumbnail_url"], "https://scontent.example/t.jpg");
        assert_eq!(ads[0]["status"], "ACTIVE");
        assert_eq!(ads[0]["text"], "Zero down payment");
        assert_eq!(ads[0]["large_picture"], false);
        use_large_pictures(
            &mut ads,
            &json!({ "7": { "id": "7", "thumbnail_url": "https://scontent.example/600.jpg" } }),
        );
        assert_eq!(ads[0]["thumbnail_url"], "https://scontent.example/600.jpg");
        let full = ad_rows(&[
            json!({ "id": "902", "campaign_id": "120", "creative": { "id": "8",
            "thumbnail_url": "https://scontent.example/s.jpg", "image_url": "https://scontent.example/full.jpg" } }),
        ]);
        assert_eq!(
            full[0]["thumbnail_url"],
            "https://scontent.example/full.jpg"
        );
        let days = ad_insight_rows(&[
            json!({ "ad_id": "900", "campaign_id": "120", "date_start": "2026-12-09", "spend": "50.5",
                    "impressions": "100", "actions": [{ "action_type": "lead", "value": "2" }] }),
            json!({ "campaign_id": "120", "date_start": "2026-12-09" }),
        ]);
        assert_eq!(days.len(), 1);
        assert_eq!(days[0]["spend"], "50.50");
        assert_eq!(days[0]["results"], 2);
        assert_eq!(days[0]["clicks"], 0);
    }

    #[test]
    fn classifies_graph_errors() {
        let error = |code: i64| MetaAdsError {
            http_status: 400,
            code: Some(code),
            subcode: None,
        };
        assert_eq!(error(190).safe_code(), "META_ADS_TOKEN_INVALID");
        assert!(error(190).needs_admin());
        assert_eq!(error(200).safe_code(), "META_ADS_PERMISSION_DENIED");
        assert_eq!(error(17).safe_code(), "META_ADS_RATE_LIMITED");
        assert!(!error(17).needs_admin());
        assert_eq!(error(80004).safe_code(), "META_ADS_RATE_LIMITED");
        assert_eq!(
            MetaAdsError::unreachable().safe_code(),
            "META_ADS_UNREACHABLE"
        );
    }

    #[test]
    fn normalizes_account_ids_and_offsets() {
        assert_eq!(
            normalize_ad_account_id("act_1234567").as_deref(),
            Some("1234567")
        );
        assert_eq!(
            normalize_ad_account_id(" 1234567 ").as_deref(),
            Some("1234567")
        );
        assert_eq!(normalize_ad_account_id("act_12a4567"), None);
        assert_eq!(currency_offset("INR"), 100.0);
        assert_eq!(currency_offset("JPY"), 1.0);
    }
}
