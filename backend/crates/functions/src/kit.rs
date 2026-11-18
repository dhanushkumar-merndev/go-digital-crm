//! What every ported function shares: the `_shared/http.ts` envelope, the caller's
//! database calls (`authenticatedClient(request).rpc`), the service calls
//! (`serviceClient().rpc`) and the `auth.getUser()` check.

use std::future::Future;
use std::sync::Arc;

use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::Response;
use bytes::Bytes;
use db::RequestContext;
use gateway::GatewayError;
use platform::envelope::{RequestId, json_response};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::{FnRequest, FnState, Handler};

/// Wraps an async fn as a [`Handler`].
pub fn handler<F, Fut>(f: F) -> Handler
where
    F: Fn(FnState, FnRequest) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Response> + Send + 'static,
{
    Arc::new(move |state, request| Box::pin(f(state, request)))
}

/// `success(data, requestId, status)`.
pub fn ok(data: Value, status: StatusCode, request_id: &RequestId) -> Response {
    json_response(
        status,
        &json!({ "ok": true, "data": data, "error": null, "request_id": request_id.0 }),
    )
}

/// `failure(code, message, requestId, status)`.
pub fn fail(code: &str, message: &str, status: StatusCode, request_id: &RequestId) -> Response {
    fail_with(code, message, status, request_id, None)
}

pub fn fail_with(
    code: &str,
    message: &str,
    status: StatusCode,
    request_id: &RequestId,
    details: Option<Value>,
) -> Response {
    let mut error = json!({ "code": code, "message": message });
    if let (Some(details), Value::Object(object)) = (details, &mut error) {
        object.insert("details".into(), details);
    }
    json_response(
        status,
        &json!({ "ok": false, "data": null, "error": error, "request_id": request_id.0 }),
    )
}

/// The 405 every POST-only function answers.
pub fn post_only(request: &FnRequest, request_id: &RequestId) -> Option<Response> {
    (request.method != Method::POST).then(|| {
        fail(
            "METHOD_NOT_ALLOWED",
            "Only POST is supported.",
            StatusCode::METHOD_NOT_ALLOWED,
            request_id,
        )
    })
}

/// `request.headers.get('x-request-id') ?? crypto.randomUUID()`: the older functions take
/// the header as sent, without the UUID check `_shared/http.ts` added later.
pub fn raw_request_id(headers: &HeaderMap) -> RequestId {
    headers
        .get("x-request-id")
        .and_then(|value| value.to_str().ok())
        .map(|value| RequestId(value.to_owned()))
        .unwrap_or_else(RequestId::new)
}

/// `await request.json()`. `None` is what made the TS throw.
pub fn json_body(body: &Bytes) -> Option<Value> {
    serde_json::from_slice(body).ok()
}

/// The caller's context. Protected functions always have one (the dispatcher refused the
/// request otherwise); a public function called without a token runs as `anon`, which is
/// what `authenticatedClient` did with an empty `Authorization` header.
pub fn caller(request: &FnRequest) -> RequestContext {
    request.ctx.clone().unwrap_or_else(RequestContext::anon)
}

fn args(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(map) => map,
        _ => Map::new(),
    }
}

/// `supabase.rpc(name, args)` as `ctx`, in its own transaction, committed on success.
pub async fn rpc_as(
    state: &FnState,
    ctx: &RequestContext,
    name: &str,
    arguments: Value,
) -> Result<Value, GatewayError> {
    let mut tx = state
        .db
        .begin_as(ctx, false, true)
        .await
        .map_err(|error| GatewayError::from_sqlx(&error, ctx.role))?;
    let value =
        gateway::rpc::call_in(&mut tx, &state.catalog, ctx.role, name, &args(arguments)).await?;
    tx.commit()
        .await
        .map_err(|error| GatewayError::from_sqlx(&error, ctx.role))?;
    Ok(value)
}

/// `authenticatedClient(request).rpc(name, args)`.
pub async fn rpc(
    state: &FnState,
    request: &FnRequest,
    name: &str,
    arguments: Value,
) -> Result<Value, GatewayError> {
    rpc_as(state, &caller(request), name, arguments).await
}

/// `serviceClient().rpc(name, args)`.
pub async fn service_rpc(
    state: &FnState,
    name: &str,
    arguments: Value,
) -> Result<Value, GatewayError> {
    rpc_as(state, &RequestContext::service(), name, arguments).await
}

/// `client.rpc('get_access_context')`, `None` on any error (the TS ignored the error and
/// read `data` as null).
pub async fn access_context(state: &FnState, request: &FnRequest) -> Option<Map<String, Value>> {
    match rpc(state, request, "get_access_context", json!({})).await {
        Ok(Value::Object(context)) => Some(context),
        _ => None,
    }
}

pub fn text<'a>(object: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    object.get(key).and_then(Value::as_str)
}

/// `client.auth.getUser()`: the token verifies, its session still exists and the user is
/// there. `None` is `auth.user === null`.
pub async fn auth_user(state: &FnState, request: &FnRequest) -> Option<AuthUser> {
    let token = auth::bearer(&request.headers)?;
    let user = state.auth.get_user(Some(token)).await.ok()?;
    let id = user
        .get("id")
        .and_then(Value::as_str)
        .and_then(|id| Uuid::parse_str(id).ok())?;
    Some(AuthUser { id, user })
}

pub struct AuthUser {
    pub id: Uuid,
    pub user: Value,
}

/// `verifiedUserId`: the `sub` of the already verified token, no Auth round trip.
pub fn verified_user_id(request: &FnRequest) -> Option<Uuid> {
    let ctx = request.ctx.as_ref()?;
    let claims: Value = serde_json::from_str(&ctx.claims).ok()?;
    let subject = claims.get("sub").and_then(Value::as_str)?;
    crate::check::is_uuid(subject)
        .then(|| Uuid::parse_str(subject).ok())
        .flatten()
}

/// `new Date().toISOString()`.
pub fn iso(time: chrono::DateTime<chrono::Utc>) -> String {
    time.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}
