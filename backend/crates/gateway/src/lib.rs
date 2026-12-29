//! `/rest/v1`: database calls and the narrow table reads, in PostgREST's wire format.

pub mod catalog;
pub mod error;
pub mod rpc;
pub mod table;
pub mod token;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::Router;
use axum::extract::{Path, RawQuery, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use bytes::Bytes;
use db::{Db, RequestContext};
use serde_json::value::RawValue;
use sqlx::Row;

pub use catalog::Catalog;
pub use error::GatewayError;
pub use token::ApiKeys;

/// After a write, the same user's reads stay on the primary this long, so they always
/// see their own change even when a read copy lags.
const READ_YOUR_WRITES: Duration = Duration::from_secs(5);

/// The web server's per-request access check; limited on its own (see `gate_calls`).
const ACCESS_CHECK_FUNCTION: &str = "get_workspace_bootstrap";

fn is_access_check(function: Option<&str>) -> bool {
    function == Some(ACCESS_CHECK_FUNCTION)
}

#[derive(Clone)]
pub struct GatewayState {
    pub db: Db,
    pub catalog: Arc<Catalog>,
    pub keys: ApiKeys,
    recent_writers: Arc<Mutex<HashMap<String, Instant>>>,
    /// Per signed-in user: 20 calls a second, bursts of 60 (a page load fires a dozen).
    /// `GATEWAY_USER_RATE_PER_SECOND` / `GATEWAY_USER_BURST` change it; the stress stack
    /// raises it because its load tester shares a few accounts across hundreds of users.
    user_calls: Arc<platform::net::TokenBuckets>,
    /// Per signed-in user, for the access check alone (`get_workspace_bootstrap`). The web
    /// server runs it on every page load and every sidebar-link prefetch, with the user's
    /// token, so a page with a long sidebar spends dozens in a second. Counted on its own,
    /// prefetching cannot use up the allowance the page's data calls need. 100 a second,
    /// bursts of 400 (`GATEWAY_GATE_RATE_PER_SECOND` / `GATEWAY_GATE_BURST`).
    gate_calls: Arc<platform::net::TokenBuckets>,
    /// Per address for calls without a user token.
    anon_calls: Arc<platform::net::TokenBuckets>,
}

impl GatewayState {
    pub fn new(db: Db, catalog: Arc<Catalog>, keys: ApiKeys) -> Self {
        Self {
            db,
            catalog,
            keys,
            recent_writers: Arc::default(),
            user_calls: Arc::new(platform::net::TokenBuckets::new(
                env_rate("GATEWAY_USER_RATE_PER_SECOND", 20.0),
                env_rate("GATEWAY_USER_BURST", 60.0),
            )),
            gate_calls: Arc::new(platform::net::TokenBuckets::new(
                env_rate("GATEWAY_GATE_RATE_PER_SECOND", 100.0),
                env_rate("GATEWAY_GATE_BURST", 400.0),
            )),
            anon_calls: Arc::new(platform::net::TokenBuckets::new(
                env_rate("GATEWAY_ANON_RATE_PER_SECOND", 30.0),
                env_rate("GATEWAY_ANON_BURST", 60.0),
            )),
        }
    }

    /// Per-caller ceiling, checked before any database work. In memory per crm-api copy:
    /// a shared counter would cost a write on every call. Our own services (service role)
    /// and our own containers' addresses are not limited.
    fn admit(
        &self,
        ctx: &RequestContext,
        headers: &HeaderMap,
        function: Option<&str>,
    ) -> Result<(), GatewayError> {
        let outcome = match ctx.role {
            db::DbRole::ServiceRole => Ok(()),
            db::DbRole::Authenticated => match Self::subject(ctx) {
                Some(subject) if is_access_check(function) => self.gate_calls.take(&subject),
                Some(subject) => self.user_calls.take(&subject),
                None => Ok(()),
            },
            db::DbRole::Anon => {
                let ip = platform::net::client_ip_from_headers(headers)
                    .unwrap_or(platform::net::UNKNOWN_CLIENT);
                if platform::net::rate_limit_exempt(ip) {
                    Ok(())
                } else {
                    self.anon_calls.take(&ip.to_string())
                }
            }
        };
        outcome.map_err(|seconds| {
            GatewayError::new(
                StatusCode::TOO_MANY_REQUESTS,
                "PGRST429",
                "Too many requests. Try again shortly.",
            )
            .with_retry_after(seconds)
        })
    }

    fn subject(ctx: &RequestContext) -> Option<String> {
        serde_json::from_str::<serde_json::Value>(&ctx.claims)
            .ok()?
            .get("sub")?
            .as_str()
            .map(str::to_owned)
    }

    fn wrote_recently(&self, ctx: &RequestContext) -> bool {
        if self.db.replica.is_none() {
            return false;
        }
        let (Some(subject), Ok(writers)) = (Self::subject(ctx), self.recent_writers.lock()) else {
            return false;
        };
        writers
            .get(&subject)
            .is_some_and(|at| at.elapsed() < READ_YOUR_WRITES)
    }

    fn mark_write(&self, ctx: &RequestContext) {
        if self.db.replica.is_none() {
            return;
        }
        if let (Some(subject), Ok(mut writers)) = (Self::subject(ctx), self.recent_writers.lock()) {
            if writers.len() > 10_000 {
                writers.retain(|_, at| at.elapsed() < READ_YOUR_WRITES);
            }
            writers.insert(subject, Instant::now());
        }
    }
}

pub fn router(state: GatewayState) -> Router {
    Router::new()
        .route("/rpc/{name}", post(call_function))
        .route(
            "/{table}",
            get(read_table).head(read_table).fallback(writes_refused),
        )
        .with_state(state)
}

async fn writes_refused() -> Response {
    GatewayError::new(
        StatusCode::METHOD_NOT_ALLOWED,
        "PGRST117",
        "Table writes go through database functions",
    )
    .into_response()
}

async fn call_function(
    State(state): State<GatewayState>,
    Path(name): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    match call_inner(&state, &name, &headers, &body).await {
        Ok(response) => response,
        Err(error) => error.into_response(),
    }
}

#[derive(Debug, PartialEq, Eq)]
struct SupportCall<'a> {
    session: &'a str,
    area: &'a str,
}

/// `x-support-session: <session id>:<area>`, sent only from the Super Admin's support
/// workspace. A malformed value is refused, never ignored: the caller meant a dealership.
fn support_call(headers: &HeaderMap) -> Result<Option<SupportCall<'_>>, GatewayError> {
    let Some(value) = headers.get("x-support-session") else {
        return Ok(None);
    };
    value
        .to_str()
        .ok()
        .and_then(|text| text.split_once(':'))
        .filter(|(session, area)| {
            session.len() == 36
                && session.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
                && (1..=30).contains(&area.len())
                && area.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
        })
        .map(|(session, area)| Some(SupportCall { session, area }))
        .ok_or_else(|| GatewayError::new(StatusCode::FORBIDDEN, "42501", "SUPPORT_CALL_DENIED"))
}

async fn call_inner(
    state: &GatewayState,
    name: &str,
    headers: &HeaderMap,
    body: &Bytes,
) -> Result<Response, GatewayError> {
    let ctx = state.keys.resolve(headers)?;
    state.admit(&ctx, headers, Some(name))?;
    let map = rpc::parse_body(body)?;
    let prepared = rpc::prepare(&state.catalog, name, &map).await?;
    let function = &prepared.function;

    let read_only = function.read_only && state.db.replica.is_some();
    let mut tx = state
        .db
        .begin_as(&ctx, read_only, state.wrote_recently(&ctx))
        .await
        .map_err(|error| GatewayError::from_sqlx(&error, ctx.role))?;
    // Work inside an accepted support session: the database checks the session, the area and
    // this function, records a change, and only then does the call see the dealership.
    if let Some(call) = support_call(headers)? {
        sqlx::query("select public.enter_support_call($1::uuid, $2, $3)")
            .bind(call.session)
            .bind(call.area)
            .bind(name)
            .execute(&mut *tx)
            .await
            .map_err(|error| GatewayError::from_sqlx(&error, ctx.role))?;
    }
    let mut query = sqlx::query_scalar::<_, Option<String>>(&prepared.sql);
    if let Some(args) = &prepared.args_json {
        query = query.bind(args.clone());
    }
    let started = Instant::now();
    let result = query
        .fetch_one(&mut *tx)
        .await
        .map_err(|error| GatewayError::from_sqlx(&error, ctx.role))?;
    tx.commit()
        .await
        .map_err(|error| GatewayError::from_sqlx(&error, ctx.role))?;
    let elapsed = started.elapsed();
    if elapsed > Duration::from_millis(1500) {
        tracing::warn!(function = name, ms = elapsed.as_millis() as u64, "slow rpc");
    }
    if !function.read_only {
        state.mark_write(&ctx);
    }
    if function.returns_void {
        return Ok(StatusCode::NO_CONTENT.into_response());
    }
    Ok(rpc::json_response(
        StatusCode::OK,
        result.unwrap_or_else(|| "null".to_owned()),
    ))
}

async fn read_table(
    State(state): State<GatewayState>,
    Path(table): Path<String>,
    method: Method,
    RawQuery(raw_query): RawQuery,
    headers: HeaderMap,
) -> Response {
    match read_inner(
        &state,
        &table,
        method == Method::HEAD,
        raw_query.as_deref(),
        &headers,
    )
    .await
    {
        Ok(response) => response,
        Err(error) => error.into_response(),
    }
}

fn header_contains(headers: &HeaderMap, name: header::HeaderName, needle: &str) -> bool {
    headers
        .get_all(name)
        .iter()
        .any(|value| value.to_str().is_ok_and(|text| text.contains(needle)))
}

async fn read_inner(
    state: &GatewayState,
    table: &str,
    head: bool,
    raw_query: Option<&str>,
    headers: &HeaderMap,
) -> Result<Response, GatewayError> {
    if !catalog::READABLE_TABLES.contains(&table) {
        return Err(GatewayError::new(
            StatusCode::NOT_FOUND,
            "PGRST205",
            format!("Could not find the table 'public.{table}' in the schema cache"),
        ));
    }
    let ctx = state.keys.resolve(headers)?;
    state.admit(&ctx, headers, None)?;
    let snapshot = state.catalog.snapshot();
    let columns = snapshot
        .tables
        .get(table)
        .ok_or_else(|| GatewayError::new(StatusCode::NOT_FOUND, "PGRST205", "table not loaded"))?;
    let pairs: Vec<(String, String)> =
        url::form_urlencoded::parse(raw_query.unwrap_or("").as_bytes())
            .into_owned()
            .collect();
    let parsed = table::parse(&pairs, columns)?;
    let want_count = header_contains(headers, header::HeaderName::from_static("prefer"), "count=");
    let want_object = header_contains(headers, header::ACCEPT, "application/vnd.pgrst.object+json");

    let to_error = |error: sqlx::Error| GatewayError::from_sqlx(&error, ctx.role);
    let mut tx = state
        .db
        .begin_as(&ctx, true, state.wrote_recently(&ctx))
        .await
        .map_err(to_error)?;
    let rows_sql = parsed.rows_sql(table);
    let mut query = sqlx::query(&rows_sql);
    for param in &parsed.params {
        query = match param {
            table::Param::Text(value) => query.bind(value.clone()),
            table::Param::List(values) => query.bind(values.clone()),
        };
    }
    let row = query.fetch_one(&mut *tx).await.map_err(to_error)?;
    let body: String = row.try_get(0).map_err(to_error)?;
    let returned: i64 = row.try_get(1).map_err(to_error)?;
    let total = if want_count {
        let count_sql = parsed.count_sql(table);
        let mut query = sqlx::query_scalar::<_, i64>(&count_sql);
        for param in &parsed.params {
            query = match param {
                table::Param::Text(value) => query.bind(value.clone()),
                table::Param::List(values) => query.bind(values.clone()),
            };
        }
        Some(query.fetch_one(&mut *tx).await.map_err(to_error)?)
    } else {
        None
    };
    tx.commit().await.map_err(to_error)?;

    let total_text = total.map_or_else(|| "*".to_owned(), |total| total.to_string());
    let range = if returned == 0 {
        format!("*/{total_text}")
    } else {
        format!(
            "{}-{}/{total_text}",
            parsed.offset,
            parsed.offset + returned as u64 - 1
        )
    };

    let body = if want_object {
        if returned != 1 {
            return Err(GatewayError::new(
                StatusCode::NOT_ACCEPTABLE,
                "PGRST116",
                "JSON object requested, multiple (or no) rows returned",
            )
            .with_details(format!("The result contains {returned} rows")));
        }
        let rows: Vec<Box<RawValue>> = serde_json::from_str(&body).map_err(|error| {
            GatewayError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "XX000",
                error.to_string(),
            )
        })?;
        rows.into_iter()
            .next()
            .map(|row| row.get().to_owned())
            .unwrap_or_else(|| "null".into())
    } else {
        body
    };

    let mut response = rpc::json_response(StatusCode::OK, if head { String::new() } else { body });
    if let Ok(value) = HeaderValue::from_str(&range) {
        response.headers_mut().insert(header::CONTENT_RANGE, value);
    }
    Ok(response)
}

/// A positive number from the environment, else `default`.
fn env_rate(name: &str, default: f64) -> f64 {
    std::env::var(name)
        .ok()
        .and_then(|value| value.trim().parse::<f64>().ok())
        .filter(|value| value.is_finite() && *value > 0.0)
        .unwrap_or(default)
}

#[cfg(test)]
mod limit_tests {
    use super::*;

    #[test]
    fn only_the_access_check_uses_its_own_allowance() {
        assert!(is_access_check(Some("get_workspace_bootstrap")));
        assert!(!is_access_check(Some("get_lead_workspace_page_v2")));
        assert!(!is_access_check(Some("get_workspace_bootstrap_v2")));
        // Table reads pass no function name.
        assert!(!is_access_check(None));
    }

    #[test]
    fn spending_one_allowance_leaves_the_other_untouched() {
        let data = platform::net::TokenBuckets::new(20.0, 60.0);
        let gate = platform::net::TokenBuckets::new(100.0, 400.0);
        // A page with a long sidebar: hundreds of access checks in a moment.
        for _ in 0..400 {
            assert!(gate.take("user-1").is_ok());
        }
        assert!(gate.take("user-1").is_err());
        // The page's own data calls still go through.
        for _ in 0..60 {
            assert!(data.take("user-1").is_ok());
        }
    }
}

#[cfg(test)]
mod support_tests {
    use super::*;

    fn with(value: &'static str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert("x-support-session", header::HeaderValue::from_static(value));
        headers
    }

    #[test]
    fn a_support_header_is_read_whole_or_refused() {
        assert!(matches!(support_call(&HeaderMap::new()), Ok(None)));
        let headers = with("0b8f7b1e-5a51-4b5e-9d0e-0d7c1a2b3c4d:custom_fields");
        let call = support_call(&headers).ok().flatten().unwrap();
        assert_eq!(call.session, "0b8f7b1e-5a51-4b5e-9d0e-0d7c1a2b3c4d");
        assert_eq!(call.area, "custom_fields");
        for bad in [
            "",
            "custom_fields",
            "0b8f7b1e-5a51-4b5e-9d0e-0d7c1a2b3c4d",
            "0b8f7b1e-5a51-4b5e-9d0e-0d7c1a2b3c4d:",
            "0b8f7b1e-5a51-4b5e-9d0e-0d7c1a2b3c4d:Teams",
            "not-a-session:teams",
        ] {
            assert!(support_call(&with(bad)).is_err(), "{bad}");
        }
    }
}
