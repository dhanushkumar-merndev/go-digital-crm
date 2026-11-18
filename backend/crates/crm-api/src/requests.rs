//! Per-request plumbing that wraps every route.
//!
//! - `detach`: runs the handler in its own task, so a client that disconnects (a browser
//!   navigating away, a provider timing out) cannot stop a handler between two steps,
//!   e.g. after an email is sent but before the token row is written. The work finishes
//!   and commits or rolls back on its own, as it did behind PostgREST.
//! - `RequestMetrics`: request counts and total latency per API surface and status class,
//!   exported on `/metrics` for the dashboards and the stress runs.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};

const SURFACES: [&str; 5] = ["auth", "rest", "functions", "realtime", "other"];
const CLASSES: [&str; 4] = ["2xx", "3xx", "4xx", "5xx"];
/// Histogram upper bounds in seconds, for p50/p95/p99 in Grafana.
const BUCKETS: [f64; 12] = [
    0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 30.0,
];

#[derive(Default)]
struct Cell {
    count: AtomicU64,
    micros: AtomicU64,
}

#[derive(Default)]
pub struct RequestMetrics {
    cells: [[Cell; 4]; 5],
    /// Cumulative-free bucket counts per surface; the last slot is +Inf.
    buckets: [[AtomicU64; 13]; 5],
    in_flight: AtomicU64,
}

fn surface(path: &str) -> usize {
    let prefix = path.trim_start_matches('/').split('/').next().unwrap_or("");
    match prefix {
        "auth" => 0,
        "rest" => 1,
        "functions" => 2,
        "realtime" => 3,
        _ => 4,
    }
}

fn class(status: StatusCode) -> usize {
    match status.as_u16() {
        0..=299 => 0,
        300..=399 => 1,
        400..=499 => 2,
        _ => 3,
    }
}

impl RequestMetrics {
    fn record(&self, path: &str, status: StatusCode, started: Instant) {
        let s = surface(path);
        let cell = &self.cells[s][class(status)];
        cell.count.fetch_add(1, Ordering::Relaxed);
        let elapsed = started.elapsed();
        let micros = u64::try_from(elapsed.as_micros()).unwrap_or(u64::MAX);
        cell.micros.fetch_add(micros, Ordering::Relaxed);
        let seconds = elapsed.as_secs_f64();
        let slot = BUCKETS
            .iter()
            .position(|bound| seconds <= *bound)
            .unwrap_or(BUCKETS.len());
        self.buckets[s][slot].fetch_add(1, Ordering::Relaxed);
    }

    /// Prometheus text lines, appended to the `/metrics` body.
    pub fn render(&self, out: &mut String) {
        use std::fmt::Write;
        out.push_str("# TYPE crm_api_requests_total counter\n");
        out.push_str("# TYPE crm_api_request_seconds_sum counter\n");
        for (s, surface) in SURFACES.iter().enumerate() {
            for (c, class) in CLASSES.iter().enumerate() {
                let cell = &self.cells[s][c];
                let count = cell.count.load(Ordering::Relaxed);
                if count == 0 {
                    continue;
                }
                let seconds = cell.micros.load(Ordering::Relaxed) as f64 / 1_000_000.0;
                let _ = writeln!(
                    out,
                    "crm_api_requests_total{{surface=\"{surface}\",status=\"{class}\"}} {count}"
                );
                let _ = writeln!(
                    out,
                    "crm_api_request_seconds_sum{{surface=\"{surface}\",status=\"{class}\"}} {seconds:.6}"
                );
            }
        }
        out.push_str("# TYPE crm_api_request_duration_seconds histogram\n");
        for (s, surface) in SURFACES.iter().enumerate() {
            let total: u64 = self.buckets[s]
                .iter()
                .map(|bucket| bucket.load(Ordering::Relaxed))
                .sum();
            if total == 0 {
                continue;
            }
            let mut running = 0;
            for (i, bound) in BUCKETS.iter().enumerate() {
                running += self.buckets[s][i].load(Ordering::Relaxed);
                let _ = writeln!(
                    out,
                    "crm_api_request_duration_seconds_bucket{{surface=\"{surface}\",le=\"{bound}\"}} {running}"
                );
            }
            let sum: f64 = (0..CLASSES.len())
                .map(|c| self.cells[s][c].micros.load(Ordering::Relaxed) as f64 / 1_000_000.0)
                .sum();
            let _ = writeln!(
                out,
                "crm_api_request_duration_seconds_bucket{{surface=\"{surface}\",le=\"+Inf\"}} {total}\n\
                 crm_api_request_duration_seconds_sum{{surface=\"{surface}\"}} {sum:.6}\n\
                 crm_api_request_duration_seconds_count{{surface=\"{surface}\"}} {total}"
            );
        }
        let _ = writeln!(
            out,
            "# TYPE crm_api_requests_in_flight gauge\ncrm_api_requests_in_flight {}",
            self.in_flight.load(Ordering::Relaxed)
        );
    }
}

pub async fn detach(
    State(metrics): State<Arc<RequestMetrics>>,
    request: Request,
    next: Next,
) -> Response {
    let path = request.uri().path().to_owned();
    let started = Instant::now();
    metrics.in_flight.fetch_add(1, Ordering::Relaxed);
    let task_metrics = Arc::clone(&metrics);
    let handle = tokio::spawn(async move {
        let response = next.run(request).await;
        task_metrics.in_flight.fetch_sub(1, Ordering::Relaxed);
        task_metrics.record(&path, response.status(), started);
        response
    });
    match handle.await {
        Ok(response) => response,
        Err(error) => {
            metrics.in_flight.fetch_sub(1, Ordering::Relaxed);
            tracing::error!(%error, "request task failed");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn buckets_by_surface_and_class() {
        let metrics = RequestMetrics::default();
        metrics.record("/rest/v1/rpc/x", StatusCode::OK, Instant::now());
        metrics.record("/rest/v1/leads", StatusCode::OK, Instant::now());
        metrics.record("/auth/v1/token", StatusCode::BAD_REQUEST, Instant::now());
        metrics.record("/health", StatusCode::SERVICE_UNAVAILABLE, Instant::now());
        let mut out = String::new();
        metrics.render(&mut out);
        assert!(out.contains("crm_api_requests_total{surface=\"rest\",status=\"2xx\"} 2"));
        assert!(out.contains("crm_api_requests_total{surface=\"auth\",status=\"4xx\"} 1"));
        assert!(out.contains("crm_api_requests_total{surface=\"other\",status=\"5xx\"} 1"));
        assert!(!out.contains("functions"));
        assert!(
            out.contains(
                "crm_api_request_duration_seconds_bucket{surface=\"rest\",le=\"0.005\"} 2"
            )
        );
        assert!(out.contains("crm_api_request_duration_seconds_count{surface=\"rest\"} 2"));
    }
}
