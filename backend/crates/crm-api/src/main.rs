//! crm-api: the Supabase-compatible HTTP surface of the CRM.
//!
//! ```text
//! /auth/v1/*        login, sessions, TOTP, invites, admin user calls
//! /rest/v1/rpc/*    database functions, as PostgREST
//! /rest/v1/{table}  narrow read-only table access
//! /functions/v1/*   the former Edge Functions
//! /realtime/v1/*    private broadcast channels
//! /health, /metrics
//! ```
//!
//! Commands: `crm-api` serves; `crm-api keygen` prints a new signing key plus the anon and
//! service keys for it; `crm-api project-keys` prints the keys for the configured key.

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;
use auth::keys::TokenKeys;
use axum::extract::State;
use axum::http::{HeaderName, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use db::{Db, DbRole, PoolSettings};
use platform::config::{optional, parsed_or, required};
use serde_json::json;
use tower_http::cors::{AllowHeaders, AllowOrigin, CorsLayer};
use tower_http::limit::RequestBodyLimitLayer;
use tower_http::trace::TraceLayer;

mod requests;

#[derive(Clone)]
struct AppState {
    db: Db,
    hub: realtime::Hub,
    started: std::time::Instant,
    requests: Arc<requests::RequestMetrics>,
}

fn load_keys() -> anyhow::Result<Arc<TokenKeys>> {
    let signing = required("JWT_SIGNING_KEY")?;
    let previous: Vec<String> = optional("JWT_PREVIOUS_PUBLIC_KEYS")
        .map(|value| {
            value
                .split(',')
                .map(|item| item.trim().to_owned())
                .collect()
        })
        .unwrap_or_default();
    Ok(Arc::new(
        TokenKeys::from_pkcs8_base64url(&signing, &previous)
            .map_err(|error| anyhow::anyhow!("JWT_SIGNING_KEY: {error}"))?,
    ))
}

fn project_key(keys: &TokenKeys, role: &str) -> anyhow::Result<String> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_secs() as i64;
    keys.sign(
        &json!({ "iss": "gdm-crm", "role": role, "iat": now, "exp": now + 10 * 365 * 86_400 }),
    )
    .map_err(|error| anyhow::anyhow!("{error}"))
}

#[allow(clippy::print_stdout)]
fn print_keys(signing: Option<&str>, keys: &TokenKeys) -> anyhow::Result<()> {
    if let Some(signing) = signing {
        println!("JWT_SIGNING_KEY={signing}");
    }
    println!("JWT_PUBLIC_KEY={}", keys.public_point());
    println!("ANON_KEY={}", project_key(keys, "anon")?);
    println!("SERVICE_ROLE_KEY={}", project_key(keys, "service_role")?);
    Ok(())
}

/// Container health probe: the runtime image has no curl, so the binary checks itself.
/// Exits non-zero unless `/health` on the bound port answers 200.
async fn healthcheck() -> anyhow::Result<()> {
    let bind = std::env::var("BIND_ADDR").unwrap_or_else(|_| "0.0.0.0:8080".into());
    let port = bind.rsplit(':').next().unwrap_or("8080");
    let response = reqwest::Client::new()
        .get(format!("http://127.0.0.1:{port}/health"))
        .timeout(std::time::Duration::from_secs(3))
        .send()
        .await?;
    anyhow::ensure!(
        response.status().is_success(),
        "health returned {}",
        response.status()
    );
    Ok(())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    match std::env::args().nth(1).as_deref() {
        Some("keygen") => {
            let signing =
                TokenKeys::generate_pkcs8().map_err(|error| anyhow::anyhow!("{error}"))?;
            let keys = TokenKeys::from_pkcs8_base64url(&signing, &[])
                .map_err(|error| anyhow::anyhow!("{error}"))?;
            return print_keys(Some(&signing), &keys);
        }
        Some("project-keys") => return print_keys(None, load_keys()?.as_ref()),
        Some("healthcheck") => return healthcheck().await,
        Some(other) if other != "serve" => anyhow::bail!("unknown command {other}"),
        _ => {}
    }
    platform::telemetry::init("crm-api");
    serve().await
}

async fn serve() -> anyhow::Result<()> {
    let keys = load_keys()?;
    let pool_settings = PoolSettings {
        max_connections: parsed_or("DB_MAX_CONNECTIONS", 20_u32)?,
        acquire_timeout: Duration::from_secs(parsed_or("DB_ACQUIRE_TIMEOUT_SECONDS", 5_u64)?),
    };
    let database_url = required("DATABASE_URL")?;
    let db = Db::connect(
        &database_url,
        optional("READ_REPLICA_URL").as_deref(),
        &pool_settings,
    )
    .await
    .context("connecting to the database")?;
    let catalog = Arc::new(
        gateway::Catalog::load(db.primary.clone())
            .await
            .context("loading the catalog")?,
    );

    let opaque = vec![
        (
            optional("ANON_KEY_OPAQUE").unwrap_or_default(),
            DbRole::Anon,
        ),
        (
            optional("SERVICE_ROLE_KEY_OPAQUE").unwrap_or_default(),
            DbRole::ServiceRole,
        ),
    ];
    let api_keys = gateway::ApiKeys::new(keys.clone(), opaque);
    let http = integrations::http_client()?;

    let site_url = optional("SITE_URL").unwrap_or_else(|| "http://127.0.0.1:3000".into());
    let auth_config = auth::AuthConfig {
        public_url: optional("AUTH_PUBLIC_URL")
            .unwrap_or_else(|| "http://127.0.0.1:56080/auth/v1".into()),
        redirect_allow_list: optional("AUTH_REDIRECT_ALLOW_LIST")
            .map(|value| {
                value
                    .split(',')
                    .map(|item| item.trim().to_owned())
                    .filter(|item| !item.is_empty())
                    .collect()
            })
            .unwrap_or_default(),
        site_url,
        access_token_ttl: parsed_or("AUTH_ACCESS_TOKEN_TTL", 3600_i64)?,
        totp_issuer: optional("AUTH_TOTP_ISSUER").unwrap_or_else(|| "Go Digital CRM".into()),
        ..auth::AuthConfig::default()
    };
    url_check(&auth_config.public_url)?;
    let mailer = integrations::email::from_config(
        http.clone(),
        optional("BREVO_API_KEY"),
        optional("MAILPIT_URL"),
        integrations::email::Sender {
            email: optional("MAIL_FROM_EMAIL").unwrap_or_else(|| "no-reply@godigital.local".into()),
            name: optional("MAIL_FROM_NAME").unwrap_or_else(|| "Go Digital Marketing CRM".into()),
        },
    );
    let auth_service = Arc::new(auth::AuthService::new(
        auth_config,
        keys.clone(),
        db.primary.clone(),
        mailer,
    ));
    let auth_state = auth::AuthState {
        service: auth_service.clone(),
        limiter: Arc::new(auth::Limiter::shared(db.primary.clone())),
    };

    let hub = realtime::Hub::new();
    hub.spawn_listener(db.primary.clone());

    let fn_state = functions::FnState {
        db: db.clone(),
        keys: api_keys.clone(),
        http: http.clone(),
        registry: Arc::new(functions::Registry::ported_handlers()),
        catalog: Arc::clone(&catalog),
        auth: auth_service,
        presigner: match platform::s3::S3Config::from_env() {
            Ok(config) => Some(platform::s3::Presigner::new(config)),
            Err(error) => {
                tracing::warn!(%error, "object storage is not configured; file functions fail closed");
                None
            }
        },
        app_base_url: optional("APP_BASE_URL"),
        cipher: optional("INTEGRATION_ENCRYPTION_KEY")
            .map(|key| platform::crypto::SecretCipher::from_base64url(key.trim()))
            .transpose()
            .map_err(|error| anyhow::anyhow!("INTEGRATION_ENCRYPTION_KEY: {error}"))?,
    };
    tracing::info!(ported = ?fn_state.registry.ported(), "functions ported to Rust");

    let request_metrics = Arc::new(requests::RequestMetrics::new(fn_state.registry.ported()));
    let state = AppState {
        db: db.clone(),
        hub: hub.clone(),
        started: std::time::Instant::now(),
        requests: Arc::clone(&request_metrics),
    };
    let app = Router::new()
        .nest("/auth/v1", auth::router(auth_state))
        .nest(
            "/rest/v1",
            gateway::router(gateway::GatewayState::new(
                db.clone(),
                catalog,
                api_keys.clone(),
            )),
        )
        .nest("/functions/v1", functions::router(fn_state))
        .nest(
            "/realtime/v1",
            realtime::router(realtime::RealtimeState {
                db: db.clone(),
                keys: api_keys,
                hub,
            }),
        )
        .merge(
            Router::new()
                .route("/health", get(health))
                .route("/metrics", get(metrics))
                .with_state(state),
        )
        .layer(axum::middleware::from_fn(requests::client_ip))
        .layer(axum::middleware::from_fn_with_state(
            request_metrics,
            requests::detach,
        ))
        .layer(RequestBodyLimitLayer::new(25 * 1024 * 1024))
        .layer(cors())
        .layer(TraceLayer::new_for_http());

    let addr: SocketAddr = optional("BIND_ADDR")
        .unwrap_or_else(|| "0.0.0.0:8080".into())
        .parse()?;
    let listener = tokio::net::TcpListener::bind(addr).await?;
    tracing::info!(%addr, "crm-api listening");
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown())
    .await?;
    Ok(())
}

fn url_check(value: &str) -> anyhow::Result<()> {
    if value.starts_with("http://") || value.starts_with("https://") {
        Ok(())
    } else {
        anyhow::bail!("AUTH_PUBLIC_URL must be an absolute http(s) URL")
    }
}

/// Same CORS answer the Supabase gateway gave: any origin, the headers supabase-js sends.
fn cors() -> CorsLayer {
    let headers = [
        "authorization",
        "apikey",
        "content-type",
        "x-client-info",
        "x-supabase-api-version",
        "prefer",
        "range",
        "accept-profile",
        "content-profile",
        "x-request-id",
        "x-region",
        // Sent through the `voice` bridge to the built-in voice server.
        "idempotency-key",
        "x-org-id",
        "x-support-session",
    ];
    CorsLayer::new()
        .allow_origin(AllowOrigin::mirror_request())
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
            Method::HEAD,
            Method::OPTIONS,
        ])
        .allow_headers(AllowHeaders::list(
            headers.iter().map(|name| HeaderName::from_static(name)),
        ))
        .expose_headers([
            HeaderName::from_static("content-range"),
            HeaderName::from_static("x-supabase-api-version"),
            HeaderName::from_static("x-request-id"),
        ])
        .max_age(Duration::from_secs(7200))
}

async fn health(State(state): State<AppState>) -> Response {
    let db_ok = tokio::time::timeout(
        Duration::from_secs(2),
        sqlx::query("select 1").execute(&state.db.primary),
    )
    .await
    .is_ok_and(|result| result.is_ok());
    let status = if db_ok {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (
        status,
        Json(json!({ "ok": db_ok, "database": db_ok, "sockets": state.hub.open_sockets() })),
    )
        .into_response()
}

async fn metrics(State(state): State<AppState>) -> Response {
    let pool = &state.db.primary;
    let mut body = format!(
        "# TYPE crm_api_up gauge\ncrm_api_up 1\n\
         # TYPE crm_api_uptime_seconds counter\ncrm_api_uptime_seconds {}\n\
         # TYPE crm_api_realtime_sockets gauge\ncrm_api_realtime_sockets {}\n\
         # TYPE crm_api_db_pool_connections gauge\ncrm_api_db_pool_connections {}\n\
         # TYPE crm_api_db_pool_idle gauge\ncrm_api_db_pool_idle {}\n",
        state.started.elapsed().as_secs(),
        state.hub.open_sockets(),
        pool.size(),
        pool.num_idle(),
    );
    state.requests.render(&mut body);
    platform::outbound::render(&mut body);
    (
        [(
            axum::http::header::CONTENT_TYPE,
            "text/plain; version=0.0.4",
        )],
        body,
    )
        .into_response()
}

async fn shutdown() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            signal.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        () = ctrl_c => {},
        () = terminate => {},
    }
    tracing::info!("shutting down");
}
