//! What the ported functions share beyond `kit`: the generic-500 error, the audit insert
//! the TS wrote with `admin.from('audit_logs').insert`, and the body and env readers.

use axum::http::{HeaderMap, header};
use axum::response::Response;
use gateway::GatewayError;
use platform::envelope::RequestId;
use serde_json::Value;
use uuid::Uuid;

use crate::FnState;
use crate::check;
use crate::core::service_tx;

/// Anything that ends in the function's generic 500 (the TS `catch`).
#[derive(Debug)]
pub(crate) struct Broken;

impl From<sqlx::Error> for Broken {
    fn from(_: sqlx::Error) -> Self {
        Broken
    }
}

impl From<GatewayError> for Broken {
    fn from(_: GatewayError) -> Self {
        Broken
    }
}

pub(crate) type Outcome500 = Result<Response, Broken>;

/// `a ?? b` over environment variables: an empty value still counts as set.
pub(crate) fn env_first(names: &[&str]) -> Option<String> {
    names.iter().find_map(|name| std::env::var(name).ok())
}

/// `publicEdgeBaseUrl`.
pub(crate) fn public_edge_base_url() -> String {
    let base = env_first(&["PUBLIC_EDGE_FUNCTION_BASE_URL"]).unwrap_or_else(|| {
        format!(
            "{}/functions/v1",
            env_first(&["SUPABASE_URL"]).unwrap_or_default()
        )
    });
    base.trim_end_matches('/').to_owned()
}

/// `Number(request.headers.get('content-length') ?? '0')` above the limit.
pub(crate) fn declared_too_large(headers: &HeaderMap, limit: usize) -> bool {
    let declared = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("0");
    check::js_number(&Value::String(declared.to_owned()))
        .is_some_and(|length| length.is_finite() && length > limit as f64)
}

/// `await request.text()` then `JSON.parse`: the text decoder replaces bad bytes and
/// drops a leading BOM. `Err(true)` is a body over the limit, `Err(false)` bad JSON.
pub(crate) fn parse_text_body(body: &[u8], limit: usize) -> Result<Value, bool> {
    let text = String::from_utf8_lossy(body);
    if text.len() > limit {
        return Err(true);
    }
    serde_json::from_str(text.strip_prefix('\u{FEFF}').unwrap_or(&text)).map_err(|_| false)
}

pub(crate) async fn audit(
    state: &FnState,
    organization_id: &str,
    actor_id: Uuid,
    action: &str,
    resource: (&str, &str),
    request_id: &RequestId,
    metadata: Value,
) {
    let write = async {
        let mut tx = service_tx(state).await?;
        sqlx::query(
            "insert into public.audit_logs \
               (organization_id, actor_id, action, resource_type, resource_id, request_id, metadata) \
             values ($1::uuid, $2, $3, $4, $5, $6::uuid, $7)",
        )
        .bind(organization_id)
        .bind(actor_id)
        .bind(action)
        .bind(resource.0)
        .bind(resource.1)
        .bind(&request_id.0)
        .bind(metadata)
        .execute(&mut *tx)
        .await?;
        tx.commit().await
    };
    // The TS ignored a failed audit insert; the change it records is already committed.
    if let Err(error) = write.await {
        tracing::warn!(%error, action, "audit insert failed");
    }
}

/// `new URL(request.url).searchParams.get(name)`.
pub(crate) fn query_param(query: Option<&str>, name: &str) -> Option<String> {
    let url = reqwest::Url::parse(&format!("http://local/?{}", query.unwrap_or(""))).ok()?;
    url.query_pairs()
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.into_owned())
}
