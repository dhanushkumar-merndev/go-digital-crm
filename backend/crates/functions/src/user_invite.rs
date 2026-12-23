//! `tenant-user-invite`: a Client Admin or System Administrator invites a dealership user,
//! or a Business Owner invites the first Client Admin. Same checks in the same order,
//! same codes, messages and statuses as `supabase/functions/tenant-user-invite`.
//!
//! The invitation is sent first and the profile is written by `provision_tenant_user`. If
//! that write fails, the unused login is removed again so no invitation outlives a failed
//! provisioning; a removal that also fails is recorded for an administrator to fix.
//!
//! Difference from the TS, by product decision (2026-11-14): no TeleCMI agent is created.
//! Calling runs on the own voice server, so `telecmi` is always `SKIPPED`, which the user
//! screen does not mention.
//!
//! Difference from the TS, fixing a defect: inviting an email whose earlier invitation is
//! still pending returns that existing login, which already has a profile. The TS then
//! failed provisioning, tried to delete the pending user (blocked by the profile), and
//! answered 500 `AUTH_ORPHAN_REQUIRES_REMEDIATION` with a false compensation-failed audit
//! row. Here an invited login that already has a profile is "already registered": 409
//! `USER_INVITE_FAILED`, and the existing user is never touched.

use axum::http::StatusCode;
use axum::response::Response;
use platform::envelope::RequestId;
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::check::{self, Checked};
use crate::core::{invite_redirect, service_tx, truthy, unauthenticated};
use crate::kit::{
    self, access_context, auth_user, fail, json_body, ok, post_only, rpc, service_rpc, text,
};
use crate::users::authorized_for_mode;
use crate::{FnRequest, FnState, Registry};

pub fn register(registry: &mut Registry) {
    registry.register("tenant-user-invite", kit::handler(tenant_user_invite));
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
const SEAT_LIMIT_SUFFIX: &str = "Ask Go Digital Marketing to raise the limit.";

struct InviteInput {
    mode: String,
    email: String,
    full_name: String,
    phone: Option<String>,
    employee_id: Option<String>,
    role_id: String,
    data_scope: String,
    scope_branch_id: Option<String>,
    selected_branch_ids: Vec<String>,
    team_ids: Vec<String>,
    active: bool,
    mfa_required: bool,
}

fn invite_input(body: &Value) -> Checked<InviteInput> {
    let object = check::object(body)?;
    let mode = check::one_of(object, "mode", MODES)?;
    // `z.email().max(254)` checks the raw text; the transform trims and lowercases after.
    let email = check::string_field(object, "email", false, 0, 254)?;
    if !check::is_email(&email) {
        return Err(check::Invalid);
    }
    Ok(InviteInput {
        mode,
        email: check::js_trim(&email).to_lowercase(),
        full_name: check::string_field(object, "full_name", true, 2, 160)?,
        phone: check::optional_string(object, "phone", true, 0, 32)?,
        employee_id: check::optional_string(object, "employee_id", true, 0, 64)?,
        role_id: check::uuid_field(object, "role_id")?,
        data_scope: check::one_of(object, "data_scope", DATA_SCOPES)?,
        scope_branch_id: check::nullish_uuid_field(object, "scope_branch_id")?,
        selected_branch_ids: check::uuid_list(object, "selected_branch_ids", 100)?,
        team_ids: check::uuid_list(object, "team_ids", 50)?,
        active: check::boolean_or(object, "active", true)?,
        mfa_required: check::boolean_or(object, "mfa_required", false)?,
    })
}

/// `seatLimitMessage`: the readable refusal when the database refused a full role.
fn seat_limit_message(message: &str, details: Option<&str>) -> Option<String> {
    if message.contains("SYSTEM_ADMIN_BRANCH_TAKEN") {
        // The dealership's own rule: no limit for the platform to raise.
        return Some(details.unwrap_or(crate::users::SYSTEM_ADMIN_TAKEN).into());
    }
    message.contains("ROLE_SEAT_LIMIT_REACHED").then(|| {
        format!(
            "{} {SEAT_LIMIT_SUFFIX}",
            details.unwrap_or("This role has no free seats.")
        )
    })
}

fn provision_failed(request_id: &RequestId) -> Response {
    fail(
        "USER_PROVISION_FAILED",
        "The user could not be provisioned; no usable invitation was retained.",
        StatusCode::INTERNAL_SERVER_ERROR,
        request_id,
    )
}

fn invite_failed(request_id: &RequestId) -> Response {
    fail(
        "USER_INVITE_FAILED",
        "The user could not be invited. Check whether the email is already registered.",
        StatusCode::CONFLICT,
        request_id,
    )
}

/// Whether the login the invitation returned already belongs to a CRM user.
async fn has_profile(state: &FnState, user_id: Uuid) -> Result<bool, sqlx::Error> {
    let mut tx = service_tx(state).await?;
    let found: bool =
        sqlx::query_scalar("select exists (select 1 from public.profiles where id = $1)")
            .bind(user_id)
            .fetch_one(&mut *tx)
            .await?;
    tx.commit().await?;
    Ok(found)
}

/// The `metadata.result` of this request's `tenant_user.invited` audit row, when exactly
/// one exists (`maybeSingle`).
async fn committed_result(state: &FnState, actor_id: Uuid, request_id: &str) -> Option<Value> {
    let read = async {
        let mut tx = service_tx(state).await?;
        let rows: Vec<Value> = sqlx::query_scalar(
            "select metadata from public.audit_logs \
             where actor_id = $1 and request_id::text = $2 and action = 'tenant_user.invited' \
             limit 2",
        )
        .bind(actor_id)
        .bind(request_id)
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok::<_, sqlx::Error>(rows)
    };
    let mut rows = read.await.ok()?;
    if rows.len() != 1 {
        return None;
    }
    rows.pop()?
        .get_mut("result")
        .map(Value::take)
        .filter(truthy)
}

async fn tenant_user_invite(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(response) = post_only(&request, &request_id) {
        return response;
    }
    // `await request.json()` throwing lands in the outer catch, before any invitation.
    let Some(body) = json_body(&request.body) else {
        return provision_failed(&request_id);
    };
    let Ok(input) = invite_input(&body) else {
        return fail(
            "INVALID_PAYLOAD",
            "The user invitation is invalid.",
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

    let prior = rpc(
        &state,
        &request,
        "get_tenant_user_request_result",
        json!({ "target_request_id": request_id.0 }),
    )
    .await
    .ok();
    let prior = prior.as_ref().and_then(Value::as_object);
    match prior.and_then(|prior| text(prior, "action")) {
        Some("tenant_user.invited") => {
            if let Some(result) = prior
                .and_then(|prior| prior.get("result"))
                .filter(|r| truthy(r))
            {
                return ok(result.clone(), StatusCode::OK, &request_id);
            }
        }
        Some("tenant_user.invite_compensation_failed") => {
            return fail(
                "AUTH_ORPHAN_REQUIRES_REMEDIATION",
                "A prior invitation attempt requires administrator remediation.",
                StatusCode::CONFLICT,
                &request_id,
            );
        }
        _ => {}
    }

    // Refuse a full role before the invitation email goes out; the database trigger still
    // guards the write itself.
    let organization_id = context
        .as_ref()
        .and_then(|context| context.get("organization_id"))
        .filter(|id| truthy(id))
        .cloned();
    if let Some(organization_id) = organization_id {
        let Ok(seat) = service_rpc(
            &state,
            "check_role_seat_available",
            json!({
                "target_organization_id": organization_id,
                "target_role_id": input.role_id,
                "target_data_scope": input.data_scope,
                "target_scope_branch_id": input.scope_branch_id,
                "target_selected_branch_ids": input.selected_branch_ids,
                "target_team_ids": input.team_ids,
            }),
        )
        .await
        else {
            return provision_failed(&request_id);
        };
        if seat.get("available") == Some(&Value::Bool(false)) {
            let message = seat
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("This role has no free seats.");
            if seat.get("code").and_then(Value::as_str) == Some("SYSTEM_ADMIN_BRANCH_TAKEN") {
                return fail(
                    "SYSTEM_ADMIN_BRANCH_TAKEN",
                    message,
                    StatusCode::CONFLICT,
                    &request_id,
                );
            }
            return fail(
                "ROLE_SEAT_LIMIT_REACHED",
                &format!("{message} {SEAT_LIMIT_SUFFIX}"),
                StatusCode::CONFLICT,
                &request_id,
            );
        }
    }
    let Some(redirect) = invite_redirect(state.app_base_url.as_deref()) else {
        return provision_failed(&request_id);
    };
    let invited = state
        .auth
        .admin_invite(
            &input.email,
            &json!({ "full_name": input.full_name, "invitation_mode": input.mode }),
            Some(&redirect),
        )
        .await
        .ok()
        .and_then(|user| {
            user.get("id")
                .and_then(Value::as_str)
                .and_then(|id| Uuid::parse_str(id).ok())
        });
    let Some(invited_user_id) = invited else {
        return invite_failed(&request_id);
    };

    match has_profile(&state, invited_user_id).await {
        Ok(false) => {}
        Ok(true) => return invite_failed(&request_id),
        Err(_) => return provision_failed(&request_id),
    }

    let provisioned = service_rpc(
        &state,
        "provision_tenant_user",
        json!({
            "target_actor_id": actor.id,
            "target_user_id": invited_user_id,
            "target_email": input.email,
            "target_full_name": input.full_name,
            "target_phone": input.phone,
            "target_employee_id": input.employee_id,
            "target_role_id": input.role_id,
            "target_data_scope": input.data_scope,
            "target_scope_branch_id": input.scope_branch_id,
            "target_selected_branch_ids": input.selected_branch_ids,
            "target_team_ids": input.team_ids,
            "target_active": input.active,
            "target_mfa_required": input.mfa_required,
            "target_request_id": request_id.0,
            "target_mode": input.mode,
        }),
    )
    .await;
    match provisioned {
        Ok(result) => {
            let mut body = match result {
                Value::Object(map) => map,
                _ => Map::new(),
            };
            body.insert(
                "telecmi".into(),
                json!({ "status": "SKIPPED", "code": "TELECMI_NOT_USED" }),
            );
            ok(Value::Object(body), StatusCode::CREATED, &request_id)
        }
        Err(error) => {
            tracing::warn!(code = %error.code, message = %error.message, "provision_tenant_user failed");
            let seat_limit = seat_limit_message(&error.message, error.details.as_deref());
            // A transport failure can happen after PostgreSQL committed. Recover the
            // audited result before compensating, so a valid profile is never separated
            // from its login.
            if let Some(recovered) = committed_result(&state, actor.id, &request_id.0).await {
                return ok(recovered, StatusCode::CREATED, &request_id);
            }
            if state
                .auth
                .admin_delete_user(invited_user_id, false)
                .await
                .is_err()
            {
                let _ = service_rpc(
                    &state,
                    "record_tenant_user_invite_compensation_failure",
                    json!({
                        "target_actor_id": actor.id,
                        "target_user_id": invited_user_id,
                        "target_request_id": request_id.0,
                        "failure_code": "AUTH_USER_DELETE_FAILED",
                    }),
                )
                .await;
                return fail(
                    "AUTH_ORPHAN_REQUIRES_REMEDIATION",
                    "Provisioning failed and the unused Auth invitation requires administrator remediation.",
                    StatusCode::INTERNAL_SERVER_ERROR,
                    &request_id,
                );
            }
            match seat_limit {
                Some(message) => fail(
                    "ROLE_SEAT_LIMIT_REACHED",
                    &message,
                    StatusCode::CONFLICT,
                    &request_id,
                ),
                // The database refused the choice itself; the login is already removed.
                None if matches!(error.code.as_str(), "22023" | "42501") => fail(
                    "USER_INVITE_REFUSED",
                    "This role cannot be given with these branches or teams. Choose them again.",
                    StatusCode::UNPROCESSABLE_ENTITY,
                    &request_id,
                ),
                None => provision_failed(&request_id),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn body() -> Value {
        json!({
            "mode": "USER_ADMIN",
            "email": "Ravi.Kumar@Dealer.co.in",
            "full_name": "  Ravi Kumar ",
            "role_id": "a63c5607-ff04-4d58-9ae8-51dc23c6f101",
            "data_scope": "ONE_BRANCH",
        })
    }

    #[test]
    fn invite_body_follows_the_schema() {
        let input = invite_input(&body()).ok();
        let input = input.as_ref();
        assert_eq!(
            input.map(|i| i.email.as_str()),
            Some("ravi.kumar@dealer.co.in")
        );
        assert_eq!(input.map(|i| i.full_name.as_str()), Some("Ravi Kumar"));
        assert_eq!(input.map(|i| i.active), Some(true));
        assert_eq!(input.map(|i| i.mfa_required), Some(false));
        assert_eq!(input.map(|i| i.team_ids.len()), Some(0));
        for (key, value) in [
            ("email", json!(" ravi@dealer.co.in")),
            ("email", json!("not-an-email")),
            ("phone", Value::Null),
            ("mode", json!("OTHER")),
            ("active", json!("yes")),
            ("selected_branch_ids", Value::Null),
        ] {
            let mut bad = body();
            bad[key] = value;
            assert!(invite_input(&bad).is_err(), "{key}");
        }
        let mut nullable = body();
        nullable["scope_branch_id"] = Value::Null;
        assert!(invite_input(&nullable).is_ok());
    }

    #[test]
    fn seat_limit_reads_the_database_detail() {
        assert_eq!(
            seat_limit_message("ROLE_SEAT_LIMIT_REACHED", Some("Telecaller has 5 of 5.")),
            Some(format!("Telecaller has 5 of 5. {SEAT_LIMIT_SUFFIX}"))
        );
        assert_eq!(
            seat_limit_message("SYSTEM_ADMIN_BRANCH_TAKEN", Some("Whitefield is taken.")),
            Some("Whitefield is taken.".into())
        );
        assert_eq!(
            seat_limit_message("x ROLE_SEAT_LIMIT_REACHED y", None),
            Some(format!("This role has no free seats. {SEAT_LIMIT_SUFFIX}"))
        );
        assert_eq!(seat_limit_message("OTHER", None), None);
    }
}
