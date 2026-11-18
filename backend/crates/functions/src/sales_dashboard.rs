//! `supabase/functions/sales-consultant-dashboard`: the cached dashboard bundle, the live
//! task-due alert attached after the cache read, and presigned vehicle images that are
//! never cached. Same shapes (numbers coerced, unknown keys dropped, list limits), codes,
//! messages and statuses.

use axum::http::{HeaderValue, StatusCode};
use axum::response::Response;
use platform::s3::Method;
use serde_json::{Map, Value, json};
use sqlx::Row;
use std::time::Instant;
use uuid::Uuid;

use crate::cache::{self, ReadInput};
use crate::check::{self, Checked, Invalid};
use crate::core::{service_tx, unauthenticated};
use crate::kit::{self, fail, fail_with, json_body, ok, post_only, rpc, text, verified_user_id};
use crate::{FnRequest, FnState, Registry};

pub fn register(registry: &mut Registry) {
    registry.register(
        "sales-consultant-dashboard",
        kit::handler(sales_consultant_dashboard),
    );
}

const RESOURCE: &str = "sales-consultant-dashboard";
const CACHE_TTL_SECONDS: i32 = 30 * 60;
/// 3: entries carry a data version.
const CACHE_SCHEMA_VERSION: i64 = 3;
const RESPONSE_VERSION: f64 = 2.0;
const TIMEZONE: &str = "Asia/Kolkata";
const METRICS: &[&str] = &[
    "leads_assigned_today",
    "hot_leads",
    "followups_today",
    "calls_pending",
    "test_drives_today",
    "quotations_pending",
    "bookings_month",
    "target_achievement",
];

fn number(object: &Map<String, Value>, key: &str) -> Checked<Value> {
    check::coerced_number(check::required(object, key)?).map(check::js_value)
}

fn string(object: &Map<String, Value>, key: &str) -> Checked<Value> {
    Ok(Value::String(
        check::required(object, key)?
            .as_str()
            .ok_or(Invalid)?
            .to_owned(),
    ))
}

fn nullable_uuid(object: &Map<String, Value>, key: &str) -> Checked<Value> {
    match check::required(object, key)? {
        Value::Null => Ok(Value::Null),
        value => check::uuid(value).map(Value::String),
    }
}

fn list<'a>(object: &'a Map<String, Value>, key: &str, max: usize) -> Checked<&'a Vec<Value>> {
    let items = check::required(object, key)?.as_array().ok_or(Invalid)?;
    (items.len() <= max).then_some(items).ok_or(Invalid)
}

fn shaped_list(
    object: &Map<String, Value>,
    key: &str,
    max: usize,
    item: fn(&Value) -> Checked<Value>,
) -> Checked<Value> {
    list(object, key, max)?
        .iter()
        .map(item)
        .collect::<Checked<Vec<_>>>()
        .map(Value::Array)
}

fn metric(value: &Value) -> Checked<Value> {
    let object = check::object(value)?;
    Ok(json!({
        "value": number(object, "value")?,
        "change": number(object, "change")?,
        "comparison": string(object, "comparison")?,
    }))
}

fn count_item(value: &Value) -> Checked<Value> {
    let object = check::object(value)?;
    Ok(json!({ "key": string(object, "key")?, "value": number(object, "value")? }))
}

fn pipeline_item(value: &Value) -> Checked<Value> {
    let object = check::object(value)?;
    Ok(json!({ "name": string(object, "name")?, "value": number(object, "value")? }))
}

fn top_model(value: &Value) -> Checked<Value> {
    let object = check::object(value)?;
    Ok(json!({
        "model_id": nullable_uuid(object, "model_id")?,
        "name": string(object, "name")?,
        "bookings": number(object, "bookings")?,
        "change": number(object, "change")?,
        "available_stock": number(object, "available_stock")?,
        "image_object_file_id": nullable_uuid(object, "image_object_file_id")?,
    }))
}

fn header_fields(object: &Map<String, Value>, out: &mut Map<String, Value>) -> Checked<()> {
    out.insert(
        "organization_id".into(),
        Value::String(check::uuid_field(object, "organization_id")?),
    );
    for key in ["generated_at", "local_date", "timezone"] {
        out.insert(key.into(), string(object, key)?);
    }
    Ok(())
}

/// `dashboardSummaryShape.parse`.
fn summary_shape(value: &Value) -> Checked<Map<String, Value>> {
    let object = check::object(value)?;
    let mut out = Map::new();
    header_fields(object, &mut out)?;
    let metrics = check::object(check::required(object, "metrics")?)?;
    let mut shaped = Map::new();
    for key in METRICS {
        shaped.insert((*key).into(), metric(check::required(metrics, key)?)?);
    }
    out.insert("metrics".into(), Value::Object(shaped));
    out.insert(
        "attention".into(),
        shaped_list(object, "attention", 5, count_item)?,
    );
    out.insert(
        "pipeline".into(),
        shaped_list(object, "pipeline", 5, pipeline_item)?,
    );
    out.insert(
        "top_models".into(),
        shaped_list(object, "top_models", 5, top_model)?,
    );
    out.insert(
        "alerts".into(),
        shaped_list(object, "alerts", 5, count_item)?,
    );
    Ok(out)
}

/// `dashboardLiveShape.parse`.
fn live_shape(value: &Value) -> Checked<Map<String, Value>> {
    let object = check::object(value)?;
    let mut out = Map::new();
    header_fields(object, &mut out)?;
    out.insert(
        "schedule".into(),
        Value::Array(list(object, "schedule", 50)?.clone()),
    );
    out.insert(
        "recent_leads".into(),
        Value::Array(list(object, "recent_leads", 5)?.clone()),
    );
    Ok(out)
}

/// `dashboardShape.parse`: the summary plus the live lists.
fn dashboard_shape(value: &Value) -> Checked<Map<String, Value>> {
    let object = check::object(value)?;
    let mut out = summary_shape(value)?;
    out.insert(
        "schedule".into(),
        Value::Array(list(object, "schedule", 50)?.clone()),
    );
    out.insert(
        "recent_leads".into(),
        Value::Array(list(object, "recent_leads", 5)?.clone()),
    );
    Ok(out)
}

/// `workspaceBootstrapShape` plus the subject and `lead.view` checks.
fn bootstrap_ok(value: &Value, user_id: &str) -> Option<(String, String)> {
    let object = value.as_object()?;
    (text(object, "destination")? == "CRM").then_some(())?;
    (text(object, "role_key")? == "sales-consultant").then_some(())?;
    let subject = check::uuid_field(object, "user_id").ok()?;
    let organization_id = check::uuid_field(object, "organization_id").ok()?;
    let scope_key = check::string_field(object, "scope_key", false, 1, usize::MAX).ok()?;
    let permissions = object.get("permissions")?.as_array()?;
    let permissions: Vec<&str> = permissions
        .iter()
        .map(Value::as_str)
        .collect::<Option<_>>()?;
    (subject == user_id && permissions.contains(&"lead.view"))
        .then_some((organization_id, scope_key))
}

#[derive(Debug)]
enum LoadError {
    /// `SalesDashboardAccessError`: answered as 403.
    Access,
    /// Anything else: the 502.
    Failed,
}

fn shape_failed(_: Invalid) -> LoadError {
    LoadError::Failed
}

async fn load_task_due_count(state: &FnState, request: &FnRequest) -> Result<i64, LoadError> {
    match rpc(
        state,
        request,
        "get_sales_consultant_task_due_count",
        json!({ "target_timezone": TIMEZONE }),
    )
    .await
    {
        Ok(value) => check::coerced_int(&value, 0, i64::MAX).map_err(shape_failed),
        // Rolling compatibility while the function is missing; never for other errors.
        Err(error) if matches!(error.code.as_str(), "PGRST202" | "42883") => {
            let page = rpc(
                state,
                request,
                "get_task_workspace_page",
                json!({
                    "target_search": "",
                    "target_status": "TODAY",
                    "target_priority": "ALL",
                    "target_page": 1,
                    "target_page_size": 25,
                    "target_sort": "due:asc",
                    "target_timezone": TIMEZONE,
                }),
            )
            .await
            .map_err(|_| LoadError::Access)?;
            let today = page
                .get("kpis")
                .and_then(|kpis| kpis.get("today"))
                .ok_or(LoadError::Failed)?;
            check::coerced_int(today, 0, i64::MAX).map_err(shape_failed)
        }
        Err(_) => Err(LoadError::Access),
    }
}

async fn load_dashboard(
    state: &FnState,
    request: &FnRequest,
    organization_id: &str,
) -> Result<Value, LoadError> {
    let (summary, live) = tokio::join!(
        rpc(
            state,
            request,
            "get_sales_consultant_dashboard_summary",
            json!({ "target_timezone": TIMEZONE }),
        ),
        rpc(
            state,
            request,
            "get_sales_consultant_dashboard_live",
            json!({ "target_timezone": TIMEZONE }),
        ),
    );
    let summary = summary.map_err(|_| LoadError::Access)?;
    let summary = summary_shape(&summary).map_err(shape_failed)?;
    let live = live.map_err(|_| LoadError::Access)?;
    let live = live_shape(&live).map_err(shape_failed)?;
    if text(&live, "organization_id") != Some(organization_id) {
        return Err(LoadError::Access);
    }
    let mut merged = summary;
    for key in ["generated_at", "schedule", "recent_leads"] {
        if let Some(value) = live.get(key) {
            merged.insert(key.into(), value.clone());
        }
    }
    dashboard_shape(&Value::Object(merged))
        .map(Value::Object)
        .map_err(shape_failed)
}

/// `attachInventoryImages`. The shape check is outside the try (a mismatch is the 502);
/// an image failure only nulls the images.
async fn attach_inventory_images(state: &FnState, raw: &Value) -> Result<Value, LoadError> {
    let mut dashboard = dashboard_shape(raw).map_err(shape_failed)?;
    let models = dashboard
        .get("top_models")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut ids: Vec<Uuid> = Vec::new();
    for id in models
        .iter()
        .filter_map(|model| model.get("image_object_file_id").and_then(Value::as_str))
        .filter_map(|id| Uuid::parse_str(id).ok())
    {
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    let signed = if ids.is_empty() {
        Vec::new()
    } else {
        let organization_id = text(&dashboard, "organization_id")
            .and_then(|id| Uuid::parse_str(id).ok())
            .unwrap_or_default();
        sign_images(state, organization_id, &ids)
            .await
            .unwrap_or_default()
    };
    let models = models
        .into_iter()
        .map(|mut model| {
            let url = model
                .get("image_object_file_id")
                .and_then(Value::as_str)
                .and_then(|id| signed.iter().find(|(file, _)| file == id))
                .map_or(Value::Null, |(_, url)| Value::String(url.clone()));
            if let Value::Object(object) = &mut model {
                object.insert("image_url".into(), url);
            }
            model
        })
        .collect();
    dashboard.insert("top_models".into(), Value::Array(models));
    Ok(Value::Object(dashboard))
}

async fn sign_images(
    state: &FnState,
    organization_id: Uuid,
    ids: &[Uuid],
) -> Result<Vec<(String, String)>, ()> {
    let presigner = state.presigner.as_ref().ok_or(())?;
    let mut tx = service_tx(state).await.map_err(|_| ())?;
    let rows = sqlx::query(
        "select id, bucket, object_key, mime_type from public.object_files \
         where organization_id = $1 and id = any($2) and deleted_at is null",
    )
    .bind(organization_id)
    .bind(ids)
    .fetch_all(&mut *tx)
    .await
    .map_err(|_| ())?;
    tx.commit().await.map_err(|_| ())?;
    rows.iter()
        .map(|row| {
            let id: Uuid = row.try_get("id").map_err(|_| ())?;
            let bucket: String = row.try_get("bucket").map_err(|_| ())?;
            let key: String = row.try_get("object_key").map_err(|_| ())?;
            let mime: String = row.try_get("mime_type").map_err(|_| ())?;
            let url = presigner.presign(
                Method::Get,
                Some(&bucket),
                &key,
                5 * 60,
                &[("response-content-type", mime.as_str())],
            );
            Ok((id.to_string(), url))
        })
        .collect()
}

fn denied(request_id: &platform::envelope::RequestId) -> Response {
    fail(
        "PERMISSION_DENIED",
        "Dashboard access is not available.",
        StatusCode::FORBIDDEN,
        request_id,
    )
}

fn failed(request_id: &platform::envelope::RequestId) -> Response {
    fail(
        "SALES_DASHBOARD_FAILED",
        "The Sales Consultant dashboard could not be loaded.",
        StatusCode::BAD_GATEWAY,
        request_id,
    )
}

fn load_failure(error: LoadError, request_id: &platform::envelope::RequestId) -> Response {
    match error {
        LoadError::Access => denied(request_id),
        LoadError::Failed => failed(request_id),
    }
}

/// `{ manual_refresh?: boolean = false, response_version?: 2 }`.
fn body_input(body: &Value) -> Checked<(bool, bool)> {
    let object = check::object(body)?;
    let manual_refresh = check::boolean_or(object, "manual_refresh", false)?;
    let task_alerts = match object.get("response_version") {
        None => false,
        Some(value) => (value.as_f64() == Some(RESPONSE_VERSION))
            .then_some(true)
            .ok_or(Invalid)?,
    };
    Ok((manual_refresh, task_alerts))
}

async fn sales_consultant_dashboard(state: FnState, request: FnRequest) -> Response {
    let started = Instant::now();
    let request_id = request.request_id.clone();
    if let Some(response) = post_only(&request, &request_id) {
        return response;
    }
    let Some(body) = json_body(&request.body) else {
        return failed(&request_id);
    };
    let Ok((manual_refresh, task_alerts)) = body_input(&body) else {
        return fail(
            "INVALID_PAYLOAD",
            "The dashboard request is invalid.",
            StatusCode::UNPROCESSABLE_ENTITY,
            &request_id,
        );
    };
    if auth::bearer(&request.headers).is_none() {
        return unauthenticated(&request_id);
    }
    let Some(user_id) = verified_user_id(&request) else {
        return unauthenticated(&request_id);
    };
    let user_id = user_id.to_string();
    let authenticated = Instant::now();

    let budget_future = async {
        if manual_refresh {
            cache::enforce_manual_refresh(&state, &user_id, RESOURCE).await
        } else {
            cache::manual_refresh_status(&state, &user_id, RESOURCE).await
        }
    };
    let (budget, bootstrap, cache_context) = tokio::join!(
        budget_future,
        rpc(&state, &request, "get_workspace_bootstrap", json!({})),
        rpc(
            &state,
            &request,
            "get_workspace_cache_context",
            json!({ "target_resource_key": "tenant-dashboard" }),
        ),
    );
    if manual_refresh && !budget.allowed {
        return fail_with(
            "MANUAL_REFRESH_LIMITED",
            "Refresh limit reached for this dashboard.",
            StatusCode::TOO_MANY_REQUESTS,
            &request_id,
            Some(json!({ "retry_after_ms": budget.retry_after_ms })),
        );
    }
    let Ok(bootstrap) = bootstrap else {
        return denied(&request_id);
    };
    let Some((organization_id, scope_key)) = bootstrap_ok(&bootstrap, &user_id) else {
        return denied(&request_id);
    };
    let version = cache_context.ok().and_then(|context| {
        let object = context.as_object()?;
        check::coerced_int(object.get("version")?, 1, i64::MAX).ok()
    });
    let Some(version) = version else {
        return denied(&request_id);
    };
    let accessed = Instant::now();

    // The live task count is independent of the cached bundle; it runs beside the read.
    let task_future = async {
        if task_alerts {
            load_task_due_count(&state, &request).await.map(Some)
        } else {
            Ok(None)
        }
    };
    let cached_future = cache::read(
        &state,
        ReadInput {
            resource: RESOURCE,
            fingerprint_input: json!({
                "resource": RESOURCE,
                "user_id": user_id,
                "organization_id": organization_id,
                "scope_key": scope_key,
                "query": { "timezone": TIMEZONE, "schema": CACHE_SCHEMA_VERSION },
            }),
            version,
            ttl_seconds: Some(CACHE_TTL_SECONDS),
            min_rebuild_interval_ms: None,
            force_refresh: manual_refresh,
        },
        || load_dashboard(&state, &request, &organization_id),
    );
    let (cached, task_due) = tokio::join!(cached_future, task_future);
    let cached = match cached {
        Ok(cached) => cached,
        Err(error) => return load_failure(error, &request_id),
    };
    let task_due = match task_due {
        Ok(task_due) => task_due,
        Err(error) => return load_failure(error, &request_id),
    };
    let data_done = Instant::now();

    let dashboard = match task_due {
        Some(count) => {
            let mut value = cached.value.clone();
            let alerts: Vec<Value> = std::iter::once(json!({ "key": "TASKS_DUE", "value": count }))
                .chain(
                    value
                        .get("alerts")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .filter(|item| {
                            item.get("key").and_then(Value::as_str) != Some("FOLLOWUPS_DUE")
                        })
                        .cloned(),
                )
                .take(5)
                .collect();
            if let Value::Object(object) = &mut value {
                object.insert("alerts".into(), Value::Array(alerts));
            }
            match dashboard_shape(&value) {
                Ok(shaped) => Value::Object(shaped),
                Err(_) => return failed(&request_id),
            }
        }
        None => cached.value.clone(),
    };
    let result = match attach_inventory_images(&state, &dashboard).await {
        Ok(result) => result,
        Err(error) => return load_failure(error, &request_id),
    };
    let mut response = ok(
        json!({
            "result": result,
            "cache": cached.diagnostic,
            "manual_refresh": {
                "enforced": budget.enabled,
                "remaining": budget.remaining,
                "retry_after_ms": budget.retry_after_ms,
            },
        }),
        StatusCode::OK,
        &request_id,
    );
    let finished = Instant::now();
    let ms = |from: Instant, to: Instant| format!("{:.1}", (to - from).as_secs_f64() * 1000.0);
    let timing = format!(
        "auth;dur={}, access;dur={}, data;dur={}, images;dur={}",
        ms(started, authenticated),
        ms(authenticated, accessed),
        ms(accessed, data_done),
        ms(data_done, finished),
    );
    if let Ok(value) = HeaderValue::from_str(&timing) {
        response.headers_mut().insert("server-timing", value);
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    fn summary() -> Value {
        let metric =
            json!({ "value": "4", "change": 1.5, "comparison": "vs yesterday", "extra": 1 });
        json!({
            "organization_id": "a63c5607-ff04-4d58-9ae8-51dc23c6f100",
            "generated_at": "2026-11-14T05:00:00Z",
            "local_date": "2026-11-14",
            "timezone": "Asia/Kolkata",
            "metrics": METRICS.iter().map(|key| ((*key).to_string(), metric.clone())).collect::<Map<_, _>>(),
            "attention": [{ "key": "HOT", "value": "2" }],
            "pipeline": [{ "name": "Assigned", "value": 3 }],
            "top_models": [{ "model_id": null, "name": "City", "bookings": 1, "change": 0,
                "available_stock": "5", "image_object_file_id": null }],
            "alerts": [],
            "dropped": true,
        })
    }

    #[test]
    fn summary_shape_coerces_and_strips() {
        let shaped = summary_shape(&summary()).ok().unwrap_or_default();
        assert!(!shaped.contains_key("dropped"));
        assert_eq!(
            shaped["metrics"]["hot_leads"],
            json!({ "value": 4, "change": 1.5, "comparison": "vs yesterday" })
        );
        assert_eq!(shaped["attention"], json!([{ "key": "HOT", "value": 2 }]));
        assert_eq!(shaped["top_models"][0]["available_stock"], json!(5));
        let mut too_many = summary();
        too_many["alerts"] = Value::Array(vec![json!({ "key": "a", "value": 1 }); 6]);
        assert!(summary_shape(&too_many).is_err());
    }

    #[test]
    fn body_accepts_only_version_two() {
        assert_eq!(body_input(&json!({})), Ok((false, false)));
        assert_eq!(
            body_input(&json!({ "response_version": 2 })),
            Ok((false, true))
        );
        assert_eq!(body_input(&json!({ "response_version": 1 })), Err(Invalid));
        assert_eq!(
            body_input(&json!({ "manual_refresh": true })),
            Ok((true, false))
        );
    }

    #[test]
    fn bootstrap_needs_matching_subject_and_lead_view() {
        let user = "a63c5607-ff04-4d58-9ae8-51dc23c6f100";
        let base = json!({ "destination": "CRM", "user_id": user, "role_key": "sales-consultant",
            "scope_key": "s", "organization_id": user, "permissions": ["lead.view"] });
        assert!(bootstrap_ok(&base, user).is_some());
        let mut other = base.clone();
        other["permissions"] = json!(["task.view"]);
        assert!(bootstrap_ok(&other, user).is_none());
        assert!(bootstrap_ok(&base, "a63c5607-ff04-4d58-9ae8-51dc23c6f101").is_none());
    }
}
