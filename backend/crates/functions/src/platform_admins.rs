//! Users & Access for the platform: Super Admins only (product decision 2026-12-07).
//!
//! - `platform-admin-create`: invite a new Super Admin. Needs a typed confirmation and a
//!   reason; the new admin sets a password and must enrol TOTP on first sign-in.
//! - `platform-admin-action`: disable, enable, or send a password-reset link.
//!
//! Platform profiles may only be changed by the service role, so both handlers check the
//! caller is a Super Admin with MFA, then call service RPCs that check the caller's id
//! again. Nobody can disable themselves or the last active Super Admin.

use axum::http::StatusCode;
use axum::response::Response;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::kit::{self, access_context, auth_user, fail, json_body, ok, post_only, service_rpc};
use crate::super_admin::{is_super_admin_with_mfa, reset_redirect};
use crate::{FnRequest, FnState, Registry};

/// What the person must type to add a Super Admin. A deliberate speed bump: this account
/// can see every dealership.
pub const CREATE_CONFIRMATION: &str = "ADD SUPER ADMIN";

pub fn register(registry: &mut Registry) {
    registry.register("platform-admin-create", kit::handler(platform_admin_create));
    registry.register("platform-admin-action", kit::handler(platform_admin_action));
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct CreateInput {
    pub full_name: String,
    pub email: String,
    pub reason: String,
}

pub(crate) fn create_input(body: &Value) -> Result<CreateInput, &'static str> {
    let object = body.as_object().ok_or("INVALID_PAYLOAD")?;
    let field = |name: &str| {
        object
            .get(name)
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_owned()
    };
    if field("confirm") != CREATE_CONFIRMATION {
        return Err("CONFIRMATION_REQUIRED");
    }
    let full_name = field("full_name");
    let email = field("email").to_lowercase();
    let reason = field("reason");
    if !(2..=120).contains(&full_name.chars().count())
        || !(5..=500).contains(&reason.chars().count())
        || email.len() > 254
        || !email.contains('@')
    {
        return Err("INVALID_PAYLOAD");
    }
    Ok(CreateInput {
        full_name,
        email,
        reason,
    })
}

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub(crate) enum AdminAction {
    Disable,
    Enable,
    PasswordReset,
}

pub(crate) fn action_input(body: &Value) -> Option<(AdminAction, Uuid, String)> {
    let object = body.as_object()?;
    let action = match object.get("action")?.as_str()? {
        "disable" => AdminAction::Disable,
        "enable" => AdminAction::Enable,
        "password_reset" => AdminAction::PasswordReset,
        _ => return None,
    };
    let user_id = Uuid::parse_str(object.get("user_id")?.as_str()?).ok()?;
    let reason = object
        .get("reason")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_owned();
    if action != AdminAction::PasswordReset && !(5..=500).contains(&reason.chars().count()) {
        return None;
    }
    Some((action, user_id, reason))
}

/// Maps the RPC's stable error messages to an HTTP answer.
fn rpc_failure(message: &str) -> (&'static str, &'static str, StatusCode) {
    match message {
        "CANNOT_CHANGE_SELF" => (
            "CANNOT_CHANGE_SELF",
            "You cannot disable your own account.",
            StatusCode::CONFLICT,
        ),
        "LAST_PLATFORM_ADMIN" => (
            "LAST_PLATFORM_ADMIN",
            "This is the last active Super Admin.",
            StatusCode::CONFLICT,
        ),
        "PLATFORM_ADMIN_NOT_FOUND" => (
            "PLATFORM_ADMIN_NOT_FOUND",
            "No Super Admin has this id.",
            StatusCode::NOT_FOUND,
        ),
        "USER_BELONGS_TO_DEALERSHIP" => (
            "USER_BELONGS_TO_DEALERSHIP",
            "This email belongs to a dealership user. Use a separate email.",
            StatusCode::CONFLICT,
        ),
        "PLATFORM_ADMIN_REQUIRED" => (
            "SUPER_ADMIN_MFA_REQUIRED",
            "Super Admin MFA is required.",
            StatusCode::FORBIDDEN,
        ),
        _ => (
            "PLATFORM_ADMIN_ACTION_FAILED",
            "The change could not be saved.",
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    }
}

pub(crate) async fn require_super_admin(
    state: &FnState,
    request: &FnRequest,
) -> Result<Uuid, Response> {
    let request_id = &request.request_id;
    let Some(actor) = auth_user(state, request).await else {
        return Err(crate::core::unauthenticated(request_id));
    };
    if !is_super_admin_with_mfa(access_context(state, request).await.as_ref()) {
        return Err(fail(
            "SUPER_ADMIN_MFA_REQUIRED",
            "Super Admin MFA is required.",
            StatusCode::FORBIDDEN,
            request_id,
        ));
    }
    Ok(actor.id)
}

async fn platform_admin_create(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(response) = post_only(&request, &request_id) {
        return response;
    }
    let input = match json_body(&request.body).as_ref().map(create_input) {
        Some(Ok(input)) => input,
        Some(Err("CONFIRMATION_REQUIRED")) => {
            return fail(
                "CONFIRMATION_REQUIRED",
                "Type the confirmation phrase exactly.",
                StatusCode::UNPROCESSABLE_ENTITY,
                &request_id,
            );
        }
        _ => {
            return fail(
                "INVALID_PAYLOAD",
                "Enter a name, a valid email and a reason of at least 5 characters.",
                StatusCode::UNPROCESSABLE_ENTITY,
                &request_id,
            );
        }
    };
    let actor = match require_super_admin(&state, &request).await {
        Ok(actor) => actor,
        Err(response) => return response,
    };
    let Some(redirect) = crate::core::invite_redirect(state.app_base_url.as_deref()) else {
        return fail(
            "APP_BASE_URL_MISSING",
            "The app URL is not configured.",
            StatusCode::INTERNAL_SERVER_ERROR,
            &request_id,
        );
    };
    let data = json!({ "full_name": input.full_name, "invited_role": "super_admin" });
    let prepared = match state
        .auth
        .admin_invite_prepare(&input.email, &data, Some(&redirect))
        .await
    {
        Ok(prepared) => prepared,
        Err(error) => {
            tracing::warn!(code = error.code, "platform admin invite failed");
            return fail(
                "INVITE_FAILED",
                "The invitation could not be created. The email may already have an account.",
                StatusCode::CONFLICT,
                &request_id,
            );
        }
    };
    if let Err(error) = service_rpc(
        &state,
        "provision_platform_admin",
        json!({
            "target_user_id": prepared.user_id,
            "target_full_name": input.full_name,
            "target_email": input.email,
            "target_actor_id": actor,
            "target_reason": input.reason,
            "target_request_id": request_id.0,
        }),
    )
    .await
    {
        let (code, message, status) = rpc_failure(&error.message);
        return fail(code, message, status, &request_id);
    }
    // Sent after the database change commits, so a mail never points at a missing account.
    let invite_status = if state.auth.send_prepared_invite(&prepared).await.is_ok() {
        "SENT"
    } else {
        "FAILED"
    };
    ok(
        json!({ "user_id": prepared.user_id, "invite_status": invite_status }),
        StatusCode::CREATED,
        &request_id,
    )
}

async fn platform_admin_action(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(response) = post_only(&request, &request_id) {
        return response;
    }
    let Some((action, user_id, reason)) = json_body(&request.body).as_ref().and_then(action_input)
    else {
        return fail(
            "INVALID_PAYLOAD",
            "Choose disable, enable or password_reset; disable and enable need a reason.",
            StatusCode::UNPROCESSABLE_ENTITY,
            &request_id,
        );
    };
    let actor = match require_super_admin(&state, &request).await {
        Ok(actor) => actor,
        Err(response) => return response,
    };

    if action == AdminAction::PasswordReset {
        let contact = match service_rpc(
            &state,
            "platform_admin_contact",
            json!({ "target_actor_id": actor, "target_user_id": user_id }),
        )
        .await
        {
            Ok(contact) => contact,
            Err(error) => {
                let (code, message, status) = rpc_failure(&error.message);
                return fail(code, message, status, &request_id);
            }
        };
        let email = contact.get("email").and_then(Value::as_str).unwrap_or("");
        let redirect = reset_redirect(state.app_base_url.as_deref());
        let sent = match state
            .auth
            .recover(email, redirect.as_deref(), None, None)
            .await
        {
            Ok(()) => true,
            Err(error) if error.code == "over_email_send_rate_limit" => {
                return fail(
                    "RATE_LIMITED",
                    "A reset email was sent less than a minute ago.",
                    StatusCode::TOO_MANY_REQUESTS,
                    &request_id,
                );
            }
            Err(error) => {
                tracing::warn!(code = error.code, "platform admin reset email failed");
                false
            }
        };
        let result = if sent { "SENT" } else { "FAILED" };
        if let Err(error) = service_rpc(
            &state,
            "platform_record_admin_reset",
            json!({
                "target_actor_id": actor,
                "target_user_id": user_id,
                "target_result": result,
                "target_request_id": request_id.0,
            }),
        )
        .await
        {
            tracing::warn!(code = %error.code, "platform admin reset audit failed");
        }
        if !sent {
            return fail(
                "EMAIL_NOT_SENT",
                "The email could not be sent. Check the email provider and try again.",
                StatusCode::BAD_GATEWAY,
                &request_id,
            );
        }
        return ok(
            json!({ "user_id": user_id, "action": "password_reset", "status": result }),
            StatusCode::OK,
            &request_id,
        );
    }

    match service_rpc(
        &state,
        "platform_admin_set_active",
        json!({
            "target_actor_id": actor,
            "target_user_id": user_id,
            "target_active": action == AdminAction::Enable,
            "target_reason": reason,
            "target_request_id": request_id.0,
        }),
    )
    .await
    {
        Ok(result) => ok(result, StatusCode::OK, &request_id),
        Err(error) => {
            let (code, message, status) = rpc_failure(&error.message);
            fail(code, message, status, &request_id)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn create_needs_the_exact_phrase() {
        let body = json!({ "full_name": "Asha", "email": "a@b.co", "reason": "night shift", "confirm": "add super admin" });
        assert_eq!(create_input(&body), Err("CONFIRMATION_REQUIRED"));
        let body = json!({ "full_name": "Asha", "email": " A@B.co ", "reason": "night shift", "confirm": CREATE_CONFIRMATION });
        assert_eq!(
            create_input(&body),
            Ok(CreateInput {
                full_name: "Asha".into(),
                email: "a@b.co".into(),
                reason: "night shift".into()
            })
        );
    }

    #[test]
    fn create_rejects_short_reasons_and_bad_email() {
        let body = json!({ "full_name": "Asha", "email": "nope", "reason": "night shift", "confirm": CREATE_CONFIRMATION });
        assert_eq!(create_input(&body), Err("INVALID_PAYLOAD"));
        let body = json!({ "full_name": "Asha", "email": "a@b.co", "reason": "x", "confirm": CREATE_CONFIRMATION });
        assert_eq!(create_input(&body), Err("INVALID_PAYLOAD"));
    }

    #[test]
    fn disable_needs_a_reason_reset_does_not() {
        let id = Uuid::new_v4().to_string();
        assert!(
            action_input(&json!({ "action": "disable", "user_id": id, "reason": "" })).is_none()
        );
        assert_eq!(
            action_input(&json!({ "action": "password_reset", "user_id": id }))
                .map(|(action, _, _)| action),
            Some(AdminAction::PasswordReset)
        );
        assert!(
            action_input(&json!({ "action": "delete", "user_id": id, "reason": "abcdef" }))
                .is_none()
        );
    }

    #[test]
    fn guard_errors_map_to_conflicts() {
        assert_eq!(rpc_failure("LAST_PLATFORM_ADMIN").2, StatusCode::CONFLICT);
        assert_eq!(rpc_failure("CANNOT_CHANGE_SELF").2, StatusCode::CONFLICT);
        assert_eq!(rpc_failure("anything").0, "PLATFORM_ADMIN_ACTION_FAILED");
    }
}
