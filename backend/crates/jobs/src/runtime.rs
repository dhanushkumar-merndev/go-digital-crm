//! The worker loop: claim ready jobs per task up to its concurrency, run them with a time
//! limit and a lease heartbeat, and record the outcome.
//!
//! A job holds a lease while it runs. If the worker dies, the lease runs out and another
//! copy (or this one after restart) takes the job again. A handler must therefore be safe
//! to run twice, which every ported task is: each claims its own rows in the database.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use futures::future::BoxFuture;
use serde_json::Value;
use sqlx::postgres::PgListener;
use tokio::sync::watch;

use crate::context::{JobCtx, JobError, JobResult};
use crate::queue::{ClaimedJob, Queue};
use crate::spec::{self, TaskSpec};

pub type Handler = Arc<dyn Fn(JobCtx, ClaimedJob) -> BoxFuture<'static, JobResult> + Send + Sync>;

#[derive(Default, Clone)]
pub struct Registry {
    handlers: HashMap<&'static str, Handler>,
}

impl Registry {
    /// Registers the handler for a task in `spec::TASKS`. Panics on an unknown name, so a
    /// typo fails at start-up rather than leaving jobs unclaimed.
    pub fn register<F, Fut>(&mut self, name: &'static str, handler: F)
    where
        F: Fn(JobCtx, ClaimedJob) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = JobResult> + Send + 'static,
    {
        assert!(
            spec::find(name).is_some(),
            "task {name} is not in spec::TASKS"
        );
        self.handlers
            .insert(name, Arc::new(move |ctx, job| Box::pin(handler(ctx, job))));
    }

    pub fn names(&self) -> Vec<&'static str> {
        let mut names: Vec<_> = self.handlers.keys().copied().collect();
        names.sort_unstable();
        names
    }
}

#[derive(Default)]
struct TaskCounters {
    running: AtomicUsize,
    succeeded: AtomicU64,
    retried: AtomicU64,
    failed: AtomicU64,
}

#[derive(Default)]
pub struct WorkerMetrics {
    tasks: HashMap<&'static str, TaskCounters>,
}

impl WorkerMetrics {
    pub fn render(&self, out: &mut String) {
        use std::fmt::Write;
        out.push_str(
            "# TYPE crm_worker_jobs_running gauge\n# TYPE crm_worker_jobs_total counter\n",
        );
        let mut names: Vec<_> = self.tasks.keys().collect();
        names.sort_unstable();
        for name in names {
            let counters = &self.tasks[name];
            let _ = writeln!(
                out,
                "crm_worker_jobs_running{{task=\"{name}\"}} {}",
                counters.running.load(Ordering::Relaxed)
            );
            for (outcome, value) in [
                ("succeeded", &counters.succeeded),
                ("retried", &counters.retried),
                ("failed", &counters.failed),
            ] {
                let _ = writeln!(
                    out,
                    "crm_worker_jobs_total{{task=\"{name}\",outcome=\"{outcome}\"}} {}",
                    value.load(Ordering::Relaxed)
                );
            }
        }
    }
}

pub struct Worker {
    queue: Queue,
    ctx: JobCtx,
    registry: Registry,
    id: String,
    metrics: Arc<WorkerMetrics>,
}

fn jitter() -> f64 {
    uuid::Uuid::new_v4().as_u128() as f64 / u128::MAX as f64
}

/// A lease outlives the time limit, so a slow but alive job is never taken twice.
fn lease_seconds(task: &TaskSpec) -> i32 {
    (task.timeout.as_secs().min(3600) as i32) + 60
}

impl Worker {
    pub fn new(queue: Queue, ctx: JobCtx, registry: Registry, id: String) -> Self {
        let tasks = registry
            .names()
            .into_iter()
            .map(|name| (name, TaskCounters::default()))
            .collect();
        Self {
            queue,
            ctx,
            registry,
            id,
            metrics: Arc::new(WorkerMetrics { tasks }),
        }
    }

    pub fn metrics(&self) -> Arc<WorkerMetrics> {
        Arc::clone(&self.metrics)
    }

    /// Claims and runs jobs until `stop` turns true, then waits up to 30 s for running
    /// jobs. Unfinished ones are taken again by the next claim after their lease ends.
    pub async fn run(self, mut stop: watch::Receiver<bool>) {
        let worker = Arc::new(self);
        let mut listener = match PgListener::connect_with(&worker.queue.db().primary).await {
            Ok(mut listener) => match listener.listen("crm_jobs").await {
                Ok(()) => Some(listener),
                Err(error) => {
                    tracing::warn!(%error, "jobs: LISTEN failed, polling only");
                    None
                }
            },
            Err(error) => {
                tracing::warn!(%error, "jobs: listener connect failed, polling only");
                None
            }
        };
        let mut last_prune = Instant::now() - Duration::from_secs(3600);
        tracing::info!(worker = %worker.id, tasks = ?worker.registry.names(), "jobs worker started");

        loop {
            if *stop.borrow() {
                break;
            }
            worker.claim_all().await;
            if last_prune.elapsed() > Duration::from_secs(3600) {
                last_prune = Instant::now();
                match worker.queue.prune().await {
                    Ok(pruned) if pruned > 0 => tracing::info!(pruned, "jobs pruned"),
                    Ok(_) => {}
                    Err(error) => tracing::warn!(%error, "jobs prune failed"),
                }
            }
            // Wake on a NOTIFY, else poll every 2 s (retries and scheduled run_after).
            let wait = tokio::time::sleep(Duration::from_secs(2));
            tokio::select! {
                _ = wait => {}
                _ = stop.changed() => {}
                notified = async {
                    match listener.as_mut() {
                        Some(listener) => listener.recv().await.map(|_| ()),
                        None => std::future::pending().await,
                    }
                } => {
                    if let Err(error) = notified {
                        tracing::warn!(%error, "jobs: listener error");
                    }
                }
            }
        }

        let deadline = Instant::now() + Duration::from_secs(30);
        while worker.running_total() > 0 && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        tracing::info!(left = worker.running_total(), "jobs worker stopped");
    }

    fn running_total(&self) -> usize {
        self.metrics
            .tasks
            .values()
            .map(|counters| counters.running.load(Ordering::Relaxed))
            .sum()
    }

    async fn claim_all(self: &Arc<Self>) {
        for name in self.registry.names() {
            let (Some(task), Some(counters)) = (spec::find(name), self.metrics.tasks.get(name))
            else {
                continue;
            };
            let free = task
                .concurrency
                .saturating_sub(counters.running.load(Ordering::Relaxed));
            if free == 0 {
                continue;
            }
            let jobs = match self
                .queue
                .claim(task, &self.id, free, lease_seconds(task))
                .await
            {
                Ok(jobs) => jobs,
                Err(error) => {
                    tracing::warn!(task = name, %error, "jobs claim failed");
                    continue;
                }
            };
            for job in jobs {
                counters.running.fetch_add(1, Ordering::Relaxed);
                let worker = Arc::clone(self);
                tokio::spawn(async move {
                    worker.execute(task, job).await;
                });
            }
        }
    }

    async fn execute(self: Arc<Self>, task: &'static TaskSpec, job: ClaimedJob) {
        let Some(handler) = self.registry.handlers.get(task.name).cloned() else {
            return;
        };
        let started = Instant::now();
        let job_id = job.id;
        let attempts = job.attempts;
        let max_attempts = job.max_attempts;

        // Heartbeat: keep the lease ahead of the time limit for long jobs.
        let beat = {
            let queue = self.queue.clone();
            let worker = self.id.clone();
            let lease = lease_seconds(task);
            tokio::spawn(async move {
                let mut ticker =
                    tokio::time::interval(Duration::from_secs((lease as u64 / 3).max(20)));
                ticker.tick().await;
                loop {
                    ticker.tick().await;
                    if let Err(error) = queue.heartbeat(job_id, &worker, lease).await {
                        tracing::warn!(%error, "jobs heartbeat failed");
                    }
                }
            })
        };

        let outcome = match tokio::time::timeout(task.timeout, handler(self.ctx.clone(), job)).await
        {
            Ok(outcome) => outcome,
            Err(_) => Err(JobError::retry(format!(
                "TIMED_OUT after {}s",
                task.timeout.as_secs()
            ))),
        };
        beat.abort();

        let counters = &self.metrics.tasks[task.name];
        counters.running.fetch_sub(1, Ordering::Relaxed);
        let ms = started.elapsed().as_millis() as u64;
        match outcome {
            Ok(result) => {
                counters.succeeded.fetch_add(1, Ordering::Relaxed);
                tracing::info!(task = task.name, job = %job_id, ms, "job succeeded");
                if let Err(error) = self.queue.complete(job_id, &self.id, &result).await {
                    tracing::error!(task = task.name, job = %job_id, %error, "job complete failed");
                }
            }
            Err(error) => {
                let retry = match &error {
                    JobError::Retry(_) if attempts < max_attempts => Some(
                        task.backoff
                            .delay(attempts as u32, jitter())
                            .as_secs()
                            .max(1) as i32,
                    ),
                    _ => None,
                };
                if retry.is_some() {
                    counters.retried.fetch_add(1, Ordering::Relaxed);
                } else {
                    counters.failed.fetch_add(1, Ordering::Relaxed);
                }
                tracing::warn!(task = task.name, job = %job_id, attempts, ms, %error, retry = ?retry, "job failed");
                if let Err(db_error) = self
                    .queue
                    .fail(job_id, &self.id, &error.to_string(), retry)
                    .await
                {
                    tracing::error!(task = task.name, job = %job_id, error = %db_error, "job fail record failed");
                }
            }
        }
    }
}

/// Unused when a task's result has nothing worth keeping.
pub fn empty() -> Value {
    Value::Null
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[should_panic(expected = "not in spec::TASKS")]
    fn refuses_unknown_tasks() {
        let mut registry = Registry::default();
        registry.register("no-such-task", |_, _| async { Ok(Value::Null) });
    }

    #[test]
    fn lease_outlives_the_time_limit() {
        let task = spec::find("minute-dispatch").unwrap();
        assert_eq!(lease_seconds(task), 360);
    }
}
