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

#[derive(Clone)]
pub struct GatewayState {
    pub db: Db,
    pub catalog: Arc<Catalog>,
    pub keys: ApiKeys,
    recent_writers: Arc<Mutex<HashMap<String, Instant>>>,
}

impl GatewayState {
    pub fn new(db: Db, catalog: Arc<Catalog>, keys: ApiKeys) -> Self {
        Self {
            db,
            catalog,
            keys,
            recent_writers: Arc::default(),
        }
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

async fn call_inner(
    state: &GatewayState,
    name: &str,
    headers: &HeaderMap,
    body: &Bytes,
) -> Result<Response, GatewayError> {
    let ctx = state.keys.resolve(headers)?;
    let map = rpc::parse_body(body)?;
    let prepared = rpc::prepare(&state.catalog, name, &map).await?;
    let function = &prepared.function;

    let read_only = function.read_only && state.db.replica.is_some();
    let mut tx = state
        .db
        .begin_as(&ctx, read_only, state.wrote_recently(&ctx))
        .await
        .map_err(|error| GatewayError::from_sqlx(&error, ctx.role))?;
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
