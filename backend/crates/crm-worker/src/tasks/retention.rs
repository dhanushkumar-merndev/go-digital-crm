//! `retention-purge`: the controlled, idempotent purge of soft-deleted tenants once
//! their retention has passed. Port of `trigger/retention-purge.ts`.
//!
//! Order per claimed purge: storage objects, then auth identities (soft delete), then
//! tenant data in batches, then finalisation. Every item renews the lease first, and a
//! failure is recorded with its phase and item so the next attempt resumes there.

use std::time::Duration;

use jobs::{JobCtx, JobResult};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::deps::Deps;
use crate::storage;

#[derive(Deserialize)]
struct Claim {
    job_id: Uuid,
    manifest_id: Uuid,
    lease_token: String,
    attempt_number: i32,
}

/// `ControlledPurgeError`: a stored code, the phase it happened in, and the item.
struct PurgeFailure {
    code: &'static str,
    phase: &'static str,
    item: Option<Uuid>,
}

fn fail(code: &'static str, phase: &'static str, item: Option<Uuid>) -> PurgeFailure {
    PurgeFailure { code, phase, item }
}

struct Purge<'a> {
    ctx: &'a JobCtx,
    deps: &'a Deps,
    worker: &'a str,
    claim: &'a Claim,
}

impl Purge<'_> {
    fn lease_args(&self) -> serde_json::Map<String, Value> {
        let mut args = serde_json::Map::new();
        args.insert("target_job_id".into(), json!(self.claim.job_id));
        args.insert("target_worker_id".into(), json!(self.worker));
        args.insert("target_lease_token".into(), json!(self.claim.lease_token));
        args
    }

    async fn rpc_true(&self, name: &str, extra: Value) -> bool {
        let mut args = self.lease_args();
        if let Value::Object(extra) = extra {
            args.extend(extra);
        }
        matches!(
            self.ctx.rpc(name, Value::Object(args)).await,
            Ok(Value::Bool(true))
        )
    }

    async fn renew(&self, phase: &'static str) -> Result<(), PurgeFailure> {
        if self
            .rpc_true("renew_controlled_purge_lease", json!({}))
            .await
        {
            Ok(())
        } else {
            Err(fail("PURGE_LEASE_RENEWAL_FAILED", phase, None))
        }
    }

    async fn pending<T>(&self, sql: &str) -> Result<Vec<T>, ()>
    where
        T: for<'r> sqlx::FromRow<'r, sqlx::postgres::PgRow> + Send + Unpin,
    {
        let mut tx = self.ctx.service_tx().await.map_err(|_| ())?;
        let rows = sqlx::query_as::<_, T>(sql)
            .bind(self.claim.manifest_id)
            .fetch_all(&mut *tx)
            .await
            .map_err(|_| ())?;
        tx.commit().await.map_err(|_| ())?;
        Ok(rows)
    }

    async fn storage(&self) -> Result<(), PurgeFailure> {
        let configured = self
            .deps
            .storage()
            .map_err(|_| fail("PURGE_UNEXPECTED_FAILURE", "STORAGE", None))?
            .bucket()
            .to_owned();
        loop {
            let objects: Vec<(Uuid, String, String)> = self
                .pending(
                    "select id, bucket, object_key from public.purge_manifest_objects \
                     where manifest_id = $1 and status = 'PENDING' order by created_at limit 200",
                )
                .await
                .map_err(|()| fail("PURGE_OBJECT_INVENTORY_READ_FAILED", "STORAGE", None))?;
            if objects.is_empty() {
                return Ok(());
            }
            for (id, bucket, key) in objects {
                self.renew("STORAGE").await?;
                // Never delete outside the bucket this deployment owns.
                if bucket != configured {
                    return Err(fail("PURGE_OBJECT_BUCKET_NOT_ALLOWED", "STORAGE", Some(id)));
                }
                storage::delete_object(&self.ctx.http, self.deps, &bucket, &key)
                    .await
                    .map_err(|_| fail("PURGE_OBJECT_DELETE_FAILED", "STORAGE", Some(id)))?;
                if !self
                    .rpc_true(
                        "mark_purge_object_deleted",
                        json!({ "target_manifest_object_id": id }),
                    )
                    .await
                {
                    return Err(fail("PURGE_OBJECT_MARK_FAILED", "STORAGE", Some(id)));
                }
            }
            self.renew("STORAGE").await?;
        }
    }

    /// `auth.admin.getUserById` then `deleteUser(id, true)`, through crm-api.
    async fn admin_user(&self, method: reqwest::Method, user_id: Uuid) -> Result<u16, ()> {
        let url = format!(
            "{}/auth/v1/admin/users/{user_id}",
            self.ctx.api_url.trim_end_matches('/')
        );
        let mut request = self
            .ctx
            .http
            .request(method.clone(), url)
            .bearer_auth(&self.ctx.service_key)
            .header("apikey", &self.ctx.service_key)
            .timeout(Duration::from_secs(30));
        if method == reqwest::Method::DELETE {
            request = request.json(&json!({ "should_soft_delete": true }));
        }
        let response = request.send().await.map_err(|_| ())?;
        Ok(response.status().as_u16())
    }

    async fn auth_identities(&self) -> Result<(), PurgeFailure> {
        loop {
            let identities: Vec<(Uuid, Uuid)> = self
                .pending(
                    "select id, user_id from public.purge_manifest_auth_identities \
                     where manifest_id = $1 and status = 'PENDING' order by created_at limit 100",
                )
                .await
                .map_err(|()| fail("PURGE_AUTH_INVENTORY_READ_FAILED", "AUTH", None))?;
            if identities.is_empty() {
                return Ok(());
            }
            for (id, user_id) in identities {
                self.renew("AUTH").await?;
                let lookup = self
                    .admin_user(reqwest::Method::GET, user_id)
                    .await
                    .map_err(|()| fail("PURGE_AUTH_LOOKUP_FAILED", "AUTH", Some(id)))?;
                let not_found = lookup == 404;
                if !not_found && !(200..300).contains(&lookup) {
                    return Err(fail("PURGE_AUTH_LOOKUP_FAILED", "AUTH", Some(id)));
                }
                if !not_found {
                    let deleted = self
                        .admin_user(reqwest::Method::DELETE, user_id)
                        .await
                        .map_err(|()| fail("PURGE_AUTH_SOFT_DELETE_FAILED", "AUTH", Some(id)))?;
                    if !(200..300).contains(&deleted) {
                        return Err(fail("PURGE_AUTH_SOFT_DELETE_FAILED", "AUTH", Some(id)));
                    }
                }
                let status = if not_found {
                    "NOT_FOUND"
                } else {
                    "SOFT_DELETED"
                };
                if !self
                    .rpc_true(
                        "mark_purge_auth_identity_deleted",
                        json!({ "target_manifest_auth_id": id, "target_status": status }),
                    )
                    .await
                {
                    return Err(fail("PURGE_AUTH_MARK_FAILED", "AUTH", Some(id)));
                }
            }
            self.renew("AUTH").await?;
        }
    }

    async fn tenant_data(&self) -> Result<(), PurgeFailure> {
        for _ in 0..10_000 {
            let mut args = self.lease_args();
            args.insert("target_batch_size".into(), json!(5_000));
            let result = self
                .ctx
                .rpc("purge_tenant_data_batch", Value::Object(args))
                .await
                .map_err(|_| fail("PURGE_DATA_BATCH_FAILED", "DATA", None))?;
            if result.get("done").and_then(Value::as_bool) == Some(true) {
                return Ok(());
            }
        }
        Err(fail("PURGE_DATA_SLICE_LIMIT_REACHED", "DATA", None))
    }

    async fn finalize(&self) -> Result<(), PurgeFailure> {
        let result = self
            .ctx
            .rpc(
                "finalize_controlled_tenant_purge",
                Value::Object(self.lease_args()),
            )
            .await;
        match result {
            Ok(data) if data.get("completed").and_then(Value::as_bool) == Some(true) => Ok(()),
            _ => Err(fail("PURGE_FINALIZATION_FAILED", "FINALIZE", None)),
        }
    }

    async fn record_retry(&self, failure: &PurgeFailure) -> JobResult {
        let exponent = (self.claim.attempt_number - 1).clamp(0, 8) as u32;
        let delay = (300_i64 * 2_i64.pow(exponent)).min(86_400);
        let mut args = self.lease_args();
        args.insert("target_safe_error_code".into(), json!(failure.code));
        args.insert("target_phase".into(), json!(failure.phase));
        args.insert("target_item_id".into(), json!(failure.item));
        args.insert("target_delay_seconds".into(), json!(delay));
        let recorded = self
            .ctx
            .rpc("retry_controlled_purge", Value::Object(args))
            .await?;
        if recorded != Value::Bool(true) {
            return Err(jobs::JobError::retry("PURGE_RETRY_RECORD_FAILED"));
        }
        Ok(Value::Null)
    }
}

pub async fn run(ctx: &JobCtx, deps: &Deps) -> JobResult {
    // The TS required the bucket up front and failed the whole run without it.
    deps.storage().map_err(jobs::JobError::retry)?;
    let worker = format!("retention:{}", Uuid::new_v4());
    let (mut claimed, mut completed, mut retried) = (0, 0, 0);
    for _ in 0..5 {
        let rows = ctx
            .rpc(
                "claim_controlled_purges",
                json!({ "target_worker_id": worker, "target_batch_size": 1 }),
            )
            .await?;
        let claims: Vec<Claim> = match rows {
            Value::Null => Vec::new(),
            other => serde_json::from_value(other)
                .map_err(|error| jobs::JobError::retry(format!("claim rows: {error}")))?,
        };
        let Some(claim) = claims.first() else { break };
        claimed += 1;
        let purge = Purge {
            ctx,
            deps,
            worker: &worker,
            claim,
        };
        let outcome = async {
            purge.storage().await?;
            purge.auth_identities().await?;
            purge.tenant_data().await?;
            purge.finalize().await
        }
        .await;
        match outcome {
            Ok(()) => completed += 1,
            Err(failure) => {
                tracing::warn!(job = %claim.job_id, code = failure.code, phase = failure.phase, "purge failed");
                purge.record_retry(&failure).await?;
                retried += 1;
            }
        }
    }
    Ok(json!({ "claimed": claimed, "completed": completed, "scheduled_for_retry": retried }))
}
