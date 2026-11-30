//! QA-checklist features against a real database, in one transaction that is rolled back:
//! the booking payment ledger, accessory permissions, and the first-call alert setting.
//!
//! Runs only when QA_TEST_DATABASE_URL is set (a login that may switch to the
//! `authenticated` and `service_role` roles, e.g. the local compose database) and the demo
//! users exist (`sales-consultant@`, `telecaller-bdc@`, `accessories-executive@`,
//! `client-admin@` at demo.go-digital.invalid).

use serde_json::{Value, json};
use sqlx::{Connection, PgConnection};
use uuid::Uuid;

async fn user(conn: &mut PgConnection, email: &str) -> (Uuid, Uuid) {
    act_as(conn, "postgres", None).await;
    let id: Uuid = sqlx::query_scalar("select id from auth.users where email = $1")
        .bind(email)
        .fetch_one(&mut *conn)
        .await
        .unwrap_or_else(|e| panic!("user {email}: {e}"));
    let session: Uuid = sqlx::query_scalar(
        "insert into auth.sessions (id, user_id, created_at, updated_at, aal) \
         values (gen_random_uuid(), $1, now(), now(), 'aal2') returning id",
    )
    .bind(id)
    .fetch_one(&mut *conn)
    .await
    .unwrap_or_else(|e| panic!("session: {e}"));
    (id, session)
}

async fn act_as(conn: &mut PgConnection, role: &str, user: Option<(Uuid, Uuid)>) {
    let claims = match user {
        Some((id, session)) => {
            json!({ "role": role, "sub": id, "aal": "aal2", "session_id": session })
        }
        None => json!({ "role": role }),
    };
    sqlx::query("select set_config('role', $1, true), set_config('request.jwt.claims', $2, true)")
        .bind(role)
        .bind(claims.to_string())
        .execute(&mut *conn)
        .await
        .unwrap_or_else(|e| panic!("act as {role}: {e}"));
}

async fn as_user(conn: &mut PgConnection, who: (Uuid, Uuid)) {
    act_as(conn, "authenticated", Some(who)).await;
}

/// Runs `sql` (one JSON value) and returns it, or the database error message.
async fn call(conn: &mut PgConnection, sql: &str, binds: &[Value]) -> Result<Value, String> {
    sqlx::query("savepoint call")
        .execute(&mut *conn)
        .await
        .unwrap_or_else(|e| panic!("{e}"));
    let mut query = sqlx::query_scalar::<_, Value>(sql);
    for bind in binds {
        query = query.bind(bind.clone());
    }
    match query.fetch_one(&mut *conn).await {
        Ok(value) => {
            sqlx::query("release savepoint call")
                .execute(&mut *conn)
                .await
                .unwrap_or_else(|e| panic!("{e}"));
            Ok(value)
        }
        Err(error) => {
            sqlx::query("rollback to savepoint call")
                .execute(&mut *conn)
                .await
                .unwrap_or_else(|e| panic!("{e}"));
            Err(match error {
                sqlx::Error::Database(db) => db.message().to_owned(),
                other => other.to_string(),
            })
        }
    }
}

fn number(value: &Value, key: &str) -> f64 {
    match &value[key] {
        Value::Number(n) => n.as_f64().unwrap_or_default(),
        Value::String(s) => s.parse().unwrap_or_default(),
        other => panic!("{key} is not a number: {other}"),
    }
}

#[tokio::test]
async fn qa_checklist_features() {
    let Ok(url) = std::env::var("QA_TEST_DATABASE_URL") else {
        eprintln!("QA_TEST_DATABASE_URL not set; skipped");
        return;
    };
    let mut conn = PgConnection::connect(&url)
        .await
        .unwrap_or_else(|e| panic!("connect: {e}"));
    let mut tx = conn.begin().await.unwrap_or_else(|e| panic!("{e}"));

    let consultant = user(&mut tx, "sales-consultant@demo.go-digital.invalid").await;
    let telecaller = user(&mut tx, "telecaller-bdc@demo.go-digital.invalid").await;
    let accessories = user(&mut tx, "accessories-executive@demo.go-digital.invalid").await;
    let admin = user(&mut tx, "client-admin@demo.go-digital.invalid").await;

    // A booking of the consultant that is open and has nothing paid yet.
    act_as(&mut tx, "postgres", None).await;
    let booking: Uuid = sqlx::query_scalar(
        "select b.id from public.bookings b \
         where b.assigned_user_id = $1 and b.deleted_at is null and b.status <> 'CANCELLED' \
           and coalesce(b.total_value, b.booking_amount) > 10000 \
           and not exists (select 1 from public.booking_payments p \
                           where p.booking_id = b.id and p.deleted_at is null) \
         order by b.created_at limit 1",
    )
    .bind(consultant.0)
    .fetch_one(&mut *tx)
    .await
    .unwrap_or_else(|e| panic!("no open booking for the demo consultant: {e}"));

    // --- Payment ledger -------------------------------------------------------------
    as_user(&mut tx, consultant).await;
    let record = "select public.record_booking_payment(($1 #>> '{}')::uuid, ($2 #>> '{}')::numeric, \
                  ($3 #>> '{}'), 'UTR-1', now(), null, ($4 #>> '{}')::uuid)";
    let request = Uuid::new_v4().to_string();
    let first = call(
        &mut tx,
        record,
        &[
            json!(booking.to_string()),
            json!("1000"),
            json!("UPI"),
            json!(request),
        ],
    )
    .await
    .unwrap_or_else(|e| panic!("record payment: {e}"));
    assert_eq!(first["status"], "PARTIAL");
    assert_eq!(first["replayed"], false);
    let balance = number(&first, "balance");
    assert_eq!(number(&first, "paid"), 1000.0);

    // The same request again is a replay, not a second payment.
    let replay = call(
        &mut tx,
        record,
        &[
            json!(booking.to_string()),
            json!("1000"),
            json!("UPI"),
            json!(request),
        ],
    )
    .await
    .unwrap_or_else(|e| panic!("replay: {e}"));
    assert_eq!(replay["replayed"], true);
    assert_eq!(number(&replay, "paid"), 1000.0);

    // The same key with a different amount is refused.
    let reused = call(
        &mut tx,
        record,
        &[
            json!(booking.to_string()),
            json!("2000"),
            json!("UPI"),
            json!(request),
        ],
    )
    .await;
    assert_eq!(reused.unwrap_err(), "IDEMPOTENCY_KEY_REUSED");

    // More than the balance is refused.
    let over = call(
        &mut tx,
        record,
        &[
            json!(booking.to_string()),
            json!((balance + 1.0).to_string()),
            json!("CASH"),
            json!(Uuid::new_v4().to_string()),
        ],
    )
    .await;
    assert_eq!(over.unwrap_err(), "PAYMENT_EXCEEDS_BALANCE");

    // Paying the rest makes it PAID.
    let rest = call(
        &mut tx,
        record,
        &[
            json!(booking.to_string()),
            json!(balance.to_string()),
            json!("BANK_TRANSFER"),
            json!(Uuid::new_v4().to_string()),
        ],
    )
    .await
    .unwrap_or_else(|e| panic!("pay rest: {e}"));
    assert_eq!(rest["status"], "PAID");
    assert_eq!(number(&rest, "balance"), 0.0);

    // A telecaller may not record a payment.
    as_user(&mut tx, telecaller).await;
    let denied = call(
        &mut tx,
        record,
        &[
            json!(booking.to_string()),
            json!("10"),
            json!("CASH"),
            json!(Uuid::new_v4().to_string()),
        ],
    )
    .await;
    assert!(denied.is_err(), "telecaller recorded a payment");

    // Voiding needs a reason and brings the status back.
    as_user(&mut tx, consultant).await;
    let ledger = call(
        &mut tx,
        "select public.get_booking_payments(($1 #>> '{}')::uuid)",
        &[json!(booking.to_string())],
    )
    .await
    .unwrap_or_else(|e| panic!("ledger: {e}"));
    let payments = ledger["payments"].as_array().cloned().unwrap_or_default();
    assert_eq!(payments.len(), 2);
    let last = payments
        .iter()
        .find(|p| p["payment_mode"] == "BANK_TRANSFER")
        .and_then(|p| p["id"].as_str())
        .unwrap_or_else(|| panic!("bank transfer payment missing"))
        .to_owned();
    let no_reason = call(
        &mut tx,
        "select public.void_booking_payment(($1 #>> '{}')::uuid, '')",
        &[json!(last)],
    )
    .await;
    assert!(no_reason.is_err(), "void without a reason was accepted");
    let voided = call(
        &mut tx,
        "select public.void_booking_payment(($1 #>> '{}')::uuid, 'Entered twice')",
        &[json!(last)],
    )
    .await
    .unwrap_or_else(|e| panic!("void: {e}"));
    assert_eq!(voided["status"], "PARTIAL");

    // --- Accessories ----------------------------------------------------------------
    as_user(&mut tx, accessories).await;
    call(&mut tx, "select public.get_accessories_catalog()", &[])
        .await
        .unwrap_or_else(|e| panic!("accessories catalogue: {e}"));
    let created = call(
        &mut tx,
        "select public.upsert_accessory(null, 'QA mud flaps', 'QA-MF-1', 'Exterior', 1200, 5, true, true)",
        &[],
    )
    .await
    .unwrap_or_else(|e| panic!("upsert accessory: {e}"));
    assert_eq!(created["name"], "QA mud flaps");

    as_user(&mut tx, telecaller).await;
    let catalogue = call(&mut tx, "select public.get_accessories_catalog()", &[]).await;
    assert_eq!(catalogue.unwrap_err(), "ACCESSORIES_PERMISSION_REQUIRED");

    as_user(&mut tx, consultant).await;
    let add = call(
        &mut tx,
        "select public.add_booking_accessory(($1 #>> '{}')::uuid, gen_random_uuid(), 1, null)",
        &[json!(booking.to_string())],
    )
    .await;
    assert_eq!(add.unwrap_err(), "ACCESSORIES_PERMISSION_REQUIRED");

    // --- First-call alert setting ---------------------------------------------------
    as_user(&mut tx, admin).await;
    let saved = call(&mut tx, "select public.update_lead_alert_settings(15)", &[])
        .await
        .unwrap_or_else(|e| panic!("save alert setting: {e}"));
    assert_eq!(saved["first_call_alert_minutes"], 15);
    let bad = call(&mut tx, "select public.update_lead_alert_settings(0)", &[]).await;
    assert_eq!(bad.unwrap_err(), "INVALID_FIRST_CALL_ALERT_MINUTES");

    // --- Lead SLA setting -------------------------------------------------------------
    let sla = call(&mut tx, "select public.update_lead_sla_minutes(120)", &[])
        .await
        .unwrap_or_else(|e| panic!("save SLA setting: {e}"));
    assert_eq!(sla["lead_sla_minutes"], 120);
    let both = call(&mut tx, "select public.get_lead_alert_settings()", &[])
        .await
        .unwrap_or_else(|e| panic!("read lead settings: {e}"));
    assert_eq!(both["lead_sla_minutes"], 120);
    assert_eq!(both["first_call_alert_minutes"], 15);
    let bad_sla = call(&mut tx, "select public.update_lead_sla_minutes(4)", &[]).await;
    assert_eq!(bad_sla.unwrap_err(), "INVALID_LEAD_SLA_MINUTES");

    as_user(&mut tx, telecaller).await;
    let read = call(&mut tx, "select public.get_lead_alert_settings()", &[]).await;
    assert_eq!(read.unwrap_err(), "PERMISSION_DENIED");
    let sla_denied = call(&mut tx, "select public.update_lead_sla_minutes(60)", &[]).await;
    assert_eq!(sla_denied.unwrap_err(), "PERMISSION_DENIED");

    // --- Customer import: preview, import, phone match reported not merged -----------
    as_user(&mut tx, admin).await;
    let rows = json!([
        { "full_name": "QA Import Person", "phone": "+91 98765 00071", "email": "qa-import@example.com", "address": "MG Road" },
        { "full_name": "X", "phone": "1" },
        { "full_name": "QA Same Phone", "phone": "9876500071" }
    ]);
    let preview = call(
        &mut tx,
        "select public.import_customers($1, true)",
        std::slice::from_ref(&rows),
    )
    .await
    .unwrap_or_else(|e| panic!("customer preview: {e}"));
    assert_eq!(
        (preview["valid"].clone(), preview["rejected"].clone()),
        (json!(1), json!(2))
    );
    assert_eq!(preview["rows"][2]["code"], "DUPLICATE_ROW_IN_FILE");
    let imported = call(
        &mut tx,
        "select public.import_customers($1, false)",
        std::slice::from_ref(&rows),
    )
    .await
    .unwrap_or_else(|e| panic!("customer import: {e}"));
    assert_eq!(imported["valid"], 1);
    let again = call(&mut tx, "select public.import_customers($1, true)", &[rows])
        .await
        .unwrap_or_else(|e| panic!("customer re-check: {e}"));
    assert_eq!(again["rows"][0]["code"], "POSSIBLE_EXISTING_CUSTOMER");
    assert_eq!(
        again["rows"][0]["existing_customer_id"],
        imported["rows"][0]["id"]
    );
    as_user(&mut tx, telecaller).await;
    let denied = call(
        &mut tx,
        "select public.import_customers($1, true)",
        &[json!([{ "full_name": "Nope Person", "phone": "9876500072" }])],
    )
    .await;
    assert_eq!(denied.unwrap_err(), "PERMISSION_DENIED");

    // --- Report export formats --------------------------------------------------------
    as_user(&mut tx, admin).await;
    let export = call(
        &mut tx,
        "select public.request_report_export('LEADS', null, gen_random_uuid(), 'PDF')",
        &[],
    )
    .await
    .unwrap_or_else(|e| panic!("request PDF export: {e}"));
    act_as(&mut tx, "postgres", None).await;
    let format: String =
        sqlx::query_scalar("select file_format from public.report_exports where id = $1::uuid")
            .bind(export["id"].as_str().unwrap_or_default())
            .fetch_one(&mut *tx)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(format, "PDF");
    as_user(&mut tx, admin).await;
    let bad = call(
        &mut tx,
        "select public.request_report_export('LEADS', null, gen_random_uuid(), 'DOCX')",
        &[],
    )
    .await;
    assert_eq!(bad.unwrap_err(), "INVALID_REPORT_FORMAT");

    // --- Audit keeps old and new values -------------------------------------------------
    act_as(&mut tx, "postgres", None).await;
    let lead: Uuid = sqlx::query_scalar(
        "select id from public.leads where assigned_user_id = $1 and deleted_at is null limit 1",
    )
    .bind(consultant.0)
    .fetch_one(&mut *tx)
    .await
    .unwrap_or_else(|e| panic!("{e}"));
    sqlx::query(
        "update public.leads set temperature = case when temperature = 'HOT' then 'WARM' \
           else 'HOT' end::public.lead_temperature where id = $1",
    )
    .bind(lead)
    .execute(&mut *tx)
    .await
    .unwrap_or_else(|e| panic!("{e}"));
    let change: Value = sqlx::query_scalar(
        "select metadata -> 'changes' -> 'temperature' from public.audit_logs \
         where resource_id = $1::text and action = 'leads.changed' order by created_at desc limit 1",
    )
    .bind(lead)
    .fetch_one(&mut *tx)
    .await
    .unwrap_or_else(|e| panic!("no audit row with old/new values: {e}"));
    assert!(
        change["from"].is_string() && change["to"].is_string() && change["from"] != change["to"]
    );

    // --- Signed-in devices: own list allowed, a lower role cannot see an admin's ------
    as_user(&mut tx, telecaller).await;
    let own = call(&mut tx, "select public.get_user_sessions(null)", &[])
        .await
        .unwrap_or_else(|e| panic!("own sessions: {e}"));
    assert!(own.is_array());
    let other = call(
        &mut tx,
        "select public.get_user_sessions(($1 #>> '{}')::uuid)",
        &[json!(admin.0.to_string())],
    )
    .await;
    assert_eq!(other.unwrap_err(), "PERMISSION_DENIED");
    as_user(&mut tx, admin).await;
    let managed = call(
        &mut tx,
        "select public.get_user_sessions(($1 #>> '{}')::uuid)",
        &[json!(telecaller.0.to_string())],
    )
    .await
    .unwrap_or_else(|e| panic!("admin reads telecaller sessions: {e}"));
    assert!(managed.as_array().is_some_and(|list| !list.is_empty()));

    // --- Backups page: Super Admin only, one pending backup, restore needs a reason ----
    let platform = user(&mut tx, "super-admin@demo.go-digital.invalid").await;
    as_user(&mut tx, platform).await;
    let queued = call(&mut tx, "select public.request_backup_run()", &[])
        .await
        .unwrap_or_else(|e| panic!("request backup: {e}"));
    assert_eq!(queued["status"], "REQUESTED");
    let twice = call(&mut tx, "select public.request_backup_run()", &[]).await;
    assert_eq!(twice.unwrap_err(), "BACKUP_ALREADY_PENDING");
    let short = call(
        &mut tx,
        "select public.request_database_restore('oops')",
        &[],
    )
    .await;
    assert_eq!(short.unwrap_err(), "RESTORE_REASON_REQUIRED");
    let restore = call(
        &mut tx,
        "select public.request_database_restore('Bulk delete by mistake on branch A')",
        &[],
    )
    .await
    .unwrap_or_else(|e| panic!("request restore: {e}"));
    let overview = call(&mut tx, "select public.get_backup_overview()", &[])
        .await
        .unwrap_or_else(|e| panic!("overview: {e}"));
    assert_eq!(overview["pending"], true);
    assert_eq!(overview["restore_requests"][0]["id"], restore["id"]);
    act_as(&mut tx, "postgres", None).await;
    let claimed: Option<Uuid> =
        sqlx::query_scalar("select app_private.backup_run_start('FULL', 'MANUAL')")
            .fetch_one(&mut *tx)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(
        claimed.map(|id| id.to_string()).as_deref(),
        queued["id"].as_str()
    );
    as_user(&mut tx, admin).await;
    let denied = call(&mut tx, "select public.get_backup_overview()", &[]).await;
    assert_eq!(denied.unwrap_err(), "PLATFORM_ADMIN_REQUIRED");

    // --- Social publishing: LinkedIn, YouTube and X rules ------------------------------
    let marketer = user(&mut tx, "digital-marketing-manager@demo.go-digital.invalid").await;
    let org: Uuid = sqlx::query_scalar("select organization_id from public.profiles where id = $1")
        .bind(marketer.0)
        .fetch_one(&mut *tx)
        .await
        .unwrap_or_else(|e| panic!("marketer org: {e}"));
    // Connections are made by the OAuth callback (service role), not by a person.
    act_as(&mut tx, "service_role", None).await;
    let mut accounts = std::collections::HashMap::new();
    for provider in ["linkedin", "youtube", "x"] {
        let id: Uuid = sqlx::query_scalar(
            "insert into public.connected_accounts (organization_id, provider_key, display_name, \
             scope_mode, status, created_by) \
             values ($1, $2, $2 || ' test', 'ALL_BRANCHES', 'CONNECTED', $3) returning id",
        )
        .bind(org)
        .bind(provider)
        .bind(admin.0)
        .fetch_one(&mut *tx)
        .await
        .unwrap_or_else(|e| panic!("{provider} account: {e}"));
        accounts.insert(provider, id.to_string());
    }
    let video_file: Uuid = sqlx::query_scalar(
        "insert into public.object_files (organization_id, resource_type, resource_id, bucket, \
         object_key, mime_type, size_bytes, checksum, uploaded_by) \
         values ($1, 'marketing_asset', $1, 'gdm-dev', 'qa/video.mp4', 'video/mp4', 4096, 'x', $2) \
         returning id",
    )
    .bind(org)
    .bind(marketer.0)
    .fetch_one(&mut *tx)
    .await
    .unwrap_or_else(|e| panic!("video file: {e}"));
    as_user(&mut tx, marketer).await;
    let asset = call(
        &mut tx,
        "select public.add_marketing_asset_upload(($1 #>> '{}')::uuid, 'Walkaround video')",
        &[json!(video_file.to_string())],
    )
    .await
    .unwrap_or_else(|e| panic!("add video asset: {e}"));
    let asset_id = asset["id"].as_str().unwrap_or_default().to_owned();
    let twice = call(
        &mut tx,
        "select public.add_marketing_asset_upload(($1 #>> '{}')::uuid, 'Walkaround video')",
        &[json!(video_file.to_string())],
    )
    .await;
    assert_eq!(twice.unwrap_err(), "ASSET_ALREADY_ADDED");
    let draft_options = call(
        &mut tx,
        "select public.get_social_post_draft_options()",
        &[],
    )
    .await
    .unwrap_or_else(|e| panic!("draft options: {e}"));
    let branch = draft_options["branches"][0]["id"].clone();
    let mut drafts = std::collections::HashMap::new();
    for (platform, content) in [
        ("LINKEDIN", "New Nexon EV in stock".to_owned()),
        ("YOUTUBE", "Nexon EV walkaround\nVisit us".to_owned()),
        ("X", "a".repeat(300)),
    ] {
        let draft = call(
            &mut tx,
            "select public.create_social_post_draft($1 #>> '{}', $2 #>> '{}', \
             ($3 #>> '{}')::uuid, gen_random_uuid())",
            &[json!(platform), json!(content), branch.clone()],
        )
        .await
        .unwrap_or_else(|e| panic!("{platform} draft: {e}"));
        drafts.insert(
            platform,
            draft["id"].as_str().unwrap_or_default().to_owned(),
        );
    }
    let publish = "select public.request_social_post_publish(($1 #>> '{}')::uuid, \
                   ($2 #>> '{}')::uuid, nullif($3 #>> '{}', '')::uuid, null, gen_random_uuid())";
    let options = call(
        &mut tx,
        "select public.get_social_publish_options(($1 #>> '{}')::uuid)",
        &[json!(drafts["YOUTUBE"])],
    )
    .await
    .unwrap_or_else(|e| panic!("youtube options: {e}"));
    assert_eq!(options["media"], "VIDEO_REQUIRED");
    assert_eq!(options["connections"].as_array().map(Vec::len), Some(1));
    assert!(
        options["assets"]
            .as_array()
            .is_some_and(|a| a.iter().any(|x| x["id"] == asset_id.as_str()))
    );
    let wrong_provider = call(
        &mut tx,
        publish,
        &[json!(drafts["LINKEDIN"]), json!(accounts["x"]), json!("")],
    )
    .await;
    assert_eq!(
        wrong_provider.unwrap_err(),
        "SOCIAL_CONNECTION_NOT_AVAILABLE"
    );
    let no_video = call(
        &mut tx,
        publish,
        &[
            json!(drafts["YOUTUBE"]),
            json!(accounts["youtube"]),
            json!(""),
        ],
    )
    .await;
    assert_eq!(no_video.unwrap_err(), "SOCIAL_VIDEO_REQUIRED");
    let video_on_linkedin = call(
        &mut tx,
        publish,
        &[
            json!(drafts["LINKEDIN"]),
            json!(accounts["linkedin"]),
            json!(asset_id),
        ],
    )
    .await;
    assert_eq!(video_on_linkedin.unwrap_err(), "SOCIAL_VIDEO_NOT_SUPPORTED");
    let long_x = call(
        &mut tx,
        publish,
        &[json!(drafts["X"]), json!(accounts["x"]), json!("")],
    )
    .await;
    assert_eq!(long_x.unwrap_err(), "SOCIAL_TEXT_TOO_LONG");
    for (platform, account, media) in [
        ("YOUTUBE", "youtube", asset_id.as_str()),
        ("LINKEDIN", "linkedin", ""),
    ] {
        let queued = call(
            &mut tx,
            publish,
            &[
                json!(drafts[platform]),
                json!(accounts[account]),
                json!(media),
            ],
        )
        .await
        .unwrap_or_else(|e| panic!("{platform} publish: {e}"));
        assert_eq!(queued["status"], "PUBLISH_REQUESTED");
    }

    // --- Drip stops when the lead is marked Lost or books; others keep going ------------
    act_as(&mut tx, "postgres", None).await;
    let pick = |extra: &str| {
        format!(
            "select l.id from public.leads l where l.organization_id = $1 \
             and l.deleted_at is null and l.temperature <> 'DORMANT' \
             and l.lifecycle_status <> 'Lost' and l.branch_id is not null and {extra} \
             order by l.created_at limit 1"
        )
    };
    let no_booking = "not exists (select 1 from public.bookings b where b.lead_id = l.id \
                      and b.deleted_at is null and b.status <> 'CANCELLED')";
    let lost_lead: Uuid = sqlx::query_scalar(&pick(no_booking))
        .bind(org)
        .fetch_one(&mut *tx)
        .await
        .unwrap_or_else(|e| panic!("lead to lose: {e}"));
    let booked_lead: Uuid = sqlx::query_scalar(&pick(
        "exists (select 1 from public.bookings b where b.lead_id = l.id \
         and b.deleted_at is null and b.status <> 'CANCELLED')",
    ))
    .bind(org)
    .fetch_one(&mut *tx)
    .await
    .unwrap_or_else(|e| panic!("booked lead: {e}"));
    let open_lead: Uuid = sqlx::query_scalar(&pick(&format!("{no_booking} and l.id <> $2")))
        .bind(org)
        .bind(lost_lead)
        .fetch_one(&mut *tx)
        .await
        .unwrap_or_else(|e| panic!("open lead: {e}"));
    let mut enrollments = Vec::new();
    for lead in [lost_lead, booked_lead, open_lead] {
        let enrollment: Uuid = sqlx::query_scalar(
            "insert into public.customer_drip_enrollments \
             (organization_id, branch_id, lead_id, source_name, enrolled_by) \
             select l.organization_id, l.branch_id, l.id, 'QA drip stop', $2 \
             from public.leads l where l.id = $1 returning id",
        )
        .bind(lead)
        .bind(admin.0)
        .fetch_one(&mut *tx)
        .await
        .unwrap_or_else(|e| panic!("enroll: {e}"));
        // One message due now and one next week: a stop must cancel both.
        for (step, when) in [
            (1, "now() - interval '1 minute'"),
            (2, "now() + interval '7 days'"),
        ] {
            sqlx::query(&format!(
                "insert into public.customer_drip_messages \
                 (organization_id, enrollment_id, step_order, channel, message_body, \
                  scheduled_for, next_attempt_at) \
                 values ($1, $2, $3, 'SMS', 'Your Elevate offer', {when}, {when})"
            ))
            .bind(org)
            .bind(enrollment)
            .bind(step)
            .execute(&mut *tx)
            .await
            .unwrap_or_else(|e| panic!("drip message: {e}"));
        }
        enrollments.push(enrollment);
    }
    sqlx::query("update public.leads set lifecycle_status = 'Lost' where id = $1")
        .bind(lost_lead)
        .execute(&mut *tx)
        .await
        .unwrap_or_else(|e| panic!("mark lost: {e}"));
    act_as(&mut tx, "service_role", None).await;
    sqlx::query("select count(*) from public.claim_due_drip_messages('qa-drip-stop', 100)")
        .execute(&mut *tx)
        .await
        .unwrap_or_else(|e| panic!("claim drip: {e}"));
    act_as(&mut tx, "postgres", None).await;
    let state = "select e.status || ':' || coalesce(e.cancellation_reason, '') || ':' || \
                 (select string_agg(m.status || '/' || coalesce(m.skip_reason, ''), ',' \
                  order by m.step_order) from public.customer_drip_messages m \
                  where m.enrollment_id = e.id) \
                 from public.customer_drip_enrollments e where e.id = $1";
    let mut states = Vec::new();
    for enrollment in &enrollments {
        let value: String = sqlx::query_scalar(state)
            .bind(enrollment)
            .fetch_one(&mut *tx)
            .await
            .unwrap_or_else(|e| panic!("drip state: {e}"));
        states.push(value);
    }
    assert_eq!(
        states[0],
        "CANCELLED:Stopped: the lead was marked Lost:CANCELLED/LEAD_LOST,CANCELLED/LEAD_LOST"
    );
    assert_eq!(
        states[1],
        "CANCELLED:Stopped: the lead has booked:CANCELLED/LEAD_BOOKED,CANCELLED/LEAD_BOOKED"
    );
    assert_eq!(
        states[2], "ACTIVE::SENDING/,QUEUED/",
        "an open lead keeps its drip"
    );

    // --- Event notification rules: right people, no wider access, once each -----------
    as_user(&mut tx, admin).await;
    let rule = call(
        &mut tx,
        "select public.save_alert_rule(null, null, $1)",
        &[json!({
            "name": "QA lost lead",
            "event_type": "LEAD_LOST",
            "severity": "CRITICAL",
            "notify_owner": true,
            "notify_owner_manager": true,
            "recipient_role_keys": ["showroom_manager", "sales_consultant"],
        })],
    )
    .await
    .unwrap_or_else(|e| panic!("save alert rule: {e}"));
    let rule_id = rule["id"].as_str().expect("rule id").to_owned();
    as_user(&mut tx, consultant).await;
    assert!(
        call(&mut tx, "select public.get_alert_rules()", &[])
            .await
            .is_err_and(|e| e == "ALERT_RULE_PERMISSION_REQUIRED")
    );
    act_as(&mut tx, "postgres", None).await;
    let lost_event: Uuid = sqlx::query_scalar(
        "insert into public.lead_stage_history \
         (organization_id, lead_id, from_status, to_status, changed_by, reason, created_at) \
         select l.organization_id, l.id, l.lifecycle_status, 'Lost', $2, 'Chose a competitor', \
         clock_timestamp() from public.leads l where l.id = $1 returning id",
    )
    .bind(open_lead)
    .bind(admin.0)
    .fetch_one(&mut *tx)
    .await
    .unwrap_or_else(|e| panic!("lost event: {e}"));
    act_as(&mut tx, "service_role", None).await;
    let dispatch = "select public.dispatch_alert_rules(500, clock_timestamp())";
    let first: i32 = sqlx::query_scalar(dispatch)
        .fetch_one(&mut *tx)
        .await
        .unwrap_or_else(|e| panic!("dispatch rules: {e}"));
    let again: i32 = sqlx::query_scalar(dispatch)
        .fetch_one(&mut *tx)
        .await
        .unwrap_or_else(|e| panic!("dispatch rules again: {e}"));
    act_as(&mut tx, "postgres", None).await;
    let (owner, recipients, outsiders, titles): (Option<Uuid>, i64, i64, String) = sqlx::query_as(
        "select l.assigned_user_id, \
           count(n.id), \
           count(n.id) filter (where n.user_id <> l.assigned_user_id and not \
             app_private.alert_recipient_allowed(l.organization_id, l.branch_id, l.team_id, \
               l.assigned_user_id, n.user_id, 'lead.view')), \
           coalesce(string_agg(distinct n.title, ','), '') \
         from public.leads l \
         left join public.notifications n on n.organization_id = l.organization_id \
           and n.dedupe_key = 'rule:' || $2 || ':' || $3 \
         where l.id = $1 group by l.assigned_user_id",
    )
    .bind(open_lead)
    .bind(&rule_id)
    .bind(lost_event.to_string())
    .fetch_one(&mut *tx)
    .await
    .unwrap_or_else(|e| panic!("rule notifications: {e}"));
    let owner_told: bool = sqlx::query_scalar(
        "select exists (select 1 from public.notifications where user_id = $1 \
         and dedupe_key = 'rule:' || $2 || ':' || $3)",
    )
    .bind(owner)
    .bind(&rule_id)
    .bind(lost_event.to_string())
    .fetch_one(&mut *tx)
    .await
    .unwrap_or_else(|e| panic!("owner notified: {e}"));
    let other_consultants: i64 = sqlx::query_scalar(
        "select count(*) from public.notifications n \
         join public.user_role_assignments a on a.user_id = n.user_id and a.active \
         join public.roles r on r.id = a.role_id and r.role_key = 'sales_consultant' \
         where n.dedupe_key = 'rule:' || $1 || ':' || $2 and n.user_id is distinct from $3 \
           and a.data_scope = 'OWN_RECORDS'",
    )
    .bind(&rule_id)
    .bind(lost_event.to_string())
    .bind(owner)
    .fetch_one(&mut *tx)
    .await
    .unwrap_or_else(|e| panic!("other consultants: {e}"));
    assert!(
        first >= 2 && i64::from(first) >= recipients,
        "sent {first}, found {recipients}"
    );
    assert_eq!(again, 0, "a second pass must not resend");
    assert!(owner.is_none() || owner_told, "the lead owner is told");
    assert_eq!(
        outsiders, 0,
        "a rule never reaches someone who cannot see the lead"
    );
    assert_eq!(
        other_consultants, 0,
        "other consultants never hear about this lead"
    );
    assert_eq!(titles, "Urgent: Lead marked Lost");

    // --- Call recording result: one read moves through each state --------------------
    act_as(&mut tx, "postgres", None).await;
    let (call_id, call_org, call_branch): (Uuid, Uuid, Uuid) = sqlx::query_as(
        "select c.id, c.organization_id, c.branch_id from public.calls c \
         where c.assigned_user_id = $1 \
           and not exists (select 1 from public.call_recordings r where r.call_id = c.id) \
           and not exists (select 1 from public.ai_call_processing_jobs j where j.call_id = c.id) \
         order by c.created_at desc limit 1",
    )
    .bind(consultant.0)
    .fetch_one(&mut *tx)
    .await
    .unwrap_or_else(|e| panic!("consultant call: {e}"));
    let result_sql = "select public.get_call_recording_result(($1 #>> '{}')::uuid)";
    let call_arg = [json!(call_id)];
    as_user(&mut tx, consultant).await;
    let result = call(&mut tx, result_sql, &call_arg)
        .await
        .unwrap_or_else(|e| panic!("result before upload: {e}"));
    assert_eq!(result["state"], "NO_RECORDING");
    assert_eq!(result["call"]["id"], json!(call_id));
    assert!(result["recording"].is_null() && result["processing"].is_null());

    act_as(&mut tx, "postgres", None).await;
    let file_id: Uuid = sqlx::query_scalar(
        "insert into public.object_files \
           (organization_id, branch_id, resource_type, resource_id, bucket, object_key, \
            mime_type, size_bytes, checksum, uploaded_by) \
         values ($1, $2, 'call', $3, 'gdm-dev', 'qa/' || $3::text || '.mp3', \
                 'audio/mpeg', 1000, repeat('a', 64), $4) returning id",
    )
    .bind(call_org)
    .bind(call_branch)
    .bind(call_id)
    .bind(consultant.0)
    .fetch_one(&mut *tx)
    .await
    .unwrap_or_else(|e| panic!("object file: {e}"));
    let recording_id: Uuid = sqlx::query_scalar(
        "insert into public.call_recordings (organization_id, call_id, object_file_id, source, status) \
         values ($1, $2, $3, 'MANUAL_UPLOAD', 'READY') returning id",
    )
    .bind(call_org)
    .bind(call_id)
    .bind(file_id)
    .fetch_one(&mut *tx)
    .await
    .unwrap_or_else(|e| panic!("recording: {e}"));
    // The dealership's auto-process setting may already have queued the AI; this checks the
    // state with no job, then each job state in turn.
    sqlx::query("delete from public.ai_call_processing_jobs where call_id = $1")
        .bind(call_id)
        .execute(&mut *tx)
        .await
        .unwrap_or_else(|e| panic!("clear auto job: {e}"));
    as_user(&mut tx, consultant).await;
    let result = call(&mut tx, result_sql, &call_arg)
        .await
        .unwrap_or_else(|e| panic!("result after upload: {e}"));
    assert_eq!(
        result["state"], "NOT_REQUESTED",
        "the AI never starts by itself"
    );
    assert_eq!(result["recording"]["object_file_id"], json!(file_id));

    let mut states = Vec::new();
    for (status, error) in [
        ("QUEUED", None),
        ("WAITING_PROVIDER", None),
        ("COMPLETED", None),
        ("FAILED", Some("SARVAM_JOB_FAILED")),
    ] {
        act_as(&mut tx, "postgres", None).await;
        sqlx::query("delete from public.ai_call_processing_jobs where call_id = $1")
            .bind(call_id)
            .execute(&mut *tx)
            .await
            .unwrap_or_else(|e| panic!("clear job: {e}"));
        sqlx::query(
            "insert into public.ai_call_processing_jobs \
               (organization_id, branch_id, call_id, recording_id, status, safe_error_code) \
             values ($1, $2, $3, $4, $5, $6)",
        )
        .bind(call_org)
        .bind(call_branch)
        .bind(call_id)
        .bind(recording_id)
        .bind(status)
        .bind(error)
        .execute(&mut *tx)
        .await
        .unwrap_or_else(|e| panic!("job {status}: {e}"));
        as_user(&mut tx, consultant).await;
        let result = call(&mut tx, result_sql, &call_arg)
            .await
            .unwrap_or_else(|e| panic!("result {status}: {e}"));
        states.push(format!(
            "{}/{}",
            result["state"].as_str().unwrap_or_default(),
            result["processing"]["safe_error_code"]
                .as_str()
                .unwrap_or_default()
        ));
    }
    assert_eq!(
        states.join(","),
        "PROCESSING/,PROCESSING/,READY/,FAILED/SARVAM_JOB_FAILED"
    );
    as_user(&mut tx, telecaller).await;
    assert!(
        call(&mut tx, result_sql, &call_arg)
            .await
            .is_err_and(|e| e == "PERMISSION_DENIED"),
        "someone outside the call's scope reads nothing"
    );
    assert!(
        call(&mut tx, result_sql, &[json!(Uuid::new_v4())])
            .await
            .is_err_and(|e| e == "CALL_NOT_FOUND")
    );

    // --- SIM call recording upload: log, upload, attach, finish, read back -------------
    act_as(&mut tx, "postgres", None).await;
    let (sim_org, sim_branch, sim_team, sim_lead): (Uuid, Uuid, Option<Uuid>, Uuid) =
        sqlx::query_as(
            "select l.organization_id, l.branch_id, l.team_id, l.id from public.leads l \
             where l.assigned_user_id = $1 and l.deleted_at is null \
             order by l.created_at desc limit 1",
        )
        .bind(consultant.0)
        .fetch_one(&mut *tx)
        .await
        .unwrap_or_else(|e| panic!("consultant lead: {e}"));
    as_user(&mut tx, consultant).await;
    let logged = call(
        &mut tx,
        "select public.create_manual_call(($1 #>> '{}')::uuid, ($2 #>> '{}')::uuid, \
           ($3 #>> '{}')::uuid, ($4 #>> '{}')::uuid, null, 'OUTBOUND', \
           now() - interval '10 minutes', 'Called from my own SIM', ($5 #>> '{}')::uuid)",
        &[
            json!(sim_org),
            json!(sim_branch),
            json!(sim_team),
            json!(sim_lead),
            json!(Uuid::new_v4()),
        ],
    )
    .await
    .unwrap_or_else(|e| panic!("log SIM call: {e}"));
    let sim_call: Uuid = logged["call_id"]
        .as_str()
        .and_then(|id| id.parse().ok())
        .expect("call id");
    // presign-upload and its finalize write this row once the file is in the bucket.
    act_as(&mut tx, "postgres", None).await;
    let upload = |uploader: Uuid| {
        format!(
            "insert into public.object_files (organization_id, branch_id, resource_type, \
               resource_id, bucket, object_key, mime_type, size_bytes, checksum, uploaded_by) \
             values ('{sim_org}', '{sim_branch}', 'call', '{sim_call}', 'gdm-dev', \
               'qa/sim/{}.m4a', 'audio/mp4', 4096, repeat('b', 64), '{uploader}') returning id",
            Uuid::new_v4()
        )
    };
    let sim_file: Uuid = sqlx::query_scalar(&upload(consultant.0))
        .fetch_one(&mut *tx)
        .await
        .unwrap_or_else(|e| panic!("SIM object: {e}"));
    let other_file: Uuid = sqlx::query_scalar(&upload(admin.0))
        .fetch_one(&mut *tx)
        .await
        .unwrap_or_else(|e| panic!("other object: {e}"));
    let attach = "select public.attach_manual_call_recording(($1 #>> '{}')::uuid, \
                  ($2 #>> '{}')::uuid, ($3 #>> '{}')::uuid)";
    as_user(&mut tx, consultant).await;
    assert!(
        call(
            &mut tx,
            attach,
            &[json!(sim_call), json!(other_file), json!(Uuid::new_v4())]
        )
        .await
        .is_err_and(|e| e == "CALL_RECORDING_UPLOADER_MISMATCH"),
        "a file someone else uploaded cannot be attached"
    );
    let attach_key = json!(Uuid::new_v4());
    call(
        &mut tx,
        attach,
        &[json!(sim_call), json!(sim_file), attach_key.clone()],
    )
    .await
    .unwrap_or_else(|e| panic!("attach: {e}"));
    let replay = call(
        &mut tx,
        attach,
        &[json!(sim_call), json!(sim_file), attach_key],
    )
    .await
    .unwrap_or_else(|e| panic!("attach replay: {e}"));
    assert_eq!(
        replay["replayed"],
        json!(true),
        "a retried upload is not attached twice"
    );
    let finished = call(
        &mut tx,
        "select public.finalize_manual_call(($1 #>> '{}')::uuid, ($2 #>> '{}')::bigint, now(), \
           'CONNECTED', 'Customer wants a test drive', ($3 #>> '{}')::uuid)",
        &[
            json!(sim_call),
            logged["version"].clone(),
            json!(Uuid::new_v4()),
        ],
    )
    .await;
    assert!(finished.is_ok(), "finish SIM call: {finished:?}");
    let read_back = call(&mut tx, result_sql, &[json!(sim_call)])
        .await
        .unwrap_or_else(|e| panic!("SIM result: {e}"));
    assert_eq!(read_back["recording"]["source"], "MANUAL_UPLOAD");
    assert_eq!(read_back["recording"]["object_file_id"], json!(sim_file));
    assert!(
        ["NOT_REQUESTED", "PROCESSING"].contains(&read_back["state"].as_str().unwrap_or_default()),
        "state after upload: {}",
        read_back["state"]
    );
    act_as(&mut tx, "postgres", None).await;
    let recordings: i64 =
        sqlx::query_scalar("select count(*) from public.call_recordings where call_id = $1")
            .bind(sim_call)
            .fetch_one(&mut *tx)
            .await
            .unwrap_or_else(|e| panic!("count recordings: {e}"));
    assert_eq!(recordings, 1);
    as_user(&mut tx, telecaller).await;
    assert!(
        call(
            &mut tx,
            attach,
            &[json!(sim_call), json!(sim_file), json!(Uuid::new_v4())]
        )
        .await
        .is_err_and(|e| e == "PERMISSION_DENIED"),
        "another user cannot attach to this call"
    );

    // --- Customer date alerts: birthday and marked custom dates, once a year ---------
    act_as(&mut tx, "postgres", None).await;
    let (date_org, date_customer): (Uuid, Uuid) = sqlx::query_as(
        "select l.organization_id, l.customer_id from public.leads l \
         join public.customers c on c.id = l.customer_id and c.deleted_at is null \
         where l.assigned_user_id = $1 and l.deleted_at is null \
         order by l.created_at limit 1",
    )
    .bind(consultant.0)
    .fetch_one(&mut *tx)
    .await
    .unwrap_or_else(|e| panic!("no customer lead for the demo consultant: {e}"));
    let date_field = |key: &'static str, label: &'static str, remind: Option<bool>| {
        // remind = None keeps the column default (the birthday trigger turns it on).
        let sql = match remind {
            None => {
                "insert into public.custom_field_definitions \
                     (organization_id, module, field_key, label, field_type) \
                     values ($1, 'CUSTOMERS', $2, $3, 'DATE') \
                     on conflict do nothing"
            }
            Some(true) => {
                "insert into public.custom_field_definitions \
                     (organization_id, module, field_key, label, field_type, annual_reminder) \
                     values ($1, 'CUSTOMERS', $2, $3, 'DATE', true)"
            }
            Some(false) => {
                "insert into public.custom_field_definitions \
                     (organization_id, module, field_key, label, field_type, annual_reminder) \
                     values ($1, 'CUSTOMERS', $2, $3, 'DATE', false)"
            }
        };
        (sql, key, label)
    };
    for (sql, key, label) in [
        date_field("date_of_birth", "Date of birth", None),
        date_field("qa_service_due", "QA service due", Some(true)),
        date_field("qa_no_reminder", "QA no reminder", Some(false)),
    ] {
        sqlx::query(sql)
            .bind(date_org)
            .bind(key)
            .bind(label)
            .execute(&mut *tx)
            .await
            .unwrap_or_else(|e| panic!("date field {key}: {e}"));
        sqlx::query(
            "insert into public.custom_field_values \
             (organization_id, definition_id, resource_type, resource_id, value) \
             select d.organization_id, d.id, 'CUSTOMER', $2, to_jsonb('1990-03-15'::text) \
             from public.custom_field_definitions d \
             where d.organization_id = $1 and d.module = 'CUSTOMERS' and d.field_key = $3 \
             on conflict (definition_id, resource_type, resource_id) \
             do update set value = excluded.value",
        )
        .bind(date_org)
        .bind(date_customer)
        .bind(key)
        .execute(&mut *tx)
        .await
        .unwrap_or_else(|e| panic!("date value {key}: {e}"));
    }
    let birthday_on: bool = sqlx::query_scalar(
        "select annual_reminder from public.custom_field_definitions \
         where organization_id = $1 and module = 'CUSTOMERS' and field_key = 'date_of_birth'",
    )
    .bind(date_org)
    .fetch_one(&mut *tx)
    .await
    .unwrap_or_else(|e| panic!("birthday field: {e}"));
    assert!(birthday_on, "birthday reminders must be on by default");
    // 15 March in India, the day those dates fall on.
    let alert_day = "select public.dispatch_crm_alerts(500, '2027-03-15 06:00+00'::timestamptz)";
    act_as(&mut tx, "service_role", None).await;
    let first = call(&mut tx, alert_day, &[])
        .await
        .unwrap_or_else(|e| panic!("dispatch date alerts: {e}"));
    assert!(number(&first, "customer_dates") >= 2.0, "{first}");
    let again = call(&mut tx, alert_day, &[])
        .await
        .unwrap_or_else(|e| panic!("dispatch date alerts again: {e}"));
    act_as(&mut tx, "postgres", None).await;
    let reminders: Vec<String> = sqlx::query_scalar(
        "select n.title from public.notifications n \
         where n.user_id = $1 and n.event_type = 'CUSTOMER_DATE_REMINDER' \
           and n.resource_id = $2 and n.dedupe_key like '%:2027-03-15' order by n.title",
    )
    .bind(consultant.0)
    .bind(date_customer)
    .fetch_all(&mut *tx)
    .await
    .unwrap_or_else(|e| panic!("date reminders: {e}"));
    assert_eq!(
        reminders,
        vec!["Date of birth reminder", "QA service due reminder"],
        "owner gets the birthday and the marked custom date, not the unmarked one"
    );
    let repeated: i64 = sqlx::query_scalar(
        "select count(*) from public.notifications n \
         where n.event_type = 'CUSTOMER_DATE_REMINDER' and n.resource_id = $1 \
           and n.dedupe_key like '%:2027-03-15' \
         group by n.user_id, n.dedupe_key order by 1 desc limit 1",
    )
    .bind(date_customer)
    .fetch_one(&mut *tx)
    .await
    .unwrap_or_else(|e| panic!("repeat count: {e}"));
    assert_eq!(
        repeated, 1,
        "a second run must not repeat a reminder ({again})"
    );

    // --- Vehicle master edits never change existing quotations or bookings -------------
    act_as(&mut tx, "postgres", None).await;
    let totals = "select coalesce(sum(q.total_amount), 0)::text || '/' || \
                  coalesce((select sum(b.total_value) from public.bookings b \
                  where b.organization_id = $1), 0)::text \
                  from public.quotations q where q.organization_id = $1";
    let before: String = sqlx::query_scalar(totals)
        .bind(org)
        .fetch_one(&mut *tx)
        .await
        .unwrap_or_else(|e| panic!("totals before: {e}"));
    sqlx::query(
        "update public.vehicle_variants set ex_showroom_price = coalesce(ex_showroom_price, 0) + 50000 \
         where organization_id = $1",
    )
    .bind(org)
    .execute(&mut *tx)
    .await
    .unwrap_or_else(|e| panic!("reprice variants: {e}"));
    let after: String = sqlx::query_scalar(totals)
        .bind(org)
        .fetch_one(&mut *tx)
        .await
        .unwrap_or_else(|e| panic!("totals after: {e}"));
    assert_eq!(
        before, after,
        "a vehicle price change altered saved quotations or bookings"
    );

    // --- Edit history: who changed lead and customer details, from what to what ------
    act_as(&mut tx, "postgres", None).await;
    let (edit_lead, edit_customer, lead_at, customer_at, customer_name): (
        Uuid,
        Uuid,
        chrono::DateTime<chrono::Utc>,
        chrono::DateTime<chrono::Utc>,
        String,
    ) = sqlx::query_as(
        "select l.id, c.id, l.updated_at, c.updated_at, c.full_name from public.leads l \
         join public.customers c on c.id = l.customer_id and c.deleted_at is null \
         where l.assigned_user_id = $1 and l.deleted_at is null \
         order by l.created_at limit 1",
    )
    .bind(consultant.0)
    .fetch_one(&mut *tx)
    .await
    .unwrap_or_else(|e| panic!("no customer lead for the demo consultant: {e}"));
    as_user(&mut tx, consultant).await;
    call(
        &mut tx,
        "select to_jsonb(public.update_lead(($1 #>> '{}')::uuid, ($2 #>> '{}')::timestamptz, \
         '{\"interested_model\":\"QA Edit Model\"}'::jsonb, null))",
        &[json!(edit_lead), json!(lead_at)],
    )
    .await
    .unwrap_or_else(|e| panic!("consultant edits the lead: {e}"));
    let lead_history = call(
        &mut tx,
        "select public.get_record_edit_history('LEAD', ($1 #>> '{}')::uuid)",
        &[json!(edit_lead)],
    )
    .await
    .unwrap_or_else(|e| panic!("lead history: {e}"));
    let model_edit = lead_history["items"]
        .as_array()
        .and_then(|items| items.iter().find(|i| i["field_key"] == "interested_model"))
        .unwrap_or_else(|| panic!("model edit missing: {lead_history}"));
    assert_eq!(model_edit["new_value"], "QA Edit Model", "{model_edit}");
    assert_eq!(
        model_edit["changed_by"],
        json!(consultant.0),
        "{model_edit}"
    );
    assert_eq!(
        model_edit["changed_by_name"], "Demo Sales Consultant",
        "{model_edit}"
    );

    let renamed = format!("{customer_name} QA");
    call(
        &mut tx,
        "select public.update_customer_360(($1 #>> '{}')::uuid, ($2 #>> '{}')::timestamptz, \
         jsonb_build_object('full_name', ($3 #>> '{}'), 'vehicles', jsonb_build_array( \
           jsonb_build_object('brand', 'Maruti', 'model', 'Swift', 'registration', 'KA01QA1234'))), \
         gen_random_uuid())",
        &[json!(edit_customer), json!(customer_at), json!(renamed)],
    )
    .await
    .unwrap_or_else(|e| panic!("consultant edits the customer: {e}"));
    let customer_history = call(
        &mut tx,
        "select public.get_record_edit_history('CUSTOMER', ($1 #>> '{}')::uuid)",
        &[json!(edit_customer)],
    )
    .await
    .unwrap_or_else(|e| panic!("customer history: {e}"));
    let items = customer_history["items"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let name_edit = items
        .iter()
        .find(|i| i["field_key"] == "full_name")
        .unwrap_or_else(|| panic!("name edit missing: {customer_history}"));
    assert_eq!(name_edit["old_value"], json!(customer_name), "{name_edit}");
    assert_eq!(name_edit["new_value"], json!(renamed), "{name_edit}");
    assert!(
        items.iter().any(|i| i["change_kind"] == "ADDED"
            && i["source_table"] == "customer_vehicles"
            && i["new_value"]["registration"] == "KA01QA1234"),
        "added vehicle missing: {customer_history}"
    );
    // One save is one entry: every row of it carries the same time.
    assert!(
        items
            .iter()
            .all(|i| i["changed_at"] == name_edit["changed_at"]),
        "{customer_history}"
    );

    // Saving the same values again adds nothing.
    act_as(&mut tx, "postgres", None).await;
    let customer_at_now: chrono::DateTime<chrono::Utc> =
        sqlx::query_scalar("select updated_at from public.customers where id = $1")
            .bind(edit_customer)
            .fetch_one(&mut *tx)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
    as_user(&mut tx, consultant).await;
    call(
        &mut tx,
        "select public.update_customer_360(($1 #>> '{}')::uuid, ($2 #>> '{}')::timestamptz, \
         jsonb_build_object('full_name', ($3 #>> '{}')), gen_random_uuid())",
        &[json!(edit_customer), json!(customer_at_now), json!(renamed)],
    )
    .await
    .unwrap_or_else(|e| panic!("unchanged save: {e}"));
    let unchanged = call(
        &mut tx,
        "select public.get_record_edit_history('CUSTOMER', ($1 #>> '{}')::uuid)",
        &[json!(edit_customer)],
    )
    .await
    .unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(
        unchanged["items"], customer_history["items"],
        "an unchanged save added history"
    );

    // Nobody outside the record's scope reads it, and the table is never read directly.
    let telecaller = user(&mut tx, "telecaller-bdc@demo.go-digital.invalid").await;
    as_user(&mut tx, telecaller).await;
    let denied = call(
        &mut tx,
        "select public.get_record_edit_history('LEAD', ($1 #>> '{}')::uuid)",
        &[json!(edit_lead)],
    )
    .await;
    assert_eq!(denied.err().as_deref(), Some("EDIT_HISTORY_ACCESS_DENIED"));
    let direct = call(
        &mut tx,
        "select to_jsonb(count(*)) from public.record_edit_history",
        &[],
    )
    .await;
    assert!(
        direct.is_err(),
        "record_edit_history must not be readable directly"
    );
    // Background work (no signed-in person) is not an edit.
    act_as(&mut tx, "service_role", None).await;
    sqlx::query("update public.leads set interested_model = 'QA System' where id = $1")
        .bind(edit_lead)
        .execute(&mut *tx)
        .await
        .unwrap_or_else(|e| panic!("{e}"));
    act_as(&mut tx, "postgres", None).await;
    let system_rows: i64 = sqlx::query_scalar(
        "select count(*) from public.record_edit_history \
         where resource_id = $1 and new_value = to_jsonb('QA System'::text)",
    )
    .bind(edit_lead)
    .fetch_one(&mut *tx)
    .await
    .unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(system_rows, 0, "a system update was recorded as an edit");

    // --- WhatsApp delays from stored timestamps (System Health) -----------------------
    act_as(&mut tx, "postgres", None).await;
    let org: Uuid = sqlx::query_scalar("select organization_id from public.profiles where id = $1")
        .bind(consultant.0)
        .fetch_one(&mut *tx)
        .await
        .unwrap_or_else(|e| panic!("{e}"));
    let connection: Uuid = sqlx::query_scalar(
        "select id from public.connected_accounts where organization_id = $1 \
         and provider_key = 'whatsapp_cloud' limit 1",
    )
    .bind(org)
    .fetch_one(&mut *tx)
    .await
    .unwrap_or_else(|e| panic!("demo whatsapp_cloud connection: {e}"));
    // Customer sent 2 s before we received it; saved 40 ms later. A replay a day late is excluded.
    for (event_id, sent_ago, received_ago, saved_after_ms) in [
        ("qa-lat-1", 62_i64, 60_i64, 40_i64),
        ("qa-lat-2", 86_400 + 60, 60, 40),
    ] {
        sqlx::query(
            "insert into public.provider_events (organization_id, connected_account_id, \
               provider_event_id, event_type, status, payload_hash, payload, received_at, processed_at) \
             values ($1, $2, $3, 'WHATSAPP_INBOUND_MESSAGE', 'PROCESSED', encode(sha256($3::bytea), 'hex'), \
               jsonb_build_object('provider_payload', jsonb_build_object('timestamp', \
                 extract(epoch from now() - make_interval(secs => $4))::bigint::text)), \
               now() - make_interval(secs => $5), \
               now() - make_interval(secs => $5) + make_interval(secs => $6::double precision / 1000))",
        )
        .bind(org)
        .bind(connection)
        .bind(event_id)
        .bind(sent_ago as f64)
        .bind(received_ago as f64)
        .bind(saved_after_ms)
        .execute(&mut *tx)
        .await
        .unwrap_or_else(|e| panic!("latency event: {e}"));
    }
    let system_admin = user(&mut tx, "system-administrator@demo.go-digital.invalid").await;
    as_user(&mut tx, system_admin).await;
    let latency = call(&mut tx, "select public.get_whatsapp_latency(1)", &[])
        .await
        .unwrap_or_else(|e| panic!("system admin reads WhatsApp delays: {e}"));
    let provider = &latency["official_inbound_provider"];
    assert!(number(provider, "count") >= 1.0, "{latency}");
    assert!(
        number(provider, "excluded") >= 1.0,
        "the day-late replay was not excluded: {latency}"
    );
    assert!(number(provider, "max_ms") < 3_600_000.0, "{latency}");
    assert!(
        number(&latency["official_inbound_saving"], "count") >= 2.0,
        "{latency}"
    );
    as_user(&mut tx, telecaller).await;
    let denied = call(&mut tx, "select public.get_whatsapp_latency(7)", &[]).await;
    assert_eq!(
        denied.err().as_deref(),
        Some("WHATSAPP_LATENCY_ACCESS_REQUIRED"),
        "a telecaller can read integration health"
    );

    tx.rollback().await.unwrap_or_else(|e| panic!("{e}"));
}
