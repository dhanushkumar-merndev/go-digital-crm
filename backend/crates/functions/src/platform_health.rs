//! `platform-health`: the Super Admin Platform Health page's live metrics from Prometheus.
//!
//! The queries are fixed here; the browser never sends PromQL. Prometheus is optional:
//! when `PROMETHEUS_URL` is unset or does not answer within a few seconds the response
//! says `available: false` and the page shows its database signals only. Nothing in the
//! response is secret: service names, rates and alert summaries.

use std::time::Duration;

use axum::http::StatusCode;
use axum::response::Response;
use chrono::{TimeZone, Utc};
use serde_json::{Value, json};

use crate::kit::{self, ok, post_only};
use crate::platform_admins::require_super_admin;
use crate::{FnRequest, FnState, Registry};

const QUERY_TIMEOUT: Duration = Duration::from_secs(4);
const DEFAULT_PROMETHEUS_URL: &str = "http://prometheus:9090";

/// Services the page lists, by Prometheus job name, with the label shown.
pub(crate) const SERVICES: &[(&str, &str)] = &[
    ("crm-api", "API and auth"),
    ("crm-worker", "Background jobs"),
    ("crm-whatsapp", "Personal WhatsApp"),
    ("voice-server", "Voice and AI calls"),
    ("caddy", "Web gateway"),
    ("postgres", "Database exporter"),
    ("loki", "Logs"),
];

const UP_BY_JOB: &str = "max by (job) (up)";
const API_RPS: &str = "sum(rate(crm_api_requests_total[5m]))";
// `or vector(0)`: with no 5xx at all the series does not exist, and the rate is 0, not unknown.
const API_ERROR_RATE: &str = "(sum(rate(crm_api_requests_total{status=\"5xx\"}[5m])) or vector(0)) \
    / clamp_min(sum(rate(crm_api_requests_total[5m])), 1e-9)";
const API_P95: &str =
    "histogram_quantile(0.95, sum by (le) (rate(crm_api_request_duration_seconds_bucket[5m])))";
const REALTIME_SOCKETS: &str = "sum(crm_api_realtime_sockets)";
const DB_POOL: &str = "sum(crm_api_db_pool_connections)";
const DB_POOL_IDLE: &str = "sum(crm_api_db_pool_idle)";
const REQUESTS_HOURLY: &str = "sum(increase(crm_api_requests_total[1h]))";
const ERRORS_HOURLY: &str = "sum(increase(crm_api_requests_total{status=\"5xx\"}[1h]))";
const JOBS_OK_HOURLY: &str = "sum(increase(crm_worker_jobs_total{outcome=\"succeeded\"}[1h]))";
const JOBS_FAILED_HOURLY: &str = "sum(increase(crm_worker_jobs_total{outcome=\"failed\"}[1h]))";
const ERRORS_BY_SURFACE: &str =
    "sum by (surface) (increase(crm_api_requests_total{status=\"5xx\"}[24h]))";
const PROVIDER_FAILURES: &str =
    "sum by (provider) (increase(crm_provider_calls_total{outcome!=\"ok\"}[24h]))";

pub fn register(registry: &mut Registry) {
    registry.register("platform-health", kit::handler(platform_health));
}

fn prometheus_url() -> Option<String> {
    let raw = std::env::var("PROMETHEUS_URL").unwrap_or_else(|_| DEFAULT_PROMETHEUS_URL.into());
    let trimmed = raw.trim().trim_end_matches('/');
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

struct Prometheus<'a> {
    http: &'a reqwest::Client,
    base: String,
}

impl Prometheus<'_> {
    async fn get(&self, path: &str, params: &[(&str, String)]) -> Result<Value, String> {
        let url = reqwest::Url::parse_with_params(&format!("{}{path}", self.base), params)
            .map_err(|_| "PROMETHEUS_BAD_URL".to_owned())?;
        let response = self
            .http
            .get(url)
            .timeout(QUERY_TIMEOUT)
            .send()
            .await
            .map_err(|_| "PROMETHEUS_UNREACHABLE".to_owned())?;
        if !response.status().is_success() {
            return Err(format!("PROMETHEUS_HTTP_{}", response.status().as_u16()));
        }
        let body: Value = response.json().await.map_err(|_| "PROMETHEUS_BAD_BODY")?;
        if body.get("status").and_then(Value::as_str) != Some("success") {
            return Err("PROMETHEUS_QUERY_FAILED".into());
        }
        Ok(body.get("data").cloned().unwrap_or(Value::Null))
    }

    async fn instant(&self, query: &str) -> Result<Value, String> {
        self.get("/api/v1/query", &[("query", query.to_owned())])
            .await
    }

    async fn range(&self, query: &str, start: i64, end: i64) -> Result<Value, String> {
        self.get(
            "/api/v1/query_range",
            &[
                ("query", query.to_owned()),
                ("start", start.to_string()),
                ("end", end.to_string()),
                ("step", "3600".into()),
            ],
        )
        .await
    }
}

fn sample_value(sample: &Value) -> Option<f64> {
    let number = sample.get("value")?.get(1)?.as_str()?.parse::<f64>().ok()?;
    number.is_finite().then_some(number)
}

/// The single number of an instant vector, or null when the series does not exist.
pub(crate) fn scalar(data: &Value) -> Option<f64> {
    data.get("result")?
        .as_array()?
        .first()
        .and_then(sample_value)
}

/// `label value -> number` for an instant vector grouped by `label`.
pub(crate) fn by_label(data: &Value, label: &str) -> Vec<(String, f64)> {
    let mut rows: Vec<(String, f64)> = data
        .get("result")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|sample| {
            let name = sample.get("metric")?.get(label)?.as_str()?.to_owned();
            Some((name, sample_value(sample)?))
        })
        .collect();
    rows.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    rows
}

/// Hourly points of a single-series range vector, keyed by unix second.
fn range_points(data: &Value) -> Vec<(i64, f64)> {
    data.get("result")
        .and_then(Value::as_array)
        .and_then(|result| result.first())
        .and_then(|series| series.get("values"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|point| {
            let at = point.get(0)?.as_f64()? as i64;
            let value = point.get(1)?.as_str()?.parse::<f64>().ok()?;
            Some((at, if value.is_finite() { value } else { 0.0 }))
        })
        .collect()
}

/// Two hourly series on one axis of 24 hour labels (IST), as `{name, value, secondary}`.
pub(crate) fn hourly_pairs(start: i64, primary: &Value, secondary: &Value) -> Vec<Value> {
    let first: std::collections::HashMap<i64, f64> = range_points(primary).into_iter().collect();
    let second: std::collections::HashMap<i64, f64> = range_points(secondary).into_iter().collect();
    let ist = chrono::FixedOffset::east_opt(5 * 3600 + 1800).expect("IST offset");
    (0..=24)
        .map(|hour| {
            let at = start + hour * 3600;
            let label = Utc
                .timestamp_opt(at, 0)
                .single()
                .map(|time| time.with_timezone(&ist).format("%H:00").to_string())
                .unwrap_or_default();
            json!({
                "name": label,
                "value": first.get(&at).copied().unwrap_or(0.0).round() as i64,
                "secondary": second.get(&at).copied().unwrap_or(0.0).round() as i64,
            })
        })
        .collect()
}

/// Firing alerts, minus the always-firing Watchdog.
pub(crate) fn firing_alerts(data: &Value) -> Vec<Value> {
    data.get("alerts")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|alert| alert.get("state").and_then(Value::as_str) == Some("firing"))
        .filter_map(|alert| {
            let labels = alert.get("labels")?;
            let name = labels.get("alertname")?.as_str()?;
            if name == "Watchdog" {
                return None;
            }
            Some(json!({
                "name": name,
                "severity": labels.get("severity").and_then(Value::as_str).unwrap_or("warning"),
                "summary": alert
                    .get("annotations")
                    .and_then(|annotations| annotations.get("summary"))
                    .and_then(Value::as_str)
                    .unwrap_or(""),
                "since": alert.get("activeAt").and_then(Value::as_str),
            }))
        })
        .collect()
}

fn unavailable(reason: &str) -> Value {
    json!({ "available": false, "reason": reason })
}

async fn collect(state: &FnState) -> Value {
    let Some(base) = prometheus_url() else {
        return unavailable("PROMETHEUS_NOT_CONFIGURED");
    };
    let prometheus = Prometheus {
        http: &state.http,
        base,
    };
    // One cheap query first: when Prometheus is down, answer at once instead of waiting
    // out every query's timeout.
    let up = match prometheus.instant(UP_BY_JOB).await {
        Ok(data) => data,
        Err(reason) => return unavailable(&reason),
    };
    let end = Utc::now().timestamp() / 3600 * 3600;
    let start = end - 24 * 3600;
    let (rps, error_rate, p95, sockets, pool, pool_idle, by_surface, providers, alerts) = tokio::join!(
        prometheus.instant(API_RPS),
        prometheus.instant(API_ERROR_RATE),
        prometheus.instant(API_P95),
        prometheus.instant(REALTIME_SOCKETS),
        prometheus.instant(DB_POOL),
        prometheus.instant(DB_POOL_IDLE),
        prometheus.instant(ERRORS_BY_SURFACE),
        prometheus.instant(PROVIDER_FAILURES),
        prometheus.get("/api/v1/alerts", &[]),
    );
    let (requests, errors, jobs_ok, jobs_failed) = tokio::join!(
        prometheus.range(REQUESTS_HOURLY, start, end),
        prometheus.range(ERRORS_HOURLY, start, end),
        prometheus.range(JOBS_OK_HOURLY, start, end),
        prometheus.range(JOBS_FAILED_HOURLY, start, end),
    );
    let number = |result: &Result<Value, String>| result.as_ref().ok().and_then(scalar);
    let empty = Value::Null;
    let up_rows = by_label(&up, "job");
    let services: Vec<Value> = SERVICES
        .iter()
        .map(|(job, label)| {
            let state = up_rows
                .iter()
                .find(|(name, _)| name == job)
                .map(|(_, value)| if *value >= 1.0 { "UP" } else { "DOWN" })
                .unwrap_or("NOT_SCRAPED");
            json!({ "job": job, "label": label, "state": state })
        })
        .collect();
    let named = |result: &Result<Value, String>, label: &str| -> Vec<Value> {
        result
            .as_ref()
            .map(|data| by_label(data, label))
            .unwrap_or_default()
            .into_iter()
            .filter(|(_, value)| *value >= 0.5)
            .map(|(name, value)| json!({ "name": name, "value": value.round() as i64 }))
            .collect()
    };
    json!({
        "available": true,
        "services": services,
        "api": {
            "requests_per_second": number(&rps),
            "error_rate": number(&error_rate),
            "p95_ms": number(&p95).map(|seconds| (seconds * 1000.0).round()),
            "realtime_sockets": number(&sockets),
            "db_pool_connections": number(&pool),
            "db_pool_idle": number(&pool_idle),
        },
        "requests_24h": hourly_pairs(
            start,
            requests.as_ref().unwrap_or(&empty),
            errors.as_ref().unwrap_or(&empty),
        ),
        "jobs_24h": hourly_pairs(
            start,
            jobs_ok.as_ref().unwrap_or(&empty),
            jobs_failed.as_ref().unwrap_or(&empty),
        ),
        "errors_by_surface": named(&by_surface, "surface"),
        "provider_failures_24h": named(&providers, "provider"),
        "alerts": alerts.as_ref().map(firing_alerts).unwrap_or_default(),
    })
}

async fn platform_health(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(response) = post_only(&request, &request_id) {
        return response;
    }
    if let Err(response) = require_super_admin(&state, &request).await {
        return response;
    }
    ok(collect(&state).await, StatusCode::OK, &request_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scalar_and_labels_read_instant_vectors() {
        let data = json!({ "resultType": "vector", "result": [
            { "metric": { "job": "crm-api" }, "value": [1, "1"] },
            { "metric": { "job": "caddy" }, "value": [1, "0"] },
            { "metric": { "job": "bad" }, "value": [1, "NaN"] },
        ]});
        assert_eq!(scalar(&data), Some(1.0));
        assert_eq!(
            by_label(&data, "job"),
            vec![("crm-api".to_owned(), 1.0), ("caddy".to_owned(), 0.0)]
        );
        assert_eq!(scalar(&json!({ "result": [] })), None);
    }

    #[test]
    fn hourly_pairs_fill_missing_hours_with_zero() {
        let start = 1_765_065_600; // a whole hour
        let primary = json!({ "result": [{ "values": [[start, "10.4"], [start + 7200, "3"]] }] });
        let rows = hourly_pairs(start, &primary, &Value::Null);
        assert_eq!(rows.len(), 25);
        assert_eq!(rows[0]["value"], 10);
        assert_eq!(rows[1]["value"], 0);
        assert_eq!(rows[2]["value"], 3);
        assert_eq!(rows[0]["secondary"], 0);
    }

    #[test]
    fn alerts_keep_firing_only_and_drop_watchdog() {
        let data = json!({ "alerts": [
            { "state": "firing", "labels": { "alertname": "Watchdog" } },
            { "state": "pending", "labels": { "alertname": "DiskFilling" } },
            { "state": "firing", "labels": { "alertname": "ServiceDown", "severity": "critical" },
              "annotations": { "summary": "crm-worker is down" }, "activeAt": "2026-12-07T10:00:00Z" },
        ]});
        let alerts = firing_alerts(&data);
        assert_eq!(alerts.len(), 1);
        assert_eq!(alerts[0]["name"], "ServiceDown");
        assert_eq!(alerts[0]["severity"], "critical");
    }
}
