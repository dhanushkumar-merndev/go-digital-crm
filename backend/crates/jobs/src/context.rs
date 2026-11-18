//! What a job handler gets: database calls as `service_role`, the HTTP client, and the
//! CRM's own function endpoints. The same things a `trigger/*.ts` task got from its
//! service-role Supabase client.

use std::sync::Arc;
use std::time::Duration;

use db::{Db, DbRole, RequestContext};
use gateway::Catalog;
use serde_json::{Map, Value};

#[derive(Debug, thiserror::Error)]
pub enum JobError {
    /// Worth another attempt (provider down, timeout, lock conflict).
    #[error("{0}")]
    Retry(String),
    /// Will fail the same way every time (bad payload, missing record).
    #[error("{0}")]
    Permanent(String),
}

impl JobError {
    pub fn retry(message: impl Into<String>) -> Self {
        Self::Retry(message.into())
    }

    pub fn permanent(message: impl Into<String>) -> Self {
        Self::Permanent(message.into())
    }
}

impl From<sqlx::Error> for JobError {
    fn from(error: sqlx::Error) -> Self {
        let (_, body) = db::map_sqlx_error(&error, DbRole::ServiceRole);
        Self::Retry(format!("{}: {}", body.code, body.message))
    }
}

impl From<gateway::GatewayError> for JobError {
    fn from(error: gateway::GatewayError) -> Self {
        Self::Retry(format!("{}: {}", error.code, error.message))
    }
}

impl From<reqwest::Error> for JobError {
    fn from(error: reqwest::Error) -> Self {
        Self::Retry(format!("http: {}", error.without_url()))
    }
}

pub type JobResult = Result<Value, JobError>;

#[derive(Clone)]
pub struct JobCtx {
    pub db: Db,
    pub catalog: Arc<Catalog>,
    pub http: reqwest::Client,
    /// crm-api base URL, for the functions a job calls (`/functions/v1/...`).
    pub api_url: String,
    pub service_key: String,
}

impl JobCtx {
    /// A transaction as `service_role`, for a job's own SQL.
    pub async fn service_tx(&self) -> Result<sqlx::Transaction<'static, sqlx::Postgres>, JobError> {
        Ok(self
            .db
            .begin_as(&RequestContext::service(), false, true)
            .await?)
    }

    /// `supabase.rpc(name, args)` with the service key: one call, one transaction.
    pub async fn rpc(&self, name: &str, args: Value) -> JobResult {
        let args = match args {
            Value::Object(map) => map,
            Value::Null => Map::new(),
            _ => return Err(JobError::permanent("rpc arguments must be an object")),
        };
        let mut tx = self.service_tx().await?;
        let result =
            gateway::rpc::call_in(&mut tx, &self.catalog, DbRole::ServiceRole, name, &args).await?;
        tx.commit().await?;
        Ok(result)
    }

    /// Calls one of the CRM's functions with the service key and unwraps its envelope.
    pub async fn call_function(&self, name: &str, body: &Value, timeout: Duration) -> JobResult {
        let response = self
            .http
            .post(format!(
                "{}/functions/v1/{name}",
                self.api_url.trim_end_matches('/')
            ))
            .bearer_auth(&self.service_key)
            .header("apikey", &self.service_key)
            .json(body)
            .timeout(timeout)
            .send()
            .await?;
        let status = response.status();
        let envelope: Value = response.json().await.unwrap_or(Value::Null);
        if status.is_success() && envelope.get("ok").and_then(Value::as_bool) == Some(true) {
            return Ok(envelope.get("data").cloned().unwrap_or(Value::Null));
        }
        let code = envelope
            .pointer("/error/code")
            .and_then(Value::as_str)
            .unwrap_or("FUNCTION_CALL_FAILED")
            .to_owned();
        if status.is_client_error() && status.as_u16() != 429 && status.as_u16() != 409 {
            Err(JobError::Permanent(format!("{name}: {code}")))
        } else {
            Err(JobError::Retry(format!("{name}: {code}")))
        }
    }
}
