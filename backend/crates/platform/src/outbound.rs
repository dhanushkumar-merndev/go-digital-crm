//! Calls to outside providers (Brevo, Tigris, Meta, Sarvam, the AI providers, ...), counted
//! per provider and outcome for the Grafana "Providers" board and the `ProviderFailing`
//! alert. Every service renders the same process-wide table on its own `/metrics`.
//!
//! Send a request with `.send_observed("brevo")` instead of `.send()`. Provider names are
//! `&'static str` written at the call site, so the label set stays small and fixed.
//!
//! Outcome: `ok` (1xx-3xx), `rejected` (4xx: a bad key, a revoked token, a refused
//! payload) or `error` (5xx, a timeout or no connection).

use std::collections::BTreeMap;
use std::fmt::Write;
use std::future::Future;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

/// Latency bounds in seconds, matching crm-api's request histogram.
const BUCKETS: [f64; 10] = [0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 30.0, 60.0];
const OUTCOMES: [&str; 3] = ["ok", "rejected", "error"];

#[derive(Default)]
struct Stats {
    calls: [u64; 3],
    /// Non-cumulative bucket counts; the last slot is +Inf.
    buckets: [u64; 11],
    seconds: f64,
}

static TABLE: LazyLock<Mutex<BTreeMap<&'static str, Stats>>> =
    LazyLock::new(|| Mutex::new(BTreeMap::new()));

fn outcome(status: Option<u16>) -> usize {
    match status {
        Some(code) if code < 400 => 0,
        Some(code) if code < 500 => 1,
        _ => 2,
    }
}

/// Records one finished call. `status` is `None` when no response came back.
pub fn record(provider: &'static str, status: Option<u16>, elapsed: Duration) {
    let seconds = elapsed.as_secs_f64();
    let slot = BUCKETS
        .iter()
        .position(|bound| seconds <= *bound)
        .unwrap_or(BUCKETS.len());
    let Ok(mut table) = TABLE.lock() else {
        return;
    };
    let stats = table.entry(provider).or_default();
    stats.calls[outcome(status)] += 1;
    stats.buckets[slot] += 1;
    stats.seconds += seconds;
}

/// Prometheus text lines for every provider called so far.
pub fn render(out: &mut String) {
    out.push_str("# TYPE crm_provider_calls_total counter\n");
    out.push_str("# TYPE crm_provider_call_duration_seconds histogram\n");
    let Ok(table) = TABLE.lock() else {
        return;
    };
    for (provider, stats) in table.iter() {
        for (i, name) in OUTCOMES.iter().enumerate() {
            let _ = writeln!(
                out,
                "crm_provider_calls_total{{provider=\"{provider}\",outcome=\"{name}\"}} {}",
                stats.calls[i]
            );
        }
        let mut running = 0;
        for (i, bound) in BUCKETS.iter().enumerate() {
            running += stats.buckets[i];
            let _ = writeln!(
                out,
                "crm_provider_call_duration_seconds_bucket{{provider=\"{provider}\",le=\"{bound}\"}} {running}"
            );
        }
        let total: u64 = stats.buckets.iter().sum();
        let _ = writeln!(
            out,
            "crm_provider_call_duration_seconds_bucket{{provider=\"{provider}\",le=\"+Inf\"}} {total}\n\
             crm_provider_call_duration_seconds_sum{{provider=\"{provider}\"}} {:.6}\n\
             crm_provider_call_duration_seconds_count{{provider=\"{provider}\"}} {total}",
            stats.seconds
        );
    }
}

/// `.send_observed("provider")`: `.send()` that also counts the call.
pub trait ObservedSend {
    fn send_observed(
        self,
        provider: &'static str,
    ) -> impl Future<Output = reqwest::Result<reqwest::Response>> + Send;
}

impl ObservedSend for reqwest::RequestBuilder {
    async fn send_observed(self, provider: &'static str) -> reqwest::Result<reqwest::Response> {
        let started = Instant::now();
        let result = self.send().await;
        let status = result
            .as_ref()
            .ok()
            .map(|response| response.status().as_u16());
        record(provider, status, started.elapsed());
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_outcomes_and_latency_per_provider() {
        record("test-provider", Some(200), Duration::from_millis(30));
        record("test-provider", Some(401), Duration::from_millis(300));
        record("test-provider", Some(503), Duration::from_secs(2));
        record("test-provider", None, Duration::from_secs(70));
        let mut out = String::new();
        render(&mut out);
        assert!(
            out.contains("crm_provider_calls_total{provider=\"test-provider\",outcome=\"ok\"} 1")
        );
        assert!(out.contains(
            "crm_provider_calls_total{provider=\"test-provider\",outcome=\"rejected\"} 1"
        ));
        assert!(
            out.contains(
                "crm_provider_calls_total{provider=\"test-provider\",outcome=\"error\"} 2"
            )
        );
        assert!(out.contains(
            "crm_provider_call_duration_seconds_bucket{provider=\"test-provider\",le=\"0.05\"} 1"
        ));
        assert!(out.contains(
            "crm_provider_call_duration_seconds_bucket{provider=\"test-provider\",le=\"60\"} 3"
        ));
        assert!(
            out.contains("crm_provider_call_duration_seconds_count{provider=\"test-provider\"} 4")
        );
    }
}
