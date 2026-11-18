//! The lease and generation fence against a real database, in one transaction that is
//! rolled back. Runs only when WHATSAPP_TEST_DATABASE_URL is set (a login holding
//! service_role, e.g. crm_whatsapp on the local compose database) and an enabled, linked
//! session row exists.

use std::time::Duration;

use db::{Db, PoolSettings, RequestContext};
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;
use whatsapp::db::{Identity, code, gateway_op, key_rows};

/// Runs one call that is expected to fail, without aborting the outer transaction.
async fn fails(conn: &mut PgConnection, id: Identity, worker: Uuid, op: &str) -> String {
    sqlx::query("savepoint t")
        .execute(&mut *conn)
        .await
        .unwrap_or_else(|e| panic!("{e}"));
    let result = gateway_op(conn, id, worker, op, &json!({})).await;
    sqlx::query("rollback to savepoint t")
        .execute(&mut *conn)
        .await
        .unwrap_or_else(|e| panic!("{e}"));
    match result {
        Ok(value) => panic!("{op} should fail, returned {value}"),
        Err(error) => code(&error),
    }
}

#[tokio::test]
async fn lease_and_generation_fence() {
    let Ok(url) = std::env::var("WHATSAPP_TEST_DATABASE_URL") else {
        eprintln!("WHATSAPP_TEST_DATABASE_URL not set; skipped");
        return;
    };
    let db = Db::connect(
        &url,
        None,
        &PoolSettings {
            max_connections: 2,
            acquire_timeout: Duration::from_secs(5),
        },
    )
    .await
    .unwrap_or_else(|e| panic!("connect: {e}"));
    let mut tx = db
        .begin_as(&RequestContext::service(), false, true)
        .await
        .unwrap_or_else(|e| panic!("begin: {e}"));
    let conn: &mut PgConnection = &mut tx;

    let row: Option<(Uuid, Uuid)> = sqlx::query_as(
        "update public.personal_whatsapp_sessions set generation = gen_random_uuid(), \
         lease_owner = null, lease_until = null \
         where connection_id = (select connection_id from public.personal_whatsapp_sessions \
           where enabled and linked_at is not null limit 1) \
         returning connection_id, generation",
    )
    .fetch_optional(&mut *conn)
    .await
    .unwrap_or_else(|e| panic!("pick: {e}"));
    let Some((connection_id, generation)) = row else {
        eprintln!("no enabled linked session; skipped");
        return;
    };
    let id = Identity {
        connection_id,
        generation,
    };
    let (a, b) = (Uuid::new_v4(), Uuid::new_v4());

    let acquired = gateway_op(conn, id, a, "acquire", &json!({}))
        .await
        .unwrap_or_else(|e| panic!("acquire: {e}"));
    assert!(acquired.get("linked_at").is_some());
    assert!(
        acquired.get("account_hash").is_none(),
        "acquire must not return the account hash"
    );

    // A second copy cannot take a held number, or act on it.
    assert_eq!(
        fails(conn, id, b, "acquire").await,
        "PERSONAL_WHATSAPP_LEASE_HELD"
    );
    assert_eq!(
        fails(conn, id, b, "heartbeat").await,
        "PERSONAL_WHATSAPP_LEASE_LOST"
    );

    // An old generation is refused even by the lease holder.
    let stale = Identity {
        connection_id,
        generation: Uuid::new_v4(),
    };
    assert_eq!(
        fails(conn, stale, a, "heartbeat").await,
        "PERSONAL_WHATSAPP_SESSION_REVOKED"
    );

    // Key writes are fenced by the lease and read back as written.
    gateway_op(conn, id, a, "keys_set", &json!({ "id:test": "v1.a.b.c" }))
        .await
        .unwrap_or_else(|e| panic!("keys_set: {e}"));
    assert_eq!(
        fails(conn, id, b, "keys_set").await,
        "PERSONAL_WHATSAPP_LEASE_LOST"
    );
    let rows = key_rows(conn, connection_id)
        .await
        .unwrap_or_else(|e| panic!("key_rows: {e}"));
    assert!(rows.iter().any(|(k, v)| k == "id:test" && v == "v1.a.b.c"));

    // Released, the other copy may take it.
    gateway_op(conn, id, a, "release", &json!({}))
        .await
        .unwrap_or_else(|e| panic!("release: {e}"));
    gateway_op(conn, id, b, "acquire", &json!({}))
        .await
        .unwrap_or_else(|e| panic!("reacquire: {e}"));

    tx.rollback()
        .await
        .unwrap_or_else(|e| panic!("rollback: {e}"));
}
