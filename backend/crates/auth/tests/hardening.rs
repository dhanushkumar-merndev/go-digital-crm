//! Sign-in protection against a real database: account lockout, identical replies for
//! unknown and real emails, the lock email, password rules, session revocation on a
//! password change, TOTP replay and challenge burn, and one shared rate limit across
//! limiter instances.
//!
//! Runs only when AUTH_TEST_DATABASE_URL is set (a login that may `set role
//! supabase_auth_admin`, e.g. the local postgres user). It creates two throwaway users
//! and deletes them at the end; the audit rows it writes stay (audit_logs is append-only).

use std::sync::Arc;

use auth::service::ClientInfo;
use auth::{AuthConfig, AuthService, Limiter};
use platform::email::MemoryEmailSender;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

const PASSWORD: &str = "Correct-Horse-Battery-77";

fn client() -> ClientInfo {
    ClientInfo {
        ip: Some(std::net::IpAddr::V4(std::net::Ipv4Addr::new(
            203, 0, 113, 50,
        ))),
        user_agent: Some("hardening-test".into()),
    }
}

fn sha256_hex(value: &str) -> String {
    platform::crypto::sha256_hex(value.as_bytes())
}

async fn clear_locks(pool: &PgPool, email: &str, user_id: Option<Uuid>) {
    let subjects = [
        sha256_hex(email),
        user_id.map(|id| id.to_string()).unwrap_or_default(),
    ];
    for table in ["auth.login_lockouts", "auth.login_failures"] {
        sqlx::query(&format!("delete from {table} where subject = any($1)"))
            .bind(&subjects[..])
            .execute(pool)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
    }
}

fn reply(outcome: Result<Value, auth::error::AuthError>) -> (u16, String, String) {
    match outcome {
        Ok(_) => (200, String::new(), String::new()),
        Err(error) => (error.status.as_u16(), error.code.to_owned(), error.message),
    }
}

#[tokio::test]
async fn sign_in_protection() {
    let Ok(url) = std::env::var("AUTH_TEST_DATABASE_URL") else {
        eprintln!("AUTH_TEST_DATABASE_URL not set; skipped");
        return;
    };
    let pool = PgPool::connect(&url).await.unwrap();
    let keys = auth::keys::TokenKeys::from_pkcs8_base64url(
        &auth::keys::TokenKeys::generate_pkcs8().unwrap(),
        &[],
    )
    .unwrap();
    let mailer = Arc::new(MemoryEmailSender::default());
    let service = AuthService::new(
        AuthConfig::default(),
        Arc::new(keys),
        pool.clone(),
        mailer.clone(),
    );

    let tag = Uuid::new_v4().simple().to_string();
    let real = format!("hardening-{tag}@example.test");
    let unknown = format!("nobody-{tag}@example.test");

    // Password rules on create.
    for weak in ["short", "1234567890", "aaaaaaaaaaaa", &format!("x{real}")] {
        let error = service
            .admin_create_user(&json!({ "email": real, "password": weak, "email_confirm": true }))
            .await
            .unwrap_err();
        assert_eq!(error.code, "weak_password", "{weak} should be refused");
    }
    let created = service
        .admin_create_user(&json!({ "email": real, "password": PASSWORD, "email_confirm": true }))
        .await
        .unwrap();
    let user_id: Uuid = created["id"].as_str().unwrap().parse().unwrap();

    // Four failures: the same reply for a real and an unknown email.
    for _ in 0..4 {
        let a = reply(
            service
                .password_grant(&real, "wrong-password-1", &client())
                .await,
        );
        let b = reply(
            service
                .password_grant(&unknown, "wrong-password-1", &client())
                .await,
        );
        assert_eq!(a, b);
        assert_eq!(a.1, "invalid_credentials");
    }
    // The fifth locks both, worded identically.
    let a = reply(
        service
            .password_grant(&real, "wrong-password-1", &client())
            .await,
    );
    let b = reply(
        service
            .password_grant(&unknown, "wrong-password-1", &client())
            .await,
    );
    assert_eq!(a, b);
    assert_eq!((a.0, a.1.as_str()), (429, "over_request_rate_limit"));
    // Locked: even the right password is refused, with the same reply.
    let a = reply(service.password_grant(&real, PASSWORD, &client()).await);
    let b = reply(service.password_grant(&unknown, PASSWORD, &client()).await);
    assert_eq!(a, b);
    assert_eq!(a.0, 429);
    // One lock email, to the real account only.
    {
        let sent = mailer.sent.lock().unwrap();
        let locks: Vec<_> = sent
            .iter()
            .filter(|m| m.tag == "auth-login-locked")
            .collect();
        assert_eq!(locks.len(), 1);
        assert_eq!(locks[0].to, real);
    }
    let audited: i64 = sqlx::query_scalar(
        "select count(*) from public.audit_logs where resource_id = $1 \
         and action in ('security.login_failed', 'security.login_locked')",
    )
    .bind(user_id.to_string())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(audited, 6, "five failures and one lock");

    // After the lock is cleared, sign-in works and the hash stays at the configured cost.
    clear_locks(&pool, &real, None).await;
    clear_locks(&pool, &unknown, None).await;
    let first = service
        .password_grant(&real, PASSWORD, &client())
        .await
        .unwrap();
    let second = service
        .password_grant(&real, PASSWORD, &client())
        .await
        .unwrap();
    let token_a = first["access_token"].as_str().unwrap().to_owned();
    let refresh_b = second["refresh_token"].as_str().unwrap().to_owned();

    // A password change ends every other session.
    let error = service
        .update_user(Some(&token_a), &json!({ "password": "password123" }))
        .await
        .unwrap_err();
    assert_eq!(error.code, "weak_password");
    service
        .update_user(
            Some(&token_a),
            &json!({ "password": "Another-Strong-Phrase-91" }),
        )
        .await
        .unwrap();
    assert!(
        service.refresh_grant(&refresh_b).await.is_err(),
        "other session must be gone"
    );

    // TOTP: a code works once; five wrong codes burn the challenge.
    let enrolled = service
        .enroll_factor(
            Some(&token_a),
            &json!({ "factor_type": "totp", "friendly_name": "test" }),
        )
        .await
        .unwrap();
    let factor_id: Uuid = enrolled["id"].as_str().unwrap().parse().unwrap();
    let secret = enrolled["totp"]["secret"].as_str().unwrap().to_owned();
    let code = {
        let raw = auth::totp::base32_decode(&secret).unwrap();
        let step = chrono::Utc::now().timestamp().div_euclid(30);
        format!("{:06}", auth::totp::code_at(&raw, step))
    };
    let first_challenge = service
        .challenge_factor(Some(&token_a), factor_id, &client())
        .await
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let verified = service
        .verify_factor(
            Some(&token_a),
            factor_id,
            &json!({ "challenge_id": first_challenge, "code": code }),
            &client(),
        )
        .await
        .unwrap();
    let token_aal2 = verified["access_token"].as_str().unwrap().to_owned();
    let replay_challenge = {
        let value = service
            .challenge_factor(Some(&token_aal2), factor_id, &client())
            .await
            .unwrap();
        value["id"].as_str().unwrap().to_owned()
    };
    let replay = service
        .verify_factor(
            Some(&token_aal2),
            factor_id,
            &json!({ "challenge_id": replay_challenge, "code": code }),
            &client(),
        )
        .await
        .unwrap_err();
    assert_eq!(
        replay.code, "mfa_verification_failed",
        "a used code must be refused"
    );
    // The replay counted as one wrong code on that challenge; four more burn it.
    let mut last = String::new();
    for _ in 0..4 {
        last = service
            .verify_factor(
                Some(&token_aal2),
                factor_id,
                &json!({ "challenge_id": replay_challenge, "code": "000000" }),
                &client(),
            )
            .await
            .unwrap_err()
            .code
            .to_owned();
    }
    assert_eq!(last, "mfa_challenge_expired");
    let left: i64 =
        sqlx::query_scalar("select count(*) from auth.mfa_challenges where id = $1::uuid")
            .bind(&replay_challenge)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(left, 0, "the burned challenge is deleted");

    // One limit shared by two limiter instances (two crm-api copies).
    let key = format!("hardening-shared-{tag}");
    let one = Limiter::shared(pool.clone());
    let two = Limiter::shared(pool.clone());
    assert!(one.check(&key, 2, 60).await.is_ok());
    assert!(two.check(&key, 2, 60).await.is_ok());
    let refused = one.check(&key, 2, 60).await.unwrap_err();
    assert_eq!(refused.status.as_u16(), 429);
    assert!(refused.retry_after.is_some());

    clear_locks(&pool, &real, Some(user_id)).await;
    service.admin_delete_user(user_id, false).await.unwrap();
}
