//! Super Admin functions that need more than SQL: anything that sends an auth email
//! (owner invites, password resets, platform admin invites) or reads a service outside
//! Postgres (Prometheus for Platform Health).
//!
//! Every handler follows the same contract: POST only, a valid token, a Super Admin with a
//! verified MFA session (checked against `get_access_context`, never a client claim), a
//! validated body, one service-role RPC that re-checks the actor, and an audit row.

use axum::http::StatusCode;
use axum::response::Response;
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::kit::{
    self, access_context, auth_user, fail, json_body, ok, post_only, service_rpc, text,
};
use crate::{FnRequest, FnState, Registry};

pub fn register(registry: &mut Registry) {
    registry.register("platform-owner-action", kit::handler(platform_owner_action));
    registry.register(
        "platform-onboarding-review",
        kit::handler(platform_onboarding_review),
    );
    registry.register("onboarding-submit", kit::handler(onboarding_submit));
}

/// `app_base_url` + `path`, when the base URL is configured and valid.
pub(crate) fn app_link(app_base_url: Option<&str>, path: &str) -> Option<String> {
    let origin = reqwest::Url::parse(app_base_url?.trim()).ok()?;
    origin.join(path).ok().map(|url| url.to_string())
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct ReviewInput {
    pub submission_id: Uuid,
    pub decision: &'static str,
    pub note: String,
    pub documents: Value,
}

/// The review body. The note rules mirror the SQL (5 characters to approve, 10 otherwise)
/// so the common mistake gets a clear message before the database refuses it.
pub(crate) fn review_input(body: &Value) -> Option<ReviewInput> {
    let object = body.as_object()?;
    let submission_id = Uuid::parse_str(object.get("submission_id")?.as_str()?).ok()?;
    let decision = match object.get("decision")?.as_str()? {
        "APPROVE" => "APPROVE",
        "REQUEST_CHANGES" => "REQUEST_CHANGES",
        "REJECT" => "REJECT",
        _ => return None,
    };
    let note = object.get("note")?.as_str()?.trim().to_owned();
    let minimum = if decision == "APPROVE" { 5 } else { 10 };
    if note.chars().count() < minimum || note.chars().count() > 1000 {
        return None;
    }
    let documents = match object.get("documents") {
        None | Some(Value::Null) => json!([]),
        Some(Value::Array(items)) if items.len() <= 50 => Value::Array(items.clone()),
        _ => return None,
    };
    Some(ReviewInput {
        submission_id,
        decision,
        note,
        documents,
    })
}

/// The owner's email for a decision: subject and paragraphs.
pub(crate) fn decision_email_lines(result: &Value) -> (String, Vec<String>, &'static str) {
    let organization = result
        .get("organization_name")
        .and_then(Value::as_str)
        .unwrap_or("your dealership");
    let note = result
        .get("review_note")
        .and_then(Value::as_str)
        .unwrap_or("");
    match result.get("decision").and_then(Value::as_str) {
        Some("APPROVE") => (
            format!("{organization} is approved"),
            vec![
                format!(
                    "Your onboarding for {organization} has been approved. Your dealership CRM is \
                     now active: sign in to create your first Client Admin."
                ),
                format!("Note from the review team: {note}"),
            ],
            "Open the CRM",
        ),
        Some("REQUEST_CHANGES") => {
            let mut lines = vec![
                format!(
                    "Our team reviewed the onboarding for {organization} and needs a few changes \
                     before it can be approved."
                ),
                format!("What to change: {note}"),
            ];
            for document in result
                .get("flagged_documents")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                let label = document
                    .get("label")
                    .and_then(Value::as_str)
                    .unwrap_or("A document");
                match document.get("note").and_then(Value::as_str) {
                    Some(detail) if !detail.trim().is_empty() => {
                        lines.push(format!("Replace {label}: {detail}"));
                    }
                    _ => lines.push(format!("Replace {label}.")),
                }
            }
            lines.push(
                "Documents we already accepted are kept; you only need to change what is listed."
                    .to_owned(),
            );
            (
                format!("Changes needed for {organization}"),
                lines,
                "Update onboarding",
            )
        }
        _ => (
            format!("Onboarding for {organization} was not approved"),
            vec![
                format!("Our team could not approve the onboarding for {organization}."),
                format!("Reason: {note}"),
                "Your information is kept. Reply to this email or contact Go Digital Marketing \
                 support if you think this is a mistake."
                    .to_owned(),
            ],
            "Open the CRM",
        ),
    }
}

async fn platform_onboarding_review(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(response) = post_only(&request, &request_id) {
        return response;
    }
    let Some(input) = json_body(&request.body).as_ref().and_then(review_input) else {
        return fail(
            "INVALID_PAYLOAD",
            "Choose a decision and write a reason (5 characters to approve, 10 otherwise).",
            StatusCode::UNPROCESSABLE_ENTITY,
            &request_id,
        );
    };
    if auth_user(&state, &request).await.is_none() {
        return crate::core::unauthenticated(&request_id);
    }
    if !is_super_admin_with_mfa(access_context(&state, &request).await.as_ref()) {
        return fail(
            "SUPER_ADMIN_MFA_REQUIRED",
            "Super Admin MFA is required.",
            StatusCode::FORBIDDEN,
            &request_id,
        );
    }
    // The decision runs as the Super Admin, so the database checks them again and the
    // audit row names them.
    let result = match kit::rpc(
        &state,
        &request,
        "review_tenant_onboarding",
        json!({
            "target_submission_id": input.submission_id,
            "target_decision": input.decision,
            "target_review_note": input.note,
            "target_request_id": request_id.0,
            "target_document_reviews": input.documents,
        }),
    )
    .await
    {
        Ok(result) => result,
        Err(error) => {
            let (code, message, status) = match error.message.as_str() {
                "SUBMITTED_ONBOARDING_NOT_FOUND" => (
                    "SUBMITTED_ONBOARDING_NOT_FOUND",
                    "This submission was already reviewed or no longer exists.",
                    StatusCode::CONFLICT,
                ),
                "TENANT_NOT_UNDER_REVIEW" => (
                    "TENANT_NOT_UNDER_REVIEW",
                    "The dealership is no longer under review.",
                    StatusCode::CONFLICT,
                ),
                "INVALID_ONBOARDING_DECISION" => (
                    "INVALID_ONBOARDING_DECISION",
                    "The decision or a document review is not valid.",
                    StatusCode::UNPROCESSABLE_ENTITY,
                ),
                _ => {
                    tracing::warn!(code = %error.code, "onboarding review failed");
                    (
                        "ONBOARDING_REVIEW_FAILED",
                        "The decision was not saved.",
                        StatusCode::INTERNAL_SERVER_ERROR,
                    )
                }
            };
            return fail(code, message, status, &request_id);
        }
    };

    // The decision is committed; the email is best effort and reported honestly.
    let owner_email = result
        .get("owner_email")
        .and_then(Value::as_str)
        .unwrap_or("");
    let link = app_link(state.app_base_url.as_deref(), "/");
    let email_status = match (owner_email.is_empty(), link) {
        (false, Some(link)) => {
            let (subject, lines, button) = decision_email_lines(&result);
            let email = auth::mail::notice(
                owner_email,
                &subject,
                &lines,
                button,
                &link,
                "platform-onboarding-decision",
            );
            if state.auth.send_notice(&email).await.is_ok() {
                "SENT"
            } else {
                "FAILED"
            }
        }
        _ => "SKIPPED",
    };
    let mut data = result;
    if let Value::Object(object) = &mut data {
        object.remove("owner_email");
        object.insert("email_status".into(), json!(email_status));
    }
    ok(data, StatusCode::OK, &request_id)
}

async fn onboarding_submit(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(response) = post_only(&request, &request_id) {
        return response;
    }
    if auth_user(&state, &request).await.is_none() {
        return crate::core::unauthenticated(&request_id);
    }
    let result = match kit::rpc(
        &state,
        &request,
        "submit_tenant_onboarding_draft",
        json!({ "target_request_id": request_id.0 }),
    )
    .await
    {
        Ok(result) => result,
        Err(error) => {
            return match error.message.as_str() {
                "ONBOARDING_INCOMPLETE" => kit::fail_with(
                    "ONBOARDING_INCOMPLETE",
                    "Some required details or documents are missing.",
                    StatusCode::UNPROCESSABLE_ENTITY,
                    &request_id,
                    error.details.as_deref().map(
                        |details| json!({ "missing": details.split(", ").collect::<Vec<_>>() }),
                    ),
                ),
                "ONBOARDING_DRAFT_MISSING" => fail(
                    "ONBOARDING_DRAFT_MISSING",
                    "Save your details before submitting.",
                    StatusCode::UNPROCESSABLE_ENTITY,
                    &request_id,
                ),
                "ONBOARDING_DOCUMENTS_INVALID" => fail(
                    "ONBOARDING_DOCUMENTS_INVALID",
                    "One of the documents is no longer available. Upload it again.",
                    StatusCode::UNPROCESSABLE_ENTITY,
                    &request_id,
                ),
                "ONBOARDING_OWNER_REQUIRED" => fail(
                    "ONBOARDING_OWNER_REQUIRED",
                    "Only the dealership's Business Owner can submit onboarding, and only \
                     while it is open for changes.",
                    StatusCode::FORBIDDEN,
                    &request_id,
                ),
                _ => {
                    tracing::warn!(code = %error.code, "onboarding submit failed");
                    fail(
                        "ONBOARDING_SUBMIT_FAILED",
                        "Onboarding could not be submitted.",
                        StatusCode::INTERNAL_SERVER_ERROR,
                        &request_id,
                    )
                }
            };
        }
    };

    // Tell the Super Admins a review is waiting. Best effort: the submission stands.
    let submission_id = result
        .get("submission_id")
        .and_then(Value::as_str)
        .unwrap_or("");
    let organization = result
        .get("organization_name")
        .and_then(Value::as_str)
        .unwrap_or("A dealership");
    if let (Some(link), Ok(Value::Array(admins))) = (
        app_link(
            state.app_base_url.as_deref(),
            &format!("/super-admin/onboarding-reviews/{submission_id}"),
        ),
        service_rpc(&state, "list_platform_admin_contacts", json!({})).await,
    ) {
        let version = result.get("version").and_then(Value::as_i64).unwrap_or(1);
        let lines = vec![format!(
            "{organization} submitted onboarding for review (version {version}). Check the \
             company details and documents, then approve or request changes."
        )];
        for admin in admins.iter().take(20) {
            if let Some(email) = admin.get("email").and_then(Value::as_str) {
                let notice = auth::mail::notice(
                    email,
                    &format!("Onboarding to review: {organization}"),
                    &lines,
                    "Review onboarding",
                    &link,
                    "platform-onboarding-submitted",
                );
                let _ = state.auth.send_notice(&notice).await;
            }
        }
    }
    ok(result, StatusCode::OK, &request_id)
}

/// The caller is a Super Admin in the CRM with a satisfied MFA policy.
pub(crate) fn is_super_admin_with_mfa(context: Option<&Map<String, Value>>) -> bool {
    context.is_some_and(|context| {
        text(context, "destination") == Some("CRM")
            && text(context, "role_key") == Some("super-admin")
            && context.get("mfa_satisfied") == Some(&Value::Bool(true))
    })
}

/// Where a password-reset link lands: the app's callback, then the reset form.
pub(crate) fn reset_redirect(app_base_url: Option<&str>) -> Option<String> {
    let origin = reqwest::Url::parse(app_base_url?.trim()).ok()?;
    let mut url = origin.join("/auth/callback").ok()?;
    url.query_pairs_mut().append_pair("next", "/reset-password");
    Some(url.to_string())
}

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub(crate) enum OwnerAction {
    ResendInvite,
    PasswordReset,
}

impl OwnerAction {
    fn key(self) -> &'static str {
        match self {
            Self::ResendInvite => "resend_invite",
            Self::PasswordReset => "password_reset",
        }
    }
}

pub(crate) fn owner_action_input(body: &Value) -> Option<(OwnerAction, Uuid)> {
    let object = body.as_object()?;
    let action = match object.get("action")?.as_str()? {
        "resend_invite" => OwnerAction::ResendInvite,
        "password_reset" => OwnerAction::PasswordReset,
        _ => return None,
    };
    let user_id = Uuid::parse_str(object.get("user_id")?.as_str()?).ok()?;
    Some((action, user_id))
}

async fn platform_owner_action(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(response) = post_only(&request, &request_id) {
        return response;
    }
    let Some((action, user_id)) = json_body(&request.body)
        .as_ref()
        .and_then(owner_action_input)
    else {
        return fail(
            "INVALID_PAYLOAD",
            "Choose resend_invite or password_reset for a Business Owner.",
            StatusCode::UNPROCESSABLE_ENTITY,
            &request_id,
        );
    };
    let Some(actor) = auth_user(&state, &request).await else {
        return crate::core::unauthenticated(&request_id);
    };
    if !is_super_admin_with_mfa(access_context(&state, &request).await.as_ref()) {
        return fail(
            "SUPER_ADMIN_MFA_REQUIRED",
            "Super Admin MFA is required.",
            StatusCode::FORBIDDEN,
            &request_id,
        );
    }
    let target = match service_rpc(
        &state,
        "platform_owner_action_target",
        json!({ "target_actor_id": actor.id, "target_user_id": user_id }),
    )
    .await
    {
        Ok(target) => target,
        Err(error) if error.message == "BUSINESS_OWNER_NOT_FOUND" => {
            return fail(
                "BUSINESS_OWNER_NOT_FOUND",
                "No active Business Owner has this id.",
                StatusCode::NOT_FOUND,
                &request_id,
            );
        }
        Err(error) => {
            tracing::warn!(code = %error.code, "owner action target lookup failed");
            return fail(
                "OWNER_ACTION_FAILED",
                "The action could not be started.",
                StatusCode::INTERNAL_SERVER_ERROR,
                &request_id,
            );
        }
    };
    let email = target.get("email").and_then(Value::as_str).unwrap_or("");
    let account_status = target
        .pointer("/account/status")
        .and_then(Value::as_str)
        .unwrap_or("");
    if account_status == "LOCKED" {
        return fail(
            "ACCOUNT_LOCKED",
            "Unlock the account before sending it a link.",
            StatusCode::CONFLICT,
            &request_id,
        );
    }

    let sent = match action {
        OwnerAction::ResendInvite => {
            if account_status != "INVITED" {
                return fail(
                    "INVITE_ALREADY_ACCEPTED",
                    "This owner already set a password. Send a password reset instead.",
                    StatusCode::CONFLICT,
                    &request_id,
                );
            }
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
                "invited_role": "business_owner",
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
        OwnerAction::PasswordReset => {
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
    if let Err(error) = service_rpc(
        &state,
        "platform_record_owner_action",
        json!({
            "target_actor_id": actor.id,
            "target_user_id": user_id,
            "target_action": action.key(),
            "target_result": result,
            "target_request_id": request_id.0,
        }),
    )
    .await
    {
        tracing::warn!(code = %error.code, "owner action audit failed");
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
        json!({ "user_id": user_id, "action": action.key(), "status": result }),
        StatusCode::OK,
        &request_id,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owner_action_input_accepts_only_known_actions() {
        let id = "6f1f6a3e-6b4e-4f2a-9a55-0c3f7e1b2a10";
        assert_eq!(
            owner_action_input(&json!({ "action": "resend_invite", "user_id": id })),
            Some((OwnerAction::ResendInvite, Uuid::parse_str(id).unwrap()))
        );
        assert_eq!(
            owner_action_input(&json!({ "action": "password_reset", "user_id": id }))
                .map(|(action, _)| action),
            Some(OwnerAction::PasswordReset)
        );
        assert!(owner_action_input(&json!({ "action": "delete", "user_id": id })).is_none());
        assert!(owner_action_input(&json!({ "action": "lock", "user_id": "x" })).is_none());
        assert!(owner_action_input(&json!([])).is_none());
    }

    #[test]
    fn super_admin_needs_crm_role_and_mfa() {
        let mut context = Map::new();
        context.insert("destination".into(), json!("CRM"));
        context.insert("role_key".into(), json!("super-admin"));
        context.insert("mfa_satisfied".into(), json!(true));
        assert!(is_super_admin_with_mfa(Some(&context)));
        context.insert("mfa_satisfied".into(), json!(false));
        assert!(!is_super_admin_with_mfa(Some(&context)));
        context.insert("mfa_satisfied".into(), json!(true));
        context.insert("role_key".into(), json!("client-admin"));
        assert!(!is_super_admin_with_mfa(Some(&context)));
        assert!(!is_super_admin_with_mfa(None));
    }

    #[test]
    fn review_input_requires_a_reason_for_every_decision() {
        let id = "6f1f6a3e-6b4e-4f2a-9a55-0c3f7e1b2a10";
        let approve = review_input(&json!({
            "submission_id": id, "decision": "APPROVE", "note": "  All good  "
        }))
        .unwrap();
        assert_eq!(approve.note, "All good");
        assert_eq!(approve.documents, json!([]));
        assert!(
            review_input(&json!({ "submission_id": id, "decision": "APPROVE", "note": "ok" }))
                .is_none()
        );
        assert!(
            review_input(&json!({
                "submission_id": id, "decision": "REJECT", "note": "too short"
            }))
            .is_none()
        );
        assert!(
            review_input(&json!({
                "submission_id": id, "decision": "DELETE", "note": "long enough reason"
            }))
            .is_none()
        );
        let changes = review_input(&json!({
            "submission_id": id,
            "decision": "REQUEST_CHANGES",
            "note": "GST certificate is blurred",
            "documents": [{ "document_type": "GST_CERTIFICATE", "status": "CHANGES_REQUIRED" }]
        }))
        .unwrap();
        assert_eq!(changes.decision, "REQUEST_CHANGES");
        assert_eq!(changes.documents.as_array().map(Vec::len), Some(1));
        assert!(
            review_input(&json!({
                "submission_id": id, "decision": "REJECT",
                "note": "long enough reason", "documents": "x"
            }))
            .is_none()
        );
    }

    #[test]
    fn change_request_email_lists_flagged_documents() {
        let (subject, lines, button) = decision_email_lines(&json!({
            "decision": "REQUEST_CHANGES",
            "organization_name": "Demo Motors",
            "review_note": "Please fix the GST document",
            "flagged_documents": [
                { "label": "GST registration certificate", "note": "Page 2 missing" },
                { "label": "Dealer / OEM authorisation", "note": null }
            ]
        }));
        assert_eq!(subject, "Changes needed for Demo Motors");
        assert_eq!(button, "Update onboarding");
        assert!(
            lines
                .iter()
                .any(|line| line == "Replace GST registration certificate: Page 2 missing")
        );
        assert!(
            lines
                .iter()
                .any(|line| line == "Replace Dealer / OEM authorisation.")
        );
        let (subject, _, _) = decision_email_lines(&json!({
            "decision": "APPROVE", "organization_name": "Demo Motors", "review_note": "Welcome"
        }));
        assert_eq!(subject, "Demo Motors is approved");
    }

    #[test]
    fn app_link_joins_the_path() {
        assert_eq!(
            app_link(
                Some("http://localhost:3200"),
                "/super-admin/onboarding-reviews/x"
            )
            .as_deref(),
            Some("http://localhost:3200/super-admin/onboarding-reviews/x")
        );
        assert!(app_link(None, "/").is_none());
    }

    #[test]
    fn reset_redirect_goes_through_the_callback() {
        assert_eq!(
            reset_redirect(Some("http://localhost:3200")).as_deref(),
            Some("http://localhost:3200/auth/callback?next=%2Freset-password")
        );
        assert!(reset_redirect(None).is_none());
        assert!(reset_redirect(Some("not a url")).is_none());
    }
}
