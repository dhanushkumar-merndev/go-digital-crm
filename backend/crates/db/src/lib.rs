//! Database access shared by the Rust services.
//!
//! Every CRM request runs in its own transaction that first switches to the caller's
//! role (`anon`, `authenticated` or `service_role`) and sets `request.jwt.claims`, the
//! same thing PostgREST did. Row-level security, `auth.uid()` and every permission
//! helper in `app_private` therefore behave exactly as they did on the hosted stack.

pub mod error;

use std::time::Duration;

use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{PgPool, Postgres, Transaction};

pub use error::{PgErrorBody, map_sqlx_error};

/// The database role a request runs as.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum DbRole {
    Anon,
    Authenticated,
    ServiceRole,
}

impl DbRole {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Anon => "anon",
            Self::Authenticated => "authenticated",
            Self::ServiceRole => "service_role",
        }
    }

    pub fn from_claim(value: &str) -> Option<Self> {
        match value {
            "anon" => Some(Self::Anon),
            "authenticated" => Some(Self::Authenticated),
            "service_role" => Some(Self::ServiceRole),
            _ => None,
        }
    }

    /// Hosted Supabase set these per role; a SET ROLE does not apply role settings,
    /// so they are applied per transaction instead.
    pub fn statement_timeout(self) -> &'static str {
        match self {
            Self::Anon => "3s",
            Self::Authenticated => "8s",
            Self::ServiceRole => "120s",
        }
    }
}

/// Who is calling: the role plus the verified JWT payload, as JSON text.
#[derive(Clone, Debug)]
pub struct RequestContext {
    pub role: DbRole,
    pub claims: String,
}

impl RequestContext {
    pub fn anon() -> Self {
        Self {
            role: DbRole::Anon,
            claims: r#"{"role":"anon"}"#.to_owned(),
        }
    }

    pub fn service() -> Self {
        Self {
            role: DbRole::ServiceRole,
            claims: r#"{"role":"service_role"}"#.to_owned(),
        }
    }
}

#[derive(Clone, Debug)]
pub struct Db {
    pub primary: PgPool,
    /// Optional read copy for read-only calls. See `READ_REPLICA_URL`.
    pub replica: Option<PgPool>,
}

#[derive(Clone, Debug)]
pub struct PoolSettings {
    pub max_connections: u32,
    pub acquire_timeout: Duration,
}

impl Default for PoolSettings {
    fn default() -> Self {
        Self {
            max_connections: 20,
            acquire_timeout: Duration::from_secs(5),
        }
    }
}

impl Db {
    pub async fn connect(
        url: &str,
        replica_url: Option<&str>,
        settings: &PoolSettings,
    ) -> Result<Self, sqlx::Error> {
        let primary = pool(url, settings).await?;
        let replica = match replica_url {
            Some(replica_url) => Some(pool(replica_url, settings).await?),
            None => None,
        };
        Ok(Self { primary, replica })
    }

    /// Opens a transaction running as `ctx`. Read-only transactions go to the read copy
    /// when one is configured and the caller has not just written (`prefer_primary`).
    pub async fn begin_as(
        &self,
        ctx: &RequestContext,
        read_only: bool,
        prefer_primary: bool,
    ) -> Result<Transaction<'static, Postgres>, sqlx::Error> {
        let pool = match (&self.replica, read_only && !prefer_primary) {
            (Some(replica), true) => replica,
            _ => &self.primary,
        };
        let mut tx = begin_detached(pool).await?;
        if read_only {
            sqlx::query("set transaction read only")
                .execute(&mut *tx)
                .await?;
        }
        sqlx::query(
            "select set_config('role', $1, true), \
                    set_config('request.jwt.claims', $2, true), \
                    set_config('statement_timeout', $3, true)",
        )
        .bind(ctx.role.as_str())
        .bind(&ctx.claims)
        .bind(ctx.role.statement_timeout())
        .execute(&mut *tx)
        .await?;
        Ok(tx)
    }
}

/// `pool.begin()`, safe to cancel.
///
/// sqlx 0.8.6 counts a transaction only after the server acknowledges `BEGIN`, and its
/// cancel guard rolls back only counted transactions. A caller dropped in between (a
/// browser aborting a fetch, a job hitting its time limit) returned the connection to
/// the pool inside an open transaction, so the next request ran in it ("there is already
/// a transaction in progress"). Running the begin in its own task means it always
/// finishes; if the caller is gone by then, the finished transaction is dropped and
/// rolled back normally.
pub async fn begin_detached(pool: &PgPool) -> Result<Transaction<'static, Postgres>, sqlx::Error> {
    let pool = pool.clone();
    tokio::spawn(async move { pool.begin().await })
        .await
        .map_err(|error| sqlx::Error::Io(std::io::Error::other(error)))?
}

async fn pool(url: &str, settings: &PoolSettings) -> Result<PgPool, sqlx::Error> {
    let options: PgConnectOptions = url.parse()?;
    let options = options
        .application_name("gdm-crm")
        .statement_cache_capacity(500);
    PgPoolOptions::new()
        .max_connections(settings.max_connections)
        .min_connections(1)
        .acquire_timeout(settings.acquire_timeout)
        .idle_timeout(Some(Duration::from_secs(300)))
        // No reset on release: role, claims and timeout are SET LOCAL, so they end with
        // the transaction, and sqlx rolls back a transaction dropped without commit.
        .connect_with(options)
        .await
}
