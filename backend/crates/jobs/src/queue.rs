//! The Postgres side of the queue: thin calls to the `jobs.*` functions
//! (`backend/db/platform/92_jobs.sql`), always as `service_role`.

use chrono::{DateTime, Utc};
use db::{Db, RequestContext};
use serde_json::Value;
use sqlx::Row;
use uuid::Uuid;

use crate::spec::TaskSpec;

#[derive(Clone)]
pub struct Queue {
    db: Db,
}

#[derive(Debug, Clone)]
pub struct ClaimedJob {
    pub id: Uuid,
    pub task: String,
    pub payload: Value,
    pub attempts: i32,
    pub max_attempts: i32,
}

impl Queue {
    pub fn new(db: Db) -> Self {
        Self { db }
    }

    pub fn db(&self) -> &Db {
        &self.db
    }

    async fn tx(&self) -> Result<sqlx::Transaction<'static, sqlx::Postgres>, sqlx::Error> {
        self.db
            .begin_as(&RequestContext::service(), false, true)
            .await
    }

    /// Adds a job, or returns the existing one with the same idempotency key.
    pub async fn enqueue(
        &self,
        task: &TaskSpec,
        payload: &Value,
        idempotency_key: Option<&str>,
        run_after: Option<DateTime<Utc>>,
    ) -> Result<Uuid, sqlx::Error> {
        let mut tx = self.tx().await?;
        let id: Uuid = sqlx::query_scalar("select jobs.enqueue($1, $2, $3, $4, $5, $6)")
            .bind(task.name)
            .bind(payload)
            .bind(idempotency_key)
            .bind(run_after)
            .bind(task.max_attempts)
            .bind(task.ttl.map(|ttl| ttl.as_secs() as i32))
            .fetch_one(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(id)
    }

    pub async fn claim(
        &self,
        task: &TaskSpec,
        worker: &str,
        limit: usize,
        lease_seconds: i32,
    ) -> Result<Vec<ClaimedJob>, sqlx::Error> {
        let mut tx = self.tx().await?;
        let rows = sqlx::query(
            "select id, task, payload, attempts, max_attempts from jobs.claim($1, $2, $3, $4)",
        )
        .bind(task.name)
        .bind(worker)
        .bind(limit as i32)
        .bind(lease_seconds)
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;
        rows.into_iter()
            .map(|row| {
                Ok(ClaimedJob {
                    id: row.try_get("id")?,
                    task: row.try_get("task")?,
                    payload: row.try_get("payload")?,
                    attempts: row.try_get("attempts")?,
                    max_attempts: row.try_get("max_attempts")?,
                })
            })
            .collect()
    }

    pub async fn complete(
        &self,
        job: Uuid,
        worker: &str,
        result: &Value,
    ) -> Result<bool, sqlx::Error> {
        let mut tx = self.tx().await?;
        let done: bool = sqlx::query_scalar("select jobs.complete($1, $2, $3)")
            .bind(job)
            .bind(worker)
            .bind(result)
            .fetch_one(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(done)
    }

    /// Returns the new status (`queued` when it will retry, `failed` when it will not).
    pub async fn fail(
        &self,
        job: Uuid,
        worker: &str,
        error: &str,
        retry_seconds: Option<i32>,
    ) -> Result<Option<String>, sqlx::Error> {
        let mut tx = self.tx().await?;
        let status: Option<String> = sqlx::query_scalar("select jobs.fail($1, $2, $3, $4)")
            .bind(job)
            .bind(worker)
            .bind(error)
            .bind(retry_seconds)
            .fetch_one(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(status)
    }

    pub async fn heartbeat(
        &self,
        job: Uuid,
        worker: &str,
        lease_seconds: i32,
    ) -> Result<bool, sqlx::Error> {
        let mut tx = self.tx().await?;
        let alive: bool = sqlx::query_scalar("select jobs.heartbeat($1, $2, $3)")
            .bind(job)
            .bind(worker)
            .bind(lease_seconds)
            .fetch_one(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(alive)
    }

    pub async fn prune(&self) -> Result<i32, sqlx::Error> {
        let mut tx = self.tx().await?;
        let pruned: i32 = sqlx::query_scalar("select jobs.prune()")
            .fetch_one(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(pruned)
    }
}
