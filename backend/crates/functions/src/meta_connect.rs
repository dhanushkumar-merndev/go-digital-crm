//! `integration-connect-whatsapp` (a WhatsApp Cloud phone number) and
//! `integration-connect-meta` (a Facebook Page on the dealership's own Meta app, for lead
//! ads). Both check the credential against the Graph API, then save the connection, its
//! encrypted credential and its branch mappings.
//!
//! Differences from the TS, each fixing a defect:
//! - The rows are written in one transaction, so a failure part way leaves no
//!   half-saved connection (the TS wrote them one PostgREST call at a time, and a failed
//!   create left a connection behind in `ERROR`).
//! - A request body that is not JSON answers 422 `INVALID_PAYLOAD`, not a 500 that said
//!   the provider had accepted the credential.
//! - Nothing is written to `error_logs` or a connection marked `ERROR` before the caller
//!   is authorised for that organisation and connection; the TS did both for any caller
//!   when the function's own configuration was missing.

use platform::outbound::ObservedSend;
use std::time::Duration;

use axum::http::StatusCode;
use axum::response::Response;
use chrono::Utc;
use serde_json::{Map, Value, json};
use sqlx::{Postgres, Row, Transaction};
use uuid::Uuid;

use crate::check::{self, Invalid};
use crate::common::Broken;
use crate::connect::{optional_secret, resolve_secret, scope_denied, scope_shaped};
use crate::connections::{may_manage_connection, unauthenticated};
use crate::core::service_tx;
use crate::kit::{self, AuthUser, auth_user, fail, json_body, ok, post_only};
use crate::portal_connect::encode_component;
use crate::{FnRequest, FnState, Registry};

pub fn register(registry: &mut Registry) {
    registry.register(
        "integration-connect-whatsapp",
        kit::handler(integration_connect_whatsapp),
    );
    registry.register(
        "integration-connect-meta",
        kit::handler(integration_connect_meta),
    );
}

const SCOPE_MODES: [&str; 3] = ["ONE_BRANCH", "SELECTED_BRANCHES", "ALL_BRANCHES"];
const GRAPH_TIMEOUT: Duration = Duration::from_secs(15);
const GRAPH_RATE_LIMIT_CODES: [f64; 6] = [4.0, 17.0, 32.0, 613.0, 80007.0, 130429.0];
const MAPPING_CONFLICT: &str = "on conflict (connected_account_id, branch_id, \
    external_resource_type, external_resource_id) do update set deleted_at = null, \
    organization_id = excluded.organization_id, team_id = excluded.team_id, \
    external_resource_label = excluded.external_resource_label";

/// The fields both connections share.
struct Scope {
    organization_id: String,
    connection_id: Option<String>,
    display_name: String,
    scope_mode: String,
    branch_ids: Vec<String>,
}

fn scope(object: &Map<String, Value>) -> Result<Scope, Invalid> {
    Ok(Scope {
        organization_id: check::uuid_field(object, "organization_id")?,
        connection_id: object.get("connection_id").map(check::uuid).transpose()?,
        display_name: check::string(object.get("display_name").ok_or(Invalid)?, true, 2, 120)?,
        scope_mode: check::one_of(object, "scope_mode", &SCOPE_MODES)?,
        branch_ids: check::uuid_list(object, "branch_ids", 100)?,
    })
}

/// The scope rules plus "the default branch is inside a branch-limited scope".
fn scope_holds(scope: &Scope, default_branch: &str) -> bool {
    scope_shaped(&scope.scope_mode, &scope.branch_ids)
        && (scope.scope_mode == "ALL_BRANCHES"
            || scope.branch_ids.iter().any(|id| id == default_branch))
}

/// `PUBLIC_EDGE_FUNCTION_BASE_URL`, required here, without its trailing slash.
fn function_base() -> Result<String, Broken> {
    let base = std::env::var("PUBLIC_EDGE_FUNCTION_BASE_URL")
        .ok()
        .filter(|value| !value.is_empty())
        .ok_or(Broken)?;
    let base = base.strip_suffix('/').unwrap_or(&base).to_owned();
    reqwest::Url::parse(&base).map_err(|_| Broken)?;
    Ok(base)
}

fn graph_base() -> String {
    integrations::oauth::Endpoints::from_env().graph
}

/// The caller, then the scope and connection gates. `Err` is the answer to send.
async fn authorise(
    state: &FnState,
    request: &FnRequest,
    scope: &Scope,
) -> Result<AuthUser, Box<Response>> {
    let request_id = &request.request_id;
    let Some(user) = auth_user(state, request).await else {
        return Err(Box::new(unauthenticated(request_id)));
    };
    if let Some(denied) = scope_denied(
        state,
        request,
        &scope.organization_id,
        &scope.scope_mode,
        &scope.branch_ids,
    )
    .await
    {
        return Err(Box::new(denied));
    }
    if let Some(connection_id) = &scope.connection_id
        && !may_manage_connection(state, request, &scope.organization_id, connection_id).await
    {
        return Err(Box::new(fail(
            "CONNECTION_SCOPE_DENIED",
            "You cannot replace this connection.",
            StatusCode::FORBIDDEN,
            request_id,
        )));
    }
    Ok(user)
}

/// The stored credential and its key version, decrypted. The flag is true when a credential
/// exists but cannot be decrypted (saved under another encryption key, e.g. a restored
/// production copy): its values are then unknown and must be entered again.
async fn stored_credential(
    state: &FnState,
    tx: &mut Transaction<'static, Postgres>,
    organization_id: &str,
    connection_id: &str,
) -> Result<(Option<Map<String, Value>>, i32, bool), Broken> {
    let row = sqlx::query(
        "select encrypted_payload, key_version from public.integration_credentials \
         where organization_id = $1::uuid and connected_account_id = $2::uuid",
    )
    .bind(organization_id)
    .bind(connection_id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(row) = row else {
        return Ok((None, 0, false));
    };
    let version: i32 = row.get::<Option<i32>, _>(1).unwrap_or(0);
    let Some(payload) = row.get::<Option<Vec<u8>>, _>(0) else {
        return Ok((None, version, false));
    };
    let cipher = state.cipher.as_ref().ok_or(Broken)?;
    Ok(match cipher.decrypt_json(&payload) {
        Ok(values) => (Some(values), version, false),
        Err(_) => {
            tracing::warn!(
                connection = connection_id,
                "stored Meta credential cannot be decrypted"
            );
            (None, version, true)
        }
    })
}

/// Which secret fields must be typed again because the saved ones cannot be read.
fn reenter_message(fields: &[&str]) -> String {
    format!(
        "The saved secrets for this connection cannot be read. Enter the {} again, then save.",
        fields.join(" and ")
    )
}

fn stored_text(stored: Option<&Map<String, Value>>, key: &str) -> Option<String> {
    stored
        .and_then(|stored| stored.get(key))
        .and_then(Value::as_str)
        .map(str::to_owned)
}

/// The live connection's `connection_config`, `None` when there is no such connection.
async fn existing_config(
    tx: &mut Transaction<'static, Postgres>,
    organization_id: &str,
    connection_id: &str,
    provider_key: &str,
) -> Result<Option<Map<String, Value>>, Broken> {
    let row = sqlx::query(
        "select connection_config from public.connected_accounts where id = $1::uuid \
         and organization_id = $2::uuid and provider_key = $3 and deleted_at is null",
    )
    .bind(connection_id)
    .bind(organization_id)
    .bind(provider_key)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row.map(|row| match row.get::<Option<Value>, _>(0) {
        Some(Value::Object(config)) => config,
        _ => Map::new(),
    }))
}

/// Whether another connection already routes this Page or phone number.
async fn routed_elsewhere(
    state: &FnState,
    resource_type: &str,
    resource_id: &str,
    connection_id: Option<&str>,
) -> Result<bool, Broken> {
    let mut tx = service_tx(state).await?;
    let owner: Option<Uuid> = sqlx::query_scalar(
        "select connected_account_id from public.integration_branch_mappings \
         where external_resource_type = $1 and external_resource_id = $2 \
         and deleted_at is null limit 1",
    )
    .bind(resource_type)
    .bind(resource_id)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(owner.is_some_and(|owner| connection_id != Some(owner.to_string().as_str())))
}

/// Soft-deletes the old mappings, then writes one `CONNECTION_SCOPE` row per branch
/// (the default branch carries the team) and the provider route row.
#[allow(clippy::too_many_arguments)]
async fn write_mappings(
    tx: &mut Transaction<'static, Postgres>,
    organization_id: &str,
    connection_id: Uuid,
    scope: &Scope,
    default_branch: &str,
    team: Option<&str>,
    routes: &[(&str, &str, Option<&str>)],
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "update public.integration_branch_mappings set deleted_at = now() \
         where connected_account_id = $1 and deleted_at is null",
    )
    .bind(connection_id)
    .execute(&mut **tx)
    .await?;
    if scope.scope_mode != "ALL_BRANCHES" {
        for branch_id in &scope.branch_ids {
            sqlx::query(&format!(
                "insert into public.integration_branch_mappings (organization_id, \
                 connected_account_id, branch_id, team_id, external_resource_type, \
                 external_resource_id) values ($1::uuid, $2, $3::uuid, $4::uuid, \
                 'CONNECTION_SCOPE', $3) {MAPPING_CONFLICT}"
            ))
            .bind(organization_id)
            .bind(connection_id)
            .bind(branch_id)
            .bind(if branch_id == default_branch {
                team
            } else {
                None
            })
            .execute(&mut **tx)
            .await?;
        }
    }
    for route in routes {
        sqlx::query(&format!(
            "insert into public.integration_branch_mappings (organization_id, \
             connected_account_id, branch_id, team_id, external_resource_type, \
             external_resource_id, external_resource_label) values ($1::uuid, $2, $3::uuid, \
             $4::uuid, $5, $6, $7) {MAPPING_CONFLICT}"
        ))
        .bind(organization_id)
        .bind(connection_id)
        .bind(default_branch)
        .bind(team)
        .bind(route.0)
        .bind(route.1)
        .bind(route.2)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

async fn upsert_credential(
    state: &FnState,
    tx: &mut Transaction<'static, Postgres>,
    organization_id: &str,
    connection_id: Uuid,
    credential: &Value,
    key_version: i32,
    actor: Uuid,
) -> Result<(), sqlx::Error> {
    let encrypted = state
        .cipher
        .as_ref()
        .and_then(|cipher| cipher.encrypt_json_bytes(credential).ok())
        .ok_or_else(|| sqlx::Error::Protocol("credential encryption unavailable".into()))?;
    sqlx::query(
        "insert into public.integration_credentials (organization_id, connected_account_id, \
         encrypted_payload, key_version, cipher_version, replaced_by, updated_at) \
         values ($1::uuid, $2, $3, $4, 'AES-256-GCM-v1', $5, now()) \
         on conflict (connected_account_id) do update set \
         organization_id = excluded.organization_id, encrypted_payload = excluded.encrypted_payload, \
         key_version = excluded.key_version, cipher_version = excluded.cipher_version, \
         replaced_by = excluded.replaced_by, updated_at = now()",
    )
    .bind(organization_id)
    .bind(connection_id)
    .bind(&encrypted)
    .bind(key_version)
    .bind(actor)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn audit_with_branch(
    tx: &mut Transaction<'static, Postgres>,
    organization_id: &str,
    actor: Uuid,
    action: &str,
    connection_id: Uuid,
    branch_id: &str,
    request_id: &str,
    metadata: Value,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "insert into public.audit_logs (organization_id, actor_id, action, resource_type, \
         resource_id, branch_id, request_id, metadata) values ($1::uuid, $2, $3, \
         'connected_account', $4, $5::uuid, $6::uuid, $7)",
    )
    .bind(organization_id)
    .bind(actor)
    .bind(action)
    .bind(connection_id.to_string())
    .bind(branch_id)
    .bind(request_id)
    .bind(metadata)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn mark_failed(state: &FnState, organization_id: &str, connection_id: &str, code: &str) {
    let write = async {
        let mut tx = service_tx(state).await?;
        sqlx::query(
            "update public.connected_accounts set status = 'ERROR', last_error_code = $3 \
             where id = $1::uuid and organization_id = $2::uuid",
        )
        .bind(connection_id)
        .bind(organization_id)
        .bind(code)
        .execute(&mut *tx)
        .await?;
        tx.commit().await
    };
    if let Err(error) = write.await {
        tracing::warn!(%error, "could not mark the connection failed");
    }
}

async fn error_log(
    state: &FnState,
    organization_id: &str,
    request_id: &str,
    service: &str,
    (code, message): (&str, &str),
    context: Value,
) {
    let write = async {
        let mut tx = service_tx(state).await?;
        sqlx::query(
            "insert into public.error_logs (organization_id, reference_id, service, safe_code, \
             safe_message, sanitized_context) values ($1::uuid, $2::uuid, $3, $4, $5, $6)",
        )
        .bind(organization_id)
        .bind(request_id)
        .bind(service)
        .bind(code)
        .bind(message)
        .bind(context)
        .execute(&mut *tx)
        .await?;
        tx.commit().await
    };
    if let Err(error) = write.await {
        tracing::warn!(%error, service, "error log insert failed");
    }
}

/// GET a Graph URL. `Err` only when no answer came back; a body that is not JSON is null.
async fn graph_get(
    state: &FnState,
    url: reqwest::Url,
    bearer: &str,
) -> Result<(u16, Value), reqwest::Error> {
    let response = state
        .http
        .get(url)
        .bearer_auth(bearer)
        .timeout(GRAPH_TIMEOUT)
        .send_observed("meta-graph")
        .await?;
    let status = response.status().as_u16();
    Ok((status, response.json().await.unwrap_or(Value::Null)))
}

// ---------------------------------------------------------------- WhatsApp Graph errors

/// A Graph rejection reduced to a stable CRM code; Graph's own message text is dropped.
pub(crate) struct GraphRejection {
    pub code: &'static str,
    pub message: String,
    pub status: StatusCode,
    pub provider_code: Option<f64>,
    pub provider_subcode: Option<f64>,
    pub provider_type: Option<String>,
    pub fbtrace_id: Option<String>,
}

/// `Number(value)` kept only when finite; a missing value is `None`.
fn finite(value: Option<&Value>) -> Option<f64> {
    value.and_then(check::js_number).filter(|n| n.is_finite())
}

/// `text`: a trimmed non-empty string, or a finite number as text.
fn graph_text(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(text) if !text.trim().is_empty() => Some(text.trim().to_owned()),
        Value::Number(number) => Some(number.to_string()),
        _ => None,
    }
}

/// A JS number in JSON: whole numbers stay integers, as `JSON.stringify` writes them.
fn json_number(value: Option<f64>) -> Value {
    match value {
        Some(n) if n.fract() == 0.0 && n.abs() < 9.0e15 => json!(n as i64),
        Some(n) => json!(n),
        None => Value::Null,
    }
}

fn js_number_text(value: f64) -> String {
    if value.fract() == 0.0 && value.abs() < 1e21 {
        format!("{value:.0}")
    } else {
        value.to_string()
    }
}

/// `classifyWhatsAppGraphError`.
pub(crate) fn classify_whatsapp_graph_error(http_status: u16, body: &Value) -> GraphRejection {
    let error = body.get("error").filter(|error| error.is_object());
    let code = finite(error.and_then(|e| e.get("code")));
    let subcode = finite(error.and_then(|e| e.get("error_subcode")));
    let (code_text, message, status): (&'static str, String, u16) = match code {
        Some(190.0) => (
            "WHATSAPP_TOKEN_INVALID",
            if subcode == Some(463.0) {
                "Meta says this access token has expired. Generate a System User token set to never expire."
            } else {
                "Meta did not accept this access token. Copy the full token again or generate a new one."
            }
            .into(),
            422,
        ),
        Some(100.0) if subcode == Some(33.0) => (
            "WHATSAPP_ASSET_NOT_ASSIGNED",
            "This token cannot see that phone number. Assign the WhatsApp account to the System User with full control, then generate a new token.".into(),
            422,
        ),
        Some(100.0) => (
            "WHATSAPP_PHONE_NUMBER_ID_INVALID",
            "Meta did not recognise the phone number ID. Copy it from WhatsApp Manager > API Setup; it is not the WhatsApp Business Account ID or the phone number itself.".into(),
            422,
        ),
        Some(code) if code == 10.0 || (200.0..=299.0).contains(&code) => (
            "WHATSAPP_PERMISSION_MISSING",
            "This token is missing WhatsApp permissions. Generate it again with whatsapp_business_messaging and whatsapp_business_management.".into(),
            422,
        ),
        Some(code) if GRAPH_RATE_LIMIT_CODES.contains(&code) => (
            "WHATSAPP_RATE_LIMITED",
            "Meta is rate limiting this account. Wait a few minutes and try again.".into(),
            429,
        ),
        _ if http_status >= 500 || code == Some(1.0) || code == Some(2.0) => (
            "WHATSAPP_PROVIDER_UNAVAILABLE",
            "Meta could not process the check right now. Try again in a few minutes.".into(),
            502,
        ),
        None => (
            "WHATSAPP_CONNECTION_TEST_FAILED",
            "WhatsApp rejected the phone-number credential.".into(),
            422,
        ),
        Some(code) => (
            "WHATSAPP_CONNECTION_TEST_FAILED",
            format!(
                "WhatsApp rejected the phone-number credential (Meta error {}{}).",
                js_number_text(code),
                subcode.map_or(String::new(), |s| format!("/{}", js_number_text(s)))
            ),
            422,
        ),
    };
    GraphRejection {
        code: code_text,
        message,
        status: StatusCode::from_u16(status).unwrap_or(StatusCode::UNPROCESSABLE_ENTITY),
        provider_code: code,
        provider_subcode: subcode,
        provider_type: graph_text(error.and_then(|e| e.get("type"))),
        fbtrace_id: graph_text(error.and_then(|e| e.get("fbtrace_id"))),
    }
}

// ------------------------------------------------------------------- WhatsApp connect

struct WhatsAppInput {
    scope: Scope,
    default_inbound_branch_id: String,
    default_team_id: Option<String>,
    phone_number_id: String,
    whatsapp_business_account_id: String,
    access_token: Option<String>,
    app_secret: Option<String>,
    webhook_verify_token: Option<String>,
}

fn whatsapp_input(body: &Value) -> Result<WhatsAppInput, Invalid> {
    let object = check::object(body)?;
    let verify_token = optional_secret(object, "webhook_verify_token", 16, 128)?;
    if verify_token
        .as_deref()
        .is_some_and(|token| !token.bytes().all(|b| (0x21..=0x7e).contains(&b)))
    {
        return Err(Invalid);
    }
    let input = WhatsAppInput {
        scope: scope(object)?,
        default_inbound_branch_id: check::uuid_field(object, "default_inbound_branch_id")?,
        default_team_id: object.get("default_team_id").map(check::uuid).transpose()?,
        phone_number_id: check::string(object.get("phone_number_id").ok_or(Invalid)?, true, 3, 80)?,
        whatsapp_business_account_id: check::string(
            object.get("whatsapp_business_account_id").ok_or(Invalid)?,
            true,
            3,
            80,
        )?,
        access_token: optional_secret(object, "access_token", 20, 4096)?,
        app_secret: optional_secret(object, "app_secret", 16, 256)?,
        webhook_verify_token: verify_token,
    };
    let valid = (input.scope.connection_id.is_some() || input.access_token.is_some())
        && scope_holds(&input.scope, &input.default_inbound_branch_id);
    valid.then_some(input).ok_or(Invalid)
}

/// Where a WhatsApp connect failed, for the message and the error log.
#[derive(Clone, Copy)]
enum Stage {
    RequestValidation,
    ProviderTest,
    RoutePreflight,
    ConnectionSave,
    CredentialSave,
    MappingSave,
    AuditSave,
}

impl Stage {
    fn label(self) -> &'static str {
        match self {
            Stage::RequestValidation => "REQUEST_VALIDATION",
            Stage::ProviderTest => "PROVIDER_TEST",
            Stage::RoutePreflight => "ROUTE_PREFLIGHT",
            Stage::ConnectionSave => "CONNECTION_SAVE",
            Stage::CredentialSave => "CREDENTIAL_SAVE",
            Stage::MappingSave => "MAPPING_SAVE",
            Stage::AuditSave => "AUDIT_SAVE",
        }
    }
}

struct Failed {
    stage: Stage,
    database_code: Option<String>,
}

impl From<sqlx::Error> for Failed {
    fn from(_: sqlx::Error) -> Self {
        Failed {
            stage: Stage::RequestValidation,
            database_code: None,
        }
    }
}

impl From<Broken> for Failed {
    fn from(_: Broken) -> Self {
        Failed {
            stage: Stage::RequestValidation,
            database_code: None,
        }
    }
}

fn at(stage: Stage) -> impl Fn(Broken) -> Failed {
    move |_| Failed {
        stage,
        database_code: None,
    }
}

fn saving(stage: Stage) -> impl Fn(sqlx::Error) -> Failed {
    move |error| Failed {
        stage,
        database_code: error
            .as_database_error()
            .and_then(|e| e.code())
            .map(|code| code.into_owned()),
    }
}

async fn integration_connect_whatsapp(state: FnState, request: FnRequest) -> Response {
    if let Some(refused) = post_only(&request, &request.request_id) {
        return refused;
    }
    let request_id = &request.request_id;
    let Some(input) = json_body(&request.body).and_then(|body| whatsapp_input(&body).ok()) else {
        return fail(
            "INVALID_PAYLOAD",
            "WhatsApp connection settings are invalid.",
            StatusCode::UNPROCESSABLE_ENTITY,
            request_id,
        );
    };
    let user = match authorise(&state, &request, &input.scope).await {
        Ok(user) => user,
        Err(denied) => return *denied,
    };
    let mut connection_id = input.scope.connection_id.clone();
    match whatsapp_connect(&state, &request, &input, &user, &mut connection_id).await {
        Ok(response) => response,
        Err(failed) => {
            let (code, message, status) = match failed.database_code.as_deref() {
                Some("23505") => (
                    "WHATSAPP_CONNECTION_CONFLICT",
                    "This WhatsApp account is already connected or mapped.".to_owned(),
                    StatusCode::CONFLICT,
                ),
                Some("23503") => (
                    "WHATSAPP_SCOPE_REFERENCE_INVALID",
                    "The selected branch or team is no longer valid. Refresh and select it again."
                        .to_owned(),
                    StatusCode::UNPROCESSABLE_ENTITY,
                ),
                Some("42501") => (
                    "WHATSAPP_CONNECTION_SECURITY_DENIED",
                    "Your administrator account is not allowed to save this connection.".to_owned(),
                    StatusCode::FORBIDDEN,
                ),
                _ => (
                    "WHATSAPP_CONNECTION_FAILED",
                    match failed.stage {
                        Stage::ProviderTest => "WhatsApp could not be reached. Check the provider \
                                                configuration and retry."
                            .to_owned(),
                        stage => format!(
                            "WhatsApp accepted the credential, but the CRM could not save it during {}.",
                            stage.label().to_lowercase().replace('_', " ")
                        ),
                    },
                    StatusCode::INTERNAL_SERVER_ERROR,
                ),
            };
            tracing::error!(
                request_id = %request_id.0,
                service = "integration-connect-whatsapp",
                safe_code = code,
                stage = failed.stage.label(),
                database_code = ?failed.database_code,
            );
            error_log(
                &state,
                &input.scope.organization_id,
                &request_id.0,
                "integration-connect-whatsapp",
                (code, &message),
                json!({
                    "stage": failed.stage.label(),
                    "database_code": failed.database_code,
                    "phone_number_id": input.phone_number_id,
                    "whatsapp_business_account_id": input.whatsapp_business_account_id,
                }),
            )
            .await;
            if let Some(connection_id) = &connection_id {
                mark_failed(&state, &input.scope.organization_id, connection_id, code).await;
            }
            fail(code, &message, status, request_id)
        }
    }
}

async fn whatsapp_connect(
    state: &FnState,
    request: &FnRequest,
    input: &WhatsAppInput,
    user: &AuthUser,
    connection_id: &mut Option<String>,
) -> Result<Response, Failed> {
    let request_id = &request.request_id;
    let organization_id = &input.scope.organization_id;
    let base = function_base()?;

    let mut stored = None;
    if let Some(id) = connection_id.as_deref() {
        let mut tx = service_tx(state).await?;
        let (values, _, unreadable) =
            stored_credential(state, &mut tx, organization_id, id).await?;
        let own_app = existing_config(&mut tx, organization_id, id, "whatsapp_cloud")
            .await?
            .and_then(|config| config.get("webhook_mode").cloned())
            == Some(json!("DEALERSHIP_APP"));
        tx.commit().await.map_err(Broken::from)?;
        if unreadable {
            let blank = |value: Option<&str>| resolve_secret(value, None).is_none();
            let mut missing = Vec::new();
            if blank(input.access_token.as_deref()) {
                missing.push("access token");
            }
            if own_app && blank(input.app_secret.as_deref()) {
                missing.push("Meta app secret");
            }
            if own_app && blank(input.webhook_verify_token.as_deref()) {
                missing.push("webhook verify token");
            }
            if !missing.is_empty() {
                return Ok(fail(
                    "WHATSAPP_CREDENTIAL_UNREADABLE",
                    &reenter_message(&missing),
                    StatusCode::CONFLICT,
                    request_id,
                ));
            }
        }
        stored = values;
    }
    let app_secret = resolve_secret(
        input.app_secret.as_deref(),
        stored_text(stored.as_ref(), "app_secret").as_deref(),
    );
    let verify_token = resolve_secret(
        input.webhook_verify_token.as_deref(),
        stored_text(stored.as_ref(), "webhook_verify_token").as_deref(),
    );
    if app_secret.is_some() != verify_token.is_some() {
        return Ok(fail(
            "WHATSAPP_WEBHOOK_SETTINGS_INCOMPLETE",
            "Enter both the Meta app secret and the webhook verify token, or leave both blank.",
            StatusCode::UNPROCESSABLE_ENTITY,
            request_id,
        ));
    }
    let dealership_app = app_secret.is_some();
    let webhook_mode = if dealership_app {
        "DEALERSHIP_APP"
    } else {
        "PLATFORM_APP"
    };
    let access_token = resolve_secret(
        input.access_token.as_deref(),
        stored_text(stored.as_ref(), "access_token").as_deref(),
    )
    .ok_or(Broken)?;

    let version = std::env::var("META_GRAPH_API_VERSION")
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .ok_or(Broken)
        .map_err(at(Stage::ProviderTest))?;
    let mut url = reqwest::Url::parse(&format!(
        "{}/{version}/{}",
        graph_base(),
        encode_component(&input.phone_number_id)
    ))
    .map_err(|_| at(Stage::ProviderTest)(Broken))?;
    url.query_pairs_mut()
        .append_pair("fields", "id,display_phone_number,verified_name");
    let (status, account) = graph_get(state, url, &access_token)
        .await
        .map_err(|_| at(Stage::ProviderTest)(Broken))?;
    let ok_status = (200..300).contains(&status);
    if !ok_status
        || account.get("id").and_then(Value::as_str) != Some(input.phone_number_id.as_str())
    {
        let rejection = if ok_status {
            GraphRejection {
                code: "WHATSAPP_PHONE_NUMBER_ID_INVALID",
                message: "Meta returned a different object for that ID. Copy the phone number ID \
                          from WhatsApp Manager > API Setup."
                    .into(),
                status: StatusCode::UNPROCESSABLE_ENTITY,
                provider_code: None,
                provider_subcode: None,
                provider_type: None,
                fbtrace_id: None,
            }
        } else {
            classify_whatsapp_graph_error(status, &account)
        };
        error_log(
            state,
            organization_id,
            &request_id.0,
            "integration-connect-whatsapp",
            (rejection.code, &rejection.message),
            json!({
                "stage": "PROVIDER_TEST",
                "http_status": status,
                "provider_code": json_number(rejection.provider_code),
                "provider_subcode": json_number(rejection.provider_subcode),
                "provider_type": rejection.provider_type,
                "fbtrace_id": rejection.fbtrace_id,
                "phone_number_id": input.phone_number_id,
                "whatsapp_business_account_id": input.whatsapp_business_account_id,
            }),
        )
        .await;
        return Ok(fail(
            rejection.code,
            &rejection.message,
            rejection.status,
            request_id,
        ));
    }

    if routed_elsewhere(
        state,
        "WHATSAPP_PHONE_NUMBER",
        &input.phone_number_id,
        connection_id.as_deref(),
    )
    .await
    .map_err(at(Stage::RoutePreflight))?
    {
        return Ok(fail(
            "WHATSAPP_PHONE_ALREADY_MAPPED",
            "This WhatsApp phone number is mapped to another connection. Replace that connection instead.",
            StatusCode::CONFLICT,
            request_id,
        ));
    }

    let mut tx = service_tx(state)
        .await
        .map_err(saving(Stage::ConnectionSave))?;
    let team = input.default_team_id.as_deref();
    let now = Utc::now();
    let (id, existing) = match connection_id.as_deref() {
        Some(id) => {
            let Some(existing) = existing_config(&mut tx, organization_id, id, "whatsapp_cloud")
                .await
                .map_err(at(Stage::ConnectionSave))?
            else {
                return Ok(fail(
                    "CONNECTION_NOT_FOUND",
                    "The WhatsApp connection was not found.",
                    StatusCode::NOT_FOUND,
                    request_id,
                ));
            };
            let id = Uuid::parse_str(id).map_err(|_| at(Stage::ConnectionSave)(Broken))?;
            sqlx::query(
                "update public.connected_accounts set display_name = $2, \
                 scope_mode = $3::public.branch_scope_mode, status = 'CONNECTED', \
                 auth_type = 'API_KEY', external_account_id = $4, default_team_id = $5::uuid, \
                 connected_at = $6, last_tested_at = $6, last_error_code = null where id = $1",
            )
            .bind(id)
            .bind(&input.scope.display_name)
            .bind(&input.scope.scope_mode)
            .bind(&input.phone_number_id)
            .bind(team)
            .bind(now)
            .execute(&mut *tx)
            .await
            .map_err(saving(Stage::ConnectionSave))?;
            (id, existing)
        }
        None => {
            let id: Uuid = sqlx::query_scalar(
                "insert into public.connected_accounts (organization_id, provider_key, \
                 display_name, scope_mode, status, auth_type, external_account_id, \
                 default_team_id, connected_at, last_tested_at, created_by) values ($1::uuid, \
                 'whatsapp_cloud', $2, $3::public.branch_scope_mode, 'CONNECTED', 'API_KEY', $4, \
                 $5::uuid, $6, $6, $7) returning id",
            )
            .bind(organization_id)
            .bind(&input.scope.display_name)
            .bind(&input.scope.scope_mode)
            .bind(&input.phone_number_id)
            .bind(team)
            .bind(now)
            .bind(user.id)
            .fetch_one(&mut *tx)
            .await
            .map_err(saving(Stage::ConnectionSave))?;
            (id, Map::new())
        }
    };
    let webhook_url = if dealership_app {
        format!("{base}/provider-webhook-whatsapp?connection={id}")
    } else {
        format!("{base}/provider-webhook-whatsapp")
    };
    let mut config = existing;
    config.insert("webhook_mode".into(), json!(webhook_mode));
    config.insert("webhook_url".into(), json!(webhook_url));
    // Not a secret: kept here too so the edit form can show it (the credential is never read back).
    config.insert(
        "whatsapp_business_account_id".into(),
        json!(input.whatsapp_business_account_id),
    );
    sqlx::query("update public.connected_accounts set connection_config = $2 where id = $1")
        .bind(id)
        .bind(Value::Object(config))
        .execute(&mut *tx)
        .await
        .map_err(saving(Stage::ConnectionSave))?;

    let previous_version: i32 = sqlx::query_scalar(
        "select key_version from public.integration_credentials where connected_account_id = $1",
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(saving(Stage::CredentialSave))?
    .unwrap_or(0);
    let mut credential = json!({
        "access_token": access_token,
        "phone_number_id": input.phone_number_id,
        "whatsapp_business_account_id": input.whatsapp_business_account_id,
    });
    if dealership_app {
        credential["app_secret"] = json!(app_secret);
        credential["webhook_verify_token"] = json!(verify_token);
    }
    upsert_credential(
        state,
        &mut tx,
        organization_id,
        id,
        &credential,
        previous_version + 1,
        user.id,
    )
    .await
    .map_err(saving(Stage::CredentialSave))?;
    write_mappings(
        &mut tx,
        organization_id,
        id,
        &input.scope,
        &input.default_inbound_branch_id,
        team,
        &[("WHATSAPP_PHONE_NUMBER", &input.phone_number_id, None)],
    )
    .await
    .map_err(saving(Stage::MappingSave))?;
    audit_with_branch(
        &mut tx,
        organization_id,
        user.id,
        if input.scope.connection_id.is_some() {
            "integration.credential_replaced"
        } else {
            "integration.connected"
        },
        id,
        &input.default_inbound_branch_id,
        &request_id.0,
        json!({
            "provider_key": "whatsapp_cloud",
            "phone_number_id": input.phone_number_id,
            "webhook_mode": webhook_mode,
            "credential_version": previous_version + 1,
        }),
    )
    .await
    .map_err(saving(Stage::AuditSave))?;
    tx.commit().await.map_err(saving(Stage::AuditSave))?;
    *connection_id = Some(id.to_string());

    // Meta delivers a WhatsApp account's customer messages and sent/delivered/read statuses only
    // to apps subscribed to that account, whatever the webhook URL says. Subscribe the token's app
    // after the save, as the Page connection does; a failure leaves the connection saved and
    // marked so the admin can see it.
    let subscription = whatsapp_subscribe(
        state,
        &version,
        &input.whatsapp_business_account_id,
        &access_token,
        app_secret.as_deref(),
    )
    .await;
    let subscribed = subscription.is_ok();
    let finish = async {
        let mut tx = service_tx(state).await?;
        sqlx::query(
            "update public.connected_accounts set connection_config = \
             connection_config || jsonb_build_object('webhook_subscription', $3::text), \
             last_error_code = $4 where id = $1 and organization_id = $2::uuid",
        )
        .bind(id)
        .bind(organization_id)
        .bind(if subscribed { "SUBSCRIBED" } else { "PENDING" })
        .bind((!subscribed).then_some("WHATSAPP_WEBHOOK_SUBSCRIPTION_PENDING"))
        .execute(&mut *tx)
        .await?;
        tx.commit().await
    };
    if let Err(error) = finish.await {
        tracing::warn!(%error, "whatsapp subscription outcome write failed");
    }
    if let Err((status, body)) = subscription {
        let rejection = classify_whatsapp_graph_error(status, &body);
        error_log(
            state,
            organization_id,
            &request_id.0,
            "integration-connect-whatsapp",
            (
                "WHATSAPP_WEBHOOK_SUBSCRIPTION_PENDING",
                "Saved, but Meta did not subscribe this WhatsApp account to the app.",
            ),
            json!({
                "stage": "WEBHOOK_SUBSCRIPTION",
                "http_status": status,
                "provider_code": json_number(rejection.provider_code),
                "provider_subcode": json_number(rejection.provider_subcode),
                "provider_type": rejection.provider_type,
                "fbtrace_id": rejection.fbtrace_id,
                "whatsapp_business_account_id": input.whatsapp_business_account_id,
            }),
        )
        .await;
    }

    let label = ["verified_name", "display_phone_number"]
        .iter()
        .find_map(|key| account.get(*key).filter(|v| !v.is_null()).cloned())
        .unwrap_or_else(|| json!(input.scope.display_name));
    Ok(ok(
        json!({
            "connection_id": id,
            "provider_account_label": label,
            "webhook_url": webhook_url,
            "webhook_mode": webhook_mode,
            "credential_status": "CONFIGURED",
            "webhook_subscription": if subscribed { "SUBSCRIBED" } else { "PENDING" },
        }),
        if input.scope.connection_id.is_some() {
            StatusCode::OK
        } else {
            StatusCode::CREATED
        },
        request_id,
    ))
}

/// POST `{waba}/subscribed_apps` with the account's token, so Meta sends that account's
/// webhooks to the token's app. `Err` carries Graph's status and body (0 and null when no
/// answer came back).
async fn whatsapp_subscribe(
    state: &FnState,
    version: &str,
    waba_id: &str,
    access_token: &str,
    app_secret: Option<&str>,
) -> Result<(), (u16, Value)> {
    let body = app_secret
        .map(|secret| {
            format!(
                "appsecret_proof={}",
                encode_component(&proof(secret, access_token))
            )
        })
        .unwrap_or_default();
    let response = state
        .http
        .post(format!(
            "{}/{version}/{}/subscribed_apps",
            graph_base(),
            encode_component(waba_id)
        ))
        .bearer_auth(access_token)
        .header(
            axum::http::header::CONTENT_TYPE,
            "application/x-www-form-urlencoded",
        )
        .body(body)
        .timeout(GRAPH_TIMEOUT)
        .send_observed("meta-graph")
        .await
        .map_err(|_| (0, Value::Null))?;
    let status = response.status().as_u16();
    if (200..300).contains(&status) {
        return Ok(());
    }
    Err((status, response.json().await.unwrap_or(Value::Null)))
}

// ----------------------------------------------------------------------- Meta connect

const META_REQUIRED_SCOPES: [&str; 5] = [
    "leads_retrieval",
    "pages_manage_ads",
    "pages_manage_metadata",
    "pages_read_engagement",
    "pages_show_list",
];

struct MetaInput {
    scope: Scope,
    default_branch_id: String,
    default_team_id: String,
    app_id: String,
    app_secret: Option<String>,
    graph_api_version: String,
    page_id: String,
    page_access_token: Option<String>,
    webhook_verify_token: Option<String>,
}

/// `/^\d{5,32}$/` after a trim.
fn numeric_id(value: Option<&Value>) -> Result<String, Invalid> {
    let text = check::js_trim(value.and_then(Value::as_str).ok_or(Invalid)?);
    let valid = (5..=32).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_digit());
    valid.then(|| text.to_owned()).ok_or(Invalid)
}

/// `/^v\d+\.\d+$/` after a trim.
fn graph_version(value: Option<&Value>) -> Result<String, Invalid> {
    let text = check::js_trim(value.and_then(Value::as_str).ok_or(Invalid)?);
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    let valid = text
        .strip_prefix('v')
        .and_then(|rest| rest.split_once('.'))
        .is_some_and(|(major, minor)| digits(major) && digits(minor));
    valid.then(|| text.to_owned()).ok_or(Invalid)
}

fn meta_input(body: &Value) -> Result<MetaInput, Invalid> {
    let object = check::object(body)?;
    let input = MetaInput {
        scope: scope(object)?,
        default_branch_id: check::uuid_field(object, "default_branch_id")?,
        default_team_id: check::uuid_field(object, "default_team_id")?,
        app_id: numeric_id(object.get("app_id"))?,
        app_secret: optional_secret(object, "app_secret", 16, 512)?,
        graph_api_version: graph_version(object.get("graph_api_version"))?,
        page_id: numeric_id(object.get("page_id"))?,
        page_access_token: optional_secret(object, "page_access_token", 20, 4096)?,
        webhook_verify_token: optional_secret(object, "webhook_verify_token", 16, 256)?,
    };
    let secrets_present = input.scope.connection_id.is_some()
        || (input.app_secret.is_some()
            && input.page_access_token.is_some()
            && input.webhook_verify_token.is_some());
    (secrets_present && scope_holds(&input.scope, &input.default_branch_id))
        .then_some(input)
        .ok_or(Invalid)
}

async fn integration_connect_meta(state: FnState, request: FnRequest) -> Response {
    if let Some(refused) = post_only(&request, &request.request_id) {
        return refused;
    }
    let request_id = &request.request_id;
    let Some(input) = json_body(&request.body).and_then(|body| meta_input(&body).ok()) else {
        return fail(
            "INVALID_PAYLOAD",
            "Meta Manual API connection settings are invalid.",
            StatusCode::UNPROCESSABLE_ENTITY,
            request_id,
        );
    };
    let user = match authorise(&state, &request, &input.scope).await {
        Ok(user) => user,
        Err(denied) => return *denied,
    };
    match meta_connect(&state, &request, &input, &user).await {
        Ok(response) => response,
        Err(Broken) => {
            if let Some(connection_id) = &input.scope.connection_id {
                mark_failed(
                    &state,
                    &input.scope.organization_id,
                    connection_id,
                    "META_DIRECT_CONNECTION_FAILED",
                )
                .await;
            }
            fail(
                "META_DIRECT_CONNECTION_FAILED",
                "The Meta Manual API connection could not be saved.",
                StatusCode::INTERNAL_SERVER_ERROR,
                request_id,
            )
        }
    }
}

/// `debug_token` for a token, signed with the app token.
async fn debug_token(
    state: &FnState,
    input: &MetaInput,
    app_secret: &str,
    token: &str,
) -> Result<(bool, Value), Broken> {
    let mut url = reqwest::Url::parse(&format!(
        "{}/{}/debug_token",
        graph_base(),
        input.graph_api_version
    ))
    .map_err(|_| Broken)?;
    url.query_pairs_mut().append_pair("input_token", token);
    let (status, body) = graph_get(state, url, &format!("{}|{app_secret}", input.app_id))
        .await
        .map_err(|_| Broken)?;
    Ok((
        (200..300).contains(&status),
        body.get("data").cloned().unwrap_or(Value::Null),
    ))
}

/// `data.is_valid` truthy and `data.app_id` this app.
fn debug_valid(data: &Value, app_id: &str) -> bool {
    data.get("is_valid").is_some_and(crate::core::truthy)
        && data.get("app_id").and_then(Value::as_str) == Some(app_id)
}

async fn page_lookup(
    state: &FnState,
    input: &MetaInput,
    token: &str,
    proof: &str,
    fields: &str,
) -> Result<(bool, Value), Broken> {
    let mut url = reqwest::Url::parse(&format!(
        "{}/{}/{}",
        graph_base(),
        input.graph_api_version,
        encode_component(&input.page_id)
    ))
    .map_err(|_| Broken)?;
    url.query_pairs_mut()
        .append_pair("fields", fields)
        .append_pair("appsecret_proof", proof);
    let (status, body) = graph_get(state, url, token).await.map_err(|_| Broken)?;
    Ok(((200..300).contains(&status), body))
}

/// The Instagram professional account linked to the Page (`instagram_business_account`),
/// with its username. `None` when the Page has none or Meta will not say.
async fn linked_instagram(
    state: &FnState,
    input: &MetaInput,
    page_token: &str,
    app_proof: &str,
) -> Option<(String, Option<String>)> {
    let (found, page) = page_lookup(
        state,
        input,
        page_token,
        app_proof,
        "instagram_business_account{id,username}",
    )
    .await
    .ok()?;
    let account = page.get("instagram_business_account").filter(|_| found)?;
    let id = account
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| (3..=40).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit()))?;
    let username = account
        .get("username")
        .and_then(Value::as_str)
        .map(str::to_owned);
    Some((id.to_owned(), username))
}

fn proof(app_secret: &str, token: &str) -> String {
    platform::crypto::hmac_sha256_hex(app_secret.as_bytes(), token.as_bytes())
}

async fn meta_connect(
    state: &FnState,
    request: &FnRequest,
    input: &MetaInput,
    user: &AuthUser,
) -> Result<Response, Broken> {
    let request_id = &request.request_id;
    let organization_id = &input.scope.organization_id;
    let base = function_base()?;
    let unprocessable = |code: &str, message: &str| {
        fail(code, message, StatusCode::UNPROCESSABLE_ENTITY, request_id)
    };

    let mut tx = service_tx(state).await?;
    let team_active = sqlx::query(
        "select id from public.teams where id = $1::uuid and organization_id = $2::uuid \
         and branch_id = $3::uuid and active = true",
    )
    .bind(&input.default_team_id)
    .bind(organization_id)
    .bind(&input.default_branch_id)
    .fetch_optional(&mut *tx)
    .await?
    .is_some();
    if !team_active {
        return Ok(unprocessable(
            "ACTIVE_TEAM_NOT_FOUND",
            "Select an active team from the lead destination branch.",
        ));
    }
    let mut route_token = platform::crypto::random_base64url(32);
    let mut previous_version = 0;
    let mut existing = Map::new();
    let mut previous = None;
    if let Some(connection_id) = &input.scope.connection_id {
        let Some(config) = existing_config(&mut tx, organization_id, connection_id, "meta").await?
        else {
            return Ok(fail(
                "CONNECTION_NOT_FOUND",
                "The Meta connection was not found.",
                StatusCode::NOT_FOUND,
                request_id,
            ));
        };
        existing = config;
        let (stored, version, unreadable) =
            stored_credential(state, &mut tx, organization_id, connection_id).await?;
        if unreadable {
            let blank = |value: Option<&str>| resolve_secret(value, None).is_none();
            let mut missing = Vec::new();
            if blank(input.page_access_token.as_deref()) {
                missing.push("Page access token");
            }
            if blank(input.app_secret.as_deref()) {
                missing.push("Meta app secret");
            }
            if blank(input.webhook_verify_token.as_deref()) {
                missing.push("webhook verify token");
            }
            if !missing.is_empty() {
                return Ok(fail(
                    "META_CREDENTIAL_UNREADABLE",
                    &reenter_message(&missing),
                    StatusCode::CONFLICT,
                    request_id,
                ));
            }
        }
        previous_version = version;
        if let Some(token) = stored_text(stored.as_ref(), "webhook_route_token") {
            route_token = token;
        }
        previous = stored;
    } else {
        let duplicate = sqlx::query(
            "select id from public.connected_accounts where provider_key = 'meta' \
             and external_account_id = $1 and deleted_at is null limit 1",
        )
        .bind(&input.page_id)
        .fetch_optional(&mut *tx)
        .await?
        .is_some();
        if duplicate {
            return Ok(fail(
                "META_PAGE_ALREADY_CONNECTED",
                "This Facebook Page is already connected. Replace that connection instead.",
                StatusCode::CONFLICT,
                request_id,
            ));
        }
    }
    tx.commit().await?;

    let previous = previous.as_ref();
    let app_secret = resolve_secret(
        input.app_secret.as_deref(),
        stored_text(previous, "app_secret").as_deref(),
    )
    .ok_or(Broken)?;
    let entered_token = resolve_secret(
        input.page_access_token.as_deref(),
        stored_text(previous, "page_access_token").as_deref(),
    )
    .ok_or(Broken)?;
    let verify_token = resolve_secret(
        input.webhook_verify_token.as_deref(),
        stored_text(previous, "webhook_verify_token").as_deref(),
    )
    .ok_or(Broken)?;

    let (initial_ok, initial) = debug_token(state, input, &app_secret, &entered_token).await?;
    let initial_type = initial.get("type").and_then(Value::as_str).unwrap_or("");
    if !initial_ok
        || !debug_valid(&initial, &input.app_id)
        || initial_type.is_empty()
        || initial_type == "APP"
    {
        return Ok(unprocessable(
            "META_ACCESS_TOKEN_INVALID",
            "Use a valid Page, User or System User token generated by this Meta app.",
        ));
    }
    // A user-like token is exchanged for the Page's own token; the PAGE type and scope
    // checks below still gate the result.
    let mut page_token = entered_token;
    if initial_type != "PAGE" {
        let (found, page) = page_lookup(
            state,
            input,
            &page_token,
            &proof(&app_secret, &page_token),
            "id,name,access_token",
        )
        .await?;
        let derived = page
            .get("access_token")
            .and_then(Value::as_str)
            .filter(|token| !token.is_empty());
        match derived {
            Some(token)
                if found
                    && page.get("id").and_then(Value::as_str) == Some(input.page_id.as_str()) =>
            {
                page_token = token.to_owned();
            }
            _ => {
                return Ok(unprocessable(
                    "META_PAGE_NOT_AUTHORIZED",
                    "This token cannot access the selected Facebook Page. Assign the Page to this user or System User in Meta Business settings and generate the token again.",
                ));
            }
        }
    }

    let (page_ok, page_debug) = debug_token(state, input, &app_secret, &page_token).await?;
    let scopes: Vec<&str> = page_debug
        .get("scopes")
        .and_then(Value::as_array)
        .map(|scopes| scopes.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let missing: Vec<&str> = META_REQUIRED_SCOPES
        .iter()
        .copied()
        .filter(|scope| !scopes.contains(scope))
        .collect();
    if !page_ok
        || !debug_valid(&page_debug, &input.app_id)
        || page_debug.get("type").and_then(Value::as_str) != Some("PAGE")
    {
        return Ok(unprocessable(
            "META_PAGE_TOKEN_INVALID",
            "Meta could not derive a valid Page access token from this credential.",
        ));
    }
    if !missing.is_empty() {
        return Ok(unprocessable(
            "META_PAGE_TOKEN_SCOPES_MISSING",
            &format!(
                "The Page access token is missing required permissions: {}.",
                missing.join(", ")
            ),
        ));
    }

    let app_proof = proof(&app_secret, &page_token);
    let (found, page) = page_lookup(state, input, &page_token, &app_proof, "id,name").await?;
    if !found || page.get("id").and_then(Value::as_str) != Some(input.page_id.as_str()) {
        return Ok(unprocessable(
            "META_PAGE_CREDENTIAL_REJECTED",
            "Meta rejected the App Secret, Page ID, or derived Page access token.",
        ));
    }
    if routed_elsewhere(
        state,
        "META_PAGE",
        &input.page_id,
        input.scope.connection_id.as_deref(),
    )
    .await?
    {
        return Ok(fail(
            "META_PAGE_ALREADY_MAPPED",
            "This Facebook Page is mapped to another Meta connection. Unmap it there first.",
            StatusCode::CONFLICT,
            request_id,
        ));
    }

    // Messenger and Instagram Direct ride on the same Page token when Meta granted the
    // messaging permissions; without them the connection stays lead-only.
    let messenger = scopes.contains(&"pages_messaging");
    let instagram_messages = scopes.contains(&"instagram_manage_messages");
    // Reading and answering comments needs its own permissions; without them the Comments &
    // Reviews page asks for a reconnect.
    let instagram_comments = scopes.contains(&"instagram_manage_comments");
    let page_comments = ["pages_manage_engagement", "pages_read_user_content"]
        .iter()
        .all(|scope| scopes.contains(scope));
    let instagram =
        if (instagram_messages || instagram_comments) && scopes.contains(&"instagram_basic") {
            linked_instagram(state, input, &page_token, &app_proof).await
        } else {
            None
        };
    if let Some((instagram_id, _)) = &instagram
        && routed_elsewhere(
            state,
            "INSTAGRAM_ACCOUNT",
            instagram_id,
            input.scope.connection_id.as_deref(),
        )
        .await?
    {
        return Ok(fail(
            "META_INSTAGRAM_ALREADY_MAPPED",
            "This Instagram account is mapped to another Meta connection. Unmap it there first.",
            StatusCode::CONFLICT,
            request_id,
        ));
    }
    let mut capabilities = vec!["LEAD_INGEST"];
    if messenger {
        capabilities.push("MESSENGER");
    }
    if instagram.is_some() && instagram_messages {
        capabilities.push("INSTAGRAM_DM");
    }
    if page_comments {
        capabilities.push("FACEBOOK_COMMENTS");
    }
    if instagram.is_some() && instagram_comments {
        capabilities.push("INSTAGRAM_COMMENTS");
    }

    let label = match page.get("name") {
        Some(Value::Null) | None => json!(format!("Facebook Page {}", input.page_id)),
        Some(name) => name.clone(),
    };
    let label_text = label.as_str().map(str::to_owned);
    let mut config = existing;
    for (key, value) in [
        ("connection_type", json!("META_DIRECT")),
        ("capabilities", json!(capabilities)),
        (
            "instagram_account_id",
            json!(instagram.as_ref().map(|(id, _)| id)),
        ),
        (
            "instagram_username",
            json!(instagram.as_ref().and_then(|(_, name)| name.as_ref())),
        ),
        ("app_id", json!(input.app_id)),
        ("graph_api_version", json!(input.graph_api_version)),
        ("page_id", json!(input.page_id)),
        (
            "webhook_route_hash",
            json!(platform::crypto::sha256_base64url(&route_token)),
        ),
        ("subscription_status", json!("PENDING")),
    ] {
        config.insert(key.into(), value);
    }
    let now = Utc::now();
    let team = Some(input.default_team_id.as_str());
    let mut tx = service_tx(state).await?;
    let id: Uuid = match &input.scope.connection_id {
        Some(id) => {
            let id = Uuid::parse_str(id).map_err(|_| Broken)?;
            sqlx::query(
                "update public.connected_accounts set display_name = $3, \
                 scope_mode = $4::public.branch_scope_mode, status = 'CONNECTED', \
                 auth_type = 'API_KEY', external_account_id = $5, default_team_id = $6::uuid, \
                 connection_config = $7, connected_at = $8, last_tested_at = $8, \
                 last_error_code = null where id = $1 and organization_id = $2::uuid",
            )
            .bind(id)
            .bind(organization_id)
            .bind(&input.scope.display_name)
            .bind(&input.scope.scope_mode)
            .bind(&input.page_id)
            .bind(team)
            .bind(Value::Object(config.clone()))
            .bind(now)
            .execute(&mut *tx)
            .await?;
            id
        }
        None => {
            sqlx::query_scalar(
                "insert into public.connected_accounts (organization_id, provider_key, \
                 display_name, scope_mode, status, auth_type, external_account_id, \
                 default_team_id, connection_config, connected_at, last_tested_at, created_by) \
                 values ($1::uuid, 'meta', $2, $3::public.branch_scope_mode, 'CONNECTED', \
                 'API_KEY', $4, $5::uuid, $6, $7, $7, $8) returning id",
            )
            .bind(organization_id)
            .bind(&input.scope.display_name)
            .bind(&input.scope.scope_mode)
            .bind(&input.page_id)
            .bind(team)
            .bind(Value::Object(config.clone()))
            .bind(now)
            .bind(user.id)
            .fetch_one(&mut *tx)
            .await?
        }
    };
    let credential = json!({
        "connection_type": "META_DIRECT",
        "app_id": input.app_id,
        "app_secret": app_secret,
        "graph_api_version": input.graph_api_version,
        "page_id": input.page_id,
        "page_access_token": page_token,
        "webhook_verify_token": verify_token,
        "webhook_route_token": route_token,
        "access_token": page_token,
        "token_type": "bearer",
        "external_account_id": input.page_id,
        "external_account_label": label,
        "asset_access_tokens": { input.page_id.clone(): page_token },
    });
    let mut credential = credential;
    if let Some((instagram_id, _)) = &instagram {
        credential["instagram_account_id"] = json!(instagram_id);
        credential["asset_access_tokens"][instagram_id.as_str()] = json!(page_token);
    }
    upsert_credential(
        state,
        &mut tx,
        organization_id,
        id,
        &credential,
        previous_version + 1,
        user.id,
    )
    .await?;
    let instagram_label = instagram
        .as_ref()
        .and_then(|(_, name)| name.as_ref())
        .map(|name| format!("@{name}"));
    let mut routes = vec![("META_PAGE", input.page_id.as_str(), label_text.as_deref())];
    if let Some((instagram_id, _)) = &instagram {
        routes.push((
            "INSTAGRAM_ACCOUNT",
            instagram_id.as_str(),
            instagram_label.as_deref(),
        ));
    }
    write_mappings(
        &mut tx,
        organization_id,
        id,
        &input.scope,
        &input.default_branch_id,
        team,
        &routes,
    )
    .await?;
    tx.commit().await?;

    // The lead subscription is attempted after the save; a failure leaves it PENDING.
    let subscribed = state
        .http
        .post(format!(
            "{}/{}/{}/subscribed_apps",
            graph_base(),
            input.graph_api_version,
            encode_component(&input.page_id)
        ))
        .bearer_auth(&page_token)
        .header(
            axum::http::header::CONTENT_TYPE,
            "application/x-www-form-urlencoded",
        )
        .body(format!(
            "subscribed_fields={}&appsecret_proof={}",
            // Deliveries and reads drive the ✓✓ and blue ticks on the Page's replies; `feed`
            // brings the comments. Instagram's `comments` field is switched on in the Meta app.
            match (messenger, page_comments) {
                (true, true) => "leadgen,messages,message_deliveries,message_reads,feed",
                (true, false) => "leadgen,messages,message_deliveries,message_reads",
                (false, true) => "leadgen,feed",
                (false, false) => "leadgen",
            },
            encode_component(&app_proof)
        ))
        .timeout(GRAPH_TIMEOUT)
        .send_observed("meta-graph")
        .await
        .is_ok_and(|response| response.status().is_success());
    let subscription_status = if subscribed { "SUBSCRIBED" } else { "PENDING" };
    config.insert("subscription_status".into(), json!(subscription_status));
    let finish = async {
        let mut tx = service_tx(state).await?;
        sqlx::query(
            "update public.connected_accounts set connection_config = $3, last_error_code = $4 \
             where id = $1 and organization_id = $2::uuid",
        )
        .bind(id)
        .bind(organization_id)
        .bind(Value::Object(config))
        .bind((!subscribed).then_some("META_PAGE_SUBSCRIPTION_PENDING"))
        .execute(&mut *tx)
        .await?;
        audit_with_branch(
            &mut tx,
            organization_id,
            user.id,
            if input.scope.connection_id.is_some() {
                "integration.credential_replaced"
            } else {
                "integration.connected"
            },
            id,
            &input.default_branch_id,
            &request_id.0,
            json!({
                "provider_key": "meta",
                "connection_type": "META_DIRECT",
                "page_id": input.page_id,
                "capabilities": capabilities,
                "credential_version": previous_version + 1,
            }),
        )
        .await?;
        tx.commit().await
    };
    // As in the TS, the connection is saved by now; these writes only record the outcome.
    if let Err(error) = finish.await {
        tracing::warn!(%error, "meta connection follow-up write failed");
    }

    Ok(ok(
        json!({
            "connection_id": id,
            "account_label": label,
            "status": "CONNECTED",
            "subscription_status": subscription_status,
            "messenger": messenger,
            "instagram_account_id": instagram.as_ref().map(|(id, _)| id),
            "webhook_url": format!(
                "{base}/provider-webhook-meta?route_token={}",
                encode_component(&route_token)
            ),
        }),
        if input.scope.connection_id.is_some() {
            StatusCode::OK
        } else {
            StatusCode::CREATED
        },
        request_id,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_graph_errors_like_the_ts() {
        let rejection = |status, body: Value| classify_whatsapp_graph_error(status, &body).code;
        assert_eq!(
            rejection(400, json!({"error": {"code": 190}})),
            "WHATSAPP_TOKEN_INVALID"
        );
        assert_eq!(
            rejection(400, json!({"error": {"code": "100", "error_subcode": 33}})),
            "WHATSAPP_ASSET_NOT_ASSIGNED"
        );
        assert_eq!(
            rejection(403, json!({"error": {"code": 200}})),
            "WHATSAPP_PERMISSION_MISSING"
        );
        assert_eq!(
            rejection(400, json!({"error": {"code": 80007}})),
            "WHATSAPP_RATE_LIMITED"
        );
        assert_eq!(rejection(503, json!(null)), "WHATSAPP_PROVIDER_UNAVAILABLE");
        let other = classify_whatsapp_graph_error(
            400,
            &json!({"error": {"code": 131, "error_subcode": 7}}),
        );
        assert_eq!(
            other.message,
            "WhatsApp rejected the phone-number credential (Meta error 131/7)."
        );
        assert_eq!(rejection(400, json!({})), "WHATSAPP_CONNECTION_TEST_FAILED");
    }

    #[test]
    fn checks_meta_ids_and_versions() {
        assert!(numeric_id(Some(&json!(" 12345 "))).is_ok());
        assert!(numeric_id(Some(&json!("1234"))).is_err());
        assert!(graph_version(Some(&json!("v21.0"))).is_ok());
        assert!(graph_version(Some(&json!("v21"))).is_err());
        assert!(graph_version(Some(&json!("21.0"))).is_err());
    }
}
