//! API-key provider connections: `integration-connect-brevo` and
//! `integration-connect-msg91`. The key is checked against the provider (Brevo's read-only
//! account call, or one real MSG91 test SMS), encrypted with the `_shared/crypto.ts`
//! envelope and saved with its branch mappings by one database call. Stored keys are
//! never returned; an empty key on an existing connection keeps the stored one.

use platform::outbound::ObservedSend;
use std::time::Duration;

use axum::http::StatusCode;
use axum::response::Response;
use chrono::Utc;
use serde_json::{Map, Value, json};
use sqlx::Row;

use crate::check::{self, Invalid};
use crate::common::Broken;
use crate::connections::{may_manage_connection, unauthenticated};
use crate::core::truthy;
use crate::kit::{self, auth_user, fail, json_body, ok, post_only};
use crate::{FnRequest, FnState, Registry};

pub fn register(registry: &mut Registry) {
    registry.register(
        "integration-connect-brevo",
        kit::handler(integration_connect_brevo),
    );
    registry.register(
        "integration-connect-msg91",
        kit::handler(integration_connect_msg91),
    );
    registry.register(
        "integration-connect-digitaladd",
        kit::handler(integration_connect_digitaladd),
    );
}

const SCOPE_MODES: [&str; 3] = ["ONE_BRANCH", "SELECTED_BRANCHES", "ALL_BRANCHES"];
const UNPROCESSABLE: StatusCode = StatusCode::UNPROCESSABLE_ENTITY;
const SERVER: StatusCode = StatusCode::INTERNAL_SERVER_ERROR;

/// Branch IDs that match the scope mode: unique, one for ONE_BRANCH, some for
/// SELECTED_BRANCHES and none for ALL_BRANCHES.
pub(crate) fn scope_shaped(scope_mode: &str, branch_ids: &[String]) -> bool {
    let mut unique = branch_ids.to_vec();
    unique.sort();
    unique.dedup();
    let count = branch_ids.len();
    unique.len() == count
        && match scope_mode {
            "ONE_BRANCH" => count == 1,
            "SELECTED_BRANCHES" => count >= 1,
            _ => count == 0,
        }
}

/// `z.preprocess(blank -> undefined, z.string().trim().min(min).max(max).optional())`.
pub(crate) fn optional_secret(
    object: &Map<String, Value>,
    key: &str,
    min: usize,
    max: usize,
) -> Result<Option<String>, Invalid> {
    match object.get(key) {
        None => Ok(None),
        Some(Value::String(text)) if check::js_trim(text).is_empty() => Ok(None),
        Some(value) => check::string(value, true, min, max).map(Some),
    }
}

/// `resolveStoredProviderSecret`: the entered value, else the stored one, else missing.
pub(crate) fn resolve_secret(entered: Option<&str>, stored: Option<&str>) -> Option<String> {
    entered
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .or_else(|| stored.map(str::trim).filter(|value| !value.is_empty()))
        .map(str::to_owned)
}

/// The scope gate both functions share: `authorize_integration_scope` for the requested
/// mapping, then `authorize_integration_connection_action` when replacing.
pub(crate) async fn scope_denied(
    state: &FnState,
    request: &FnRequest,
    organization_id: &str,
    scope_mode: &str,
    branch_ids: &[String],
) -> Option<Response> {
    let permitted = kit::rpc(
        state,
        request,
        "authorize_integration_scope",
        json!({
            "target_organization_id": organization_id,
            "target_permission": "integration.manage",
            "target_scope_mode": scope_mode,
            "target_branch_ids": branch_ids,
        }),
    )
    .await
    .is_ok_and(|value| truthy(&value));
    (!permitted).then(|| {
        fail(
            "BRANCH_SCOPE_DENIED",
            "The connection scope exceeds your authority.",
            StatusCode::FORBIDDEN,
            &request.request_id,
        )
    })
}

/// The live connection of this provider and its decrypted credential, if one is stored.
/// `Ok(None)` is a connection that no longer exists.
pub(crate) async fn existing_credential(
    state: &FnState,
    organization_id: &str,
    connection_id: &str,
    provider_key: &str,
) -> Result<Option<Option<Map<String, Value>>>, Broken> {
    let mut tx = crate::core::service_tx(state).await?;
    let exists = sqlx::query(
        "select id from public.connected_accounts where id = $1::uuid \
         and organization_id = $2::uuid and provider_key = $3 and deleted_at is null",
    )
    .bind(connection_id)
    .bind(organization_id)
    .bind(provider_key)
    .fetch_optional(&mut *tx)
    .await
    .ok()
    .flatten()
    .is_some();
    if !exists {
        return Ok(None);
    }
    let row = sqlx::query(
        "select encrypted_payload from public.integration_credentials \
         where organization_id = $1::uuid and connected_account_id = $2::uuid",
    )
    .bind(organization_id)
    .bind(connection_id)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    let Some(payload) = row.and_then(|row| row.get::<Option<Vec<u8>>, _>(0)) else {
        return Ok(Some(None));
    };
    let cipher = state.cipher.as_ref().ok_or(Broken)?;
    let stored: Map<String, Value> = cipher.decrypt_json(&payload).map_err(|_| Broken)?;
    Ok(Some(Some(stored)))
}

pub(crate) fn encrypt(state: &FnState, credential: &Value) -> Result<String, Broken> {
    state
        .cipher
        .as_ref()
        .ok_or(Broken)?
        .encrypt_json(credential)
        .map_err(|_| Broken)
}

pub(crate) fn stored_text<'a>(
    stored: Option<&'a Map<String, Value>>,
    key: &str,
) -> Option<&'a str> {
    stored
        .and_then(|stored| stored.get(key))
        .and_then(Value::as_str)
}

// ------------------------------------------------------------------ integration-connect-brevo

struct BrevoInput {
    organization_id: String,
    connection_id: Option<String>,
    display_name: String,
    scope_mode: String,
    branch_ids: Vec<String>,
    api_key: Option<String>,
    test_connection: bool,
}

fn brevo_input(body: &Value) -> Result<BrevoInput, Invalid> {
    let object = check::object(body)?;
    let display_name = match object.get("display_name") {
        None => "Brevo Email".to_owned(),
        Some(value) => check::string(value, true, 2, 120)?,
    };
    let input = BrevoInput {
        organization_id: check::uuid_field(object, "organization_id")?,
        connection_id: object.get("connection_id").map(check::uuid).transpose()?,
        display_name,
        scope_mode: check::one_of(object, "scope_mode", &SCOPE_MODES)?,
        branch_ids: check::uuid_list(object, "branch_ids", 100)?,
        api_key: optional_secret(object, "api_key", 10, 300)?,
        test_connection: match object.get("test_connection") {
            None => true,
            Some(value) => value.as_bool().ok_or(Invalid)?,
        },
    };
    let complete = input.connection_id.is_some() || input.api_key.is_some();
    (complete && scope_shaped(&input.scope_mode, &input.branch_ids))
        .then_some(input)
        .ok_or(Invalid)
}

/// `BrevoAccountError` codes and their messages.
fn brevo_failure(code: &'static str) -> &'static str {
    match code {
        "BREVO_IP_NOT_ALLOWED" => {
            "Authorize this server IP in Brevo Security settings, then try again."
        }
        "BREVO_AUTH_FAILED" => "Brevo rejected the API key.",
        "BREVO_RATE_LIMITED" => "Brevo is rate limiting requests. Try again shortly.",
        _ => "Brevo could not be reached. Try again shortly.",
    }
}

fn ip_rejection(message: &str) -> bool {
    static PATTERN: std::sync::LazyLock<fancy_regex::Regex> = std::sync::LazyLock::new(|| {
        fancy_regex::Regex::new(
            r"(?i)(?:unrecognised|unauthorized|unauthorised|unknown|allowed).*ip|ip.*(?:allowed|authoris|recognis)",
        )
        .expect("static pattern")
    });
    PATTERN.is_match(message).unwrap_or(false)
}

/// `verifyBrevoAccount`: `GET /v3/account`, keeping only the account email.
async fn verify_brevo_account(state: &FnState, api_key: &str) -> Result<String, &'static str> {
    let base = std::env::var("BREVO_API_URL").unwrap_or_else(|_| "https://api.brevo.com/v3".into());
    let response = state
        .http
        .get(format!("{}/account", base.trim_end_matches('/')))
        .header("api-key", api_key)
        .header("accept", "application/json")
        .timeout(Duration::from_secs(20))
        .send_observed("brevo")
        .await
        .map_err(|_| "BREVO_UNAVAILABLE")?;
    let status = response.status();
    let payload: Value = response.json().await.unwrap_or(Value::Null);
    if !status.is_success() {
        if payload
            .get("message")
            .and_then(Value::as_str)
            .is_some_and(ip_rejection)
        {
            return Err("BREVO_IP_NOT_ALLOWED");
        }
        return Err(match status.as_u16() {
            401 | 403 => "BREVO_AUTH_FAILED",
            429 => "BREVO_RATE_LIMITED",
            _ => "BREVO_UNAVAILABLE",
        });
    }
    payload
        .get("email")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or("BREVO_UNAVAILABLE")
}

async fn integration_connect_brevo(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(refused) = post_only(&request, &request_id) {
        return refused;
    }
    match brevo_run(&state, &request).await {
        Ok(response) => response,
        Err(Broken) => fail(
            "BREVO_CONNECT_FAILED",
            "The Brevo connection could not be saved.",
            SERVER,
            &request_id,
        ),
    }
}

async fn brevo_run(state: &FnState, request: &FnRequest) -> Result<Response, Broken> {
    let request_id = &request.request_id;
    let body = json_body(&request.body).ok_or(Broken)?;
    let Ok(input) = brevo_input(&body) else {
        return Ok(fail(
            "INVALID_PAYLOAD",
            "Check the Brevo key and branch scope.",
            UNPROCESSABLE,
            request_id,
        ));
    };
    let Some(user) = auth_user(state, request).await else {
        return Ok(unauthenticated(request_id));
    };
    if let Some(denied) = scope_denied(
        state,
        request,
        &input.organization_id,
        &input.scope_mode,
        &input.branch_ids,
    )
    .await
    {
        return Ok(denied);
    }
    let mut stored = None;
    if let Some(connection_id) = &input.connection_id {
        if !may_manage_connection(state, request, &input.organization_id, connection_id).await {
            return Ok(fail(
                "CONNECTION_SCOPE_DENIED",
                "You cannot replace this connection.",
                StatusCode::FORBIDDEN,
                request_id,
            ));
        }
        match existing_credential(state, &input.organization_id, connection_id, "brevo").await? {
            None => {
                return Ok(fail(
                    "BREVO_CONNECTION_NOT_FOUND",
                    "The Brevo connection no longer exists.",
                    StatusCode::NOT_FOUND,
                    request_id,
                ));
            }
            Some(credential) => stored = credential,
        }
    }
    let Some(api_key) = resolve_secret(
        input.api_key.as_deref(),
        stored_text(stored.as_ref(), "api_key"),
    ) else {
        return Ok(fail(
            "BREVO_API_KEY_REQUIRED",
            "Enter the Brevo API key.",
            UNPROCESSABLE,
            request_id,
        ));
    };
    let account_email = if input.test_connection {
        match verify_brevo_account(state, &api_key).await {
            Ok(email) => Some(email),
            Err(code) => return Ok(fail(code, brevo_failure(code), UNPROCESSABLE, request_id)),
        }
    } else {
        None
    };
    let tested_at = account_email.as_ref().map(|_| kit::iso(Utc::now()));
    let saved = kit::service_rpc(
        state,
        "save_brevo_integration_connection",
        json!({
            "target_organization_id": input.organization_id,
            "target_actor_id": user.id,
            "target_connection_id": input.connection_id,
            "target_display_name": input.display_name,
            "target_scope_mode": input.scope_mode,
            "target_branch_ids": input.branch_ids,
            "target_encrypted_payload": encrypt(state, &json!({ "api_key": api_key }))?,
            "target_tested_at": tested_at,
            "target_account_email": account_email,
            "target_request_id": request_id.0,
        }),
    )
    .await?;
    let status = if input.connection_id.is_some() {
        StatusCode::OK
    } else {
        StatusCode::CREATED
    };
    Ok(ok(saved, status, request_id))
}

// ------------------------------------------------------------------ integration-connect-msg91

struct Msg91Input {
    organization_id: String,
    connection_id: Option<String>,
    display_name: String,
    scope_mode: String,
    branch_ids: Vec<String>,
    authkey: Option<String>,
    sender_id: Option<String>,
    test_mobile: Option<String>,
    test_template_id: Option<String>,
}

/// The first zod issue, as the field it names and its message.
type Issue = (&'static str, String);

fn too_small(min: usize) -> String {
    format!("Too small: expected string to have >={min} characters")
}

fn too_big(max: usize) -> String {
    format!("Too big: expected string to have <={max} characters")
}

/// `z.string().trim().min().max()` with zod's messages.
fn sized(value: &Value, min: usize, max: usize) -> Result<String, String> {
    let Some(raw) = value.as_str() else {
        return Err(format!(
            "Invalid input: expected string, received {}",
            js_type(value)
        ));
    };
    let text = check::js_trim(raw);
    let length = check::js_len(text);
    if length < min {
        return Err(too_small(min));
    }
    if length > max {
        return Err(too_big(max));
    }
    Ok(text.to_owned())
}

fn js_type(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

/// `z.string().trim().max(n).optional().or(z.literal(''))`: blank is no value.
fn optional_short(
    object: &Map<String, Value>,
    key: &'static str,
    max: usize,
) -> Result<Option<String>, Issue> {
    match object.get(key) {
        None => Ok(None),
        Some(value) => match value.as_str() {
            Some(raw) if check::js_len(check::js_trim(raw)) <= max => {
                let text = check::js_trim(raw);
                Ok((!text.is_empty()).then(|| text.to_owned()))
            }
            Some(_) => Err((key, too_big(max))),
            None => Err((key, "Invalid input".into())),
        },
    }
}

/// The fields every API-key connection shares, as zod reported them for MSG91.
struct ConnectionFields {
    organization_id: String,
    connection_id: Option<String>,
    display_name: String,
    scope_mode: String,
    branch_ids: Vec<String>,
}

fn connection_fields(
    object: &Map<String, Value>,
    default_name: &str,
) -> Result<ConnectionFields, Option<Issue>> {
    let organization_id = match object.get("organization_id") {
        Some(Value::String(text)) if check::is_uuid(text) => text.clone(),
        Some(Value::String(_)) => return Err(Some(("organization_id", "Invalid UUID".into()))),
        other => {
            let received = other.map_or("undefined", js_type);
            return Err(Some((
                "organization_id",
                format!("Invalid input: expected string, received {received}"),
            )));
        }
    };
    let connection_id = match object.get("connection_id") {
        None => None,
        Some(Value::String(text)) if check::is_uuid(text) => Some(text.clone()),
        Some(_) => return Err(Some(("connection_id", "Invalid UUID".into()))),
    };
    let display_name = match object.get("display_name") {
        None => default_name.to_owned(),
        Some(value) => sized(value, 2, 120).map_err(|message| Some(("display_name", message)))?,
    };
    let scope_mode = match object.get("scope_mode") {
        None => "ALL_BRANCHES".to_owned(),
        Some(Value::String(text)) if SCOPE_MODES.contains(&text.as_str()) => text.clone(),
        Some(_) => {
            return Err(Some((
                "scope_mode",
                r#"Invalid option: expected one of "ONE_BRANCH"|"SELECTED_BRANCHES"|"ALL_BRANCHES""#.into(),
            )));
        }
    };
    let branch_ids = match object.get("branch_ids") {
        None => Vec::new(),
        Some(Value::Array(items)) if items.len() > 100 => {
            return Err(Some((
                "branch_ids",
                "Too big: expected array to have <=100 items".into(),
            )));
        }
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| {
                item.as_str()
                    .filter(|text| check::is_uuid(text))
                    .map(str::to_owned)
            })
            .collect::<Option<Vec<_>>>()
            .ok_or(Some(("branch_ids", "Invalid UUID".to_owned())))?,
        Some(other) => {
            return Err(Some((
                "branch_ids",
                format!("Invalid input: expected array, received {}", js_type(other)),
            )));
        }
    };
    Ok(ConnectionFields {
        organization_id,
        connection_id,
        display_name,
        scope_mode,
        branch_ids,
    })
}

/// The scope refinements, in their declared order.
fn scope_refusal(scope_mode: &str, branch_ids: &[String]) -> Option<Issue> {
    let mut unique = branch_ids.to_vec();
    unique.sort();
    unique.dedup();
    let count = branch_ids.len();
    let refusal = if unique.len() != count {
        Some("Duplicate branch.")
    } else {
        match scope_mode {
            "ONE_BRANCH" if count != 1 => Some("Select one branch."),
            "SELECTED_BRANCHES" if count < 1 => Some("Select branches."),
            "ALL_BRANCHES" if count != 0 => Some("Clear branches."),
            _ => None,
        }
    };
    refusal.map(|message| ("branch_ids", message.to_owned()))
}

fn msg91_input(body: &Value) -> Result<Msg91Input, Option<Issue>> {
    let object = check::object(body).map_err(|_| None)?;
    let ConnectionFields {
        organization_id,
        connection_id,
        display_name,
        scope_mode,
        branch_ids,
    } = connection_fields(object, "MSG91 SMS")?;
    let authkey = match object.get("authkey") {
        None => None,
        Some(Value::String(text)) if check::js_trim(text).is_empty() => None,
        Some(value) => Some(sized(value, 10, 200).map_err(|message| Some(("authkey", message)))?),
    };
    let sender_id = match object.get("sender_id") {
        None => None,
        Some(Value::String(text)) if text.is_empty() => None,
        Some(Value::String(text))
            if check::js_trim(text).len() == 6
                && check::js_trim(text)
                    .bytes()
                    .all(|byte| byte.is_ascii_alphabetic()) =>
        {
            Some(check::js_trim(text).to_owned())
        }
        // The union reports the string branch's own issue for a string.
        Some(Value::String(_)) => {
            return Err(Some(("sender_id", "Sender ID is 6 letters.".into())));
        }
        Some(_) => return Err(Some(("sender_id", "Invalid input".into()))),
    };
    let test_mobile = optional_short(object, "test_mobile", 20).map_err(Some)?;
    let test_template_id = optional_short(object, "test_template_id", 64).map_err(Some)?;
    let input = Msg91Input {
        organization_id,
        connection_id,
        display_name,
        scope_mode,
        branch_ids,
        authkey,
        sender_id,
        test_mobile,
        test_template_id,
    };
    // The refinements, in their declared order.
    if input.connection_id.is_none() && input.authkey.is_none() {
        return Err(Some((
            "authkey",
            "An authkey is required for a new connection.".into(),
        )));
    }
    if let Some(issue) = scope_refusal(&input.scope_mode, &input.branch_ids) {
        return Err(Some(issue));
    }
    if input.test_mobile.is_some() != input.test_template_id.is_some() {
        return Err(Some((
            "test_template_id",
            "Give both a test mobile and a template id, or neither.".into(),
        )));
    }
    if let Some(mobile) = &input.test_mobile
        && integrations::msg91::normalize_mobile(mobile).is_err()
    {
        return Err(Some(("test_mobile", "Invalid mobile.".into())));
    }
    Ok(input)
}

fn msg91_test_message(code: &str) -> &'static str {
    match code {
        "DRIP_SMS_AUTH_FAILED" => {
            "MSG91 rejected the authkey. Check it, and that this server is allowed in its IP whitelist."
        }
        "DRIP_SMS_IP_NOT_ALLOWED" => {
            "Allow this server IP in MSG91 Authkey settings, then try again."
        }
        "DRIP_SMS_TEMPLATE_INVALID" => "MSG91 did not accept that template id.",
        "DRIP_SMS_RATE_LIMITED" => "MSG91 is rate limiting this account. Try again in a minute.",
        "DRIP_SMS_PROVIDER_UNAVAILABLE" => "MSG91 could not be reached. Try again shortly.",
        _ => "MSG91 did not send the test SMS. Nothing was saved.",
    }
}

async fn integration_connect_msg91(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(refused) = post_only(&request, &request_id) {
        return refused;
    }
    match msg91_run(&state, &request).await {
        Ok(response) => response,
        Err(Broken) => fail(
            "MSG91_CONNECT_FAILED",
            "The MSG91 connection could not be saved.",
            SERVER,
            &request_id,
        ),
    }
}

async fn msg91_run(state: &FnState, request: &FnRequest) -> Result<Response, Broken> {
    let request_id = &request.request_id;
    let body = json_body(&request.body).ok_or(Broken)?;
    let input = match msg91_input(&body) {
        Ok(input) => input,
        Err(issue) => {
            let message = match issue {
                Some((field, message)) => {
                    format!("Check the {} field: {message}", field.replace('_', " "))
                }
                None => "The MSG91 connection details are invalid.".into(),
            };
            return Ok(fail("INVALID_PAYLOAD", &message, UNPROCESSABLE, request_id));
        }
    };
    let Some(user) = auth_user(state, request).await else {
        return Ok(unauthenticated(request_id));
    };
    if let Some(denied) = scope_denied(
        state,
        request,
        &input.organization_id,
        &input.scope_mode,
        &input.branch_ids,
    )
    .await
    {
        return Ok(denied);
    }
    let mut stored = None;
    if let Some(connection_id) = &input.connection_id {
        if !may_manage_connection(state, request, &input.organization_id, connection_id).await {
            return Ok(fail(
                "CONNECTION_SCOPE_DENIED",
                "You cannot replace this connection.",
                StatusCode::FORBIDDEN,
                request_id,
            ));
        }
        match existing_credential(state, &input.organization_id, connection_id, "msg91").await? {
            None => {
                return Ok(fail(
                    "MSG91_CONNECTION_NOT_FOUND",
                    "The selected MSG91 connection no longer exists.",
                    StatusCode::NOT_FOUND,
                    request_id,
                ));
            }
            Some(credential) => stored = credential,
        }
    }
    let Some(authkey) = resolve_secret(
        input.authkey.as_deref(),
        stored_text(stored.as_ref(), "authkey"),
    ) else {
        return Ok(fail(
            "MSG91_AUTHKEY_REQUIRED",
            "Enter the MSG91 authkey.",
            UNPROCESSABLE,
            request_id,
        ));
    };
    let sender_id = input
        .sender_id
        .clone()
        .or_else(|| stored_text(stored.as_ref(), "sender_id").map(str::to_owned));
    let credential = integrations::msg91::Msg91Credential {
        authkey: authkey.clone(),
        sender_id: sender_id.clone(),
    };
    let mut tested_at = None;
    let mut test_message_id = None;
    if let (Some(mobile), Some(template_id)) = (&input.test_mobile, &input.test_template_id) {
        let flow_url = std::env::var("MSG91_FLOW_URL")
            .unwrap_or_else(|_| integrations::msg91::FLOW_URL.into());
        match integrations::msg91::send_template_sms(
            &state.http,
            &flow_url,
            &credential,
            template_id,
            mobile,
            &Map::new(),
        )
        .await
        {
            Ok(id) => {
                test_message_id = Some(id);
                tested_at = Some(kit::iso(Utc::now()));
            }
            Err(error) => {
                return Ok(fail(
                    "MSG91_TEST_FAILED",
                    msg91_test_message(&error.code),
                    UNPROCESSABLE,
                    request_id,
                ));
            }
        }
    }
    let saved = kit::service_rpc(
        state,
        "save_msg91_integration_connection",
        json!({
            "target_organization_id": input.organization_id,
            "target_actor_id": user.id,
            "target_connection_id": input.connection_id,
            "target_display_name": input.display_name,
            "target_scope_mode": input.scope_mode,
            "target_branch_ids": input.branch_ids,
            "target_encrypted_payload": encrypt(state, &json!({
                "authkey": authkey,
                "sender_id": sender_id,
            }))?,
            "target_tested_at": tested_at,
            "target_sender_id": sender_id,
            "target_request_id": request_id.0,
        }),
    )
    .await?;
    let mut data = match saved {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    data.insert("test_message_id".into(), json!(test_message_id));
    let status = if input.connection_id.is_some() {
        StatusCode::OK
    } else {
        StatusCode::CREATED
    };
    Ok(ok(Value::Object(data), status, request_id))
}

// ------------------------------------------------------------------ integration-connect-digitaladd

struct DigitalAddInput {
    fields: ConnectionFields,
    api_key: Option<String>,
    client_id: Option<String>,
    sender_id: String,
    entity_id: String,
}

/// A secret field: blank keeps the stored value on an existing connection.
fn optional_key(
    object: &Map<String, Value>,
    key: &'static str,
    min: usize,
    max: usize,
) -> Result<Option<String>, Issue> {
    match object.get(key) {
        None => Ok(None),
        Some(Value::String(text)) if check::js_trim(text).is_empty() => Ok(None),
        Some(value) => sized(value, min, max)
            .map(Some)
            .map_err(|message| (key, message)),
    }
}

fn digitaladd_input(body: &Value) -> Result<DigitalAddInput, Option<Issue>> {
    use integrations::digitaladd::{valid_dlt_id, valid_sender_id};
    let object = check::object(body).map_err(|_| None)?;
    let fields = connection_fields(object, "DigitalAdd SMS")?;
    let api_key = optional_key(object, "api_key", 8, 200).map_err(Some)?;
    let client_id = optional_key(object, "client_id", 8, 200).map_err(Some)?;
    let text = |key: &str| {
        object
            .get(key)
            .and_then(Value::as_str)
            .map(|value| check::js_trim(value).to_owned())
            .unwrap_or_default()
    };
    let sender_id = text("sender_id").to_ascii_uppercase();
    let entity_id = text("entity_id");
    if fields.connection_id.is_none() && (api_key.is_none() || client_id.is_none()) {
        let field = if api_key.is_none() {
            "api_key"
        } else {
            "client_id"
        };
        return Err(Some((
            field,
            "An API key and client ID are required for a new connection.".into(),
        )));
    }
    if !valid_sender_id(&sender_id) {
        return Err(Some(("sender_id", "Sender ID is 6 letters.".into())));
    }
    if !valid_dlt_id(&entity_id) {
        return Err(Some((
            "entity_id",
            "DLT entity ID is the 10 to 25 digit number from your DLT portal.".into(),
        )));
    }
    if let Some(issue) = scope_refusal(&fields.scope_mode, &fields.branch_ids) {
        return Err(Some(issue));
    }
    Ok(DigitalAddInput {
        fields,
        api_key,
        client_id,
        sender_id,
        entity_id,
    })
}

fn digitaladd_test_message(code: &str) -> &'static str {
    match code {
        "DRIP_SMS_AUTH_FAILED" => {
            "DigitalAdd rejected the API key or client ID. Nothing was saved."
        }
        "DRIP_SMS_IP_NOT_ALLOWED" => {
            "DigitalAdd refused this server's IP address. Add it to the API IP whitelist in the panel, then try again."
        }
        "DRIP_SMS_ACCOUNT_INACTIVE" => {
            "The DigitalAdd account is locked, inactive or expired. Contact the provider."
        }
        "DRIP_SMS_PROVIDER_UNAVAILABLE" | "DRIP_SMS_RATE_LIMITED" => {
            "DigitalAdd could not be reached. Try again shortly."
        }
        _ => "DigitalAdd did not accept the connection test. Nothing was saved.",
    }
}

async fn integration_connect_digitaladd(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(refused) = post_only(&request, &request_id) {
        return refused;
    }
    match digitaladd_run(&state, &request).await {
        Ok(response) => response,
        Err(Broken) => fail(
            "DIGITALADD_CONNECT_FAILED",
            "The DigitalAdd connection could not be saved.",
            SERVER,
            &request_id,
        ),
    }
}

async fn digitaladd_run(state: &FnState, request: &FnRequest) -> Result<Response, Broken> {
    let request_id = &request.request_id;
    let body = json_body(&request.body).ok_or(Broken)?;
    let input = match digitaladd_input(&body) {
        Ok(input) => input,
        Err(issue) => {
            let message = match issue {
                Some((field, message)) => {
                    format!("Check the {} field: {message}", field.replace('_', " "))
                }
                None => "The DigitalAdd connection details are invalid.".into(),
            };
            return Ok(fail("INVALID_PAYLOAD", &message, UNPROCESSABLE, request_id));
        }
    };
    let fields = &input.fields;
    let Some(user) = auth_user(state, request).await else {
        return Ok(unauthenticated(request_id));
    };
    if let Some(denied) = scope_denied(
        state,
        request,
        &fields.organization_id,
        &fields.scope_mode,
        &fields.branch_ids,
    )
    .await
    {
        return Ok(denied);
    }
    let mut stored = None;
    if let Some(connection_id) = &fields.connection_id {
        if !may_manage_connection(state, request, &fields.organization_id, connection_id).await {
            return Ok(fail(
                "CONNECTION_SCOPE_DENIED",
                "You cannot replace this connection.",
                StatusCode::FORBIDDEN,
                request_id,
            ));
        }
        match existing_credential(
            state,
            &fields.organization_id,
            connection_id,
            integrations::digitaladd::PROVIDER_KEY,
        )
        .await?
        {
            None => {
                return Ok(fail(
                    "DIGITALADD_CONNECTION_NOT_FOUND",
                    "The selected DigitalAdd connection no longer exists.",
                    StatusCode::NOT_FOUND,
                    request_id,
                ));
            }
            Some(credential) => stored = credential,
        }
    }
    let api_key = resolve_secret(
        input.api_key.as_deref(),
        stored_text(stored.as_ref(), "api_key"),
    );
    let client_id = resolve_secret(
        input.client_id.as_deref(),
        stored_text(stored.as_ref(), "client_id"),
    );
    let (Some(api_key), Some(client_id)) = (api_key, client_id) else {
        return Ok(fail(
            "DIGITALADD_CREDENTIAL_REQUIRED",
            "Enter the DigitalAdd API key and client ID.",
            UNPROCESSABLE,
            request_id,
        ));
    };
    let credential = integrations::digitaladd::DigitalAddCredential {
        api_key,
        client_id,
        sender_id: input.sender_id.clone(),
        entity_id: input.entity_id.clone(),
    };
    // Always proven before saving, with the balance call: it checks the key, the client ID
    // and the IP lock without sending an SMS.
    let base = integrations::digitaladd::base_url_from_env();
    let credits = match integrations::digitaladd::balance(&state.http, &base, &credential).await {
        Ok(credits) => credits,
        Err(error) => {
            return Ok(fail(
                "DIGITALADD_TEST_FAILED",
                digitaladd_test_message(&error.code),
                UNPROCESSABLE,
                request_id,
            ));
        }
    };
    let tested_at = kit::iso(Utc::now());
    let saved = kit::service_rpc(
        state,
        "save_digitaladd_integration_connection",
        json!({
            "target_organization_id": fields.organization_id,
            "target_actor_id": user.id,
            "target_connection_id": fields.connection_id,
            "target_display_name": fields.display_name,
            "target_scope_mode": fields.scope_mode,
            "target_branch_ids": fields.branch_ids,
            "target_encrypted_payload": encrypt(state, &json!({
                "api_key": credential.api_key,
                "client_id": credential.client_id,
                "sender_id": credential.sender_id,
                "entity_id": credential.entity_id,
            }))?,
            "target_tested_at": tested_at,
            "target_sender_id": credential.sender_id,
            "target_entity_id": credential.entity_id,
            "target_secure_transport": base.starts_with("https://"),
            "target_request_id": request_id.0,
        }),
    )
    .await?;
    let mut data = match saved {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    data.insert("credits".into(), json!(credits));
    let status = if fields.connection_id.is_some() {
        StatusCode::OK
    } else {
        StatusCode::CREATED
    };
    Ok(ok(Value::Object(data), status, request_id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn brevo_input_follows_the_schema() {
        let org = "11111111-1111-4111-8111-111111111111";
        assert!(
            brevo_input(&json!({"organization_id": org, "scope_mode": "ALL_BRANCHES"})).is_err()
        );
        let input = brevo_input(&json!({
            "organization_id": org, "scope_mode": "ALL_BRANCHES", "api_key": "  xkeysib-1234567  "
        }))
        .unwrap();
        assert_eq!(input.api_key.as_deref(), Some("xkeysib-1234567"));
        assert!(input.test_connection);
        assert_eq!(input.display_name, "Brevo Email");
    }

    #[test]
    fn msg91_reports_the_first_issue() {
        let org = "11111111-1111-4111-8111-111111111111";
        let issue = |body: Value| msg91_input(&body).err().flatten();
        assert_eq!(
            issue(json!({"organization_id": org})),
            Some((
                "authkey",
                "An authkey is required for a new connection.".into()
            ))
        );
        assert_eq!(
            issue(json!({"organization_id": org, "authkey": "short"})),
            Some(("authkey", too_small(10)))
        );
        assert_eq!(
            issue(json!({"organization_id": org, "authkey": "1234567890", "test_mobile": "98450"})),
            Some((
                "test_template_id",
                "Give both a test mobile and a template id, or neither.".into()
            ))
        );
        assert!(
            issue(json!({"organization_id": org, "authkey": "1234567890", "sender_id": "GODIGI"}))
                .is_none()
        );
    }

    #[test]
    fn matches_brevo_ip_messages() {
        assert!(ip_rejection(
            "We have detected you are using an unrecognised IP address"
        ));
        assert!(!ip_rejection("Key not found"));
    }

    #[test]
    fn digitaladd_input_follows_the_schema() {
        let org = "11111111-1111-4111-8111-111111111111";
        let issue = |body: Value| {
            digitaladd_input(&body)
                .err()
                .flatten()
                .map(|(field, _)| field)
        };
        let base = json!({
            "organization_id": org, "api_key": "key-12345678", "client_id": "client-123",
            "sender_id": "godigi", "entity_id": "1201160000000000001"
        });
        let input = digitaladd_input(&base).unwrap();
        assert_eq!(input.sender_id, "GODIGI");
        assert_eq!(input.fields.display_name, "DigitalAdd SMS");
        let mut missing_key = base.clone();
        missing_key["api_key"] = json!("");
        assert_eq!(issue(missing_key.clone()), Some("api_key"));
        // An existing connection keeps its stored key when the field is blank.
        missing_key["connection_id"] = json!("22222222-2222-4222-8222-222222222222");
        assert!(digitaladd_input(&missing_key).is_ok());
        let mut bad_sender = base.clone();
        bad_sender["sender_id"] = json!("GO1234");
        assert_eq!(issue(bad_sender), Some("sender_id"));
        let mut bad_entity = base.clone();
        bad_entity["entity_id"] = json!("PE-12");
        assert_eq!(issue(bad_entity), Some("entity_id"));
        let mut bad_scope = base;
        bad_scope["scope_mode"] = json!("ONE_BRANCH");
        assert_eq!(issue(bad_scope), Some("branch_ids"));
    }
}
