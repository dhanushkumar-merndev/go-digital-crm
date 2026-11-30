//! Per-request plumbing that wraps every route.
//!
//! - `detach`: runs the handler in its own task, so a client that disconnects (a browser
//!   navigating away, a provider timing out) cannot stop a handler between two steps,
//!   e.g. after an email is sent but before the token row is written. The work finishes
//!   and commits or rolls back on its own, as it did behind PostgREST.
//! - `RequestMetrics`: request counts and total latency per API surface and status class,
//!   and per `/functions/v1/{name}` handler, exported on `/metrics` for the dashboards,
//!   the alerts and the stress runs. Function names come from the registry, so the label
//!   set is fixed: an unknown name is counted as `other`.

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

pub struct RequestMetrics {
    cells: [[Cell; 4]; 5],
    /// Cumulative-free bucket counts per surface; the last slot is +Inf.
    buckets: [[AtomicU64; 13]; 5],
    in_flight: AtomicU64,
    /// Registered function names, sorted; `fn_cells` has one more slot for `other`.
    functions: Vec<&'static str>,
    fn_cells: Vec<[Cell; 4]>,
    fn_buckets: Vec<[AtomicU64; 13]>,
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

/// The handler name in `/functions/v1/{name}[/...]`, if the path is a function call.
fn function_name(path: &str) -> Option<&str> {
    let rest = path.trim_start_matches('/').strip_prefix("functions/v1/")?;
    rest.split('/').next().filter(|name| !name.is_empty())
}

impl RequestMetrics {
    pub fn new(mut functions: Vec<&'static str>) -> Self {
        functions.sort_unstable();
        functions.dedup();
        let slots = functions.len() + 1;
        Self {
            cells: Default::default(),
            buckets: Default::default(),
            in_flight: AtomicU64::new(0),
            fn_cells: (0..slots).map(|_| Default::default()).collect(),
            fn_buckets: (0..slots).map(|_| Default::default()).collect(),
            functions,
        }
    }

    fn record(&self, path: &str, status: StatusCode, started: Instant) {
        let s = surface(path);
        let c = class(status);
        let elapsed = started.elapsed();
        let micros = u64::try_from(elapsed.as_micros()).unwrap_or(u64::MAX);
        let seconds = elapsed.as_secs_f64();
        let slot = BUCKETS
            .iter()
            .position(|bound| seconds <= *bound)
            .unwrap_or(BUCKETS.len());
        let cell = &self.cells[s][c];
        cell.count.fetch_add(1, Ordering::Relaxed);
        cell.micros.fetch_add(micros, Ordering::Relaxed);
        self.buckets[s][slot].fetch_add(1, Ordering::Relaxed);
        if let Some(name) = function_name(path) {
            let f = self
                .functions
                .binary_search(&name)
                .unwrap_or(self.functions.len());
            let cell = &self.fn_cells[f][c];
            cell.count.fetch_add(1, Ordering::Relaxed);
            cell.micros.fetch_add(micros, Ordering::Relaxed);
            self.fn_buckets[f][slot].fetch_add(1, Ordering::Relaxed);
        }
    }

    fn render_functions(&self, out: &mut String) {
        use std::fmt::Write;
        out.push_str("# TYPE crm_api_function_requests_total counter\n");
        out.push_str("# TYPE crm_api_function_duration_seconds histogram\n");
        let names = self
            .functions
            .iter()
            .copied()
            .chain(std::iter::once("other"));
        for (f, name) in names.enumerate() {
            let mut sum = 0.0;
            for (c, class) in CLASSES.iter().enumerate() {
                let cell = &self.fn_cells[f][c];
                let count = cell.count.load(Ordering::Relaxed);
                sum += cell.micros.load(Ordering::Relaxed) as f64 / 1_000_000.0;
                if count > 0 {
                    let _ = writeln!(
                        out,
                        "crm_api_function_requests_total{{function=\"{name}\",status=\"{class}\"}} {count}"
                    );
                }
            }
            let total: u64 = self.fn_buckets[f]
                .iter()
                .map(|bucket| bucket.load(Ordering::Relaxed))
                .sum();
            if total == 0 {
                continue;
            }
            let mut running = 0;
            for (i, bound) in BUCKETS.iter().enumerate() {
                running += self.fn_buckets[f][i].load(Ordering::Relaxed);
                let _ = writeln!(
                    out,
                    "crm_api_function_duration_seconds_bucket{{function=\"{name}\",le=\"{bound}\"}} {running}"
                );
            }
            let _ = writeln!(
                out,
                "crm_api_function_duration_seconds_bucket{{function=\"{name}\",le=\"+Inf\"}} {total}\n\
                 crm_api_function_duration_seconds_sum{{function=\"{name}\"}} {sum:.6}\n\
                 crm_api_function_duration_seconds_count{{function=\"{name}\"}} {total}"
            );
        }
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
        self.render_functions(out);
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

/// Resolves the client address once, at the edge, and rewrites `X-Forwarded-For` to that
/// one address (dropping `X-Real-IP`, `CF-Connecting-IP` and `Forwarded`). Every limiter and
/// audit row downstream reads the first `X-Forwarded-For` entry, so none of them can be
/// fed an address the caller made up. See `platform::net`.
pub async fn client_ip(mut request: Request, next: Next) -> Response {
    let peer = request
        .extensions()
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        .map_or(platform::net::UNKNOWN_CLIENT, |info| info.0.ip());
    let ip = platform::net::trusted_client_ip(request.headers(), peer);
    let headers = request.headers_mut();
    for name in ["x-real-ip", "cf-connecting-ip", "forwarded"] {
        headers.remove(name);
    }
    if let Ok(value) = axum::http::HeaderValue::from_str(&ip.to_string()) {
        headers.insert("x-forwarded-for", value);
    }
    request.extensions_mut().insert(platform::net::ClientIp(ip));
    next.run(request).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn buckets_by_surface_and_class() {
        let metrics = RequestMetrics::new(Vec::new());
        metrics.record("/rest/v1/rpc/x", StatusCode::OK, Instant::now());
        metrics.record("/rest/v1/leads", StatusCode::OK, Instant::now());
        metrics.record("/auth/v1/token", StatusCode::BAD_REQUEST, Instant::now());
        metrics.record("/health", StatusCode::SERVICE_UNAVAILABLE, Instant::now());
        let mut out = String::new();
        metrics.render(&mut out);
        assert!(out.contains("crm_api_requests_total{surface=\"rest\",status=\"2xx\"} 2"));
        assert!(out.contains("crm_api_requests_total{surface=\"auth\",status=\"4xx\"} 1"));
        assert!(out.contains("crm_api_requests_total{surface=\"other\",status=\"5xx\"} 1"));
        assert!(!out.contains("surface=\"functions\""));
        assert!(!out.contains("crm_api_function_requests_total{"));
        assert!(
            out.contains(
                "crm_api_request_duration_seconds_bucket{surface=\"rest\",le=\"0.005\"} 2"
            )
        );
        assert!(out.contains("crm_api_request_duration_seconds_count{surface=\"rest\"} 2"));
    }

    #[test]
    fn counts_each_registered_function_and_folds_unknown_names() {
        let metrics = RequestMetrics::new(vec!["send-message", "lead-ingest"]);
        metrics.record("/functions/v1/send-message", StatusCode::OK, Instant::now());
        metrics.record(
            "/functions/v1/send-message",
            StatusCode::BAD_GATEWAY,
            Instant::now(),
        );
        metrics.record(
            "/functions/v1/lead-ingest/abc",
            StatusCode::OK,
            Instant::now(),
        );
        metrics.record(
            "/functions/v1/made-up-name",
            StatusCode::NOT_FOUND,
            Instant::now(),
        );
        metrics.record("/rest/v1/leads", StatusCode::OK, Instant::now());
        let mut out = String::new();
        metrics.render(&mut out);
        assert!(out.contains(
            "crm_api_function_requests_total{function=\"send-message\",status=\"2xx\"} 1"
        ));
        assert!(out.contains(
            "crm_api_function_requests_total{function=\"send-message\",status=\"5xx\"} 1"
        ));
        assert!(out.contains(
            "crm_api_function_requests_total{function=\"lead-ingest\",status=\"2xx\"} 1"
        ));
        assert!(
            out.contains("crm_api_function_requests_total{function=\"other\",status=\"4xx\"} 1")
        );
        assert!(!out.contains("made-up-name"));
        assert!(
            out.contains("crm_api_function_duration_seconds_count{function=\"send-message\"} 2")
        );
        assert!(out.contains("crm_api_requests_total{surface=\"functions\",status=\"2xx\"} 2"));
    }
}
