//! Background jobs: the queue, scheduler and worker runtime run by crm-worker.
//!
//! - `spec`: every task with its concurrency, attempts, backoff, time limit and schedule
//! - `queue`: Postgres calls (`jobs.*`, see `backend/db/platform/92_jobs.sql`)
//! - `schedule`: cron parsing and the scheduler loop
//! - `runtime`: the worker loop and handler registry
//! - `context`: what a handler gets (service-role RPC, HTTP, function calls)

pub mod context;
pub mod queue;
pub mod runtime;
pub mod schedule;
pub mod spec;

pub use context::{JobCtx, JobError, JobResult};
pub use queue::{ClaimedJob, Queue};
pub use runtime::{Registry, Worker, WorkerMetrics};
