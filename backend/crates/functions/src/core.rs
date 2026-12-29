//! Group 1, the core functions: credits, support sessions, test-drive anchors, mobile
//! linking, presigned file access and tenant provisioning. Each is a line-for-line port of
//! `supabase/functions/<name>/index.ts`: same checks in the same order, same codes,
//! messages and statuses.

use axum::http::StatusCode;
use axum::response::Response;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Duration, Utc};
use db::RequestContext;
use platform::envelope::RequestId;
use platform::s3::Method;
use ring::digest;
use ring::rand::{SecureRandom, SystemRandom};
use serde_json::{Map, Value, json};
use sqlx::Row;
use uuid::Uuid;

use crate::check::{self, Checked, Invalid};
use crate::kit::{
    self, access_context, auth_user, fail, iso, json_body, ok, post_only, raw_request_id, rpc,
    service_rpc, text,
};
use crate::{FnRequest, FnState, Registry};

pub fn register(registry: &mut Registry) {
    registry.register("credit-consume", kit::handler(credit_consume));
    registry.register("mobile-link-create", kit::handler(mobile_link_create));
    registry.register("mobile-link-exchange", kit::handler(mobile_link_exchange));
    registry.register("presign-download", kit::handler(presign_download));
    registry.register("call-recording-result", kit::handler(call_recording_result));
    registry.register("presign-upload", kit::handler(presign_upload));
    registry.register(
        "support-session-accept",
        kit::handler(support_session_accept),
    );
    registry.register("support-session-end", kit::handler(support_session_end));
    registry.register(
        "support-session-request",
        kit::handler(support_session_request),
    );
    registry.register("tenant-provision", kit::handler(tenant_provision));
    registry.register("test-drive-anchor", kit::handler(test_drive_anchor));
    registry.register("test-drive-complete", kit::handler(test_drive_complete));
}

const UNPROCESSABLE: StatusCode = StatusCode::UNPROCESSABLE_ENTITY;
const SERVER: StatusCode = StatusCode::INTERNAL_SERVER_ERROR;

pub(crate) fn unauthenticated(request_id: &RequestId) -> Response {
    fail(
        "UNAUTHENTICATED",
        "Authentication is required.",
        StatusCode::UNAUTHORIZED,
        request_id,
    )
}

/// `error.code === '42501' ? 403 : 409`.
fn rejected_status(code: &str) -> StatusCode {
    if code == "42501" {
        StatusCode::FORBIDDEN
    } else {
        StatusCode::CONFLICT
    }
}

/// JavaScript truthiness of an RPC result.
/// Whether the caller's access context lets them move a file for `organization_id`.
///
/// Normal uploads need full CRM access. A Business Owner whose dealership is still being
/// onboarded is sent to `ONBOARDING` instead, and their only files are the company documents
/// (`resource_type = organization`) the onboarding form submits. `authorize_object_action`
/// remains the real gate: it allows exactly the primary owner, with MFA, while the tenant is
/// ONBOARDING / CHANGES_REQUIRED / UNDER_REVIEW.
pub(crate) fn upload_access_ready(
    context: Option<&Map<String, Value>>,
    organization_id: &str,
    resource_type: &str,
) -> bool {
    context.is_some_and(|context| {
        let destination = text(context, "destination");
        let destination_ok = destination == Some("CRM")
            || (destination == Some("ONBOARDING") && resource_type == "organization");
        destination_ok && text(context, "organization_id") == Some(organization_id)
    })
}

pub(crate) fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64().is_some_and(|n| n != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

pub(crate) async fn service_tx(
    state: &FnState,
) -> Result<sqlx::Transaction<'static, sqlx::Postgres>, sqlx::Error> {
    state
        .db
        .begin_as(&RequestContext::service(), false, true)
        .await
}

// ------------------------------------------------------------------ credit-consume

struct CreditInput {
    organization_id: String,
    ledger: String,
    amount: i64,
    feature: String,
    idempotency_key: String,
    reason: String,
}

fn credit_input(body: &Value) -> Checked<CreditInput> {
    let object = check::object(body)?;
    let amount = check::int_field(object, "amount")?;
    if amount <= 0 {
        return Err(Invalid);
    }
    Ok(CreditInput {
        organization_id: check::uuid_field(object, "organization_id")?,
        // One Credits wallet since 202612040001: tracking spends the same balance as AI.
        ledger: check::one_of(object, "ledger", &["AI", "TRACKING"]).map(|_| "AI".to_owned())?,
        amount,
        feature: check::string_field(object, "feature", false, 1, 100)?,
        idempotency_key: check::string_field(object, "idempotency_key", false, 8, 200)?,
        reason: check::string_field(object, "reason", false, 3, 300)?,
    })
}

async fn credit_consume(state: FnState, request: FnRequest) -> Response {
    let request_id = raw_request_id(&request.headers);
    if let Some(response) = post_only(&request, &request_id) {
        return response;
    }
    let Some(body) = json_body(&request.body) else {
        return fail(
            "CREDIT_CONSUMPTION_FAILED",
            "Credits could not be reserved.",
            SERVER,
            &request_id,
        );
    };
    let Ok(input) = credit_input(&body) else {
        return fail(
            "INVALID_PAYLOAD",
            "Credit request is invalid.",
            UNPROCESSABLE,
            &request_id,
        );
    };
    let result = rpc(
        &state,
        &request,
        "consume_credits",
        json!({
            "target_organization_id": input.organization_id,
            "target_ledger": input.ledger,
            "requested_amount": input.amount,
            "target_feature": input.feature,
            "idempotency_key": input.idempotency_key,
            "consumption_reason": input.reason,
        }),
    )
    .await;
    match result {
        Err(error) if error.message.contains("AI_FEATURE_DISABLED") => fail(
            "AI_FEATURE_DISABLED",
            "Your dealership has turned this AI feature off.",
            StatusCode::CONFLICT,
            &request_id,
        ),
        Err(error) if error.message.contains("INSUFFICIENT_CREDITS") => fail(
            "INSUFFICIENT_CREDITS",
            "There are not enough credits for this action.",
            StatusCode::CONFLICT,
            &request_id,
        ),
        Err(_) => fail(
            "CREDIT_CONSUMPTION_FAILED",
            "Credits could not be reserved.",
            StatusCode::BAD_REQUEST,
            &request_id,
        ),
        Ok(data) => ok(
            data.get(0).cloned().unwrap_or(Value::Null),
            StatusCode::OK,
            &request_id,
        ),
    }
}

// ------------------------------------------------------------------ support sessions

/// The shared shape of the three support-session wrappers: parse, require a user, call
/// one RPC as the caller, wrap its result under `key`.
struct SupportCall {
    invalid: &'static str,
    rejected_code: &'static str,
    rejected_message: &'static str,
    failed_code: &'static str,
    failed_message: &'static str,
    rpc: &'static str,
    key: &'static str,
    created: bool,
}

async fn support_call(
    state: FnState,
    request: FnRequest,
    call: SupportCall,
    parse: fn(&Value) -> Checked<Value>,
) -> Response {
    let request_id = request.request_id.clone();
    if let Some(response) = post_only(&request, &request_id) {
        return response;
    }
    let Some(body) = json_body(&request.body) else {
        return fail(call.failed_code, call.failed_message, SERVER, &request_id);
    };
    let Ok(arguments) = parse(&body) else {
        return fail("INVALID_PAYLOAD", call.invalid, UNPROCESSABLE, &request_id);
    };
    if auth_user(&state, &request).await.is_none() {
        return unauthenticated(&request_id);
    }
    match rpc(&state, &request, call.rpc, arguments).await {
        Err(error) => fail(
            call.rejected_code,
            call.rejected_message,
            rejected_status(&error.code),
            &request_id,
        ),
        Ok(data) => {
            if call.rpc == "request_support_session" {
                notify_support_approvers(&state, &data).await;
            }
            let status = if call.created {
                StatusCode::CREATED
            } else {
                StatusCode::OK
            };
            ok(json!({ call.key: data }), status, &request_id)
        }
    }
}

/// Where an approver answers a support request: the Business Owner's Support &
/// Maintenance page; Client Admins land on their dashboard, which lists it.
fn support_approver_path(role_key: &str) -> &'static str {
    if role_key == "business_owner" {
        "/business-owner/support-maintenance"
    } else {
        "/"
    }
}

/// Email the dealership's support approvers that a request is waiting. Best effort:
/// the request stands whether or not the mail goes out.
async fn notify_support_approvers(state: &FnState, request_row: &Value) {
    let Some(organization_id) = request_row.get("organization_id").and_then(Value::as_str) else {
        return;
    };
    let purpose = request_row
        .get("purpose")
        .and_then(Value::as_str)
        .unwrap_or("Technical support");
    let Ok(Value::Array(approvers)) = service_rpc(
        state,
        "list_support_approver_contacts",
        json!({ "target_organization_id": organization_id }),
    )
    .await
    else {
        return;
    };
    let lines = vec![
        "Go Digital Marketing support is asking for temporary access to your CRM.".to_owned(),
        format!("Purpose: {purpose}"),
        "Nothing changes until you accept. While a session runs, your staff see a maintenance \
         screen; it lasts at most one hour and you can end it at any time."
            .to_owned(),
    ];
    for approver in approvers.iter().take(10) {
        let (Some(email), Some(role_key)) = (
            approver.get("email").and_then(Value::as_str),
            approver.get("role_key").and_then(Value::as_str),
        ) else {
            continue;
        };
        let Some(link) = crate::super_admin::app_link(
            state.app_base_url.as_deref(),
            support_approver_path(role_key),
        ) else {
            continue;
        };
        let notice = auth::mail::notice(
            email,
            "Support access requested for your CRM",
            &lines,
            "Review the request",
            &link,
            "support-request",
        );
        let _ = state.auth.send_notice(&notice).await;
    }
}

fn support_request_args(body: &Value) -> Checked<Value> {
    let object = check::object(body)?;
    let organization_id = check::uuid_field(object, "organization_id")?;
    let purpose = check::string_field(object, "purpose", true, 10, 500)?;
    let permissions = check::required(object, "permissions")?
        .as_array()
        .ok_or(Invalid)?;
    if permissions.is_empty() || permissions.len() > 20 {
        return Err(Invalid);
    }
    let permissions = permissions
        .iter()
        .map(|value| check::string(value, true, 1, 100))
        .collect::<Checked<Vec<String>>>()?;
    let minutes = match object.get("duration_minutes") {
        None => 30,
        Some(value) => check::int(value)?,
    };
    if !(5..=60).contains(&minutes) {
        return Err(Invalid);
    }
    Ok(json!({
        "target_organization_id": organization_id,
        "support_purpose": purpose,
        "capability_keys": permissions,
        "requested_minutes": minutes,
    }))
}

async fn support_session_request(state: FnState, request: FnRequest) -> Response {
    support_call(
        state,
        request,
        SupportCall {
            invalid: "The support request is invalid.",
            rejected_code: "SUPPORT_REQUEST_REJECTED",
            rejected_message: "The support request could not be created.",
            failed_code: "SUPPORT_REQUEST_FAILED",
            failed_message: "The support request could not be created.",
            rpc: "request_support_session",
            key: "support_request",
            created: true,
        },
        support_request_args,
    )
    .await
}

fn support_accept_args(body: &Value) -> Checked<Value> {
    let object = check::object(body)?;
    Ok(json!({
        "target_request_id": check::uuid_field(object, "request_id")?,
        "decision": check::one_of(object, "decision", &["APPROVE", "REJECT"])?,
        "decision_note": check::optional_string(object, "decision_note", true, 0, 500)?,
    }))
}

async fn support_session_accept(state: FnState, request: FnRequest) -> Response {
    support_call(
        state,
        request,
        SupportCall {
            invalid: "The support decision is invalid.",
            rejected_code: "SUPPORT_DECISION_REJECTED",
            rejected_message: "The support decision could not be saved.",
            failed_code: "SUPPORT_DECISION_FAILED",
            failed_message: "The support decision could not be saved.",
            rpc: "decide_support_session_request",
            key: "decision",
            created: false,
        },
        support_accept_args,
    )
    .await
}

fn support_end_args(body: &Value) -> Checked<Value> {
    let object = check::object(body)?;
    Ok(json!({
        "target_session_id": check::uuid_field(object, "session_id")?,
        "termination_reason": check::string_field(object, "reason", true, 3, 500)?,
    }))
}

async fn support_session_end(state: FnState, request: FnRequest) -> Response {
    support_call(
        state,
        request,
        SupportCall {
            invalid: "The support termination is invalid.",
            rejected_code: "SUPPORT_END_REJECTED",
            rejected_message: "The support session could not be ended.",
            failed_code: "SUPPORT_END_FAILED",
            failed_message: "The support session could not be ended.",
            rpc: "end_support_session",
            key: "support_session",
            created: false,
        },
        support_end_args,
    )
    .await
}

// ------------------------------------------------------------------ test drives

fn coordinate(object: &Map<String, Value>, key: &str, limit: f64) -> Checked<f64> {
    check::number_field(object, key, -limit, limit)
}

fn anchor_args(body: &Value) -> Checked<Value> {
    let object = check::object(body)?;
    let test_drive_id = check::uuid_field(object, "test_drive_id")?;
    let kind = check::one_of(object, "kind", &["start", "reached", "end"])?;
    let latitude = coordinate(object, "latitude", 90.0)?;
    let longitude = coordinate(object, "longitude", 180.0)?;
    let recorded_at = check::iso_datetime_field(object, "recorded_at")?;
    let odometer = match object.get("odometer") {
        None => None,
        Some(value) => {
            let value = check::int(value)?;
            if value < 0 {
                return Err(Invalid);
            }
            Some(value)
        }
    };
    Ok(json!({
        "target_test_drive_id": test_drive_id,
        "anchor_kind": kind,
        "latitude": latitude,
        "longitude": longitude,
        "recorded_at": recorded_at,
        "odometer": odometer,
        "expected_version": check::positive_int_field(object, "expected_version")?,
        "target_request_id": check::uuid_field(object, "request_id")?,
    }))
}

async fn test_drive_anchor(state: FnState, request: FnRequest) -> Response {
    let request_id = raw_request_id(&request.headers);
    if let Some(response) = post_only(&request, &request_id) {
        return response;
    }
    let failed = |request_id: &RequestId| {
        fail(
            "ANCHOR_FAILED",
            "The test-drive anchor could not be saved.",
            SERVER,
            request_id,
        )
    };
    let Some(body) = json_body(&request.body) else {
        return failed(&request_id);
    };
    let Ok(arguments) = anchor_args(&body) else {
        return fail(
            "INVALID_PAYLOAD",
            "Test-drive anchor is invalid.",
            UNPROCESSABLE,
            &request_id,
        );
    };
    match rpc(&state, &request, "record_test_drive_anchor_v2", arguments).await {
        Err(_) => fail(
            "ANCHOR_REJECTED",
            "The test-drive transition could not be saved.",
            StatusCode::CONFLICT,
            &request_id,
        ),
        Ok(data) => ok(json!({ "test_drive": data }), StatusCode::OK, &request_id),
    }
}

/// zod strips unknown keys, so each point is rebuilt from its four fields.
fn route_point(value: &Value) -> Checked<Value> {
    let object = check::object(value)?;
    Ok(json!({
        "sequenceNo": check::positive_int_field(object, "sequenceNo")?,
        "latitude": coordinate(object, "latitude", 90.0)?,
        "longitude": coordinate(object, "longitude", 180.0)?,
        "recordedAt": check::iso_datetime_field(object, "recordedAt")?,
    }))
}

fn complete_args(body: &Value) -> Checked<Value> {
    let object = check::object(body)?;
    let test_drive_id = check::uuid_field(object, "test_drive_id")?;
    let points = check::required(object, "points")?
        .as_array()
        .ok_or(Invalid)?;
    if points.len() > 2000 {
        return Err(Invalid);
    }
    let points = points
        .iter()
        .map(route_point)
        .collect::<Checked<Vec<Value>>>()?;
    Ok(json!({
        "target_test_drive_id": test_drive_id,
        "route_points": points,
        "encoded_polyline": check::optional_string(object, "encoded_polyline", false, 0, 100_000)?,
        "expected_version": check::positive_int_field(object, "expected_version")?,
        "target_request_id": check::uuid_field(object, "request_id")?,
    }))
}

async fn test_drive_complete(state: FnState, request: FnRequest) -> Response {
    let request_id = raw_request_id(&request.headers);
    if let Some(response) = post_only(&request, &request_id) {
        return response;
    }
    let Some(body) = json_body(&request.body) else {
        return fail(
            "ROUTE_FINALIZATION_FAILED",
            "The completed route could not be saved.",
            SERVER,
            &request_id,
        );
    };
    let Ok(arguments) = complete_args(&body) else {
        return fail(
            "INVALID_PAYLOAD",
            "Completed route data is invalid.",
            UNPROCESSABLE,
            &request_id,
        );
    };
    match rpc(&state, &request, "finalize_test_drive_route_v2", arguments).await {
        Err(_) => fail(
            "ROUTE_FINALIZATION_REJECTED",
            "The completed route could not be saved.",
            StatusCode::CONFLICT,
            &request_id,
        ),
        Ok(data) => ok(json!({ "test_drive": data }), StatusCode::OK, &request_id),
    }
}

// ------------------------------------------------------------------ mobile linking

fn nonce_hash(nonce: &str) -> String {
    URL_SAFE_NO_PAD.encode(digest::digest(&digest::SHA256, nonce.as_bytes()))
}

async fn mobile_link_create(state: FnState, request: FnRequest) -> Response {
    let request_id = raw_request_id(&request.headers);
    if let Some(response) = post_only(&request, &request_id) {
        return response;
    }
    let failed = |request_id: &RequestId| {
        fail(
            "MOBILE_LINK_CREATE_FAILED",
            "A mobile link challenge could not be created.",
            SERVER,
            request_id,
        )
    };
    let Some(user) = auth_user(&state, &request).await else {
        return unauthenticated(&request_id);
    };
    let context = access_context(&state, &request).await;
    let eligible = context.as_ref().is_some_and(|context| {
        text(context, "destination") == Some("CRM")
            && matches!(
                text(context, "role_key"),
                Some("telecaller" | "sales-consultant")
            )
    });
    let Some(context) = context.filter(|_| eligible) else {
        return fail(
            "MOBILE_ROLE_NOT_ELIGIBLE",
            "Mobile linking is available only for Telecaller and Sales Consultant accounts.",
            StatusCode::FORBIDDEN,
            &request_id,
        );
    };
    let mut random = [0_u8; 32];
    if SystemRandom::new().fill(&mut random).is_err() {
        return failed(&request_id);
    }
    let nonce = URL_SAFE_NO_PAD.encode(random);
    let expires_at = Utc::now() + Duration::minutes(3);
    let organization_id = context
        .get("organization_id")
        .and_then(Value::as_str)
        .and_then(|id| Uuid::parse_str(id).ok());
    let inserted = async {
        let mut tx = service_tx(&state).await?;
        let id: Uuid = sqlx::query_scalar(
            "insert into public.mobile_link_challenges \
             (organization_id, user_id, nonce_hash, expires_at) values ($1, $2, $3, $4) \
             returning id",
        )
        .bind(organization_id)
        .bind(user.id)
        .bind(nonce_hash(&nonce))
        .bind(truncate_ms(expires_at))
        .fetch_one(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok::<_, sqlx::Error>(id)
    }
    .await;
    let Ok(challenge_id) = inserted else {
        return failed(&request_id);
    };
    let qr_payload = format!(
        "godigitalcrm://link?challenge={}&nonce={}",
        encode_uri_component(&challenge_id.to_string()),
        encode_uri_component(&nonce),
    );
    ok(
        json!({
            "challenge_id": challenge_id,
            "qr_payload": qr_payload,
            "expires_at": iso(expires_at),
        }),
        StatusCode::CREATED,
        &request_id,
    )
}

/// JavaScript dates carry milliseconds, so the stored timestamp matches the one returned.
pub(crate) fn truncate_ms(time: DateTime<Utc>) -> DateTime<Utc> {
    DateTime::from_timestamp_millis(time.timestamp_millis()).unwrap_or(time)
}

fn exchange_input(body: &Value) -> Checked<(Uuid, String)> {
    let object = check::object(body)?;
    let challenge = check::uuid_field(object, "challenge_id")?;
    let nonce = check::string_field(object, "nonce", false, 32, 100)?;
    Ok((Uuid::parse_str(&challenge).map_err(|_| Invalid)?, nonce))
}

async fn mobile_link_exchange(state: FnState, request: FnRequest) -> Response {
    let request_id = raw_request_id(&request.headers);
    if let Some(response) = post_only(&request, &request_id) {
        return response;
    }
    // The TS parsed this outside its try, so a body that was not JSON escaped as a bare
    // runtime 500. It is the same invalid payload as any other.
    let Some((challenge_id, nonce)) = json_body(&request.body)
        .as_ref()
        .and_then(|body| exchange_input(body).ok())
    else {
        return fail(
            "INVALID_PAYLOAD",
            "Mobile link challenge is invalid.",
            UNPROCESSABLE,
            &request_id,
        );
    };
    let failed = |request_id: &RequestId| {
        fail(
            "MOBILE_LINK_EXCHANGE_FAILED",
            "The mobile app could not be linked.",
            SERVER,
            request_id,
        )
    };
    let claimed = async {
        let mut tx = service_tx(&state).await?;
        let now = truncate_ms(Utc::now());
        let row = sqlx::query(
            "update public.mobile_link_challenges set used_at = $3 \
             where id = $1 and nonce_hash = $2 and used_at is null and expires_at > $3 \
             returning user_id, organization_id",
        )
        .bind(challenge_id)
        .bind(nonce_hash(&nonce))
        .bind(now)
        .fetch_optional(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok::<_, sqlx::Error>(row)
    }
    .await;
    let Ok(Some(challenge)) = claimed else {
        return fail(
            "CHALLENGE_EXPIRED_OR_USED",
            "This mobile link has expired or was already used.",
            StatusCode::CONFLICT,
            &request_id,
        );
    };
    let user_id: Option<Uuid> = challenge.try_get("user_id").ok();
    let organization_id: Option<Uuid> = challenge.try_get("organization_id").ok();
    let profile = async {
        let mut tx = service_tx(&state).await?;
        let row: Option<(Option<String>, Option<bool>)> = sqlx::query_as(
            "select email, active from public.profiles where id = $1 and organization_id = $2",
        )
        .bind(user_id)
        .bind(organization_id)
        .fetch_optional(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok::<_, sqlx::Error>(row)
    }
    .await
    .ok()
    .flatten();
    let Some((email, Some(true))) = profile else {
        return fail(
            "ACCOUNT_INACTIVE",
            "This account is not active.",
            StatusCode::FORBIDDEN,
            &request_id,
        );
    };
    let link = state
        .auth
        .admin_generate_link(&json!({ "type": "magiclink", "email": email }))
        .await;
    let token_hash = link
        .ok()
        .and_then(|link| {
            link.get("hashed_token")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .filter(|hash| !hash.is_empty());
    let Some(token_hash) = token_hash else {
        return failed(&request_id);
    };
    ok(
        json!({
            "token_hash": token_hash,
            "verification_type": "email",
            "requires_mfa_check": true,
        }),
        StatusCode::OK,
        &request_id,
    )
}

// ------------------------------------------------------------------ object files

/// `safeObjectFileName` from `_shared/tigris.ts`.
pub fn safe_object_file_name(value: &str) -> String {
    use unicode_normalization::UnicodeNormalization as _;
    let mut out = String::with_capacity(value.len());
    let mut in_space = false;
    for c in value.nfkc() {
        let c = if c == '\\' || c == '/' || c <= '\u{1f}' || c == '\u{7f}' {
            '_'
        } else {
            c
        };
        if check::is_js_space(c) {
            if !in_space {
                out.push(' ');
            }
            in_space = true;
        } else {
            out.push(c);
            in_space = false;
        }
    }
    js_slice(check::js_trim(&out), 180)
}

/// `value.slice(0, units)` in UTF-16 units, never splitting a character.
fn js_slice(value: &str, units: usize) -> String {
    let mut used = 0;
    let mut out = String::new();
    for c in value.chars() {
        used += c.len_utf16();
        if used > units {
            break;
        }
        out.push(c);
    }
    out
}

/// `encodeURIComponent`.
pub fn encode_uri_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// `attachmentDisposition` from `_shared/tigris.ts`.
pub fn attachment_disposition(file_name: &str) -> String {
    let normalized = Some(safe_object_file_name(file_name))
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "download".into());
    let fallback: String = normalized
        .chars()
        .flat_map(|c| {
            let keep = (' '..='~').contains(&c) && c != '"' && c != '\\';
            let repeat = if keep { 1 } else { c.len_utf16() };
            std::iter::repeat_n(if keep { c } else { '_' }, repeat)
        })
        .collect();
    format!(
        "attachment; filename=\"{fallback}\"; filename*=UTF-8''{}",
        encode_uri_component(&normalized)
    )
}

struct ObjectFile {
    id: Uuid,
    organization_id: Uuid,
    branch_id: Option<Uuid>,
    resource_type: String,
    resource_id: Uuid,
    bucket: String,
    object_key: String,
    original_file_name: Option<String>,
    mime_type: Option<String>,
    size_bytes: Option<i64>,
}

async fn load_object_file(state: &FnState, id: Uuid) -> Result<Option<ObjectFile>, sqlx::Error> {
    let mut tx = service_tx(state).await?;
    let row = sqlx::query(
        "select id, organization_id, branch_id, resource_type::text as resource_type, resource_id, \
                bucket, object_key, original_file_name, mime_type, size_bytes::bigint as size_bytes \
         from public.object_files where id = $1 and deleted_at is null",
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    row.map(|row| {
        Ok(ObjectFile {
            id: row.try_get("id")?,
            organization_id: row.try_get("organization_id")?,
            branch_id: row.try_get("branch_id")?,
            resource_type: row.try_get("resource_type")?,
            resource_id: row.try_get("resource_id")?,
            bucket: row.try_get("bucket")?,
            object_key: row.try_get("object_key")?,
            original_file_name: row.try_get("original_file_name")?,
            mime_type: row.try_get("mime_type")?,
            size_bytes: row.try_get("size_bytes")?,
        })
    })
    .transpose()
}

async fn presign_download(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(response) = post_only(&request, &request_id) {
        return response;
    }
    let failed = |request_id: &RequestId| {
        fail(
            "DOWNLOAD_PRESIGN_FAILED",
            "A secure download URL could not be created.",
            SERVER,
            request_id,
        )
    };
    let Some(body) = json_body(&request.body) else {
        return failed(&request_id);
    };
    let Ok(file_id) = check::object(&body)
        .and_then(|object| check::uuid_field(object, "object_file_id"))
        .and_then(|id| Uuid::parse_str(&id).map_err(|_| Invalid))
    else {
        return fail(
            "INVALID_PAYLOAD",
            "The download request is invalid.",
            UNPROCESSABLE,
            &request_id,
        );
    };
    if auth_user(&state, &request).await.is_none() {
        return unauthenticated(&request_id);
    }
    match signed_download(&state, &request, file_id).await {
        Ok(data) => ok(data, StatusCode::OK, &request_id),
        Err(DownloadRefusal::NotFound) => fail(
            "OBJECT_FILE_NOT_FOUND",
            "The file was not found.",
            StatusCode::NOT_FOUND,
            &request_id,
        ),
        Err(DownloadRefusal::NotReady) => fail(
            "ACCESS_NOT_READY",
            "CRM access is not available.",
            StatusCode::FORBIDDEN,
            &request_id,
        ),
        Err(DownloadRefusal::Denied) => fail(
            "PERMISSION_DENIED",
            "You cannot download this file.",
            StatusCode::FORBIDDEN,
            &request_id,
        ),
        Err(DownloadRefusal::Failed) => failed(&request_id),
    }
}

/// Why a download link was not issued.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DownloadRefusal {
    NotFound,
    NotReady,
    Denied,
    Failed,
}

impl DownloadRefusal {
    fn code(self) -> &'static str {
        match self {
            Self::NotFound => "OBJECT_FILE_NOT_FOUND",
            Self::NotReady => "ACCESS_NOT_READY",
            Self::Denied => "PERMISSION_DENIED",
            Self::Failed => "DOWNLOAD_PRESIGN_FAILED",
        }
    }
}

/// A five-minute download link for one stored file, after the same checks presign-download
/// has always made: the caller's CRM access, the file's tenant, and the object's own
/// DOWNLOAD authorization. The caller must already be signed in.
async fn signed_download(
    state: &FnState,
    request: &FnRequest,
    file_id: Uuid,
) -> Result<Value, DownloadRefusal> {
    // supabase-js returned `data: null` on a query error, so an error reads as not found.
    let Some(file) = load_object_file(state, file_id).await.ok().flatten() else {
        return Err(DownloadRefusal::NotFound);
    };
    let context = access_context(state, request).await;
    let organization = file.organization_id.to_string();
    let allowed = context.as_ref().is_some_and(|context| {
        let crm = text(context, "destination") == Some("CRM");
        let platform_reviewer = crm
            && text(context, "role_key") == Some("super-admin")
            && context.get("mfa_satisfied") == Some(&Value::Bool(true));
        // An onboarding owner re-reading the company documents they uploaded.
        platform_reviewer || upload_access_ready(Some(context), &organization, &file.resource_type)
    });
    if !allowed {
        return Err(DownloadRefusal::NotReady);
    }
    let authorization = if file.resource_type == "report_export" {
        rpc(
            state,
            request,
            "authorize_report_export_download",
            json!({ "target_export_id": file.resource_id }),
        )
        .await
    } else {
        rpc(
            state,
            request,
            "authorize_object_action",
            json!({
                "target_organization_id": file.organization_id,
                "target_branch_id": file.branch_id,
                "target_resource_type": file.resource_type,
                "target_resource_id": file.resource_id,
                "target_action": "DOWNLOAD",
            }),
        )
        .await
    };
    if !authorization.as_ref().is_ok_and(truthy) {
        return Err(DownloadRefusal::Denied);
    }
    let Some(presigner) = &state.presigner else {
        return Err(DownloadRefusal::Failed);
    };
    let file_name = safe_object_file_name(
        Some(file.original_file_name.clone().unwrap_or_default())
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| format!("{}.bin", file.id))
            .as_str(),
    );
    let expires_at = iso(Utc::now() + Duration::minutes(5));
    let disposition = attachment_disposition(&file_name);
    let mut extra = vec![("response-content-disposition", disposition.as_str())];
    if let Some(mime) = &file.mime_type {
        extra.push(("response-content-type", mime.as_str()));
    }
    let download_url = presigner.presign(
        Method::Get,
        Some(&file.bucket),
        &file.object_key,
        5 * 60,
        &extra,
    );
    Ok(json!({
        "download_url": download_url,
        "expires_at": expires_at,
        "file_name": file_name,
        "mime_type": file.mime_type,
        "size_bytes": file.size_bytes,
    }))
}

/// Everything about an uploaded call recording in one answer: `state` (NO_RECORDING,
/// RECORDING_FAILED, NOT_REQUESTED, PROCESSING, READY or FAILED), the recording with a
/// five-minute audio link, the AI job, the transcript, the summary and the suggested lead
/// fields. Starting the AI stays an explicit request (`request_call_ai_processing`); this
/// only reads, so a client can poll it until `state` is READY.
async fn call_recording_result(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(response) = post_only(&request, &request_id) {
        return response;
    }
    let call_id = json_body(&request.body).and_then(|body| {
        check::object(&body)
            .and_then(|object| check::uuid_field(object, "call_id"))
            .ok()
    });
    let Some(call_id) = call_id else {
        return fail(
            "INVALID_PAYLOAD",
            "Send the call_id of the call.",
            UNPROCESSABLE,
            &request_id,
        );
    };
    if auth_user(&state, &request).await.is_none() {
        return unauthenticated(&request_id);
    }
    let mut result = match rpc(
        &state,
        &request,
        "get_call_recording_result",
        json!({ "target_call_id": call_id }),
    )
    .await
    {
        Ok(Value::Object(result)) => result,
        Ok(_) => {
            return fail(
                "CALL_RESULT_FAILED",
                "The call result could not be read.",
                SERVER,
                &request_id,
            );
        }
        Err(error) if error.message == "CALL_NOT_FOUND" => {
            return fail(
                "CALL_NOT_FOUND",
                "The call was not found.",
                StatusCode::NOT_FOUND,
                &request_id,
            );
        }
        Err(error) if error.status == StatusCode::FORBIDDEN || error.code == "42501" => {
            return fail(
                "PERMISSION_DENIED",
                "You cannot view this call.",
                StatusCode::FORBIDDEN,
                &request_id,
            );
        }
        Err(_) => {
            return fail(
                "CALL_RESULT_FAILED",
                "The call result could not be read.",
                SERVER,
                &request_id,
            );
        }
    };
    let file_id = result
        .get("recording")
        .and_then(Value::as_object)
        .filter(|recording| text(recording, "status") == Some("READY"))
        .and_then(|recording| text(recording, "object_file_id"))
        .and_then(|id| Uuid::parse_str(id).ok());
    let (audio, audio_error) = match file_id {
        Some(file_id) => match signed_download(&state, &request, file_id).await {
            Ok(link) => (link, Value::Null),
            Err(refusal) => (Value::Null, Value::from(refusal.code())),
        },
        None => (Value::Null, Value::Null),
    };
    result.insert("audio".into(), audio);
    result.insert("audio_error".into(), audio_error);
    ok(Value::Object(result), StatusCode::OK, &request_id)
}

const MB: i64 = 1024 * 1024;

fn upload_limit(resource_type: &str, mime: &str) -> Option<i64> {
    match resource_type {
        "profile" => match mime {
            "image/jpeg" | "image/png" | "image/webp" => Some(5 * MB),
            _ => None,
        },
        // Auto-call prompt recordings are played to customers by PIOPIY: short clips only.
        "auto_ivr_flow" => match mime {
            "audio/mpeg" | "audio/wav" | "audio/x-wav" => Some(5 * MB),
            _ => None,
        },
        "marketing_asset" => match mime {
            "image/jpeg" | "image/png" | "image/webp" => Some(20 * MB),
            "video/mp4" => Some(250 * MB),
            _ => None,
        },
        // The AI image brand kit: the guideline PDF, logos and sample posters.
        "marketing_brand" => match mime {
            "application/pdf" => Some(20 * MB),
            "image/jpeg" | "image/png" | "image/webp" => Some(10 * MB),
            _ => None,
        },
        _ => match mime {
            "application/pdf"
            | "application/msword"
            | "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            | "application/vnd.ms-excel"
            | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            | "image/jpeg"
            | "image/png"
            | "image/webp"
            | "image/heic" => Some(25 * MB),
            "audio/mpeg" | "audio/mp4" | "audio/wav" | "audio/x-wav" | "audio/ogg"
            | "audio/webm" => Some(100 * MB),
            "video/mp4" => Some(250 * MB),
            "text/plain" => Some(5 * MB),
            _ => None,
        },
    }
}

const UPLOAD_RESOURCE_TYPES: &[&str] = &[
    "organization",
    "customer",
    "lead",
    "call",
    "appointment",
    "test_drive",
    "quotation",
    "booking",
    "stock_unit",
    "exchange_case",
    "finance_case",
    "insurance_case",
    "rto_case",
    "delivery_case",
    // Before and after photos of an accessories fitting job (docs/accessories/README.md).
    "accessory_job",
    "profile",
    "auto_ivr_flow",
    // Images and MP4s for the marketing asset library (social posts, YouTube).
    "marketing_asset",
    "marketing_brand",
];

struct UploadInput {
    organization_id: String,
    branch_id: Option<String>,
    resource_type: String,
    resource_id: String,
    file_name: String,
    mime_type: String,
    size_bytes: i64,
    checksum_sha256: String,
}

fn upload_input(body: &Value) -> Checked<UploadInput> {
    let object = check::object(body)?;
    let organization_id = check::uuid_field(object, "organization_id")?;
    let branch_id = check::nullish_uuid_field(object, "branch_id")?;
    let resource_type = check::one_of(object, "resource_type", UPLOAD_RESOURCE_TYPES)?;
    let resource_id = check::uuid_field(object, "resource_id")?;
    let file_name = check::string_field(object, "file_name", true, 1, 255)?;
    if file_name
        .chars()
        .any(|c| c == '\\' || c == '/' || c <= '\u{1f}' || c == '\u{7f}')
    {
        return Err(Invalid);
    }
    let mime_type = check::string_field(object, "mime_type", true, 0, usize::MAX)?.to_lowercase();
    let size_bytes = check::int_field(object, "size_bytes")?;
    if size_bytes <= 0 {
        return Err(Invalid);
    }
    let checksum_sha256 = check::required(object, "checksum_sha256")?
        .as_str()
        .ok_or(Invalid)?
        .to_owned();
    let valid_checksum = checksum_sha256.len() == 44
        && checksum_sha256.ends_with('=')
        && checksum_sha256[..43]
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/');
    if !valid_checksum {
        return Err(Invalid);
    }
    Ok(UploadInput {
        organization_id,
        branch_id,
        resource_type,
        resource_id,
        file_name,
        mime_type,
        size_bytes,
        checksum_sha256,
    })
}

async fn presign_upload(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(response) = post_only(&request, &request_id) {
        return response;
    }
    let failed = |request_id: &RequestId| {
        fail(
            "UPLOAD_PRESIGN_FAILED",
            "A secure upload URL could not be created.",
            SERVER,
            request_id,
        )
    };
    let Some(body) = json_body(&request.body) else {
        return failed(&request_id);
    };
    let Ok(input) = upload_input(&body) else {
        return fail(
            "INVALID_PAYLOAD",
            "The upload request is invalid.",
            UNPROCESSABLE,
            &request_id,
        );
    };
    let profile_avatar = input.resource_type == "profile";
    let allowed = upload_limit(&input.resource_type, &input.mime_type)
        .is_some_and(|maximum| input.size_bytes <= maximum);
    if !allowed {
        return fail(
            "FILE_TYPE_OR_SIZE_NOT_ALLOWED",
            "The selected file type or size is not allowed.",
            UNPROCESSABLE,
            &request_id,
        );
    }
    if profile_avatar && input.branch_id.is_some() {
        return fail(
            "PROFILE_AVATAR_BRANCH_NOT_ALLOWED",
            "Profile images cannot be attached to a branch.",
            UNPROCESSABLE,
            &request_id,
        );
    }
    let Some(user_id) = kit::verified_user_id(&request) else {
        return unauthenticated(&request_id);
    };
    // Independent checks run together; nothing is written until both pass.
    // authorize_profile_avatar_action already applies the CRM-destination and
    // organization check from get_access_context, so avatars skip the repeat.
    let context = async {
        if profile_avatar {
            let mut context = Map::new();
            context.insert("destination".into(), json!("CRM"));
            context.insert("organization_id".into(), json!(input.organization_id));
            Some(context)
        } else {
            access_context(&state, &request).await
        }
    };
    let authorization = async {
        if profile_avatar {
            rpc(
                &state,
                &request,
                "authorize_profile_avatar_action",
                json!({
                    "target_organization_id": input.organization_id,
                    "target_profile_id": input.resource_id,
                    "target_action": "UPLOAD",
                }),
            )
            .await
        } else {
            rpc(
                &state,
                &request,
                "authorize_object_action",
                json!({
                    "target_organization_id": input.organization_id,
                    "target_branch_id": input.branch_id,
                    "target_resource_type": input.resource_type,
                    "target_resource_id": input.resource_id,
                    "target_action": "UPLOAD",
                }),
            )
            .await
        }
    };
    let (context, authorization) = tokio::join!(context, authorization);
    let ready = upload_access_ready(
        context.as_ref(),
        &input.organization_id,
        &input.resource_type,
    );
    if !ready {
        return fail(
            "ACCESS_NOT_READY",
            "CRM access is not available.",
            StatusCode::FORBIDDEN,
            &request_id,
        );
    }
    if !authorization.as_ref().is_ok_and(truthy) {
        return fail(
            "PERMISSION_DENIED",
            "You cannot upload to this record.",
            StatusCode::FORBIDDEN,
            &request_id,
        );
    }
    let Some(presigner) = &state.presigner else {
        return failed(&request_id);
    };
    let intent_id = Uuid::new_v4();
    let safe_file_name = safe_object_file_name(&input.file_name);
    let object_key = format!(
        "{}/{}/{}/{intent_id}-{safe_file_name}",
        input.organization_id, input.resource_type, input.resource_id
    );
    let bucket = presigner.bucket().to_owned();
    let expires_at = truncate_ms(Utc::now() + Duration::minutes(10));
    let inserted = async {
        let mut tx = service_tx(&state).await?;
        sqlx::query(
            "insert into public.object_upload_intents \
             (id, organization_id, branch_id, resource_type, resource_id, bucket, object_key, \
              file_name, expected_mime_type, expected_size_bytes, expected_checksum, requested_by, \
              expires_at) \
             values ($1, $2::uuid, $3::uuid, $4, $5::uuid, $6, $7, $8, $9, $10, $11, $12, $13)",
        )
        .bind(intent_id)
        .bind(&input.organization_id)
        .bind(&input.branch_id)
        .bind(&input.resource_type)
        .bind(&input.resource_id)
        .bind(&bucket)
        .bind(&object_key)
        .bind(&safe_file_name)
        .bind(&input.mime_type)
        .bind(input.size_bytes)
        .bind(&input.checksum_sha256)
        .bind(user_id)
        .bind(expires_at)
        .execute(&mut *tx)
        .await?;
        tx.commit().await
    }
    .await;
    if let Err(error) = inserted {
        if error.to_string().contains("PLAN_STORAGE_FULL") {
            return fail(
                "PLAN_STORAGE_FULL",
                "Your plan's file storage is full. Ask Go Digital Marketing for a bigger plan.",
                StatusCode::CONFLICT,
                &request_id,
            );
        }
        return failed(&request_id);
    }
    let upload_url = presigner.presign_with_headers(
        Method::Put,
        Some(&bucket),
        &object_key,
        10 * 60,
        &[
            ("content-type", input.mime_type.as_str()),
            ("x-amz-checksum-sha256", input.checksum_sha256.as_str()),
        ],
    );
    ok(
        json!({
            "upload_intent_id": intent_id,
            "upload_url": upload_url,
            "method": "PUT",
            "required_headers": {
                "content-type": input.mime_type,
                "x-amz-checksum-sha256": input.checksum_sha256,
            },
            "expires_at": iso(expires_at),
        }),
        StatusCode::CREATED,
        &request_id,
    )
}

// ------------------------------------------------------------------ tenant-provision

struct TenantInput {
    organization_name: String,
    organization_slug: String,
    legal_name: Option<String>,
    gst_number: Option<String>,
    owner_name: String,
    owner_email: String,
    plan_id: Option<String>,
    /// Optional organisation and owner details stored on the tenant (phone, address,
    /// dealer/OEM, notes). Validated here; `provision_tenant_owner` re-checks lengths.
    details: Map<String, Value>,
}

/// Optional free-text details accepted by `tenant-provision`, with their maximum length.
const TENANT_DETAIL_FIELDS: &[(&str, usize)] = &[
    ("primary_phone", 20),
    ("contact_email", 254),
    ("country", 80),
    ("state", 80),
    ("city", 80),
    ("dealer_oem", 120),
    ("dealer_code", 60),
    ("sales_contact", 160),
    ("notes", 1000),
    ("owner_phone", 20),
];

fn tenant_input(body: &Value) -> Checked<TenantInput> {
    use std::sync::LazyLock;
    static SLUG: LazyLock<fancy_regex::Regex> =
        LazyLock::new(|| check::pattern("^[a-z0-9]+(?:-[a-z0-9]+)*$"));
    static GST: LazyLock<fancy_regex::Regex> =
        LazyLock::new(|| check::pattern("^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$"));
    let object = check::object(body)?;
    let organization_name = check::string_field(object, "organization_name", true, 2, 160)?;
    let organization_slug = check::string_field(object, "organization_slug", true, 3, 63)?;
    if !check::matches_pattern(&SLUG, &organization_slug) {
        return Err(Invalid);
    }
    let legal_name = check::optional_string(object, "legal_name", true, 0, 200)?;
    let gst_number = match object.get("gst_number") {
        None => None,
        Some(value) => {
            let gst = check::string(value, true, 0, usize::MAX)?.to_uppercase();
            if !check::matches_pattern(&GST, &gst) {
                return Err(Invalid);
            }
            Some(gst)
        }
    };
    let owner_name = check::string_field(object, "owner_name", true, 2, 160)?;
    let owner_email = check::string_field(object, "owner_email", false, 0, 254)?;
    if !check::is_email(&owner_email) {
        return Err(Invalid);
    }
    let plan_id = check::nullish_uuid_field(object, "plan_id")?;
    let mut details = Map::new();
    for (key, max) in TENANT_DETAIL_FIELDS {
        if let Some(value) = check::optional_string(object, key, true, 0, *max)? {
            if !value.is_empty() {
                details.insert((*key).to_owned(), Value::String(value));
            }
        }
    }
    if let Some(Value::String(email)) = details.get("contact_email") {
        if !check::is_email(email) {
            return Err(Invalid);
        }
    }
    Ok(TenantInput {
        organization_name,
        organization_slug,
        legal_name,
        gst_number,
        owner_name,
        owner_email: owner_email.to_lowercase(),
        plan_id,
        details,
    })
}

/// `new URL('/auth/invite', new URL(APP_BASE_URL).origin)`, refusing what the TS refused.
pub(crate) fn invite_redirect(app_base_url: Option<&str>) -> Option<String> {
    let base = reqwest::Url::parse(app_base_url?.trim()).ok()?;
    if !matches!(base.scheme(), "http" | "https")
        || !base.username().is_empty()
        || base.password().is_some()
    {
        return None;
    }
    let origin = base.origin().ascii_serialization();
    reqwest::Url::parse(&origin)
        .and_then(|origin| origin.join("/auth/invite"))
        .ok()
        .map(|url| url.to_string())
}

async fn tenant_provision(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(response) = post_only(&request, &request_id) {
        return response;
    }
    let failed = |request_id: &RequestId| {
        fail(
            "TENANT_PROVISION_FAILED",
            "The tenant could not be created; no usable invitation was retained.",
            SERVER,
            request_id,
        )
    };
    let Some(body) = json_body(&request.body) else {
        return failed(&request_id);
    };
    let Ok(input) = tenant_input(&body) else {
        return fail(
            "INVALID_PAYLOAD",
            "The tenant invitation is invalid.",
            UNPROCESSABLE,
            &request_id,
        );
    };
    let Some(actor) = auth_user(&state, &request).await else {
        return unauthenticated(&request_id);
    };
    let context = access_context(&state, &request).await;
    let super_admin = context.as_ref().is_some_and(|context| {
        text(context, "destination") == Some("CRM")
            && text(context, "role_key") == Some("super-admin")
            && context.get("mfa_satisfied") == Some(&Value::Bool(true))
    });
    if !super_admin {
        return fail(
            "SUPER_ADMIN_MFA_REQUIRED",
            "Super Admin MFA is required to create a tenant.",
            StatusCode::FORBIDDEN,
            &request_id,
        );
    }
    let Some(redirect) = invite_redirect(state.app_base_url.as_deref()) else {
        return failed(&request_id);
    };
    // 1. The owner's auth user and one-time token, not emailed yet.
    let prepared = state
        .auth
        .admin_invite_prepare(
            &input.owner_email,
            &json!({
                "full_name": input.owner_name,
                "invited_role": "business_owner",
                "organization_slug": input.organization_slug,
            }),
            Some(&redirect),
        )
        .await;
    let prepared = match prepared {
        Ok(prepared) => prepared,
        Err(error) => {
            tracing::warn!(code = error.code, "owner invite could not be prepared");
            return fail(
                "OWNER_INVITE_FAILED",
                "The Business Owner could not be invited. This email already has an active account.",
                StatusCode::CONFLICT,
                &request_id,
            );
        }
    };
    // 2. The tenant, in one transaction. Only after it commits does the invite leave.
    let tenant = service_rpc(
        &state,
        "provision_tenant_owner",
        json!({
            "target_actor_id": actor.id,
            "target_owner_user_id": prepared.user_id,
            "target_owner_email": input.owner_email,
            "target_owner_name": input.owner_name,
            "target_organization_name": input.organization_name,
            "target_organization_slug": input.organization_slug,
            "target_legal_name": input.legal_name,
            "target_gst_number": input.gst_number,
            "target_request_id": request_id.0,
            "target_plan_id": input.plan_id,
            "target_details": Value::Object(input.details),
        }),
    )
    .await;
    let tenant = match tenant {
        Ok(tenant) => tenant,
        Err(error) => {
            tracing::warn!(code = %error.code, "provision_tenant_owner failed");
            // Remove the user only when this request created it. An owner invited by an
            // earlier attempt keeps their account; the stale token is never emailed.
            if prepared.created {
                if let Err(error) = state.auth.admin_delete_user(prepared.user_id, false).await {
                    tracing::warn!(code = error.code, "orphan invite could not be removed");
                }
            }
            return match error.message.as_str() {
                "OWNER_IDENTITY_ALREADY_PROVISIONED" => fail(
                    "OWNER_ALREADY_PROVISIONED",
                    "This email already belongs to a provisioned user.",
                    StatusCode::CONFLICT,
                    &request_id,
                ),
                "ORGANIZATION_SLUG_TAKEN" => fail(
                    "ORGANIZATION_SLUG_TAKEN",
                    "Another dealership already uses this slug.",
                    StatusCode::CONFLICT,
                    &request_id,
                ),
                "PLAN_NOT_FOUND" => fail(
                    "PLAN_NOT_FOUND",
                    "The selected plan is not active.",
                    UNPROCESSABLE,
                    &request_id,
                ),
                _ => failed(&request_id),
            };
        }
    };
    // 3. The email, reported honestly. A failed send keeps the tenant; the Super Admin
    //    can resend the invite from Business Owners.
    let invite_status = match state.auth.send_prepared_invite(&prepared).await {
        Ok(()) => "SENT",
        Err(_) => "FAILED",
    };
    ok(
        json!({
            "organization_id": tenant.get("organization_id"),
            "owner_user_id": tenant.get("owner_user_id"),
            "status": tenant.get("status"),
            "invite_status": invite_status,
        }),
        StatusCode::CREATED,
        &request_id,
    )
}

#[cfg(test)]
mod support_notice_tests {
    use super::support_approver_path;

    #[test]
    fn owners_go_to_their_support_page() {
        assert_eq!(
            support_approver_path("business_owner"),
            "/business-owner/support-maintenance"
        );
        assert_eq!(support_approver_path("client_admin"), "/");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn context(destination: &str, organization: &str) -> Map<String, Value> {
        let mut context = Map::new();
        context.insert("destination".into(), json!(destination));
        context.insert("organization_id".into(), json!(organization));
        context
    }

    #[test]
    fn onboarding_owner_may_move_only_company_documents() {
        let org = "6f1f6a3e-6b4e-4f2a-9a55-0c3f7e1b2a10";
        let onboarding = context("ONBOARDING", org);
        assert!(upload_access_ready(Some(&onboarding), org, "organization"));
        assert!(!upload_access_ready(Some(&onboarding), org, "lead"));
        assert!(!upload_access_ready(
            Some(&onboarding),
            "00000000-0000-0000-0000-000000000000",
            "organization"
        ));
        let crm = context("CRM", org);
        assert!(upload_access_ready(Some(&crm), org, "lead"));
        let maintenance = context("MAINTENANCE", org);
        assert!(!upload_access_ready(
            Some(&maintenance),
            org,
            "organization"
        ));
        assert!(!upload_access_ready(None, org, "organization"));
    }

    #[test]
    fn file_names_match_tigris_ts() {
        assert_eq!(safe_object_file_name("  a/b\\c\td  e  "), "a_b_c_d e");
        assert_eq!(safe_object_file_name("ﬁle.pdf"), "file.pdf");
        assert_eq!(safe_object_file_name(&"x".repeat(200)).len(), 180);
    }

    #[test]
    fn dispositions_match_tigris_ts() {
        assert_eq!(
            attachment_disposition("Quote \"A\".pdf"),
            "attachment; filename=\"Quote _A_.pdf\"; filename*=UTF-8''Quote%20%22A%22.pdf"
        );
        assert_eq!(
            attachment_disposition("रसीद.pdf"),
            "attachment; filename=\"____.pdf\"; \
             filename*=UTF-8''%E0%A4%B0%E0%A4%B8%E0%A5%80%E0%A4%A6.pdf"
        );
        assert_eq!(
            attachment_disposition(""),
            "attachment; filename=\"download\"; filename*=UTF-8''download"
        );
    }

    #[test]
    fn invite_redirect_uses_the_origin() {
        assert_eq!(
            invite_redirect(Some("https://crm.example.com/app/")).as_deref(),
            Some("https://crm.example.com/auth/invite")
        );
        assert_eq!(invite_redirect(Some("ftp://crm.example.com")), None);
        assert_eq!(invite_redirect(Some("https://u:p@crm.example.com")), None);
        assert_eq!(invite_redirect(None), None);
    }

    #[test]
    fn support_request_defaults_duration() {
        let args = support_request_args(&json!({
            "organization_id": "a63c5607-ff04-4d58-9ae8-51dc23c6f100",
            "purpose": "  Configure the IVR integration  ",
            "permissions": [" integrations.manage "],
        }));
        let args = args.unwrap_or_default();
        assert_eq!(args["requested_minutes"], 30);
        assert_eq!(args["support_purpose"], "Configure the IVR integration");
        assert_eq!(args["capability_keys"][0], "integrations.manage");
        assert!(
            support_request_args(&json!({
                "organization_id": "a63c5607-ff04-4d58-9ae8-51dc23c6f100",
                "purpose": "Configure the IVR integration",
                "permissions": [],
            }))
            .is_err()
        );
    }

    #[test]
    fn route_points_drop_extra_keys() {
        let point = route_point(&json!({
            "sequenceNo": 1, "latitude": 12.9, "longitude": 77.6,
            "recordedAt": "2026-11-14T10:00:00Z", "speed": 40
        }));
        assert!(point.is_ok_and(|point| point.get("speed").is_none()));
    }

    #[test]
    fn credit_amount_must_be_positive() {
        let base = json!({
            "organization_id": "a63c5607-ff04-4d58-9ae8-51dc23c6f100", "ledger": "AI",
            "amount": 0, "feature": "summary", "idempotency_key": "abcdefgh", "reason": "call"
        });
        assert!(credit_input(&base).is_err());
    }
}
