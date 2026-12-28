//! `supabase/functions/dashboard-cache`: aggregate dashboards served through the shared
//! workspace cache. Same registry, parameter rules, codes, messages and statuses.

use std::sync::LazyLock;

use axum::http::StatusCode;
use axum::response::Response;
use fancy_regex::Regex;
use serde_json::{Map, Value, json};

use crate::cache::{self, ReadInput};
use crate::check::{self, Checked, Invalid};
use crate::core::unauthenticated;
use crate::kit::{self, fail, json_body, ok, post_only, rpc, verified_user_id};
use crate::{FnRequest, FnState, Registry};

pub fn register(registry: &mut Registry) {
    registry.register("dashboard-cache", kit::handler(dashboard_cache));
}

/// A ceiling for idle keys only; freshness comes from the database data version.
const DASHBOARD_CACHE_TTL_SECONDS: i32 = 30 * 60;

#[derive(Clone, Copy)]
enum Params {
    /// `{}` strict, becomes the fixed 14-day window.
    FixedWindow,
    /// `{}` strict, no arguments.
    None,
    /// `{ target_days, target_timezone }` strict.
    Performance,
    /// `{ target_days }` strict.
    Owner,
    /// `{ target_days, target_timezone, target_branch_id }` strict.
    ShowroomAnalytics,
    /// `{ target_from, target_to, target_branch_id }` strict; dates are `YYYY-MM-DD`.
    OwnerRange,
}

struct Resource {
    name: &'static str,
    rpc: &'static str,
    params: Params,
    version_key: &'static str,
    schema: u32,
}

const RESOURCES: &[Resource] = &[
    Resource {
        name: "tenant-dashboard",
        rpc: "get_tenant_dashboard_summary",
        params: Params::FixedWindow,
        version_key: "tenant-dashboard",
        schema: 2,
    },
    Resource {
        name: "inventory-dashboard",
        rpc: "get_inventory_dashboard",
        params: Params::None,
        version_key: "inventory-dashboard",
        schema: 2,
    },
    Resource {
        name: "platform-dashboard",
        rpc: "get_platform_dashboard",
        params: Params::None,
        version_key: "platform-dashboard",
        // 3: every §54.10 KPI, growth and usage series (2026-12-07).
        schema: 3,
    },
    Resource {
        name: "telecaller-performance",
        rpc: "get_telecaller_performance",
        params: Params::Performance,
        version_key: "tenant-dashboard",
        schema: 1,
    },
    Resource {
        name: "sales-consultant-performance",
        rpc: "get_sales_consultant_performance",
        params: Params::Performance,
        version_key: "tenant-dashboard",
        schema: 1,
    },
    Resource {
        name: "team-manager-performance",
        rpc: "get_team_manager_performance",
        params: Params::Performance,
        version_key: "tenant-dashboard",
        schema: 1,
    },
    Resource {
        name: "gm-sales-analytics",
        rpc: "get_gm_sales_analytics_workspace",
        params: Params::Performance,
        version_key: "tenant-dashboard",
        schema: 1,
    },
    Resource {
        name: "business-sales-overview",
        rpc: "get_business_sales_overview",
        params: Params::Owner,
        version_key: "tenant-dashboard",
        schema: 1,
    },
    Resource {
        name: "business-showroom-performance",
        rpc: "get_business_showroom_performance",
        params: Params::Owner,
        version_key: "tenant-dashboard",
        schema: 1,
    },
    Resource {
        name: "business-showroom-analytics",
        rpc: "get_business_showroom_analytics",
        params: Params::ShowroomAnalytics,
        version_key: "tenant-dashboard",
        schema: 1,
    },
    Resource {
        name: "business-operations-overview",
        rpc: "get_business_operations_overview",
        params: Params::None,
        version_key: "tenant-dashboard",
        schema: 1,
    },
    Resource {
        name: "owner-overview",
        rpc: "get_owner_overview",
        params: Params::OwnerRange,
        version_key: "tenant-dashboard",
        schema: 1,
    },
    Resource {
        name: "owner-sales",
        rpc: "get_owner_sales",
        params: Params::OwnerRange,
        version_key: "tenant-dashboard",
        schema: 1,
    },
];

/// A plain calendar date; Postgres refuses one that does not exist.
fn day(value: &Value) -> Checked<String> {
    static DAY: LazyLock<Regex> =
        LazyLock::new(|| check::pattern(r"^20[0-9]{2}-[01][0-9]-[0-3][0-9]$"));
    let text = value.as_str().ok_or(Invalid)?;
    check::matches_pattern(&DAY, text)
        .then(|| text.to_owned())
        .ok_or(Invalid)
}

/// `^Asia\/Kolkata(\|\d{4}-\d{2}-\d{2})?$` with JavaScript's ASCII `\d`.
fn timezone(value: &Value) -> Checked<String> {
    static TIMEZONE: LazyLock<Regex> =
        LazyLock::new(|| check::pattern(r"^Asia/Kolkata(\|[0-9]{4}-[0-9]{2}-[0-9]{2})?$"));
    let text = value.as_str().ok_or(Invalid)?;
    check::matches_pattern(&TIMEZONE, text)
        .then(|| text.to_owned())
        .ok_or(Invalid)
}

/// `.strict()`: only these keys.
fn only_keys(object: &Map<String, Value>, allowed: &[&str]) -> Checked<()> {
    object
        .keys()
        .all(|key| allowed.contains(&key.as_str()))
        .then_some(())
        .ok_or(Invalid)
}

fn rpc_args(params: Params, raw: &Map<String, Value>) -> Checked<Value> {
    let days = |object: &Map<String, Value>| {
        check::coerced_int(check::required(object, "target_days")?, 1, 9999)
    };
    match params {
        Params::FixedWindow => {
            only_keys(raw, &[])?;
            Ok(json!({ "target_days": 14, "target_timezone": "Asia/Kolkata" }))
        }
        Params::None => {
            only_keys(raw, &[])?;
            Ok(json!({}))
        }
        Params::Performance => {
            only_keys(raw, &["target_days", "target_timezone"])?;
            Ok(json!({
                "target_days": days(raw)?,
                "target_timezone": timezone(check::required(raw, "target_timezone")?)?,
            }))
        }
        Params::Owner => {
            only_keys(raw, &["target_days"])?;
            Ok(json!({ "target_days": days(raw)? }))
        }
        Params::OwnerRange => {
            only_keys(raw, &["target_from", "target_to", "target_branch_id"])?;
            let branch = match check::required(raw, "target_branch_id")? {
                Value::Null => Value::Null,
                value => Value::String(check::uuid(value)?),
            };
            Ok(json!({
                "target_from": day(check::required(raw, "target_from")?)?,
                "target_to": day(check::required(raw, "target_to")?)?,
                "target_branch_id": branch,
            }))
        }
        Params::ShowroomAnalytics => {
            only_keys(raw, &["target_days", "target_timezone", "target_branch_id"])?;
            let branch = match check::required(raw, "target_branch_id")? {
                Value::Null => Value::Null,
                value => Value::String(check::uuid(value)?),
            };
            Ok(json!({
                "target_days": days(raw)?,
                "target_timezone": timezone(check::required(raw, "target_timezone")?)?,
                "target_branch_id": branch,
            }))
        }
    }
}

struct DashboardInput {
    resource: &'static Resource,
    args: Value,
    manual_refresh: bool,
}

fn dashboard_input(body: &Value) -> Checked<DashboardInput> {
    let object = check::object(body)?;
    let name = check::required(object, "resource")?
        .as_str()
        .ok_or(Invalid)?;
    let empty = Map::new();
    let params = match object.get("params") {
        None => &empty,
        Some(value) => value.as_object().ok_or(Invalid)?,
    };
    let manual_refresh = check::boolean_or(object, "manual_refresh", false)?;
    let resource = RESOURCES
        .iter()
        .find(|resource| resource.name == name)
        .ok_or(Invalid)?;
    Ok(DashboardInput {
        resource,
        args: rpc_args(resource.params, params)?,
        manual_refresh,
    })
}

/// `cacheContextSchema.parse(rawContext)`; a mismatch is the catch-all 502.
struct CacheContext {
    scope_key: String,
    scope_subject: Value,
    role_key: String,
    permissions_fingerprint: String,
    version: i64,
}

fn cache_context(value: &Value) -> Checked<CacheContext> {
    let object = check::object(value)?;
    check::one_of(
        object,
        "resource",
        &[
            "tenant-dashboard",
            "inventory-dashboard",
            "platform-dashboard",
        ],
    )?;
    let scope_subject = check::required(object, "scope_subject")?;
    if !scope_subject.is_object() {
        return Err(Invalid);
    }
    Ok(CacheContext {
        scope_key: check::string_field(object, "scope_key", false, 1, usize::MAX)?,
        scope_subject: scope_subject.clone(),
        role_key: check::string_field(object, "role_key", false, 1, usize::MAX)?,
        permissions_fingerprint: check::string_field(
            object,
            "permissions_fingerprint",
            false,
            1,
            usize::MAX,
        )?,
        version: check::coerced_int(check::required(object, "version")?, 1, i64::MAX)?,
    })
}

fn failed(request_id: &platform::envelope::RequestId) -> Response {
    fail(
        "DASHBOARD_CACHE_FAILED",
        "The dashboard could not be loaded. Retry shortly.",
        StatusCode::BAD_GATEWAY,
        request_id,
    )
}

async fn dashboard_cache(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(response) = post_only(&request, &request_id) {
        return response;
    }
    let Some(body) = json_body(&request.body) else {
        return failed(&request_id);
    };
    let Ok(input) = dashboard_input(&body) else {
        return fail(
            "INVALID_PAYLOAD",
            "The dashboard cache request is invalid.",
            StatusCode::UNPROCESSABLE_ENTITY,
            &request_id,
        );
    };
    // `auth.getClaims(token)`: the gateway already verified the token; the subject must be
    // a user. A revoked user is still refused by get_workspace_cache_context below.
    if auth::bearer(&request.headers).is_none() {
        return unauthenticated(&request_id);
    }
    let Some(user_id) = verified_user_id(&request) else {
        return unauthenticated(&request_id);
    };
    let user_id = user_id.to_string();
    let resource = input.resource;

    let budget = if input.manual_refresh {
        let budget = cache::enforce_manual_refresh(&state, &user_id, resource.name).await;
        if !budget.allowed {
            return kit::fail_with(
                "MANUAL_REFRESH_LIMITED",
                "Refresh limit reached. Try again after the current 30-minute window.",
                StatusCode::TOO_MANY_REQUESTS,
                &request_id,
                Some(json!({ "retry_after_ms": budget.retry_after_ms })),
            );
        }
        Some(budget)
    } else {
        None
    };

    let Ok(raw_context) = rpc(
        &state,
        &request,
        "get_workspace_cache_context",
        json!({ "target_resource_key": resource.version_key }),
    )
    .await
    else {
        return fail(
            "PERMISSION_DENIED",
            "Dashboard access is not available.",
            StatusCode::FORBIDDEN,
            &request_id,
        );
    };
    let Ok(context) = cache_context(&raw_context) else {
        return failed(&request_id);
    };
    // Every aggregate filters on auth.uid() somewhere, so entries are per user. The data
    // version is not part of the identity, so an out-of-date entry can still be served
    // while one request rebuilds it.
    let fingerprint_input = json!({
        "resource": resource.name,
        "user_id": user_id,
        "scope_key": context.scope_key,
        "scope_subject": context.scope_subject,
        "role_key": context.role_key,
        "permissions_fingerprint": context.permissions_fingerprint,
        "params": input.args,
        "schema": resource.schema,
    });
    let read = cache::read(
        &state,
        ReadInput {
            resource: resource.name,
            fingerprint_input,
            version: context.version,
            ttl_seconds: Some(DASHBOARD_CACHE_TTL_SECONDS),
            min_rebuild_interval_ms: None,
            force_refresh: input.manual_refresh,
        },
        || rpc(&state, &request, resource.rpc, input.args.clone()),
    )
    .await;
    let Ok(cached) = read else {
        return failed(&request_id);
    };
    let manual = budget.map(|budget| {
        json!({
            "enforced": budget.enabled,
            "remaining": budget.remaining,
            "retry_after_ms": budget.retry_after_ms,
        })
    });
    ok(
        json!({ "result": cached.value, "cache": cached.diagnostic, "manual_refresh": manual }),
        StatusCode::OK,
        &request_id,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input(body: Value) -> Option<Value> {
        dashboard_input(&body).ok().map(|input| input.args)
    }

    #[test]
    fn params_follow_the_registry() {
        assert_eq!(
            input(json!({ "resource": "tenant-dashboard" })),
            Some(json!({ "target_days": 14, "target_timezone": "Asia/Kolkata" }))
        );
        assert_eq!(
            input(json!({ "resource": "tenant-dashboard", "params": { "x": 1 } })),
            None
        );
        assert_eq!(
            input(json!({ "resource": "tenant-dashboard", "params": null })),
            None
        );
        assert_eq!(input(json!({ "resource": "nope" })), None);
        let owner = |from: &str| {
            input(json!({ "resource": "owner-overview",
                "params": { "target_from": from, "target_to": "2026-12-26", "target_branch_id": null } }))
        };
        assert_eq!(
            owner("2026-12-01"),
            Some(
                json!({ "target_from": "2026-12-01", "target_to": "2026-12-26", "target_branch_id": null })
            )
        );
        assert_eq!(owner("01/12/2026"), None);
        assert_eq!(
            input(json!({ "resource": "telecaller-performance",
                "params": { "target_days": " 30 ", "target_timezone": "Asia/Kolkata|2026-11-01" } })),
            Some(json!({ "target_days": 30, "target_timezone": "Asia/Kolkata|2026-11-01" }))
        );
        assert_eq!(
            input(json!({ "resource": "telecaller-performance",
                "params": { "target_days": 0, "target_timezone": "Asia/Kolkata" } })),
            None
        );
        assert_eq!(
            input(json!({ "resource": "telecaller-performance",
                "params": { "target_days": 7, "target_timezone": "Asia/Kolkata|٢٠٢٦-11-01" } })),
            None
        );
        assert_eq!(
            input(json!({ "resource": "business-showroom-analytics",
                "params": { "target_days": 7, "target_timezone": "Asia/Kolkata" } })),
            None,
            "target_branch_id is nullable but required"
        );
        assert_eq!(
            input(json!({ "resource": "business-showroom-analytics",
                "params": { "target_days": 7.0, "target_timezone": "Asia/Kolkata", "target_branch_id": null } })),
            Some(
                json!({ "target_days": 7, "target_timezone": "Asia/Kolkata", "target_branch_id": null })
            )
        );
        assert_eq!(
            input(json!({ "resource": "inventory-dashboard", "manual_refresh": null })),
            None
        );
    }

    #[test]
    fn numbers_coerce_like_javascript() {
        assert_eq!(check::coerced_int(&json!("0x1F"), 1, 99), Ok(31));
        assert_eq!(check::coerced_int(&json!(true), 1, 99), Ok(1));
        assert_eq!(check::coerced_int(&json!("7.5"), 1, 99), Err(Invalid));
        assert_eq!(check::coerced_int(&json!("abc"), 1, 99), Err(Invalid));
        assert_eq!(check::coerced_int(&json!(""), 1, 99), Err(Invalid));
        assert_eq!(check::coerced_int(&json!("12"), 1, i64::MAX), Ok(12));
    }
}
