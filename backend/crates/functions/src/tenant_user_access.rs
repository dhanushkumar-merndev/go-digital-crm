//! `tenant-user-access`: a dealership administrator sends one of their users a password
//! reset or re-sends an invitation that was never accepted (§54.6 §19 "Reset Access").
//!
//! POST only, a valid token, a validated body. The target lookup and the audit row both run
//! as the caller, so `can_administer_tenant_user` decides with the caller's MFA, role
//! authority and branch scope; this handler only sends the email in between.

use axum::http::StatusCode;
use axum::response::Response;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::kit::{self, auth_user, fail, json_body, ok, post_only, rpc};
use crate::super_admin::reset_redirect;
use crate::{FnRequest, FnState, Registry};

pub fn register(registry: &mut Registry) {
    registry.register("tenant-user-access", kit::handler(tenant_user_access));
}

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub(crate) enum AccessAction {
    ResendInvite,
    PasswordReset,
}

impl AccessAction {
    fn key(self) -> &'static str {
        match self {
            Self::ResendInvite => "resend_invite",
            Self::PasswordReset => "password_reset",
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct AccessInput {
    action: AccessAction,
    user_id: Uuid,
    mode: &'static str,
}

pub(crate) fn access_input(body: &Value) -> Option<AccessInput> {
    let object = body.as_object()?;
    let action = match object.get("action")?.as_str()? {
        "resend_invite" => AccessAction::ResendInvite,
        "password_reset" => AccessAction::PasswordReset,
        _ => return None,
    };
    let user_id = Uuid::parse_str(object.get("user_id")?.as_str()?).ok()?;
    let mode = match object.get("mode").and_then(Value::as_str) {
        None | Some("USER_ADMIN") => "USER_ADMIN",
        Some("CLIENT_ADMIN_BOOTSTRAP") => "CLIENT_ADMIN_BOOTSTRAP",
        Some(_) => return None,
    };
    Some(AccessInput {
        action,
        user_id,
        mode,
    })
}

async fn tenant_user_access(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(response) = post_only(&request, &request_id) {
        return response;
    }
    let Some(input) = json_body(&request.body).as_ref().and_then(access_input) else {
        return fail(
            "INVALID_PAYLOAD",
            "Choose password_reset or resend_invite for one user.",
            StatusCode::UNPROCESSABLE_ENTITY,
            &request_id,
        );
    };
    if auth_user(&state, &request).await.is_none() {
        return crate::core::unauthenticated(&request_id);
    }
    let target = match rpc(
        &state,
        &request,
        "tenant_user_access_target",
        json!({ "target_user_id": input.user_id, "target_mode": input.mode }),
    )
    .await
    {
        Ok(target) => target,
        Err(error) if error.message == "PERMISSION_DENIED" => {
            return fail(
                "PERMISSION_DENIED",
                "You cannot manage this user's access.",
                StatusCode::FORBIDDEN,
                &request_id,
            );
        }
        Err(error) if error.message == "USER_NOT_FOUND" => {
            return fail(
                "USER_NOT_FOUND",
                "No user has this id.",
                StatusCode::NOT_FOUND,
                &request_id,
            );
        }
        Err(error) => {
            tracing::warn!(code = %error.code, "tenant user access lookup failed");
            return fail(
                "USER_ACCESS_FAILED",
                "The action could not be started.",
                StatusCode::INTERNAL_SERVER_ERROR,
                &request_id,
            );
        }
    };
    let email = target.get("email").and_then(Value::as_str).unwrap_or("");
    let status = target.get("status").and_then(Value::as_str).unwrap_or("");
    if let Some(refusal) = refusal(input.action, status) {
        return fail(refusal.0, refusal.1, StatusCode::CONFLICT, &request_id);
    }

    let sent = match input.action {
        AccessAction::ResendInvite => {
            let Some(redirect) = crate::core::invite_redirect(state.app_base_url.as_deref()) else {
                return fail(
                    "APP_BASE_URL_MISSING",
                    "The app URL is not configured.",
                    StatusCode::INTERNAL_SERVER_ERROR,
                    &request_id,
                );
            };
            let data = json!({
                "full_name": target.get("full_name"),
                "invited_role": target.get("role_key"),
                "organization_slug": target.get("organization_slug"),
            });
            match state
                .auth
                .admin_invite_prepare(email, &data, Some(&redirect))
                .await
            {
                Ok(prepared) => state.auth.send_prepared_invite(&prepared).await.is_ok(),
                Err(error) => {
                    tracing::warn!(code = error.code, "invite could not be re-issued");
                    false
                }
            }
        }
        AccessAction::PasswordReset => {
            let redirect = reset_redirect(state.app_base_url.as_deref());
            match state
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
                    tracing::warn!(code = error.code, "password reset email failed");
                    false
                }
            }
        }
    };
    let result = if sent { "SENT" } else { "FAILED" };
    if let Err(error) = rpc(
        &state,
        &request,
        "record_tenant_user_access_action",
        json!({
            "target_user_id": input.user_id,
            "target_action": input.action.key(),
            "target_result": result,
            "target_request_id": request_id.0,
            "target_mode": input.mode,
        }),
    )
    .await
    {
        tracing::warn!(code = %error.code, "tenant user access audit failed");
    }
    if !sent {
        return fail(
            "EMAIL_NOT_SENT",
            "The email could not be sent. Check the email provider and try again.",
            StatusCode::BAD_GATEWAY,
            &request_id,
        );
    }
    ok(
        json!({ "user_id": input.user_id, "action": input.action.key(), "status": result }),
        StatusCode::OK,
        &request_id,
    )
}

/// Why this action does not fit the account as it stands, if it does not.
pub(crate) fn refusal(action: AccessAction, status: &str) -> Option<(&'static str, &'static str)> {
    match (action, status) {
        (_, "DISABLED") => Some((
            "USER_DISABLED",
            "Enable the user before sending them a link.",
        )),
        (_, "LOCKED") => Some((
            "ACCOUNT_LOCKED",
            "Clear the sign-in lock before sending a link.",
        )),
        (AccessAction::ResendInvite, status) if status != "INVITED" => Some((
            "INVITE_ALREADY_ACCEPTED",
            "This user already set a password. Send a password reset instead.",
        )),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn access_input_accepts_only_known_actions_and_modes() {
        let id = "6f1f6a3e-6b4e-4f2a-9a55-0c3f7e1b2a10";
        let parsed = access_input(&json!({ "action": "password_reset", "user_id": id })).unwrap();
        assert_eq!(parsed.action, AccessAction::PasswordReset);
        assert_eq!(parsed.mode, "USER_ADMIN");
        assert_eq!(
            access_input(&json!({
                "action": "resend_invite", "user_id": id, "mode": "CLIENT_ADMIN_BOOTSTRAP"
            }))
            .map(|input| input.mode),
            Some("CLIENT_ADMIN_BOOTSTRAP")
        );
        assert!(access_input(&json!({ "action": "reset_mfa", "user_id": id })).is_none());
        assert!(
            access_input(&json!({ "action": "password_reset", "user_id": id, "mode": "PLATFORM" }))
                .is_none()
        );
        assert!(access_input(&json!({ "action": "password_reset", "user_id": "x" })).is_none());
        assert!(access_input(&json!([])).is_none());
    }

    #[test]
    fn refuses_links_a_user_cannot_use() {
        assert!(refusal(AccessAction::PasswordReset, "ACTIVE").is_none());
        assert!(refusal(AccessAction::PasswordReset, "INVITED").is_none());
        assert!(refusal(AccessAction::ResendInvite, "INVITED").is_none());
        assert_eq!(
            refusal(AccessAction::ResendInvite, "ACTIVE").map(|r| r.0),
            Some("INVITE_ALREADY_ACCEPTED")
        );
        assert_eq!(
            refusal(AccessAction::PasswordReset, "DISABLED").map(|r| r.0),
            Some("USER_DISABLED")
        );
        assert_eq!(
            refusal(AccessAction::ResendInvite, "LOCKED").map(|r| r.0),
            Some("ACCOUNT_LOCKED")
        );
    }
}
