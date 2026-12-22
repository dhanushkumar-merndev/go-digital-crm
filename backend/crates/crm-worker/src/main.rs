//! crm-worker: background jobs and schedules, replacing Trigger.dev.
//!
//! Claims jobs from `jobs.jobs` (see `backend/db/platform/92_jobs.sql`), runs the
//! scheduler, and serves `/health` and `/metrics` on `METRICS_ADDR`. Several copies can
//! run: claims use `SKIP LOCKED` and schedule slots are deduplicated by key.
//!
//! Commands: `crm-worker` (or `serve`) runs; `crm-worker healthcheck` probes a running
//! copy for the container health check.

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;
use axum::Router;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::get;
use db::{Db, PoolSettings};
use jobs::{JobCtx, Queue, Worker, WorkerMetrics};
use platform::config::{optional, parsed_or, required};
use tokio::sync::watch;

mod brand_image;
mod deps;
mod storage;
mod tasks;

#[derive(Clone)]
struct MetricsState {
    db: Db,
    worker: Arc<WorkerMetrics>,
}

async fn healthcheck() -> anyhow::Result<()> {
    let bind = std::env::var("METRICS_ADDR").unwrap_or_else(|_| "0.0.0.0:9101".into());
    let port = bind.rsplit(':').next().unwrap_or("9101");
    let response = reqwest::Client::new()
        .get(format!("http://127.0.0.1:{port}/health"))
        .timeout(Duration::from_secs(3))
        .send()
        .await?;
    anyhow::ensure!(
        response.status().is_success(),
        "health returned {}",
        response.status()
    );
    Ok(())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    match std::env::args().nth(1).as_deref() {
        Some("healthcheck") => return healthcheck().await,
        Some(other) if other != "serve" => anyhow::bail!("unknown command {other}"),
        _ => {}
    }
    platform::telemetry::init("crm-worker");
    serve().await
}

async fn serve() -> anyhow::Result<()> {
    let db = Db::connect(
        &required("DATABASE_URL")?,
        None,
        &PoolSettings {
            max_connections: parsed_or("DB_MAX_CONNECTIONS", 10_u32)?,
            acquire_timeout: Duration::from_secs(parsed_or("DB_ACQUIRE_TIMEOUT_SECONDS", 10_u64)?),
        },
    )
    .await
    .context("connecting to the database")?;
    let catalog = Arc::new(
        gateway::Catalog::load(db.primary.clone())
            .await
            .context("loading the catalog")?,
    );
    let ctx = JobCtx {
        db: db.clone(),
        catalog,
        http: integrations::http_client()?,
        api_url: optional("CRM_API_URL").unwrap_or_else(|| "http://127.0.0.1:8080".into()),
        service_key: required("SERVICE_ROLE_KEY")?,
    };
    let deps = Arc::new(deps::Deps::from_env()?);
    let registry = tasks::registry(deps);
    tracing::info!(tasks = ?registry.names(), "registered tasks");

    let queue = Queue::new(db.clone());
    let worker_id = format!(
        "{}:{}",
        optional("HOSTNAME").unwrap_or_else(|| "crm-worker".into()),
        uuid::Uuid::new_v4().simple()
    );
    let worker = Worker::new(queue.clone(), ctx, registry, worker_id);
    let metrics = worker.metrics();

    // Every copy may run the scheduler: each slot is enqueued with an idempotency key.
    if optional("SCHEDULER_ENABLED").as_deref() != Some("false") {
        tokio::spawn(jobs::schedule::run(queue, jobs::spec::schedules()));
    }

    let addr: SocketAddr = optional("METRICS_ADDR")
        .unwrap_or_else(|| "0.0.0.0:9101".into())
        .parse()?;
    let listener = tokio::net::TcpListener::bind(addr).await?;
    let app = Router::new()
        .route("/health", get(health))
        .route("/metrics", get(metrics_page))
        .with_state(MetricsState {
            db,
            worker: metrics,
        });
    tokio::spawn(async move {
        if let Err(error) = axum::serve(listener, app).await {
            tracing::error!(%error, "metrics server stopped");
        }
    });
    tracing::info!(%addr, "crm-worker metrics listening");

    let (stop_tx, stop_rx) = watch::channel(false);
    let running = tokio::spawn(worker.run(stop_rx));
    shutdown().await;
    let _ = stop_tx.send(true);
    running.await?;
    Ok(())
}

async fn health(State(state): State<MetricsState>) -> impl IntoResponse {
    let ok = tokio::time::timeout(
        Duration::from_secs(2),
        sqlx::query("select 1").execute(&state.db.primary),
    )
    .await
    .is_ok_and(|result| result.is_ok());
    if ok {
        (StatusCode::OK, "ok")
    } else {
        (StatusCode::SERVICE_UNAVAILABLE, "database")
    }
}

async fn metrics_page(State(state): State<MetricsState>) -> impl IntoResponse {
    let pool = &state.db.primary;
    let mut body = format!(
        "# TYPE crm_worker_up gauge\ncrm_worker_up 1\n\
         # TYPE crm_worker_db_connections gauge\ncrm_worker_db_connections {}\n",
        pool.size()
    );
    state.worker.render(&mut body);
    platform::outbound::render(&mut body);
    ([("content-type", "text/plain; version=0.0.4")], body)
}

async fn shutdown() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            signal.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        () = ctrl_c => {},
        () = terminate => {},
    }
    tracing::info!("shutting down; draining running jobs");
}
