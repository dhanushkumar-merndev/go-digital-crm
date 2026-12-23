//! Tenant user administration: `supabase/functions/tenant-user-update`. Same checks in the
//! same order, same codes, messages and statuses.

use axum::http::StatusCode;
use axum::response::Response;
use serde_json::{Map, Value, json};

use crate::check::{self, Checked};
use crate::core::{truthy, unauthenticated};
use crate::kit::{
    self, access_context, auth_user, fail, json_body, ok, post_only, rpc, service_rpc, text,
};
use crate::{FnRequest, FnState, Registry};

pub fn register(registry: &mut Registry) {
    registry.register("tenant-user-update", kit::handler(tenant_user_update));
}

const MODES: &[&str] = &["USER_ADMIN", "CLIENT_ADMIN_BOOTSTRAP"];
const DATA_SCOPES: &[&str] = &[
    "OWN_RECORDS",
    "OWN_TEAM",
    "ONE_BRANCH",
    "SELECTED_BRANCHES",
    "ALL_BRANCHES",
    "ORGANIZATION",
];

/// The parsed body, already shaped as the `update_tenant_user_administration` arguments
/// minus the actor, request id.
struct UpdateInput {
    mode: String,
    args: Map<String, Value>,
}

fn update_input(body: &Value) -> Checked<UpdateInput> {
    let object = check::object(body)?;
    let mode = check::one_of(object, "mode", MODES)?;
    let user_id = check::uuid_field(object, "user_id")?;
    let expected_version = check::positive_int_field(object, "expected_version")?;
    let full_name = check::string_field(object, "full_name", true, 2, 160)?;
    let phone = check::optional_string(object, "phone", true, 0, 32)?;
    let employee_id = check::optional_string(object, "employee_id", true, 0, 64)?;
    let role_id = check::uuid_field(object, "role_id")?;
    let data_scope = check::one_of(object, "data_scope", DATA_SCOPES)?;
    let scope_branch_id = check::nullish_uuid_field(object, "scope_branch_id")?;
    let selected_branch_ids = check::uuid_list(object, "selected_branch_ids", 100)?;
    let team_ids = check::uuid_list(object, "team_ids", 50)?;
    let active = check::boolean_field(object, "active")?;
    let mfa_required = check::boolean_field(object, "mfa_required")?;
    let args = json!({
        "target_user_id": user_id,
        "expected_version": expected_version,
        "target_full_name": full_name,
        "target_phone": phone,
        "target_employee_id": employee_id,
        "target_role_id": role_id,
        "target_data_scope": data_scope,
        "target_scope_branch_id": scope_branch_id,
        "target_selected_branch_ids": selected_branch_ids,
        "target_team_ids": team_ids,
        "target_active": active,
        "target_mfa_required": mfa_required,
        "target_mode": mode,
    });
    let Value::Object(args) = args else {
        unreachable!("json! object literal")
    };
    Ok(UpdateInput { mode, args })
}

/// `authorizedForMode`.
pub(crate) fn authorized_for_mode(context: Option<&Map<String, Value>>, mode: &str) -> bool {
    let Some(context) = context else {
        return false;
    };
    if text(context, "destination") != Some("CRM")
        || context.get("mfa_satisfied") != Some(&Value::Bool(true))
    {
        return false;
    }
    let role = text(context, "role_key").unwrap_or("");
    if mode == "CLIENT_ADMIN_BOOTSTRAP" {
        role == "business-owner"
    } else {
        matches!(role, "client-admin" | "system-administrator")
    }
}

/// `prior?.action === action && prior.result`, as the result to return.
fn replayed(value: Option<Value>, action: &str) -> Option<Value> {
    let Value::Object(mut prior) = value? else {
        return None;
    };
    if text(&prior, "action") != Some(action) {
        return None;
    }
    prior.remove("result").filter(truthy)
}

/// Shown when the database refuses a second System Administrator without naming the branch.
pub(crate) const SYSTEM_ADMIN_TAKEN: &str =
    "One of these branches already has a System Administrator.";

/// `mappedFailure(message, details)`.
fn update_failure(
    message: &str,
    details: Option<&str>,
    request_id: &platform::envelope::RequestId,
) -> Response {
    let conflict = StatusCode::CONFLICT;
    if message.contains("ROLE_SEAT_LIMIT_REACHED") {
        let detail = details.unwrap_or("This role has no free seats.");
        return fail(
            "ROLE_SEAT_LIMIT_REACHED",
            &format!("{detail} Ask Go Digital Marketing to raise the limit."),
            conflict,
            request_id,
        );
    }
    if message.contains("SYSTEM_ADMIN_BRANCH_TAKEN") {
        return fail(
            "SYSTEM_ADMIN_BRANCH_TAKEN",
            details.unwrap_or(SYSTEM_ADMIN_TAKEN),
            conflict,
            request_id,
        );
    }
    if message.contains("LAST_CLIENT_ADMIN") {
        return fail(
            "LAST_CLIENT_ADMIN",
            "This is the dealership's only active Client Admin. Add another one first.",
            conflict,
            request_id,
        );
    }
    if message.contains("STALE_USER_VERSION") {
        return fail(
            "STALE_USER_VERSION",
            "This user changed since it was opened. Refresh and try again.",
            conflict,
            request_id,
        );
    }
    if [
        "CEILING",
        "AUTHORITY",
        "ADMINISTRATION_REQUIRED",
        "ROLE_DELEGATION_FORBIDDEN",
        "CLIENT_ADMIN_ROLE_REQUIRED",
    ]
    .iter()
    .any(|marker| message.contains(marker))
    {
        return fail(
            "USER_UPDATE_FORBIDDEN",
            "The requested user change exceeds your authority or data scope.",
            StatusCode::FORBIDDEN,
            request_id,
        );
    }
    if message.contains("TEAM_ALREADY_HAS_MANAGER") {
        return fail(
            "TEAM_ALREADY_HAS_MANAGER",
            "One of the selected teams already has a manager.",
            conflict,
            request_id,
        );
    }
    fail(
        "USER_UPDATE_FAILED",
        "The user could not be updated. Review the assignment and scope values.",
        StatusCode::UNPROCESSABLE_ENTITY,
        request_id,
    )
}

async fn prior_result(state: &FnState, request: &FnRequest, action: &str) -> Option<Value> {
    let lookup = rpc(
        state,
        request,
        "get_tenant_user_request_result",
        json!({ "target_request_id": request.request_id.0 }),
    )
    .await
    .ok();
    replayed(lookup, action)
}

async fn tenant_user_update(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(response) = post_only(&request, &request_id) {
        return response;
    }
    // `await request.json()` throwing lands in the outer catch.
    let Some(body) = json_body(&request.body) else {
        return fail(
            "USER_UPDATE_FAILED",
            "The user could not be updated.",
            StatusCode::INTERNAL_SERVER_ERROR,
            &request_id,
        );
    };
    let Ok(input) = update_input(&body) else {
        return fail(
            "INVALID_PAYLOAD",
            "The user update is invalid.",
            StatusCode::UNPROCESSABLE_ENTITY,
            &request_id,
        );
    };
    let Some(actor) = auth_user(&state, &request).await else {
        return unauthenticated(&request_id);
    };
    let context = access_context(&state, &request).await;
    if !authorized_for_mode(context.as_ref(), &input.mode) {
        return fail(
            "USER_ADMIN_MFA_REQUIRED",
            "An authorized administrator with MFA is required.",
            StatusCode::FORBIDDEN,
            &request_id,
        );
    }
    const ACTION: &str = "tenant_user.updated";
    if let Some(result) = prior_result(&state, &request, ACTION).await {
        return ok(result, StatusCode::OK, &request_id);
    }

    let mut args = input.args;
    args.insert("target_actor_id".into(), json!(actor.id));
    args.insert("target_request_id".into(), json!(request_id.0));
    match service_rpc(
        &state,
        "update_tenant_user_administration",
        Value::Object(args),
    )
    .await
    {
        Ok(result) => ok(result, StatusCode::OK, &request_id),
        Err(error) => {
            // An ambiguous transport result is resolved from the idempotent audit record.
            if let Some(result) = prior_result(&state, &request, ACTION).await {
                return ok(result, StatusCode::OK, &request_id);
            }
            update_failure(&error.message, error.details.as_deref(), &request_id)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn body() -> Value {
        json!({
            "mode": "USER_ADMIN",
            "user_id": "a63c5607-ff04-4d58-9ae8-51dc23c6f100",
            "expected_version": 3,
            "full_name": "  Ravi Kumar ",
            "role_id": "a63c5607-ff04-4d58-9ae8-51dc23c6f101",
            "data_scope": "ONE_BRANCH",
            "active": true,
            "mfa_required": false,
        })
    }

    #[test]
    fn update_body_follows_the_schema() {
        let input = update_input(&body()).ok();
        let args = input.map(|input| input.args).unwrap_or_default();
        assert_eq!(args.get("target_full_name"), Some(&json!("Ravi Kumar")));
        assert_eq!(args.get("target_phone"), Some(&Value::Null));
        assert_eq!(args.get("target_team_ids"), Some(&json!([])));
        let mut zero = body();
        zero["expected_version"] = json!(0);
        assert!(update_input(&zero).is_err());
        let mut missing = body();
        if let Value::Object(object) = &mut missing {
            object.remove("active");
        }
        assert!(update_input(&missing).is_err());
    }

    #[test]
    fn modes_need_the_right_role_and_mfa() {
        let context = |role: &str, mfa: bool| {
            json!({ "destination": "CRM", "role_key": role, "mfa_satisfied": mfa })
                .as_object()
                .cloned()
        };
        assert!(authorized_for_mode(
            context("client-admin", true).as_ref(),
            "USER_ADMIN"
        ));
        assert!(!authorized_for_mode(
            context("client-admin", false).as_ref(),
            "USER_ADMIN"
        ));
        assert!(!authorized_for_mode(
            context("client-admin", true).as_ref(),
            "CLIENT_ADMIN_BOOTSTRAP"
        ));
        assert!(authorized_for_mode(
            context("business-owner", true).as_ref(),
            "CLIENT_ADMIN_BOOTSTRAP"
        ));
        assert!(!authorized_for_mode(None, "USER_ADMIN"));
    }

    #[tokio::test]
    async fn admin_rules_are_explained() {
        let id = platform::envelope::RequestId("r".into());
        for (message, details, code, words) in [
            (
                "SYSTEM_ADMIN_BRANCH_TAKEN",
                Some("Whitefield already has a System Administrator: Ravi."),
                "SYSTEM_ADMIN_BRANCH_TAKEN",
                "Whitefield already has a System Administrator: Ravi.",
            ),
            (
                "LAST_CLIENT_ADMIN",
                None,
                "LAST_CLIENT_ADMIN",
                "This is the dealership's only active Client Admin. Add another one first.",
            ),
        ] {
            let response = update_failure(message, details, &id);
            assert_eq!(response.status(), StatusCode::CONFLICT);
            let bytes = axum::body::to_bytes(response.into_body(), 4096)
                .await
                .unwrap();
            let body: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(body["error"]["code"], code);
            assert_eq!(body["error"]["message"], words);
        }
    }

    #[test]
    fn replays_only_a_truthy_matching_result() {
        let hit = json!({ "action": "tenant_user.updated", "result": { "id": 1 } });
        assert_eq!(
            replayed(Some(hit), "tenant_user.updated"),
            Some(json!({ "id": 1 }))
        );
        let empty = json!({ "action": "tenant_user.updated", "result": null });
        assert_eq!(replayed(Some(empty), "tenant_user.updated"), None);
        let other = json!({ "action": "tenant_user.invited", "result": { "id": 1 } });
        assert_eq!(replayed(Some(other), "tenant_user.updated"), None);
    }
}
