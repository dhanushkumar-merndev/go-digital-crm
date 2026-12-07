//! The auth service: the GoTrue behaviour the CRM uses, on the same `auth` tables.
//!
//! Sessions matter beyond login: `app_private.current_session_expires_at` reads
//! `auth.sessions` by the token's `session_id`, and every RLS check goes through it. So a
//! signed token alone is never enough; the session row must exist, as with GoTrue.

use std::net::IpAddr;
use std::sync::Arc;

use axum::http::StatusCode;
use chrono::{DateTime, Duration, Utc};
use platform::crypto::{random_base64url, sha256_base64url, sha256_hex};
use platform::email::{EmailSender, OutgoingEmail};
use serde_json::{Value, json};
use sqlx::{PgPool, Postgres, Transaction};
use uuid::Uuid;

use crate::error::{AuthError, AuthResult};
use crate::keys::{TokenError, TokenKeys};
use crate::mail;
use crate::model::{
    FACTOR_COLUMNS, FactorRow, IdentityRow, USER_COLUMNS, UserRow, access_claims, factor_json,
    user_json,
};
use crate::totp;

const INSTANCE_ID: &str = "00000000-0000-0000-0000-000000000000";
/// Runs bcrypt when the email is unknown, so response time does not reveal accounts.
const DUMMY_HASH: &str = "$2a$12$6W1CVIiyPOzYjBl/qXpqyeBqqHr8YLsWGLAmwTnqZyGTKq6yz3jOe";
/// Failed sign-ins per account inside `FAILURE_WINDOW_SECONDS` before it locks.
const MAX_PASSWORD_FAILURES: i32 = 5;
const FAILURE_WINDOW_SECONDS: i32 = 900;
/// Wrong MFA codes: per challenge before it is discarded, and per user per hour before MFA
/// locks for 30 minutes.
const MAX_CHALLENGE_FAILURES: i32 = 5;
const MAX_MFA_FAILURES: i32 = 10;
const MFA_WINDOW_SECONDS: i32 = 3600;

#[derive(Debug, Clone)]
pub struct AuthConfig {
    /// `iss` claim and the base of email links, e.g. `https://crm.example/auth/v1`.
    pub public_url: String,
    pub site_url: String,
    /// Allowed redirect targets: exact URLs, or prefixes ending in `*`.
    pub redirect_allow_list: Vec<String>,
    pub access_token_ttl: i64,
    pub refresh_reuse_seconds: i64,
    pub otp_ttl: i64,
    pub invite_ttl: i64,
    pub totp_issuer: String,
    pub bcrypt_cost: u32,
}

impl Default for AuthConfig {
    fn default() -> Self {
        Self {
            public_url: "http://127.0.0.1:56080/auth/v1".into(),
            site_url: "http://127.0.0.1:3000".into(),
            redirect_allow_list: Vec::new(),
            access_token_ttl: 3600,
            refresh_reuse_seconds: 10,
            otp_ttl: 3600,
            invite_ttl: 86_400,
            totp_issuer: "Go Digital CRM".into(),
            bcrypt_cost: 12,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct ClientInfo {
    pub ip: Option<IpAddr>,
    pub user_agent: Option<String>,
}

/// A verified caller of the user endpoints.
#[derive(Debug, Clone)]
pub struct Caller {
    pub claims: Value,
    pub user_id: Uuid,
    pub session_id: Uuid,
}

/// An invite whose user and one-time token exist but whose email has not been sent yet.
#[derive(Debug, Clone)]
pub struct PreparedInvite {
    /// The user as the admin API returns it.
    pub user: Value,
    pub user_id: Uuid,
    pub email: String,
    pub link: String,
    /// True when this call inserted the user; false when it refreshed an unconfirmed one.
    pub created: bool,
}

pub struct AuthService {
    pub cfg: AuthConfig,
    pub keys: Arc<TokenKeys>,
    pool: PgPool,
    mailer: Arc<dyn EmailSender>,
}

/// Which link a one-time token belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkKind {
    Invite,
    Recovery,
    MagicLink,
}

impl LinkKind {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "invite" | "signup" => Some(Self::Invite),
            "recovery" => Some(Self::Recovery),
            "magiclink" | "email" => Some(Self::MagicLink),
            _ => None,
        }
    }

    fn token_type(self) -> &'static str {
        match self {
            Self::Invite => "confirmation_token",
            Self::Recovery | Self::MagicLink => "recovery_token",
        }
    }

    fn amr_method(self) -> &'static str {
        match self {
            Self::Invite => "invite",
            Self::Recovery => "recovery",
            Self::MagicLink => "magiclink",
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Invite => "invite",
            Self::Recovery => "recovery",
            Self::MagicLink => "magiclink",
        }
    }
}

const MIN_PASSWORD_LENGTH: usize = 10;
const MAX_PASSWORD_BYTES: usize = 72;

/// Passwords seen in breaches, 10 characters or longer (shorter ones fail the length
/// rule anyway), lower-cased. From SecLists' NCSC top 100,000.
fn common_passwords() -> &'static std::collections::HashSet<&'static str> {
    static SET: std::sync::OnceLock<std::collections::HashSet<&'static str>> =
        std::sync::OnceLock::new();
    SET.get_or_init(|| {
        include_str!("../data/common-passwords.txt")
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .collect()
    })
}

fn weak_password(message: &str) -> AuthError {
    AuthError::new(
        StatusCode::UNPROCESSABLE_ENTITY,
        "weak_password",
        message.to_owned(),
    )
}

fn check_password(password: &str, email: &str) -> AuthResult<()> {
    if password.chars().count() < MIN_PASSWORD_LENGTH {
        return Err(weak_password("Password should be at least 10 characters."));
    }
    // bcrypt reads only the first 72 bytes; a longer password would silently be cut.
    if password.len() > MAX_PASSWORD_BYTES {
        return Err(weak_password("Password should be at most 72 bytes."));
    }
    let lowered = password.to_lowercase();
    let distinct: std::collections::HashSet<char> = lowered.chars().collect();
    if distinct.len() < 4 || common_passwords().contains(lowered.as_str()) {
        return Err(weak_password(
            "This password is too common. Choose a longer or less predictable one.",
        ));
    }
    let email = email.trim().to_lowercase();
    let local_part = email.split('@').next().unwrap_or("");
    if !email.is_empty()
        && (lowered.contains(&email) || (local_part.len() >= 4 && lowered.contains(local_part)))
    {
        return Err(weak_password(
            "Password should not contain your email address.",
        ));
    }
    Ok(())
}

/// The cost in a `$2a$12$...` hash.
fn bcrypt_cost(hash: &str) -> Option<u32> {
    hash.split('$').nth(2)?.parse().ok()
}

fn now_unix() -> i64 {
    Utc::now().timestamp()
}

fn normalize_email(email: &str) -> String {
    email.trim().to_lowercase()
}

fn valid_email(email: &str) -> bool {
    let Some((local, domain)) = email.split_once('@') else {
        return false;
    };
    !local.is_empty() && domain.contains('.') && !domain.starts_with('.') && email.len() <= 255
}

fn hash_link_token(raw: &str) -> String {
    sha256_hex(raw.as_bytes())
}

impl AuthService {
    pub fn new(
        cfg: AuthConfig,
        keys: Arc<TokenKeys>,
        pool: PgPool,
        mailer: Arc<dyn EmailSender>,
    ) -> Self {
        Self {
            cfg,
            keys,
            pool,
            mailer,
        }
    }

    async fn tx(&self) -> AuthResult<Transaction<'static, Postgres>> {
        let mut tx = db::begin_detached(&self.pool).await?;
        sqlx::query("set local role supabase_auth_admin")
            .execute(&mut *tx)
            .await?;
        Ok(tx)
    }

    // ---------------------------------------------------------------- tokens

    /// Verifies an access token's signature and expiry (no database read).
    pub fn verify_token(&self, token: &str) -> AuthResult<Value> {
        self.keys
            .verify(token, now_unix())
            .map_err(|error| match error {
                TokenError::Expired => AuthError::new(
                    StatusCode::FORBIDDEN,
                    "bad_jwt",
                    "invalid JWT: token is expired",
                ),
                _ => AuthError::bad_jwt(),
            })
    }

    /// Verifies the token and that its session still exists.
    pub async fn caller(&self, token: Option<&str>) -> AuthResult<Caller> {
        let token = token.ok_or_else(AuthError::no_authorization)?;
        let claims = self.verify_token(token)?;
        if claims.get("role").and_then(Value::as_str) != Some("authenticated") {
            return Err(AuthError::bad_jwt());
        }
        let user_id = claim_uuid(&claims, "sub").ok_or_else(AuthError::bad_jwt)?;
        let session_id =
            claim_uuid(&claims, "session_id").ok_or_else(AuthError::session_not_found)?;
        let mut tx = self.tx().await?;
        let exists: Option<(Uuid,)> =
            sqlx::query_as("select id from auth.sessions where id = $1 and user_id = $2")
                .bind(session_id)
                .bind(user_id)
                .fetch_optional(&mut *tx)
                .await?;
        tx.commit().await?;
        if exists.is_none() {
            return Err(AuthError::session_not_found());
        }
        Ok(Caller {
            claims,
            user_id,
            session_id,
        })
    }

    pub fn require_service_role(&self, token: Option<&str>) -> AuthResult<()> {
        let token = token.ok_or_else(AuthError::no_authorization)?;
        let claims = self.verify_token(token)?;
        if claims.get("role").and_then(Value::as_str) == Some("service_role") {
            Ok(())
        } else {
            Err(AuthError::not_admin())
        }
    }

    /// Long-lived project keys (`anon`, `service_role`), the Supabase "API keys".
    pub fn issue_project_key(&self, role: &str, years: i64) -> AuthResult<String> {
        let now = now_unix();
        self.keys
            .sign(&json!({"iss": "gdm-crm", "role": role, "iat": now, "exp": now + years * 365 * 86_400}))
            .map_err(AuthError::internal)
    }

    // ----------------------------------------------------------- user loading

    async fn user_by_email(
        tx: &mut Transaction<'_, Postgres>,
        email: &str,
    ) -> AuthResult<Option<UserRow>> {
        let sql = format!(
            "select {USER_COLUMNS} from auth.users \
             where lower(email) = $1 and is_sso_user = false and deleted_at is null limit 1"
        );
        Ok(sqlx::query_as(&sql)
            .bind(email)
            .fetch_optional(&mut **tx)
            .await?)
    }

    async fn user_by_id(
        tx: &mut Transaction<'_, Postgres>,
        id: Uuid,
    ) -> AuthResult<Option<UserRow>> {
        let sql = format!("select {USER_COLUMNS} from auth.users where id = $1");
        Ok(sqlx::query_as(&sql)
            .bind(id)
            .fetch_optional(&mut **tx)
            .await?)
    }

    async fn factors(
        tx: &mut Transaction<'_, Postgres>,
        user_id: Uuid,
    ) -> AuthResult<Vec<FactorRow>> {
        let sql = format!(
            "select {FACTOR_COLUMNS} from auth.mfa_factors where user_id = $1 order by created_at"
        );
        Ok(sqlx::query_as(&sql)
            .bind(user_id)
            .fetch_all(&mut **tx)
            .await?)
    }

    async fn user_value(tx: &mut Transaction<'_, Postgres>, user: &UserRow) -> AuthResult<Value> {
        let identities: Vec<IdentityRow> = sqlx::query_as(
            "select id, provider_id, user_id, identity_data, provider, last_sign_in_at, \
                    created_at, updated_at, email \
             from auth.identities where user_id = $1 order by created_at",
        )
        .bind(user.id)
        .fetch_all(&mut **tx)
        .await?;
        let factors = Self::factors(tx, user.id).await?;
        Ok(user_json(user, &identities, &factors))
    }

    // ---------------------------------------------------------------- sessions

    async fn create_session(
        tx: &mut Transaction<'_, Postgres>,
        user_id: Uuid,
        method: &str,
        client: &ClientInfo,
    ) -> AuthResult<Uuid> {
        let session_id = Uuid::new_v4();
        sqlx::query(
            "insert into auth.sessions (id, user_id, created_at, updated_at, aal, user_agent, ip) \
             values ($1, $2, now(), now(), 'aal1', $3, $4::inet)",
        )
        .bind(session_id)
        .bind(user_id)
        .bind(
            client
                .user_agent
                .as_deref()
                .map(|agent| agent.chars().take(512).collect::<String>()),
        )
        .bind(client.ip.map(|ip| ip.to_string()))
        .execute(&mut **tx)
        .await?;
        Self::record_amr(tx, session_id, method).await?;
        sqlx::query(
            "update auth.users set last_sign_in_at = now(), updated_at = now() where id = $1",
        )
        .bind(user_id)
        .execute(&mut **tx)
        .await?;
        sqlx::query(
            "update auth.identities set last_sign_in_at = now() where user_id = $1 and provider = 'email'",
        )
        .bind(user_id)
        .execute(&mut **tx)
        .await?;
        Ok(session_id)
    }

    async fn record_amr(
        tx: &mut Transaction<'_, Postgres>,
        session_id: Uuid,
        method: &str,
    ) -> AuthResult<()> {
        sqlx::query(
            "insert into auth.mfa_amr_claims (id, session_id, created_at, updated_at, authentication_method) \
             values (gen_random_uuid(), $1, now(), now(), $2) \
             on conflict (session_id, authentication_method) do update set updated_at = now()",
        )
        .bind(session_id)
        .bind(method)
        .execute(&mut **tx)
        .await?;
        Ok(())
    }

    async fn new_refresh_token(
        tx: &mut Transaction<'_, Postgres>,
        user_id: Uuid,
        session_id: Uuid,
        parent: Option<&str>,
    ) -> AuthResult<String> {
        let token = random_base64url(24);
        sqlx::query(
            "insert into auth.refresh_tokens (instance_id, token, user_id, revoked, created_at, updated_at, parent, session_id) \
             values ($1::uuid, $2, $3, false, now(), now(), $4, $5)",
        )
        .bind(INSTANCE_ID)
        .bind(&token)
        .bind(user_id.to_string())
        .bind(parent)
        .bind(session_id)
        .execute(&mut **tx)
        .await?;
        Ok(token)
    }

    /// Signs an access token for the session and returns GoTrue's session object.
    async fn session_response(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        user: &UserRow,
        session_id: Uuid,
        refresh_token: String,
    ) -> AuthResult<Value> {
        let (aal,): (String,) =
            sqlx::query_as("select coalesce(aal::text, 'aal1') from auth.sessions where id = $1")
                .bind(session_id)
                .fetch_one(&mut **tx)
                .await?;
        let amr_rows: Vec<(String, DateTime<Utc>)> = sqlx::query_as(
            "select authentication_method, updated_at from auth.mfa_amr_claims \
             where session_id = $1 order by updated_at desc",
        )
        .bind(session_id)
        .fetch_all(&mut **tx)
        .await?;
        let amr: Vec<Value> = amr_rows
            .iter()
            .map(|(method, at)| json!({"method": method, "timestamp": at.timestamp()}))
            .collect();
        let issued_at = now_unix();
        let expires_at = issued_at + self.cfg.access_token_ttl;
        let claims = access_claims(
            &self.cfg.public_url,
            user,
            session_id,
            &aal,
            Value::Array(amr),
            issued_at,
            expires_at,
        );
        let access_token = self.keys.sign(&claims).map_err(AuthError::internal)?;
        let fresh_user = Self::user_by_id(tx, user.id)
            .await?
            .ok_or_else(AuthError::user_not_found)?;
        Ok(json!({
            "access_token": access_token,
            "token_type": "bearer",
            "expires_in": self.cfg.access_token_ttl,
            "expires_at": expires_at,
            "refresh_token": refresh_token,
            "user": Self::user_value(tx, &fresh_user).await?,
        }))
    }

    async fn sign_in(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        user: &UserRow,
        method: &str,
        client: &ClientInfo,
    ) -> AuthResult<Value> {
        let session_id = Self::create_session(tx, user.id, method, client).await?;
        let refresh = Self::new_refresh_token(tx, user.id, session_id, None).await?;
        self.session_response(tx, user, session_id, refresh).await
    }

    // ------------------------------------------------------------------ grants

    pub async fn password_grant(
        &self,
        email: &str,
        password: &str,
        client: &ClientInfo,
    ) -> AuthResult<Value> {
        let email = normalize_email(email);
        if email.is_empty() || password.is_empty() {
            return Err(AuthError::invalid_credentials());
        }
        // Counted by the email as typed, so an unknown email locks exactly like a real one.
        let subject = sha256_hex(email.as_bytes());
        let mut tx = self.tx().await?;
        let locked: i32 = sqlx::query_scalar("select auth.login_lock_seconds($1, 'password')")
            .bind(&subject)
            .fetch_one(&mut *tx)
            .await?;
        if locked > 0 {
            tx.commit().await?;
            return Err(AuthError::locked(u64::try_from(locked).unwrap_or(60)));
        }
        let user = Self::user_by_email(&mut tx, &email).await?;
        let hash = user
            .as_ref()
            .and_then(|user| user.encrypted_password.clone())
            .filter(|hash| !hash.is_empty())
            .unwrap_or_else(|| DUMMY_HASH.to_owned());
        let stored_hash = hash.clone();
        let candidate = password.to_owned();
        let matches =
            tokio::task::spawn_blocking(move || bcrypt::verify(candidate, &hash).unwrap_or(false))
                .await
                .map_err(AuthError::internal)?;
        if !matches {
            let ip = client.ip.map(|ip| ip.to_string());
            let (lock_seconds, newly_locked): (i32, bool) = sqlx::query_as(
                "select lock_seconds, newly_locked \
                 from auth.record_login_failure($1, 'password', $2::inet, $3, $4)",
            )
            .bind(&subject)
            .bind(ip.as_deref())
            .bind(MAX_PASSWORD_FAILURES)
            .bind(FAILURE_WINDOW_SECONDS)
            .fetch_one(&mut *tx)
            .await?;
            if let Some(user) = &user {
                Self::audit_security(
                    &mut tx,
                    user.id,
                    "security.login_failed",
                    ip.as_deref(),
                    json!({}),
                )
                .await?;
                if newly_locked {
                    Self::audit_security(
                        &mut tx,
                        user.id,
                        "security.login_locked",
                        ip.as_deref(),
                        json!({ "lock_seconds": lock_seconds }),
                    )
                    .await?;
                }
            }
            tx.commit().await?;
            if newly_locked {
                if user.is_some() {
                    let reset = format!(
                        "{}/forgot-password",
                        self.cfg.site_url.trim_end_matches('/')
                    );
                    self.send(mail::login_locked(&email, lock_seconds, &reset))
                        .await;
                }
                return Err(AuthError::locked(u64::try_from(lock_seconds).unwrap_or(60)));
            }
            return Err(AuthError::invalid_credentials());
        }
        let Some(user) = user else {
            return Err(AuthError::invalid_credentials());
        };
        if user.is_banned(Utc::now()) {
            return Err(AuthError::new(
                StatusCode::BAD_REQUEST,
                "user_banned",
                "User is banned",
            ));
        }
        if user.email_confirmed_at.is_none() {
            return Err(AuthError::new(
                StatusCode::BAD_REQUEST,
                "email_not_confirmed",
                "Email not confirmed",
            ));
        }
        sqlx::query("select auth.clear_login_failures($1, 'password')")
            .bind(&subject)
            .execute(&mut *tx)
            .await?;
        // Hashes from before the cost was raised are upgraded the first time they are used.
        if bcrypt_cost(&stored_hash).is_some_and(|cost| cost < self.cfg.bcrypt_cost) {
            let candidate = password.to_owned();
            let cost = self.cfg.bcrypt_cost;
            if let Ok(Ok(upgraded)) =
                tokio::task::spawn_blocking(move || bcrypt::hash(candidate, cost)).await
            {
                sqlx::query("update auth.users set encrypted_password = $2 where id = $1")
                    .bind(user.id)
                    .bind(upgraded)
                    .execute(&mut *tx)
                    .await?;
            }
        }
        let response = self.sign_in(&mut tx, &user, "password", client).await?;
        tx.commit().await?;
        Ok(response)
    }

    async fn audit_security(
        tx: &mut Transaction<'_, Postgres>,
        user_id: Uuid,
        action: &str,
        ip: Option<&str>,
        metadata: Value,
    ) -> AuthResult<()> {
        sqlx::query("select auth.audit_login_event($1, $2, $3, $4)")
            .bind(user_id)
            .bind(action)
            .bind(ip)
            .bind(metadata)
            .execute(&mut **tx)
            .await?;
        Ok(())
    }

    pub async fn refresh_grant(&self, refresh_token: &str) -> AuthResult<Value> {
        let not_found = || {
            AuthError::new(
                StatusCode::BAD_REQUEST,
                "refresh_token_not_found",
                "Invalid Refresh Token: Refresh Token Not Found",
            )
        };
        if refresh_token.trim().is_empty() {
            return Err(not_found());
        }
        let mut tx = self.tx().await?;
        let row: Option<(
            i64,
            Option<String>,
            bool,
            Option<Uuid>,
            Option<DateTime<Utc>>,
        )> = sqlx::query_as(
            "select id, user_id, coalesce(revoked, false), session_id, updated_at \
             from auth.refresh_tokens where token = $1 for update",
        )
        .bind(refresh_token)
        .fetch_optional(&mut *tx)
        .await?;
        let Some((token_id, user_id, revoked, Some(session_id), updated_at)) = row else {
            return Err(not_found());
        };
        let user_id = user_id
            .and_then(|id| Uuid::parse_str(&id).ok())
            .ok_or_else(not_found)?;
        let session: Option<(Uuid,)> =
            sqlx::query_as("select id from auth.sessions where id = $1 for update")
                .bind(session_id)
                .fetch_optional(&mut *tx)
                .await?;
        if session.is_none() {
            return Err(not_found());
        }
        let user = Self::user_by_id(&mut tx, user_id)
            .await?
            .ok_or_else(not_found)?;
        if user.deleted_at.is_some() || user.is_banned(Utc::now()) {
            return Err(not_found());
        }

        let next_token = if revoked {
            // Two tabs refreshing at once: within the reuse window, hand back the child
            // that the first refresh created instead of treating it as theft.
            let child: Option<(String,)> = sqlx::query_as(
                "select token from auth.refresh_tokens \
                 where parent = $1 and session_id = $2 and coalesce(revoked, false) = false \
                 order by id desc limit 1",
            )
            .bind(refresh_token)
            .bind(session_id)
            .fetch_optional(&mut *tx)
            .await?;
            let within_window = updated_at.is_some_and(|at| {
                Utc::now() - at <= Duration::seconds(self.cfg.refresh_reuse_seconds)
            });
            match (child, within_window) {
                (Some((token,)), true) => token,
                _ => {
                    // Reuse outside the window: revoke the whole session.
                    sqlx::query("delete from auth.sessions where id = $1")
                        .bind(session_id)
                        .execute(&mut *tx)
                        .await?;
                    tx.commit().await?;
                    return Err(AuthError::new(
                        StatusCode::BAD_REQUEST,
                        "refresh_token_already_used",
                        "Invalid Refresh Token: Already Used",
                    ));
                }
            }
        } else {
            sqlx::query(
                "update auth.refresh_tokens set revoked = true, updated_at = now() where id = $1",
            )
            .bind(token_id)
            .execute(&mut *tx)
            .await?;
            Self::new_refresh_token(&mut tx, user_id, session_id, Some(refresh_token)).await?
        };
        sqlx::query(
            "update auth.sessions set refreshed_at = now(), updated_at = now() where id = $1",
        )
        .bind(session_id)
        .execute(&mut *tx)
        .await?;
        let response = self
            .session_response(&mut tx, &user, session_id, next_token)
            .await?;
        tx.commit().await?;
        Ok(response)
    }

    pub async fn pkce_grant(
        &self,
        auth_code: &str,
        verifier: &str,
        client: &ClientInfo,
    ) -> AuthResult<Value> {
        let invalid = || {
            AuthError::new(
                StatusCode::NOT_FOUND,
                "flow_state_not_found",
                "invalid flow state, no valid flow state found",
            )
        };
        let mut tx = self.tx().await?;
        let row: Option<(Uuid, Option<Uuid>, Option<String>, Option<String>, String, Option<DateTime<Utc>>)> =
            sqlx::query_as(
                "select id, user_id, code_challenge, code_challenge_method::text, authentication_method, auth_code_issued_at \
                 from auth.flow_state where auth_code = $1 for update",
            )
            .bind(auth_code)
            .fetch_optional(&mut *tx)
            .await?;
        let Some((flow_id, Some(user_id), Some(challenge), method, auth_method, Some(issued_at))) =
            row
        else {
            return Err(invalid());
        };
        sqlx::query("delete from auth.flow_state where id = $1")
            .bind(flow_id)
            .execute(&mut *tx)
            .await?;
        if Utc::now() - issued_at > Duration::minutes(5) {
            tx.commit().await?;
            return Err(AuthError::new(
                StatusCode::FORBIDDEN,
                "flow_state_expired",
                "flow state has expired",
            ));
        }
        let expected = match method.as_deref() {
            Some("plain") => verifier.to_owned(),
            _ => sha256_base64url(verifier),
        };
        if !platform::crypto::constant_time_eq(expected.as_bytes(), challenge.as_bytes()) {
            tx.commit().await?;
            return Err(AuthError::new(
                StatusCode::FORBIDDEN,
                "bad_code_verifier",
                "code challenge does not match previously saved code verifier",
            ));
        }
        let user = Self::user_by_id(&mut tx, user_id)
            .await?
            .ok_or_else(invalid)?;
        let response = self.sign_in(&mut tx, &user, &auth_method, client).await?;
        tx.commit().await?;
        Ok(response)
    }

    // ------------------------------------------------------------ user endpoints

    pub async fn get_user(&self, token: Option<&str>) -> AuthResult<Value> {
        let caller = self.caller(token).await?;
        let mut tx = self.tx().await?;
        let user = Self::user_by_id(&mut tx, caller.user_id)
            .await?
            .ok_or_else(AuthError::user_not_found)?;
        let value = Self::user_value(&mut tx, &user).await?;
        tx.commit().await?;
        Ok(value)
    }

    pub async fn update_user(&self, token: Option<&str>, body: &Value) -> AuthResult<Value> {
        let caller = self.caller(token).await?;
        let mut tx = self.tx().await?;
        if let Some(password) = body.get("password").and_then(Value::as_str) {
            let current = Self::user_by_id(&mut tx, caller.user_id)
                .await?
                .ok_or_else(AuthError::user_not_found)?;
            let hash = self
                .hash_password(password, current.email.as_deref().unwrap_or(""))
                .await?;
            sqlx::query(
                "update auth.users set encrypted_password = $2, updated_at = now() where id = $1",
            )
            .bind(caller.user_id)
            .bind(hash)
            .execute(&mut *tx)
            .await?;
            // Every other session ends, so a stolen session does not outlive the change.
            sqlx::query("delete from auth.sessions where user_id = $1 and id <> $2")
                .bind(caller.user_id)
                .bind(caller.session_id)
                .execute(&mut *tx)
                .await?;
        }
        if let Some(data) = body.get("data").filter(|value| value.is_object()) {
            sqlx::query(
                "update auth.users set raw_user_meta_data = coalesce(raw_user_meta_data, '{}'::jsonb) || $2, \
                 updated_at = now() where id = $1",
            )
            .bind(caller.user_id)
            .bind(data)
            .execute(&mut *tx)
            .await?;
        }
        if body.get("email").and_then(Value::as_str).is_some()
            || body.get("phone").and_then(Value::as_str).is_some()
        {
            return Err(AuthError::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                "email_change_not_supported",
                "Changing the sign-in email is done by an administrator.",
            ));
        }
        let user = Self::user_by_id(&mut tx, caller.user_id)
            .await?
            .ok_or_else(AuthError::user_not_found)?;
        let value = Self::user_value(&mut tx, &user).await?;
        tx.commit().await?;
        Ok(value)
    }

    pub async fn logout(&self, token: Option<&str>, scope: &str) -> AuthResult<()> {
        let caller = self.caller(token).await?;
        let mut tx = self.tx().await?;
        let sql = match scope {
            "local" => "delete from auth.sessions where id = $2 and user_id = $1",
            "others" => "delete from auth.sessions where id <> $2 and user_id = $1",
            _ => "delete from auth.sessions where user_id = $1 and ($2::uuid is not null)",
        };
        sqlx::query(sql)
            .bind(caller.user_id)
            .bind(caller.session_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Hashes a password someone is setting. Existing passwords keep working; the rules
    /// apply when one is set or changed.
    async fn hash_password(&self, password: &str, email: &str) -> AuthResult<String> {
        check_password(password, email)?;
        let password = password.to_owned();
        let cost = self.cfg.bcrypt_cost;
        tokio::task::spawn_blocking(move || bcrypt::hash(password, cost))
            .await
            .map_err(AuthError::internal)?
            .map_err(AuthError::internal)
    }

    // ------------------------------------------------------------ email links

    /// The redirect, if allowed; otherwise the site URL (GoTrue did the same).
    pub fn safe_redirect(&self, requested: Option<&str>) -> String {
        let Some(requested) = requested.filter(|value| !value.is_empty()) else {
            return self.cfg.site_url.clone();
        };
        let Ok(parsed) = url::Url::parse(requested) else {
            return self.cfg.site_url.clone();
        };
        if let Ok(site) = url::Url::parse(&self.cfg.site_url)
            && site.origin() == parsed.origin()
        {
            return requested.to_owned();
        }
        let allowed =
            self.cfg
                .redirect_allow_list
                .iter()
                .any(|entry| match entry.strip_suffix('*') {
                    Some(prefix) => requested.starts_with(prefix),
                    None => {
                        requested == entry
                            || requested.trim_end_matches('/') == entry.trim_end_matches('/')
                    }
                });
        if allowed {
            requested.to_owned()
        } else {
            self.cfg.site_url.clone()
        }
    }

    /// Stores a one-time token (hashed) and returns the raw value that goes in the link.
    async fn issue_link_token(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        user: &UserRow,
        kind: LinkKind,
    ) -> AuthResult<String> {
        let raw = random_base64url(32);
        let ttl = if kind == LinkKind::Invite {
            self.cfg.invite_ttl
        } else {
            self.cfg.otp_ttl
        };
        sqlx::query(
            "insert into auth.one_time_tokens (id, user_id, token_type, token_hash, relates_to, created_at, updated_at, expires_at) \
             values (gen_random_uuid(), $1, $2::auth.one_time_token_type, $3, $4, now(), now(), now() + make_interval(secs => $5)) \
             on conflict (user_id, token_type) do update set token_hash = excluded.token_hash, \
                relates_to = excluded.relates_to, created_at = now(), updated_at = now(), expires_at = excluded.expires_at",
        )
        .bind(user.id)
        .bind(kind.token_type())
        .bind(hash_link_token(&raw))
        .bind(format!("{}:{}", kind.as_str(), user.email.clone().unwrap_or_default()))
        .bind(ttl as f64)
        .execute(&mut **tx)
        .await?;
        let column = if kind == LinkKind::Invite {
            "confirmation_sent_at"
        } else {
            "recovery_sent_at"
        };
        sqlx::query(&format!(
            "update auth.users set {column} = now(), updated_at = now() where id = $1"
        ))
        .bind(user.id)
        .execute(&mut **tx)
        .await?;
        Ok(raw)
    }

    fn verify_link(&self, raw: &str, kind: LinkKind, redirect_to: &str) -> String {
        let mut link = url::Url::parse(&format!(
            "{}/verify",
            self.cfg.public_url.trim_end_matches('/')
        ))
        .unwrap_or_else(|_| unreachable!("public_url is validated at start-up"));
        link.query_pairs_mut()
            .append_pair("token", raw)
            .append_pair("type", kind.as_str())
            .append_pair("redirect_to", redirect_to);
        link.to_string()
    }

    /// Consumes a one-time token and returns its user.
    async fn consume_link_token(
        tx: &mut Transaction<'_, Postgres>,
        raw: &str,
        kind: LinkKind,
    ) -> AuthResult<(UserRow, LinkKind)> {
        let accepted: &[&str] = match kind {
            LinkKind::Invite => &["confirmation_token"],
            LinkKind::Recovery => &["recovery_token"],
            LinkKind::MagicLink => &["recovery_token", "confirmation_token"],
        };
        let row: Option<(Uuid, Uuid, String, String, Option<DateTime<Utc>>)> = sqlx::query_as(
            "select id, user_id, token_type::text, relates_to, expires_at from auth.one_time_tokens \
             where token_hash = $1 and token_type::text = any($2) for update",
        )
        .bind(hash_link_token(raw))
        .bind(accepted)
        .fetch_optional(&mut **tx)
        .await?;
        let Some((token_id, user_id, _, relates_to, expires_at)) = row else {
            return Err(AuthError::otp_expired());
        };
        sqlx::query("delete from auth.one_time_tokens where id = $1")
            .bind(token_id)
            .execute(&mut **tx)
            .await?;
        if expires_at.is_some_and(|at| at <= Utc::now()) {
            return Err(AuthError::otp_expired());
        }
        let issued_kind = relates_to
            .split(':')
            .next()
            .and_then(LinkKind::parse)
            .unwrap_or(kind);
        let user = Self::user_by_id(tx, user_id)
            .await?
            .ok_or_else(AuthError::otp_expired)?;
        if user.deleted_at.is_some() || user.is_banned(Utc::now()) {
            return Err(AuthError::otp_expired());
        }
        sqlx::query(
            "update auth.users set email_confirmed_at = coalesce(email_confirmed_at, now()), updated_at = now() where id = $1",
        )
        .bind(user_id)
        .execute(&mut **tx)
        .await?;
        let user = Self::user_by_id(tx, user_id)
            .await?
            .ok_or_else(AuthError::otp_expired)?;
        Ok((user, issued_kind))
    }

    /// `POST /recover`. Always answers the same, so it cannot reveal accounts.
    pub async fn recover(
        &self,
        email: &str,
        redirect_to: Option<&str>,
        code_challenge: Option<&str>,
        code_challenge_method: Option<&str>,
    ) -> AuthResult<()> {
        let email = normalize_email(email);
        if !valid_email(&email) {
            return Err(AuthError::validation(
                "Unable to validate email address: invalid format",
            ));
        }
        let redirect = self.safe_redirect(redirect_to);
        let mut tx = self.tx().await?;
        let Some(user) = Self::user_by_email(&mut tx, &email).await? else {
            tx.commit().await?;
            return Ok(());
        };
        // One email a minute per account.
        if user
            .recovery_sent_at
            .is_some_and(|at| Utc::now() - at < Duration::seconds(60))
        {
            tx.commit().await?;
            return Err(AuthError::new(
                StatusCode::TOO_MANY_REQUESTS,
                "over_email_send_rate_limit",
                "For security purposes, you can only request this after 60 seconds.",
            ));
        }
        if let Some(challenge) = code_challenge.filter(|value| !value.is_empty()) {
            let method = match code_challenge_method {
                Some("plain") => "plain",
                _ => "s256",
            };
            sqlx::query(
                "insert into auth.flow_state (id, user_id, code_challenge, code_challenge_method, provider_type, \
                 authentication_method, created_at, updated_at) \
                 values (gen_random_uuid(), $1, $2, $3::auth.code_challenge_method, 'recovery', 'recovery', now(), now())",
            )
            .bind(user.id)
            .bind(challenge)
            .bind(method)
            .execute(&mut *tx)
            .await?;
        }
        let raw = self
            .issue_link_token(&mut tx, &user, LinkKind::Recovery)
            .await?;
        let link = self.verify_link(&raw, LinkKind::Recovery, &redirect);
        tx.commit().await?;
        self.send(mail::recovery(&email, &link)).await;
        Ok(())
    }

    /// `POST /verify` with `token_hash`: returns a session.
    pub async fn verify_token_hash(
        &self,
        kind: &str,
        token_hash: &str,
        client: &ClientInfo,
    ) -> AuthResult<Value> {
        let kind = LinkKind::parse(kind)
            .ok_or_else(|| AuthError::validation("Unsupported verification type"))?;
        let mut tx = self.tx().await?;
        let (user, issued_kind) = Self::consume_link_token(&mut tx, token_hash, kind).await?;
        let response = self
            .sign_in(&mut tx, &user, issued_kind.amr_method(), client)
            .await?;
        tx.commit().await?;
        Ok(response)
    }

    /// `GET /verify` (the email link). Returns where to redirect the browser.
    pub async fn verify_link_redirect(
        &self,
        kind: &str,
        token: &str,
        redirect_to: Option<&str>,
        client: &ClientInfo,
    ) -> String {
        let redirect = self.safe_redirect(redirect_to);
        match self.verify_link_inner(kind, token, &redirect, client).await {
            Ok(target) => target,
            Err(error) => {
                let mut target = redirect;
                target.push_str(&format!(
                    "#error=access_denied&error_code={}&error_description={}",
                    error.code,
                    url::form_urlencoded::byte_serialize(error.message.as_bytes())
                        .collect::<String>()
                ));
                target
            }
        }
    }

    async fn verify_link_inner(
        &self,
        kind: &str,
        token: &str,
        redirect: &str,
        client: &ClientInfo,
    ) -> AuthResult<String> {
        let kind = LinkKind::parse(kind)
            .ok_or_else(|| AuthError::validation("Unsupported verification type"))?;
        let mut tx = self.tx().await?;
        let (user, issued_kind) = Self::consume_link_token(&mut tx, token, kind).await?;

        // PKCE (password reset from the web app): hand back a one-use code.
        if issued_kind == LinkKind::Recovery {
            let flow: Option<(Uuid,)> = sqlx::query_as(
                "select id from auth.flow_state where user_id = $1 and authentication_method = 'recovery' \
                 and created_at > now() - make_interval(secs => $2) order by created_at desc limit 1",
            )
            .bind(user.id)
            .bind(self.cfg.otp_ttl as f64)
            .fetch_optional(&mut *tx)
            .await?;
            if let Some((flow_id,)) = flow {
                let code = Uuid::new_v4().to_string();
                sqlx::query("update auth.flow_state set auth_code = $2, auth_code_issued_at = now(), updated_at = now() where id = $1")
                    .bind(flow_id)
                    .bind(&code)
                    .execute(&mut *tx)
                    .await?;
                tx.commit().await?;
                let mut target = url::Url::parse(redirect).map_err(AuthError::internal)?;
                target.query_pairs_mut().append_pair("code", &code);
                return Ok(target.to_string());
            }
        }

        let session = self
            .sign_in(&mut tx, &user, issued_kind.amr_method(), client)
            .await?;
        tx.commit().await?;
        let field = |name: &str| {
            session
                .get(name)
                .map(|value| match value {
                    Value::String(text) => text.clone(),
                    other => other.to_string(),
                })
                .unwrap_or_default()
        };
        Ok(format!(
            "{redirect}#access_token={}&expires_at={}&expires_in={}&refresh_token={}&token_type=bearer&type={}",
            field("access_token"),
            field("expires_at"),
            field("expires_in"),
            field("refresh_token"),
            issued_kind.as_str()
        ))
    }

    async fn send(&self, email: OutgoingEmail) {
        if let Err(error) = self.mailer.send(&email).await {
            tracing::error!(%error, tag = %email.tag, "auth email failed");
        }
    }

    /// A platform notice (onboarding decisions, support requests) through the same mailer
    /// as auth email: our own mail, never charged to a dealership. The caller decides what
    /// a failure means; this only reports it.
    pub async fn send_notice(&self, email: &OutgoingEmail) -> Result<(), String> {
        self.mailer.send(email).await.map(|_| ()).map_err(|error| {
            tracing::error!(%error, tag = %email.tag, "platform notice failed");
            error.to_string()
        })
    }

    // ------------------------------------------------------------------- MFA

    pub async fn enroll_factor(&self, token: Option<&str>, body: &Value) -> AuthResult<Value> {
        let caller = self.caller(token).await?;
        if body.get("factor_type").and_then(Value::as_str) != Some("totp") {
            return Err(AuthError::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                "mfa_factor_type_not_supported",
                "Only TOTP factors are supported",
            ));
        }
        let friendly_name = body
            .get("friendly_name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_owned();
        let issuer = body
            .get("issuer")
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty())
            .unwrap_or(&self.cfg.totp_issuer)
            .to_owned();
        let mut tx = self.tx().await?;
        let user = Self::user_by_id(&mut tx, caller.user_id)
            .await?
            .ok_or_else(AuthError::user_not_found)?;
        // Two enrolments at once (a double click, a remounted screen) would both pass the name
        // check below and the second would fail on the unique index; take them one at a time.
        sqlx::query("select 1 from auth.users where id = $1 for update")
            .bind(user.id)
            .execute(&mut *tx)
            .await?;
        // An unverified factor can never be used; a fresh enrolment replaces them.
        sqlx::query("delete from auth.mfa_factors where user_id = $1 and status = 'unverified'")
            .bind(user.id)
            .execute(&mut *tx)
            .await?;
        if !friendly_name.is_empty() {
            let clash: Option<(Uuid,)> = sqlx::query_as(
                "select id from auth.mfa_factors where user_id = $1 and friendly_name = $2",
            )
            .bind(user.id)
            .bind(&friendly_name)
            .fetch_optional(&mut *tx)
            .await?;
            if clash.is_some() {
                return Err(AuthError::new(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "mfa_factor_name_conflict",
                    format!(
                        "A factor with the friendly name \"{friendly_name}\" for this user already exists"
                    ),
                ));
            }
        }
        let secret = totp::generate_secret();
        let factor_id = Uuid::new_v4();
        sqlx::query(
            "insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at, secret) \
             values ($1, $2, nullif($3, ''), 'totp', 'unverified', now(), now(), $4)",
        )
        .bind(factor_id)
        .bind(user.id)
        .bind(&friendly_name)
        .bind(&secret)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        let uri = totp::otpauth_uri(&issuer, user.email.as_deref().unwrap_or(""), &secret);
        let qr = totp::qr_svg(&uri).ok_or_else(|| AuthError::internal("qr generation failed"))?;
        Ok(json!({
            "id": factor_id,
            "type": "totp",
            "friendly_name": friendly_name,
            "totp": { "qr_code": qr, "secret": secret, "uri": uri }
        }))
    }

    pub async fn challenge_factor(
        &self,
        token: Option<&str>,
        factor_id: Uuid,
        client: &ClientInfo,
    ) -> AuthResult<Value> {
        let caller = self.caller(token).await?;
        let mut tx = self.tx().await?;
        let factor: Option<(Uuid,)> =
            sqlx::query_as("select id from auth.mfa_factors where id = $1 and user_id = $2")
                .bind(factor_id)
                .bind(caller.user_id)
                .fetch_optional(&mut *tx)
                .await?;
        if factor.is_none() {
            return Err(AuthError::new(
                StatusCode::NOT_FOUND,
                "mfa_factor_not_found",
                "Factor not found",
            ));
        }
        let challenge_id = Uuid::new_v4();
        let ip = client
            .ip
            .map_or_else(|| "0.0.0.0".to_owned(), |ip| ip.to_string());
        let (created_at,): (DateTime<Utc>,) = sqlx::query_as(
            "insert into auth.mfa_challenges (id, factor_id, created_at, ip_address) values ($1, $2, now(), $3::inet) returning created_at",
        )
        .bind(challenge_id)
        .bind(factor_id)
        .bind(ip)
        .fetch_one(&mut *tx)
        .await?;
        sqlx::query(
            "update auth.mfa_factors set last_challenged_at = clock_timestamp() where id = $1",
        )
        .bind(factor_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(
            json!({ "id": challenge_id, "type": "totp", "expires_at": (created_at + Duration::seconds(300)).timestamp() }),
        )
    }

    pub async fn verify_factor(
        &self,
        token: Option<&str>,
        factor_id: Uuid,
        body: &Value,
        client: &ClientInfo,
    ) -> AuthResult<Value> {
        let caller = self.caller(token).await?;
        let challenge_id = body
            .get("challenge_id")
            .and_then(Value::as_str)
            .and_then(|value| Uuid::parse_str(value).ok())
            .ok_or_else(|| AuthError::validation("challenge_id is required"))?;
        let code = body.get("code").and_then(Value::as_str).unwrap_or("");
        let mut tx = self.tx().await?;
        let locked: i32 = sqlx::query_scalar("select auth.login_lock_seconds($1, 'mfa')")
            .bind(caller.user_id.to_string())
            .fetch_one(&mut *tx)
            .await?;
        if locked > 0 {
            tx.commit().await?;
            return Err(AuthError::locked(u64::try_from(locked).unwrap_or(60)));
        }
        let sql = format!(
            "select {FACTOR_COLUMNS} from auth.mfa_factors where id = $1 and user_id = $2 for update"
        );
        let factor: FactorRow = sqlx::query_as(&sql)
            .bind(factor_id)
            .bind(caller.user_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| {
                AuthError::new(
                    StatusCode::NOT_FOUND,
                    "mfa_factor_not_found",
                    "Factor not found",
                )
            })?;
        let challenge: Option<(DateTime<Utc>, Option<DateTime<Utc>>)> = sqlx::query_as(
            "select created_at, verified_at from auth.mfa_challenges where id = $1 and factor_id = $2 for update",
        )
        .bind(challenge_id)
        .bind(factor_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some((created_at, verified_at)) = challenge else {
            return Err(AuthError::new(
                StatusCode::NOT_FOUND,
                "mfa_challenge_not_found",
                "Challenge not found",
            ));
        };
        if verified_at.is_some() || Utc::now() - created_at > Duration::seconds(300) {
            sqlx::query("delete from auth.mfa_challenges where id = $1")
                .bind(challenge_id)
                .execute(&mut *tx)
                .await?;
            tx.commit().await?;
            return Err(AuthError::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                "mfa_challenge_expired",
                "MFA challenge has expired, verify against another challenge or create a new challenge.",
            ));
        }
        let secret = factor.secret.clone().unwrap_or_default();
        let last_step: Option<i64> =
            sqlx::query_scalar("select last_used_step from auth.mfa_factors where id = $1")
                .bind(factor_id)
                .fetch_one(&mut *tx)
                .await?;
        // A code is accepted once: one from a step already used is refused like a wrong one.
        let Some(step) = totp::matched_step(&secret, code, now_unix())
            .filter(|step| last_step.is_none_or(|last| *step > last))
        else {
            return Self::mfa_failure(tx, caller.user_id, challenge_id, client).await;
        };
        sqlx::query("update auth.mfa_factors set last_used_step = $2 where id = $1")
            .bind(factor_id)
            .bind(step)
            .execute(&mut *tx)
            .await?;
        sqlx::query("select auth.clear_login_failures($1, 'mfa')")
            .bind(caller.user_id.to_string())
            .execute(&mut *tx)
            .await?;
        sqlx::query("update auth.mfa_challenges set verified_at = now() where id = $1")
            .bind(challenge_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "update auth.mfa_factors set status = 'verified', updated_at = now() where id = $1",
        )
        .bind(factor_id)
        .execute(&mut *tx)
        .await?;
        sqlx::query("update auth.sessions set aal = 'aal2', factor_id = $2, updated_at = now() where id = $1")
            .bind(caller.session_id)
            .bind(factor_id)
            .execute(&mut *tx)
            .await?;
        Self::record_amr(&mut tx, caller.session_id, "totp").await?;
        let user = Self::user_by_id(&mut tx, caller.user_id)
            .await?
            .ok_or_else(AuthError::user_not_found)?;
        let refresh = Self::new_refresh_token(&mut tx, user.id, caller.session_id, None).await?;
        let response = self
            .session_response(&mut tx, &user, caller.session_id, refresh)
            .await?;
        tx.commit().await?;
        Ok(response)
    }

    /// A wrong or reused code: counts against the challenge and the user, and commits so
    /// the counts survive the error.
    async fn mfa_failure(
        mut tx: Transaction<'static, Postgres>,
        user_id: Uuid,
        challenge_id: Uuid,
        client: &ClientInfo,
    ) -> AuthResult<Value> {
        let ip = client.ip.map(|ip| ip.to_string());
        let attempts: i32 = sqlx::query_scalar(
            "update auth.mfa_challenges set failed_attempts = failed_attempts + 1 \
             where id = $1 returning failed_attempts",
        )
        .bind(challenge_id)
        .fetch_one(&mut *tx)
        .await?;
        if attempts >= MAX_CHALLENGE_FAILURES {
            sqlx::query("delete from auth.mfa_challenges where id = $1")
                .bind(challenge_id)
                .execute(&mut *tx)
                .await?;
        }
        let (lock_seconds, newly_locked): (i32, bool) = sqlx::query_as(
            "select lock_seconds, newly_locked \
             from auth.record_login_failure($1, 'mfa', $2::inet, $3, $4)",
        )
        .bind(user_id.to_string())
        .bind(ip.as_deref())
        .bind(MAX_MFA_FAILURES)
        .bind(MFA_WINDOW_SECONDS)
        .fetch_one(&mut *tx)
        .await?;
        Self::audit_security(
            &mut tx,
            user_id,
            "security.mfa_failed",
            ip.as_deref(),
            json!({}),
        )
        .await?;
        if newly_locked {
            Self::audit_security(
                &mut tx,
                user_id,
                "security.mfa_locked",
                ip.as_deref(),
                json!({ "lock_seconds": lock_seconds }),
            )
            .await?;
        }
        tx.commit().await?;
        if newly_locked {
            return Err(AuthError::locked(u64::try_from(lock_seconds).unwrap_or(60)));
        }
        if attempts >= MAX_CHALLENGE_FAILURES {
            return Err(AuthError::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                "mfa_challenge_expired",
                "Too many wrong codes for this challenge. Request a new code.",
            ));
        }
        Err(AuthError::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "mfa_verification_failed",
            "Invalid TOTP code entered",
        ))
    }

    pub async fn unenroll_factor(&self, token: Option<&str>, factor_id: Uuid) -> AuthResult<Value> {
        let caller = self.caller(token).await?;
        let mut tx = self.tx().await?;
        let status: Option<(String,)> = sqlx::query_as(
            "select status::text from auth.mfa_factors where id = $1 and user_id = $2",
        )
        .bind(factor_id)
        .bind(caller.user_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some((status,)) = status else {
            return Err(AuthError::new(
                StatusCode::NOT_FOUND,
                "mfa_factor_not_found",
                "Factor not found",
            ));
        };
        // Removing a verified factor needs an aal2 session, as in GoTrue.
        if status == "verified" && caller.claims.get("aal").and_then(Value::as_str) != Some("aal2")
        {
            return Err(AuthError::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                "insufficient_aal",
                "AAL2 required to unenroll verified factor",
            ));
        }
        Self::delete_factor(&mut tx, caller.user_id, factor_id).await?;
        tx.commit().await?;
        Ok(json!({ "id": factor_id }))
    }

    async fn delete_factor(
        tx: &mut Transaction<'_, Postgres>,
        user_id: Uuid,
        factor_id: Uuid,
    ) -> AuthResult<()> {
        sqlx::query("delete from auth.mfa_factors where id = $1 and user_id = $2")
            .bind(factor_id)
            .bind(user_id)
            .execute(&mut **tx)
            .await?;
        sqlx::query("update auth.sessions set aal = 'aal1', factor_id = null where factor_id = $1")
            .bind(factor_id)
            .execute(&mut **tx)
            .await?;
        Ok(())
    }

    // ------------------------------------------------------------------ admin

    async fn insert_user(
        tx: &mut Transaction<'_, Postgres>,
        email: &str,
        password_hash: Option<&str>,
        user_metadata: &Value,
        app_metadata: Option<&Value>,
        confirmed: bool,
        invited: bool,
    ) -> AuthResult<UserRow> {
        let id = Uuid::new_v4();
        let mut app = json!({"provider": "email", "providers": ["email"]});
        if let (Some(Value::Object(extra)), Value::Object(base)) = (app_metadata, &mut app) {
            for (key, value) in extra {
                base.insert(key.clone(), value.clone());
            }
        }
        let sql = format!(
            "insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, \
                invited_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at, is_sso_user, is_anonymous) \
             values ($1::uuid, $2, 'authenticated', 'authenticated', $3, coalesce($4, ''), \
                case when $5 then now() end, case when $6 then now() end, $7, $8, now(), now(), false, false) \
             returning {USER_COLUMNS}"
        );
        let user: UserRow = sqlx::query_as(&sql)
            .bind(INSTANCE_ID)
            .bind(id)
            .bind(email)
            .bind(password_hash)
            .bind(confirmed)
            .bind(invited)
            .bind(&app)
            .bind(user_metadata)
            .fetch_one(&mut **tx)
            .await?;
        sqlx::query(
            "insert into auth.identities (provider_id, user_id, identity_data, provider, created_at, updated_at) \
             values ($1, $2, $3, 'email', now(), now())",
        )
        .bind(id.to_string())
        .bind(id)
        .bind(json!({"sub": id.to_string(), "email": email, "email_verified": confirmed, "phone_verified": false}))
        .execute(&mut **tx)
        .await?;
        Ok(user)
    }

    pub async fn admin_invite(
        &self,
        email: &str,
        data: &Value,
        redirect_to: Option<&str>,
    ) -> AuthResult<Value> {
        let prepared = self.admin_invite_prepare(email, data, redirect_to).await?;
        self.send(mail::invite(&prepared.email, &prepared.link))
            .await;
        Ok(prepared.user)
    }

    /// Emails a prepared invite and reports whether the mail provider accepted it.
    /// Callers that create business rows first (tenant provisioning) send only after
    /// their own transaction committed, so a failure never leaves a dead link in an inbox.
    pub async fn send_prepared_invite(&self, invite: &PreparedInvite) -> Result<(), String> {
        self.mailer
            .send(&mail::invite(&invite.email, &invite.link))
            .await
            .map(|_| ())
            .map_err(|error| {
                tracing::error!(%error, tag = "invite", "auth email failed");
                error.to_string()
            })
    }

    /// Creates (or refreshes) the invited user and a one-time invite token without
    /// emailing it. `created` says whether this call inserted the user, so a caller that
    /// rolls back may delete only a user it made.
    pub async fn admin_invite_prepare(
        &self,
        email: &str,
        data: &Value,
        redirect_to: Option<&str>,
    ) -> AuthResult<PreparedInvite> {
        let email = normalize_email(email);
        if !valid_email(&email) {
            return Err(AuthError::validation(
                "Unable to validate email address: invalid format",
            ));
        }
        let redirect = self.safe_redirect(redirect_to);
        let mut tx = self.tx().await?;
        let mut created = false;
        let user = match Self::user_by_email(&mut tx, &email).await? {
            Some(user) if user.email_confirmed_at.is_some() => {
                return Err(AuthError::new(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "email_exists",
                    "A user with this email address has already been registered",
                ));
            }
            Some(user) => {
                sqlx::query(
                    "update auth.users set raw_user_meta_data = coalesce(raw_user_meta_data, '{}'::jsonb) || $2, \
                     invited_at = now(), updated_at = now() where id = $1",
                )
                .bind(user.id)
                .bind(data)
                .execute(&mut *tx)
                .await?;
                Self::user_by_id(&mut tx, user.id)
                    .await?
                    .ok_or_else(AuthError::user_not_found)?
            }
            None => {
                created = true;
                Self::insert_user(&mut tx, &email, None, data, None, false, true).await?
            }
        };
        let raw = self
            .issue_link_token(&mut tx, &user, LinkKind::Invite)
            .await?;
        // Straight to the app's accept page, which calls verifyOtp({token_hash}). A mail
        // scanner that pre-opens the link then loads a page instead of using the token.
        let link = token_hash_link(&redirect, &raw, "invite")
            .unwrap_or_else(|| self.verify_link(&raw, LinkKind::Invite, &redirect));
        let user = Self::user_by_id(&mut tx, user.id)
            .await?
            .ok_or_else(AuthError::user_not_found)?;
        let user_id = user.id;
        let value = Self::user_value(&mut tx, &user).await?;
        tx.commit().await?;
        Ok(PreparedInvite {
            user: value,
            user_id,
            email,
            link,
            created,
        })
    }

    /// `POST /admin/generate_link`. Returns the user plus the link properties; nothing is
    /// emailed (the caller decides what to do with the link).
    pub async fn admin_generate_link(&self, body: &Value) -> AuthResult<Value> {
        let kind_name = body.get("type").and_then(Value::as_str).unwrap_or("");
        let kind = LinkKind::parse(kind_name)
            .ok_or_else(|| AuthError::validation("Unsupported link type"))?;
        let email = normalize_email(body.get("email").and_then(Value::as_str).unwrap_or(""));
        let redirect = self.safe_redirect(
            body.get("redirect_to")
                .or_else(|| {
                    body.get("options")
                        .and_then(|options| options.get("redirectTo"))
                })
                .and_then(Value::as_str),
        );
        let data = body.get("data").cloned().unwrap_or_else(|| json!({}));
        let mut tx = self.tx().await?;
        let user = match Self::user_by_email(&mut tx, &email).await? {
            Some(user) => user,
            None if kind == LinkKind::Invite => {
                Self::insert_user(&mut tx, &email, None, &data, None, false, true).await?
            }
            None => return Err(AuthError::user_not_found()),
        };
        let raw = self.issue_link_token(&mut tx, &user, kind).await?;
        let action_link = self.verify_link(&raw, kind, &redirect);
        let user = Self::user_by_id(&mut tx, user.id)
            .await?
            .ok_or_else(AuthError::user_not_found)?;
        let mut value = Self::user_value(&mut tx, &user).await?;
        tx.commit().await?;
        if let Value::Object(object) = &mut value {
            object.insert("action_link".into(), json!(action_link));
            object.insert("email_otp".into(), json!(""));
            object.insert("hashed_token".into(), json!(raw));
            object.insert("redirect_to".into(), json!(redirect));
            object.insert("verification_type".into(), json!(kind_name));
        }
        Ok(value)
    }

    pub async fn admin_create_user(&self, body: &Value) -> AuthResult<Value> {
        let email = normalize_email(body.get("email").and_then(Value::as_str).unwrap_or(""));
        if !valid_email(&email) {
            return Err(AuthError::validation(
                "Unable to validate email address: invalid format",
            ));
        }
        let hash = match body.get("password").and_then(Value::as_str) {
            Some(password) => Some(self.hash_password(password, &email).await?),
            None => None,
        };
        let metadata = body
            .get("user_metadata")
            .cloned()
            .unwrap_or_else(|| json!({}));
        let confirmed = body
            .get("email_confirm")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let mut tx = self.tx().await?;
        if Self::user_by_email(&mut tx, &email).await?.is_some() {
            return Err(AuthError::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                "email_exists",
                "A user with this email address has already been registered",
            ));
        }
        let user = Self::insert_user(
            &mut tx,
            &email,
            hash.as_deref(),
            &metadata,
            body.get("app_metadata"),
            confirmed,
            false,
        )
        .await?;
        let value = Self::user_value(&mut tx, &user).await?;
        tx.commit().await?;
        Ok(value)
    }

    pub async fn admin_update_user(&self, id: Uuid, body: &Value) -> AuthResult<Value> {
        let mut tx = self.tx().await?;
        let target = Self::user_by_id(&mut tx, id)
            .await?
            .ok_or_else(AuthError::user_not_found)?;
        if let Some(password) = body.get("password").and_then(Value::as_str) {
            let hash = self
                .hash_password(password, target.email.as_deref().unwrap_or(""))
                .await?;
            sqlx::query(
                "update auth.users set encrypted_password = $2, updated_at = now() where id = $1",
            )
            .bind(id)
            .bind(hash)
            .execute(&mut *tx)
            .await?;
            sqlx::query("delete from auth.sessions where user_id = $1")
                .bind(id)
                .execute(&mut *tx)
                .await?;
        }
        if body.get("email_confirm").and_then(Value::as_bool) == Some(true) {
            sqlx::query("update auth.users set email_confirmed_at = coalesce(email_confirmed_at, now()), updated_at = now() where id = $1")
                .bind(id)
                .execute(&mut *tx)
                .await?;
        }
        for (field, column) in [
            ("user_metadata", "raw_user_meta_data"),
            ("app_metadata", "raw_app_meta_data"),
        ] {
            if let Some(value) = body.get(field).filter(|value| value.is_object()) {
                sqlx::query(&format!(
                    "update auth.users set {column} = coalesce({column}, '{{}}'::jsonb) || $2, updated_at = now() where id = $1"
                ))
                .bind(id)
                .bind(value)
                .execute(&mut *tx)
                .await?;
            }
        }
        if let Some(duration) = body.get("ban_duration").and_then(Value::as_str) {
            let until = parse_ban_duration(duration)?;
            sqlx::query(
                "update auth.users set banned_until = $2, updated_at = now() where id = $1",
            )
            .bind(id)
            .bind(until)
            .execute(&mut *tx)
            .await?;
            if until.is_some() {
                sqlx::query("delete from auth.sessions where user_id = $1")
                    .bind(id)
                    .execute(&mut *tx)
                    .await?;
            }
        }
        let user = Self::user_by_id(&mut tx, id)
            .await?
            .ok_or_else(AuthError::user_not_found)?;
        let value = Self::user_value(&mut tx, &user).await?;
        tx.commit().await?;
        Ok(value)
    }

    pub async fn admin_get_user(&self, id: Uuid) -> AuthResult<Value> {
        let mut tx = self.tx().await?;
        let user = Self::user_by_id(&mut tx, id)
            .await?
            .ok_or_else(AuthError::user_not_found)?;
        let value = Self::user_value(&mut tx, &user).await?;
        tx.commit().await?;
        Ok(value)
    }

    pub async fn admin_delete_user(&self, id: Uuid, soft: bool) -> AuthResult<Value> {
        let mut tx = self.tx().await?;
        let user = Self::user_by_id(&mut tx, id)
            .await?
            .ok_or_else(AuthError::user_not_found)?;
        let value = Self::user_value(&mut tx, &user).await?;
        if soft {
            sqlx::query(
                "update auth.users set deleted_at = now(), updated_at = now(), encrypted_password = '', \
                 email = null where id = $1",
            )
            .bind(id)
            .execute(&mut *tx)
            .await?;
            sqlx::query("delete from auth.sessions where user_id = $1")
                .bind(id)
                .execute(&mut *tx)
                .await?;
            sqlx::query("delete from auth.identities where user_id = $1")
                .bind(id)
                .execute(&mut *tx)
                .await?;
        } else {
            let result = sqlx::query("delete from auth.users where id = $1")
                .bind(id)
                .execute(&mut *tx)
                .await;
            if let Err(sqlx::Error::Database(db_error)) = &result
                && db_error.code().as_deref() == Some("23503")
            {
                return Err(AuthError::new(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "user_has_profile",
                    "User is still referenced by CRM records and cannot be removed",
                ));
            }
            result?;
        }
        tx.commit().await?;
        Ok(value)
    }

    pub async fn admin_list_factors(&self, user_id: Uuid) -> AuthResult<Value> {
        let mut tx = self.tx().await?;
        let factors = Self::factors(&mut tx, user_id).await?;
        tx.commit().await?;
        Ok(Value::Array(factors.iter().map(factor_json).collect()))
    }

    pub async fn admin_delete_factor(&self, user_id: Uuid, factor_id: Uuid) -> AuthResult<Value> {
        let mut tx = self.tx().await?;
        let sql =
            format!("select {FACTOR_COLUMNS} from auth.mfa_factors where id = $1 and user_id = $2");
        let factor: FactorRow = sqlx::query_as(&sql)
            .bind(factor_id)
            .bind(user_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| {
                AuthError::new(
                    StatusCode::NOT_FOUND,
                    "mfa_factor_not_found",
                    "Factor not found",
                )
            })?;
        Self::delete_factor(&mut tx, user_id, factor_id).await?;
        // An MFA reset signs the user out everywhere; they sign in and enrol again.
        sqlx::query("delete from auth.sessions where user_id = $1")
            .bind(user_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(factor_json(&factor))
    }
}

fn token_hash_link(redirect: &str, raw: &str, kind: &str) -> Option<String> {
    let mut link = url::Url::parse(redirect).ok()?;
    link.query_pairs_mut()
        .append_pair("token_hash", raw)
        .append_pair("type", kind);
    Some(link.to_string())
}

fn claim_uuid(claims: &Value, name: &str) -> Option<Uuid> {
    claims
        .get(name)
        .and_then(Value::as_str)
        .and_then(|value| Uuid::parse_str(value).ok())
}

/// GoTrue's `ban_duration`: `none` lifts a ban, otherwise a Go duration like `24h`.
fn parse_ban_duration(value: &str) -> AuthResult<Option<DateTime<Utc>>> {
    if value == "none" {
        return Ok(None);
    }
    let (number, unit) = value.split_at(value.trim_end_matches(char::is_alphabetic).len());
    let amount: i64 = number
        .parse()
        .map_err(|_| AuthError::validation("invalid ban_duration"))?;
    let duration = match unit {
        "h" => Duration::hours(amount),
        "m" => Duration::minutes(amount),
        "s" => Duration::seconds(amount),
        _ => return Err(AuthError::validation("invalid ban_duration")),
    };
    Ok(Some(Utc::now() + duration))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ban_durations() {
        assert!(parse_ban_duration("none").unwrap().is_none());
        assert!(parse_ban_duration("24h").unwrap().is_some());
        assert!(parse_ban_duration("876000h").unwrap().is_some());
        assert!(parse_ban_duration("2d").is_err());
    }

    #[test]
    fn password_rules() {
        let email = "ravi.kumar@dealer.in";
        for weak in [
            "short",
            "1234567890",
            "qwertyuiop",
            "aaaaaaaaaaaaaa",
            "ravi.kumar-2026!",
            "my ravi.kumar@dealer.in",
            &"x".repeat(80),
        ] {
            assert!(
                check_password(weak, email).is_err(),
                "{weak} should be refused"
            );
        }
        for strong in ["Correct-Horse-Battery", "showroom whitefield 77"] {
            assert!(
                check_password(strong, email).is_ok(),
                "{strong} should pass"
            );
        }
        assert!(common_passwords().len() > 5_000);
    }

    #[test]
    fn reads_bcrypt_cost() {
        assert_eq!(bcrypt_cost(DUMMY_HASH), Some(12));
        assert_eq!(bcrypt_cost("$2a$10$abc"), Some(10));
        assert_eq!(bcrypt_cost("plain"), None);
    }

    #[test]
    fn dummy_hash_is_a_valid_bcrypt_hash() {
        assert!(!bcrypt::verify("anything", DUMMY_HASH).unwrap_or(true));
    }

    #[test]
    fn link_kinds_map_to_gotrue_token_types() {
        assert_eq!(LinkKind::parse("email"), Some(LinkKind::MagicLink));
        assert_eq!(LinkKind::Invite.token_type(), "confirmation_token");
        assert_eq!(LinkKind::Recovery.token_type(), "recovery_token");
    }
}
