//! The database calls the gateway makes, all as `service_role`, exactly the RPCs the Node
//! gateway called through PostgREST. Each call is its own short transaction.
//!
//! The per-call functions take a connection so the tests can run several of them inside
//! one transaction and roll it back.

use chrono::{DateTime, Utc};
use db::{Db, RequestContext};
use serde_json::Value;
use sqlx::PgConnection;
use sqlx::types::Json;
use uuid::Uuid;

/// What the Node `database().rpc` threw: an upper-case database code passes through,
/// anything else is `DATABASE_OPERATION_FAILED`.
pub fn code(error: &sqlx::Error) -> String {
    if let sqlx::Error::Database(db) = error {
        let message = db.message();
        if !message.is_empty() && message.bytes().all(|b| b.is_ascii_uppercase() || b == b'_') {
            return message.to_owned();
        }
    }
    "DATABASE_OPERATION_FAILED".to_owned()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Identity {
    pub connection_id: Uuid,
    pub generation: Uuid,
}

pub async fn gateway_op(
    conn: &mut PgConnection,
    id: Identity,
    worker: Uuid,
    operation: &str,
    data: &Value,
) -> Result<Value, sqlx::Error> {
    sqlx::query_scalar::<_, Json<Value>>(
        "select public.personal_whatsapp_gateway($1, $2, $3, $4, $5)",
    )
    .bind(id.connection_id)
    .bind(id.generation)
    .bind(worker)
    .bind(operation)
    .bind(Json(data))
    .fetch_one(conn)
    .await
    .map(|json| json.0)
}

/// Every stored key of a number. Read straight from the table, after `acquire`.
pub async fn key_rows(
    conn: &mut PgConnection,
    connection_id: Uuid,
) -> Result<Vec<(String, String)>, sqlx::Error> {
    sqlx::query_as::<_, (String, String)>(
        "select key_id, ciphertext from public.personal_whatsapp_keys where connection_id = $1",
    )
    .bind(connection_id)
    .fetch_all(conn)
    .await
}

pub async fn nonce(
    conn: &mut PgConnection,
    nonce: Uuid,
    expires: DateTime<Utc>,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar::<_, bool>("select public.personal_whatsapp_nonce($1, $2)")
        .bind(nonce)
        .bind(expires)
        .fetch_one(conn)
        .await
}

pub async fn ingest(
    conn: &mut PgConnection,
    id: Identity,
    worker: Uuid,
    data: &Value,
) -> Result<(), sqlx::Error> {
    sqlx::query("select public.personal_whatsapp_ingest($1, $2, $3, $4)")
        .bind(id.connection_id)
        .bind(id.generation)
        .bind(worker)
        .bind(Json(data))
        .execute(conn)
        .await
        .map(|_| ())
}

pub async fn receipt(
    conn: &mut PgConnection,
    connection_id: Uuid,
    provider_id: &str,
    status: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query("select public.personal_whatsapp_receipt($1, $2, $3)")
        .bind(connection_id)
        .bind(provider_id)
        .bind(status)
        .execute(conn)
        .await
        .map(|_| ())
}

pub async fn send_claim(
    conn: &mut PgConnection,
    id: Identity,
    worker: Uuid,
    message_id: Uuid,
    provider_id: &str,
) -> Result<Value, sqlx::Error> {
    sqlx::query_scalar::<_, Json<Value>>(
        "select public.personal_whatsapp_send_claim($1, $2, $3, $4, $5)",
    )
    .bind(id.connection_id)
    .bind(id.generation)
    .bind(worker)
    .bind(message_id)
    .bind(provider_id)
    .fetch_one(conn)
    .await
    .map(|json| json.0)
}

pub async fn send_result(
    conn: &mut PgConnection,
    connection_id: Uuid,
    message_id: Uuid,
    status: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query("select public.personal_whatsapp_send_result($1, $2, $3)")
        .bind(connection_id)
        .bind(message_id)
        .bind(status)
        .execute(conn)
        .await
        .map(|_| ())
}

pub async fn sync_anchor(
    conn: &mut PgConnection,
    id: Identity,
    worker: Uuid,
    conversation_id: Uuid,
) -> Result<Value, sqlx::Error> {
    sqlx::query_scalar::<_, Json<Value>>(
        "select public.personal_whatsapp_sync_anchor($1, $2, $3, $4)",
    )
    .bind(id.connection_id)
    .bind(id.generation)
    .bind(worker)
    .bind(conversation_id)
    .fetch_one(conn)
    .await
    .map(|json| json.0)
}

pub async fn capacity_wait(conn: &mut PgConnection, id: Identity) -> Result<(), sqlx::Error> {
    sqlx::query("select public.personal_whatsapp_capacity_wait($1, $2)")
        .bind(id.connection_id)
        .bind(id.generation)
        .execute(conn)
        .await
        .map(|_| ())
}

pub async fn reconcile(conn: &mut PgConnection) -> Result<(), sqlx::Error> {
    sqlx::query("select public.personal_whatsapp_reconcile()")
        .execute(conn)
        .await
        .map(|_| ())
}

/// Enabled numbers, owners seen most recently first.
pub async fn restore_rows(
    conn: &mut PgConnection,
) -> Result<Vec<(Uuid, Uuid, Option<DateTime<Utc>>)>, sqlx::Error> {
    sqlx::query_as::<_, (Uuid, Uuid, Option<DateTime<Utc>>)>(
        "select connection_id, generation, owner_seen_at from public.personal_whatsapp_sessions \
         where enabled order by owner_seen_at desc nulls last limit 1000",
    )
    .fetch_all(conn)
    .await
}

pub async fn session_enabled(
    conn: &mut PgConnection,
    connection_id: Uuid,
) -> Result<Option<bool>, sqlx::Error> {
    sqlx::query_scalar::<_, bool>(
        "select enabled from public.personal_whatsapp_sessions where connection_id = $1",
    )
    .bind(connection_id)
    .fetch_optional(conn)
    .await
}

pub async fn worker_beat(
    conn: &mut PgConnection,
    worker: Uuid,
    url: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query("select public.personal_whatsapp_worker_beat($1, $2)")
        .bind(worker)
        .bind(url)
        .execute(conn)
        .await
        .map(|_| ())
}

pub async fn owner_url(
    conn: &mut PgConnection,
    connection_id: Uuid,
    worker: Uuid,
) -> Result<Option<String>, sqlx::Error> {
    sqlx::query_scalar::<_, Option<String>>("select public.personal_whatsapp_owner_url($1, $2)")
        .bind(connection_id)
        .bind(worker)
        .fetch_one(conn)
        .await
}

/// Runs one call in its own `service_role` transaction.
#[derive(Clone, Debug)]
pub struct GatewayDb {
    pub db: Db,
}

macro_rules! in_tx {
    ($self:ident, |$conn:ident| $body:expr) => {{
        let mut tx = $self
            .db
            .begin_as(&RequestContext::service(), false, true)
            .await
            .map_err(|e| code(&e))?;
        let out = {
            let $conn: &mut PgConnection = &mut tx;
            $body.await.map_err(|e| code(&e))?
        };
        tx.commit().await.map_err(|e| code(&e))?;
        Ok(out)
    }};
}

impl GatewayDb {
    pub async fn gateway_op(
        &self,
        id: Identity,
        worker: Uuid,
        operation: &str,
        data: &Value,
    ) -> Result<Value, String> {
        in_tx!(self, |c| gateway_op(c, id, worker, operation, data))
    }
    pub async fn key_rows(&self, connection_id: Uuid) -> Result<Vec<(String, String)>, String> {
        in_tx!(self, |c| key_rows(c, connection_id))
    }
    pub async fn worker_beat(&self, worker: Uuid, url: &str) -> Result<(), String> {
        in_tx!(self, |c| worker_beat(c, worker, url))
    }
    pub async fn owner_url(
        &self,
        connection_id: Uuid,
        worker: Uuid,
    ) -> Result<Option<String>, String> {
        in_tx!(self, |c| owner_url(c, connection_id, worker))
    }
    pub async fn nonce(&self, value: Uuid, expires: DateTime<Utc>) -> Result<bool, String> {
        in_tx!(self, |c| nonce(c, value, expires))
    }
    pub async fn ingest(&self, id: Identity, worker: Uuid, data: &Value) -> Result<(), String> {
        in_tx!(self, |c| ingest(c, id, worker, data))
    }
    pub async fn receipt(
        &self,
        connection_id: Uuid,
        provider_id: &str,
        status: &str,
    ) -> Result<(), String> {
        in_tx!(self, |c| receipt(c, connection_id, provider_id, status))
    }
    pub async fn send_claim(
        &self,
        id: Identity,
        worker: Uuid,
        message_id: Uuid,
        provider_id: &str,
    ) -> Result<Value, String> {
        in_tx!(self, |c| send_claim(c, id, worker, message_id, provider_id))
    }
    pub async fn send_result(
        &self,
        connection_id: Uuid,
        message_id: Uuid,
        status: &str,
    ) -> Result<(), String> {
        in_tx!(self, |c| send_result(c, connection_id, message_id, status))
    }
    pub async fn sync_anchor(
        &self,
        id: Identity,
        worker: Uuid,
        conversation_id: Uuid,
    ) -> Result<Value, String> {
        in_tx!(self, |c| sync_anchor(c, id, worker, conversation_id))
    }
    pub async fn capacity_wait(&self, id: Identity) -> Result<(), String> {
        in_tx!(self, |c| capacity_wait(c, id))
    }
    pub async fn reconcile(&self) -> Result<(), String> {
        in_tx!(self, |c| reconcile(c))
    }
    pub async fn restore_rows(&self) -> Result<Vec<(Uuid, Uuid, Option<DateTime<Utc>>)>, String> {
        in_tx!(self, |c| restore_rows(c))
    }
    pub async fn session_enabled(&self, connection_id: Uuid) -> Result<Option<bool>, String> {
        in_tx!(self, |c| session_enabled(c, connection_id))
    }
}
