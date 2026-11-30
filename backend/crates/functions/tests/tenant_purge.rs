//! Tenant purge against a real database (migration 202611250003_tenant_purge_order.sql).
//!
//! `purge_order_matches_the_schema` (fast) checks the retention allowlist against the live
//! foreign keys: every table with `organization_id` is listed, and a table is deleted before
//! every table it must point at. A table added later without a row, or in the wrong place,
//! fails here instead of in a real purge.
//!
//! `purges_the_demo_dealership` (about 4 minutes) purges the whole demo dealership and runs
//! the final anonymise step, all in one transaction that is rolled back. It runs only with
//! `QA_PURGE_TEST=1`.
//!
//! Both need QA_TEST_DATABASE_URL (e.g. the local compose database).

use serde_json::Value;
use sqlx::{Connection, PgConnection};
use uuid::Uuid;

async fn connect() -> Option<PgConnection> {
    let Ok(url) = std::env::var("QA_TEST_DATABASE_URL") else {
        eprintln!("QA_TEST_DATABASE_URL not set; skipped");
        return None;
    };
    Some(
        PgConnection::connect(&url)
            .await
            .unwrap_or_else(|e| panic!("connect: {e}")),
    )
}

#[tokio::test]
async fn purge_order_matches_the_schema() {
    let Some(mut conn) = connect().await else {
        return;
    };
    let unlisted: Vec<String> = sqlx::query_scalar(
        "select c.table_name::text from information_schema.columns c \
         join information_schema.tables t on t.table_schema = c.table_schema \
          and t.table_name = c.table_name and t.table_type = 'BASE TABLE' \
         left join app_private.retention_table_allowlist a on a.table_name::text = c.table_name \
         where c.table_schema = 'public' and c.column_name = 'organization_id' \
           and a.table_name is null order by 1",
    )
    .fetch_all(&mut conn)
    .await
    .unwrap_or_else(|e| panic!("{e}"));
    assert!(
        unlisted.is_empty(),
        "tables missing from the retention allowlist: {unlisted:?}"
    );

    // A link whose columns may not be emptied (organization_id never is) is not cleared
    // before the delete, so its table must go first.
    let wrong_order: Vec<String> = sqlx::query_scalar(
        "with links as ( \
           select con.conname::text, child.relname::text as child, parent.relname::text as parent, \
                  bool_or(not att.attnotnull and att.attname <> 'organization_id') as clearable \
           from pg_constraint con \
           join pg_class child on child.oid = con.conrelid \
           join pg_class parent on parent.oid = con.confrelid \
           join pg_attribute att on att.attrelid = con.conrelid and att.attnum = any(con.conkey) \
           where con.contype = 'f' and con.confdeltype in ('a', 'r') \
             and con.conrelid <> con.confrelid \
             and child.relnamespace = 'public'::regnamespace \
             and parent.relnamespace = 'public'::regnamespace \
           group by con.oid, con.conname, child.relname, parent.relname) \
         select l.conname || ': ' || l.child || ' -> ' || l.parent from links l \
         join app_private.retention_table_allowlist p \
           on p.table_name::text = l.parent and p.disposition = 'DELETE' \
         left join app_private.retention_table_allowlist c on c.table_name::text = l.child \
         where not l.clearable \
           and (c.table_name is null or c.disposition <> 'DELETE' or c.delete_order > p.delete_order) \
         order by 1",
    )
    .fetch_all(&mut conn)
    .await
    .unwrap_or_else(|e| panic!("{e}"));
    assert!(
        wrong_order.is_empty(),
        "links that block the purge order: {wrong_order:?}"
    );
}

async fn scalar_uuid(conn: &mut PgConnection, sql: &str, bind: Option<Uuid>) -> Uuid {
    let mut query = sqlx::query_scalar::<_, Uuid>(sql);
    if let Some(value) = bind {
        query = query.bind(value);
    }
    query
        .fetch_one(&mut *conn)
        .await
        .unwrap_or_else(|e| panic!("{sql}: {e}"))
}

#[tokio::test]
async fn purges_the_demo_dealership() {
    if std::env::var("QA_PURGE_TEST").as_deref() != Ok("1") {
        eprintln!("QA_PURGE_TEST=1 not set; skipped");
        return;
    }
    let Some(mut conn) = connect().await else {
        return;
    };
    let mut tx = conn.begin().await.unwrap_or_else(|e| panic!("{e}"));
    let org = scalar_uuid(
        &mut tx,
        "select id from public.organizations where slug = 'go-digital-demo-test'",
        None,
    )
    .await;
    let admin = scalar_uuid(
        &mut tx,
        "select id from auth.users where email = 'super-admin@demo.go-digital.invalid'",
        None,
    )
    .await;
    let request: Uuid = sqlx::query_scalar(
        "insert into public.deletion_requests \
           (organization_id, resource_type, resource_id, requested_by, reason, status, purge_after) \
         values ($1, 'ORGANIZATION', $1, $2, 'QA purge test', 'PURGING', now() - interval '1 day') \
         returning id",
    )
    .bind(org)
    .bind(admin)
    .fetch_one(&mut *tx)
    .await
    .unwrap_or_else(|e| panic!("deletion request: {e}"));
    let manifest: Uuid = sqlx::query_scalar(
        "insert into public.purge_manifests \
           (organization_id, deletion_request_id, resource_type, resource_id, status) \
         values ($1, $2, 'ORGANIZATION', $1, 'PROCESSING') returning id",
    )
    .bind(org)
    .bind(request)
    .fetch_one(&mut *tx)
    .await
    .unwrap_or_else(|e| panic!("manifest: {e}"));
    // Files and sign-in identities are removed by the worker before the data; mark them done.
    for sql in [
        "insert into public.purge_manifest_objects (organization_id, manifest_id, source_type, \
           source_id, object_locator_hash, status, storage_deleted_at) \
         select $1, $2, 'OBJECT_FILE', f.id, encode(sha256(f.id::text::bytea), 'hex'), 'DELETED', now() \
         from public.object_files f where f.organization_id = $1",
        "insert into public.purge_manifest_objects (organization_id, manifest_id, source_type, \
           source_id, object_locator_hash, status, storage_deleted_at) \
         select $1, $2, 'UPLOAD_INTENT', i.id, encode(sha256(i.id::text::bytea), 'hex'), 'DELETED', now() \
         from public.object_upload_intents i where i.organization_id = $1",
        "insert into public.purge_manifest_auth_identities \
           (organization_id, manifest_id, user_id, status, auth_deleted_at) \
         select $1, $2, p.id, 'SOFT_DELETED', now() from public.profiles p where p.organization_id = $1",
    ] {
        sqlx::query(sql)
            .bind(org)
            .bind(manifest)
            .execute(&mut *tx)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
    }
    let (job, lease): (Uuid, Uuid) = sqlx::query_as(
        "insert into public.purge_jobs (organization_id, deletion_request_id, status, worker_id, \
           lease_token, leased_until) \
         values ($1, $2, 'PROCESSING', 'qa-purge-test', gen_random_uuid(), now() + interval '30 minutes') \
         returning id, lease_token",
    )
    .bind(org)
    .bind(request)
    .fetch_one(&mut *tx)
    .await
    .unwrap_or_else(|e| panic!("job: {e}"));
    sqlx::query(
        "select set_config('role', 'service_role', true), \
                set_config('request.jwt.claims', '{\"role\":\"service_role\"}', true)",
    )
    .execute(&mut *tx)
    .await
    .unwrap_or_else(|e| panic!("{e}"));

    let mut batches = 0;
    loop {
        let result: Value = sqlx::query_scalar(
            "select public.purge_tenant_data_batch($1, 'qa-purge-test', $2, 10000)",
        )
        .bind(job)
        .bind(lease)
        .fetch_one(&mut *tx)
        .await
        .unwrap_or_else(|e| panic!("purge batch {batches}: {e}"));
        batches += 1;
        if result["done"] == true {
            break;
        }
        assert!(batches < 5000, "purge did not finish: {result}");
    }
    let finalized: Value = sqlx::query_scalar(
        "select public.finalize_controlled_tenant_purge($1, 'qa-purge-test', $2)",
    )
    .bind(job)
    .bind(lease)
    .fetch_one(&mut *tx)
    .await
    .unwrap_or_else(|e| panic!("finalize: {e}"));
    sqlx::query("reset role")
        .execute(&mut *tx)
        .await
        .unwrap_or_else(|e| panic!("{e}"));

    let leftovers: Vec<String> = sqlx::query_scalar(
        "select a.table_name::text from app_private.retention_table_allowlist a \
         where a.disposition = 'DELETE' \
           and (xpath('/row/n/text()', query_to_xml(format( \
                 'select count(*) as n from public.%I where organization_id = %L', \
                 a.table_name, $1::text), false, true, '')))[1]::text::bigint > 0",
    )
    .bind(org)
    .fetch_all(&mut *tx)
    .await
    .unwrap_or_else(|e| panic!("{e}"));
    assert!(
        leftovers.is_empty(),
        "rows left after the purge: {leftovers:?}"
    );
    let status: String =
        sqlx::query_scalar("select status from public.purge_manifests where id = $1")
            .bind(manifest)
            .fetch_one(&mut *tx)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(status, "COMPLETED", "{finalized}");

    tx.rollback().await.unwrap_or_else(|e| panic!("{e}"));
}
