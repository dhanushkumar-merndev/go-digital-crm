//! AI call campaigns against a real database, in one transaction that is rolled back:
//! filters, DORMANT suppression, permission, the claim pass (HOT first, calls-at-once cap,
//! retry after a missed call), pause and cancel.
//!
//! Runs only when CAMPAIGN_TEST_DATABASE_URL is set (a login that may switch to the
//! `authenticated` and `service_role` roles, e.g. the local compose database) and the
//! organisation of CAMPAIGN_TEST_ADMIN_EMAIL (default the demo Client Admin) has a valid
//! AI call script, an AI calling connection and HOT, uncontacted leads.

use serde_json::{Value, json};
use sqlx::{Connection, PgConnection};
use uuid::Uuid;

/// Signs `user` in for the rest of the transaction: a fresh MFA-level session, as an
/// admin's real sign-in would carry (privileged roles need both).
async fn session_for(conn: &mut PgConnection, user: Uuid) -> Uuid {
    sqlx::query_scalar(
        "insert into auth.sessions (id, user_id, created_at, updated_at, aal) \
         values (gen_random_uuid(), $1, now(), now(), 'aal2') returning id",
    )
    .bind(user)
    .fetch_one(&mut *conn)
    .await
    .unwrap_or_else(|e| panic!("session: {e}"))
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

/// Calls `public.<function>(<args>)` and returns its JSON, or the error message.
async fn call(conn: &mut PgConnection, sql: &str, binds: &[Value]) -> Result<Value, String> {
    sqlx::query("savepoint call")
        .execute(&mut *conn)
        .await
        .unwrap_or_else(|e| panic!("{e}"));
    let mut query = sqlx::query_scalar::<_, Value>(sql);
    for bind in binds {
        query = query.bind(bind.clone());
    }
    let result = query.fetch_one(&mut *conn).await;
    match result {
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

async fn claim(conn: &mut PgConnection) -> Vec<Value> {
    act_as(conn, "service_role", None).await;
    let claimed = call(
        conn,
        "select public.claim_auto_call_jobs('campaign-test', 5)",
        &[],
    )
    .await
    .unwrap_or_else(|e| panic!("claim: {e}"));
    claimed.as_array().cloned().unwrap_or_default()
}

#[tokio::test]
async fn campaign_lifecycle() {
    let Ok(url) = std::env::var("CAMPAIGN_TEST_DATABASE_URL") else {
        eprintln!("CAMPAIGN_TEST_DATABASE_URL not set; skipped");
        return;
    };
    let email = std::env::var("CAMPAIGN_TEST_ADMIN_EMAIL")
        .unwrap_or_else(|_| "client-admin@demo.go-digital.invalid".to_owned());
    let mut conn = PgConnection::connect(&url)
        .await
        .unwrap_or_else(|e| panic!("connect: {e}"));
    let mut tx = conn.begin().await.unwrap_or_else(|e| panic!("{e}"));
    let conn: &mut PgConnection = &mut tx;

    let admin: Option<(Uuid, Uuid)> = sqlx::query_as(
        "select p.id, p.organization_id from public.profiles p \
         join public.auto_call_settings s on s.organization_id = p.organization_id \
         where p.email = $1 and app_private.auto_ai_script_error(s.ai_script) is null",
    )
    .bind(&email)
    .fetch_optional(&mut *conn)
    .await
    .unwrap_or_else(|e| panic!("{e}"));
    let Some((admin, org)) = admin else {
        eprintln!("{email} has no organisation with a valid AI call script; skipped");
        return;
    };
    sqlx::query(
        "update public.auto_call_settings set enabled = true, \
           calling_window_start = '00:00', calling_window_end = '23:59', ai_credit_cost = 0 \
         where organization_id = $1",
    )
    .bind(org)
    .execute(&mut *conn)
    .await
    .unwrap_or_else(|e| panic!("{e}"));
    // The AI window is 9 AM to 9 PM India time; the test must not depend on the clock.
    let ist_hour: f64 =
        sqlx::query_scalar("select extract(hour from timezone('Asia/Kolkata', now()))::float8")
            .fetch_one(&mut *conn)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
    let in_ai_window = (9.0..21.0).contains(&ist_hour);
    let admin_session = session_for(conn, admin).await;
    let admin = (admin, admin_session);

    // Filters: shape checked, DORMANT refused, telecallers and other roles denied.
    act_as(conn, "authenticated", Some(admin)).await;
    let preview = call(
        conn,
        "select public.preview_auto_call_campaign($1)",
        &[json!({ "temperatures": ["HOT"], "uncontacted_only": true })],
    )
    .await
    .unwrap_or_else(|e| panic!("preview: {e}"));
    let matching = preview["matching"].as_i64().unwrap_or(0);
    if matching == 0 {
        eprintln!("no HOT uncontacted leads to call; skipped");
        return;
    }
    assert_eq!(preview["hot"].as_i64(), Some(matching), "{preview}");
    for bad in [
        json!({ "temperatures": ["DORMANT"] }),
        json!({ "bogus": true }),
        json!({ "created_from": "2026-12-01", "created_to": "2026-11-01" }),
        json!({ "branch_ids": ["not-a-uuid"] }),
    ] {
        let error = call(
            conn,
            "select public.preview_auto_call_campaign($1)",
            std::slice::from_ref(&bad),
        )
        .await
        .expect_err(&format!("{bad} should be refused"));
        assert_eq!(error, "AUTO_CALL_CAMPAIGN_FILTER_INVALID", "{bad}");
    }
    sqlx::query("reset role")
        .execute(&mut *conn)
        .await
        .unwrap_or_else(|e| panic!("{e}"));
    let outsider: Option<Uuid> = sqlx::query_scalar(
        "select p.id from public.profiles p \
         join public.user_role_assignments a on a.user_id = p.id \
         join public.roles r on r.id = a.role_id \
         where p.organization_id = $1 and p.active and r.role_key = 'telecaller_bdc' limit 1",
    )
    .bind(org)
    .fetch_optional(&mut *conn)
    .await
    .unwrap_or_else(|e| panic!("{e}"));
    if let Some(outsider) = outsider {
        sqlx::query("reset role")
            .execute(&mut *conn)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        let outsider = (outsider, session_for(conn, outsider).await);
        act_as(conn, "authenticated", Some(outsider)).await;
        let error = call(
            conn,
            "select public.preview_auto_call_campaign('{}'::jsonb)",
            &[],
        )
        .await
        .expect_err("a non-admin must not preview");
        assert_eq!(error, "AUTO_CALL_MANAGE_PERMISSION_REQUIRED");
        act_as(conn, "authenticated", Some(admin)).await;
    }

    // Start: every matching lead enrolled once; a second campaign finds them taken.
    let started = call(
        conn,
        "select public.start_auto_call_campaign('Test campaign', $1, 2, 2)",
        &[json!({ "temperatures": ["HOT"], "uncontacted_only": true })],
    )
    .await
    .unwrap_or_else(|e| panic!("start: {e}"));
    let campaign: Uuid =
        serde_json::from_value(started["id"].clone()).unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(started["total_leads"].as_i64(), Some(matching.min(5000)));
    let again = call(
        conn,
        "select public.start_auto_call_campaign('Again', $1, 2, 2)",
        &[json!({ "temperatures": ["HOT"], "uncontacted_only": true })],
    )
    .await
    .expect_err("leads already waiting are not enrolled twice");
    assert_eq!(again, "AUTO_CALL_CAMPAIGN_EMPTY");
    sqlx::query("reset role")
        .execute(&mut *conn)
        .await
        .unwrap_or_else(|e| panic!("{e}"));
    let dormant: i64 = sqlx::query_scalar(
        "select count(*) from public.auto_call_campaign_leads c join public.leads l \
           on l.id = c.lead_id where c.campaign_id = $1 and l.temperature = 'DORMANT'",
    )
    .bind(campaign)
    .fetch_one(&mut *conn)
    .await
    .unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(dormant, 0, "DORMANT leads are never enrolled");

    if !in_ai_window {
        eprintln!("outside 9 AM-9 PM India time: claim checks skipped");
        return;
    }

    // Claim: at most 2 at once, the campaign's script, and HOT leads.
    let first = claim(conn).await;
    let ours: Vec<&Value> = first
        .iter()
        .filter(|job| job["campaign_id"] == json!(campaign))
        .collect();
    assert_eq!(ours.len(), 2.min(matching as usize), "calls-at-once cap");
    assert!(ours.iter().all(|job| job["mode"] == "AI_AGENT"));
    assert!(
        claim(conn)
            .await
            .iter()
            .all(|job| job["campaign_id"] != json!(campaign)),
        "no more calls while two are on"
    );

    // Calls end: one answered, one missed. The missed lead waits for a retry.
    sqlx::query("reset role")
        .execute(&mut *conn)
        .await
        .unwrap_or_else(|e| panic!("{e}"));
    sqlx::query(
        "with j as (select id, row_number() over (order by id) n from public.auto_call_jobs \
           where campaign_id = $1) \
         update public.auto_call_jobs job set lease_token = null, finished_at = now(), \
           status = case j.n when 1 then 'COMPLETED' else 'NO_ANSWER' end \
         from j where j.id = job.id",
    )
    .bind(campaign)
    .execute(&mut *conn)
    .await
    .unwrap_or_else(|e| panic!("{e}"));
    claim(conn).await;
    sqlx::query("reset role")
        .execute(&mut *conn)
        .await
        .unwrap_or_else(|e| panic!("{e}"));
    let states: Vec<(String, Option<String>, bool)> = sqlx::query_as(
        "select status, outcome, coalesce(next_attempt_at > now(), false) \
         from public.auto_call_campaign_leads where campaign_id = $1 and attempts > 0 \
           and outcome is not null order by outcome",
    )
    .bind(campaign)
    .fetch_all(&mut *conn)
    .await
    .unwrap_or_else(|e| panic!("{e}"));
    assert!(
        states.contains(&("DONE".into(), Some("COMPLETED".into()), false)),
        "{states:?}"
    );
    if matching > 1 {
        assert!(
            states.contains(&("QUEUED".into(), Some("NO_ANSWER".into()), true)),
            "{states:?}"
        );
    }

    // Pause stops new calls; cancel skips the rest.
    act_as(conn, "authenticated", Some(admin)).await;
    let paused = call(
        conn,
        "select public.set_auto_call_campaign_status(($1 #>> '{}')::uuid, 'PAUSE')",
        &[json!(campaign)],
    )
    .await
    .unwrap_or_else(|e| panic!("pause: {e}"));
    assert_eq!(paused["status"], "PAUSED");
    sqlx::query("reset role")
        .execute(&mut *conn)
        .await
        .unwrap_or_else(|e| panic!("{e}"));
    let before: i64 =
        sqlx::query_scalar("select count(*) from public.auto_call_jobs where campaign_id = $1")
            .bind(campaign)
            .fetch_one(&mut *conn)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
    claim(conn).await;
    sqlx::query("reset role")
        .execute(&mut *conn)
        .await
        .unwrap_or_else(|e| panic!("{e}"));
    let after: i64 =
        sqlx::query_scalar("select count(*) from public.auto_call_jobs where campaign_id = $1")
            .bind(campaign)
            .fetch_one(&mut *conn)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(before, after, "a paused campaign places no call");
    act_as(conn, "authenticated", Some(admin)).await;
    call(
        conn,
        "select public.set_auto_call_campaign_status(($1 #>> '{}')::uuid, 'CANCEL')",
        &[json!(campaign)],
    )
    .await
    .unwrap_or_else(|e| panic!("cancel: {e}"));
    sqlx::query("reset role")
        .execute(&mut *conn)
        .await
        .unwrap_or_else(|e| panic!("{e}"));
    let queued: i64 = sqlx::query_scalar(
        "select count(*) from public.auto_call_campaign_leads \
         where campaign_id = $1 and status = 'QUEUED'",
    )
    .bind(campaign)
    .fetch_one(&mut *conn)
    .await
    .unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(queued, 0, "cancel skips every lead not called yet");
    let resumed = call(
        conn,
        "select public.set_auto_call_campaign_status(($1 #>> '{}')::uuid, 'RESUME')",
        &[json!(campaign)],
    )
    .await
    .expect_err("a cancelled campaign cannot be resumed");
    assert_eq!(resumed, "AUTO_CALL_CAMPAIGN_STATUS_CONFLICT");
}
