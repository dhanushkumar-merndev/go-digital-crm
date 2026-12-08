//! `POST /rest/v1/rpc/{fn}`, the database call path behind ~420 call sites.
//!
//! Same contract as PostgREST: the JSON body's keys are the function's argument names,
//! values are converted with `json_to_record` (so uuids, enums, arrays and jsonb arrive
//! typed exactly as before), and the result is shaped by return type:
//! void -> 204, setof -> JSON array, anything else -> the single JSON value.

use std::fmt::Write as _;
use std::sync::Arc;

use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use bytes::Bytes;
use db::DbRole;
use serde_json::{Map, Value};
use sqlx::PgConnection;

use crate::catalog::{Arg, Catalog, Function};
use crate::error::GatewayError;

pub fn quote_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/// A resolved call: the function, its SQL and the bound JSON argument text.
pub struct Prepared {
    pub function: Arc<Function>,
    pub sql: String,
    pub args_json: Option<String>,
}

/// Resolves `name` and its named arguments against the catalog, as PostgREST did.
pub async fn prepare(
    catalog: &Catalog,
    name: &str,
    args: &Map<String, Value>,
) -> Result<Prepared, GatewayError> {
    let keys: Vec<&str> = args.keys().map(String::as_str).collect();
    let mut function = catalog
        .function(name)
        .await
        .ok_or_else(|| not_found(name, &keys, None))?;
    // A migration that adds or renames a parameter keeps the function's name, so the cached
    // copy still has the old list. Reload once before refusing the call (at most once every
    // few seconds, like a missing name).
    if function.bind(&keys).is_err() {
        if let Some(fresh) = catalog.reload_if_stale().await.functions.get(name).cloned() {
            function = fresh;
        }
    }
    let bound = function
        .bind(&keys)
        .map_err(|reason| not_found(name, &keys, Some(reason)))?;
    let sql = build_sql(&function, &bound);
    let args_json = (!bound.is_empty()).then(|| Value::Object(args.clone()).to_string());
    Ok(Prepared {
        function,
        sql,
        args_json,
    })
}

/// Calls `public.<name>` inside a transaction the caller already opened (with its role
/// and claims set). What `supabase.rpc(name, args)` did for the jobs and functions.
/// Returns the JSON result, `Value::Null` for a void function.
pub async fn call_in(
    conn: &mut PgConnection,
    catalog: &Catalog,
    role: DbRole,
    name: &str,
    args: &Map<String, Value>,
) -> Result<Value, GatewayError> {
    let prepared = prepare(catalog, name, args).await?;
    let mut query = sqlx::query_scalar::<_, Option<String>>(&prepared.sql);
    if let Some(args) = &prepared.args_json {
        query = query.bind(args.clone());
    }
    let text = query
        .fetch_one(conn)
        .await
        .map_err(|error| GatewayError::from_sqlx(&error, role))?;
    match text {
        None => Ok(Value::Null),
        Some(text) => serde_json::from_str(&text).map_err(|error| {
            GatewayError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "XX000",
                error.to_string(),
            )
        }),
    }
}

/// The SQL for one call. `$1` is the request body as `json` when there are arguments.
pub fn build_sql(function: &Function, args: &[&Arg]) -> String {
    let mut from = String::new();
    if args.is_empty() {
        let _ = write!(from, "public.{}() as _r", quote_ident(&function.name));
    } else {
        let definitions: Vec<String> = args
            .iter()
            .map(|arg| format!("{} {}", quote_ident(&arg.name), arg.ty))
            .collect();
        let calls: Vec<String> = args
            .iter()
            .map(|arg| format!("{0} := _a.{0}", quote_ident(&arg.name)))
            .collect();
        let _ = write!(
            from,
            "json_to_record($1::json) as _a({}) cross join lateral public.{}({}) as _r",
            definitions.join(", "),
            quote_ident(&function.name),
            calls.join(", ")
        );
    }
    if function.returns_void {
        format!("select null::text from {from}")
    } else if function.returns_set {
        format!("select coalesce(json_agg(_r), '[]'::json)::text from {from}")
    } else {
        format!("select to_json(_r)::text from {from}")
    }
}

/// Parses the request body into an object. An empty body is `{}`.
pub fn parse_body(body: &Bytes) -> Result<serde_json::Map<String, Value>, GatewayError> {
    if body.iter().all(u8::is_ascii_whitespace) {
        return Ok(serde_json::Map::new());
    }
    match serde_json::from_slice::<Value>(body) {
        Ok(Value::Object(map)) => Ok(map),
        Ok(_) => Err(GatewayError::new(
            StatusCode::BAD_REQUEST,
            "PGRST102",
            "All object keys must match",
        )),
        Err(error) => Err(GatewayError::new(
            StatusCode::BAD_REQUEST,
            "PGRST102",
            format!("Empty or invalid json: {error}"),
        )),
    }
}

pub fn not_found(name: &str, keys: &[&str], reason: Option<String>) -> GatewayError {
    let error = GatewayError::new(
        StatusCode::NOT_FOUND,
        "PGRST202",
        format!(
            "Could not find the function public.{name}({}) in the schema cache",
            keys.join(", ")
        ),
    );
    match reason {
        Some(reason) => error.with_details(reason),
        None => error,
    }
}

pub fn json_response(status: StatusCode, body: String) -> Response {
    let mut response = (status, body).into_response();
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    fn function(args: &[(&str, &str)], set: bool, void: bool) -> Function {
        Function {
            name: "get_leads".into(),
            args: args
                .iter()
                .map(|(name, ty)| Arg {
                    name: (*name).into(),
                    ty: (*ty).into(),
                })
                .collect(),
            defaults: 0,
            returns_set: set,
            returns_void: void,
            read_only: false,
        }
    }

    #[test]
    fn builds_calls_for_each_return_shape() {
        let f = function(&[("target_id", "uuid"), ("tags", "text[]")], false, false);
        let args: Vec<&Arg> = f.args.iter().collect();
        assert_eq!(
            build_sql(&f, &args),
            "select to_json(_r)::text from json_to_record($1::json) as _a(\"target_id\" uuid, \"tags\" text[]) \
             cross join lateral public.\"get_leads\"(\"target_id\" := _a.\"target_id\", \"tags\" := _a.\"tags\") as _r"
        );
        let f = function(&[], true, false);
        assert_eq!(
            build_sql(&f, &[]),
            "select coalesce(json_agg(_r), '[]'::json)::text from public.\"get_leads\"() as _r"
        );
        let f = function(&[], false, true);
        assert_eq!(
            build_sql(&f, &[]),
            "select null::text from public.\"get_leads\"() as _r"
        );
    }

    #[test]
    fn parses_bodies() {
        assert!(parse_body(&Bytes::from_static(b"")).unwrap().is_empty());
        assert_eq!(
            parse_body(&Bytes::from_static(br#"{"a":1}"#))
                .unwrap()
                .len(),
            1
        );
        assert!(parse_body(&Bytes::from_static(b"[1]")).is_err());
        assert!(parse_body(&Bytes::from_static(b"{")).is_err());
    }

    #[test]
    fn quotes_identifiers() {
        assert_eq!(quote_ident("a\"b"), "\"a\"\"b\"");
    }
}
