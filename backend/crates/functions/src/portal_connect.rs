//! Lead-portal connections: `integration-connect-cardekho`, `-carwale`, `-justdial` and
//! `-indiamart`. Each saves the dealer account, its encrypted key and the webhook key the
//! portal is given in its URL, plus the branch mappings, and answers with that URL.
//! Reconnecting keeps the stored webhook key, so a URL already pasted into the portal
//! keeps working.
//!
//! Differences from the TS, each fixing a defect:
//! - The rows are one transaction, so a failure part way leaves no half-saved connection
//!   (the TS wrote them one PostgREST call at a time).
//! - Branch mappings are `CONNECTION_SCOPE` rows for every portal. CarDekho, CarWale and
//!   Justdial wrote `CARDEKHO_DEALERSHIP` / `CARWALE_DEALERSHIP` / `JUSTDIAL_VENDOR`,
//!   which `authorize_integration_connection_action` does not count, so a one-branch or
//!   selected-branch connection of theirs could never be edited again (403).
//! - The webhook URL never falls back to the hosted project address.
//! - A failure answers with a fixed message, never the raw database or parser text.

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
use crate::connect::scope_shaped;
use crate::connections::{may_manage_connection, unauthenticated};
use crate::core::{service_tx, truthy};
use crate::kit::{self, auth_user, fail, json_body, ok, post_only};
use crate::{FnRequest, FnState, Registry};

pub fn register(registry: &mut Registry) {
    registry.register(
        "integration-connect-portal-inbox",
        kit::handler(integration_connect_portal_inbox),
    );
    for portal in PORTALS {
        let name = portal.function;
        registry.register(
            name,
            kit::handler(move |state, request| run_portal(state, request, portal)),
        );
    }
}

const SCOPE_MODES: [&str; 3] = ["ONE_BRANCH", "SELECTED_BRANCHES", "ALL_BRANCHES"];

#[derive(Clone, Copy, PartialEq, Eq)]
enum Family {
    /// CarDekho, CarWale and Justdial: account config, audit row, 200.
    Dealer,
    /// IndiaMART: checks the key with IndiaMART first, versioned credential, 201.
    IndiaMart,
}

#[derive(Clone, Copy)]
struct Portal {
    function: &'static str,
    provider_key: &'static str,
    label: &'static str,
    default_name: &'static str,
    /// The account field and its length bounds.
    account_field: &'static str,
    account_min: usize,
    account_max: usize,
    /// The secret field; a missing one with nothing stored fails like any other error.
    secret_field: &'static str,
    /// `dealer_id` keeps its text; mobiles keep their last 10 digits.
    mobile: bool,
    family: Family,
}

const PORTALS: [Portal; 4] = [
    Portal {
        function: "integration-connect-cardekho",
        provider_key: "cardekho",
        label: "CarDekho",
        default_name: "CarDekho Dealer Leads",
        account_field: "dealer_id",
        account_min: 2,
        account_max: 64,
        secret_field: "api_key",
        mobile: false,
        family: Family::Dealer,
    },
    Portal {
        function: "integration-connect-carwale",
        provider_key: "carwale",
        label: "CarWale",
        default_name: "CarWale Dealer Leads",
        account_field: "dealer_id",
        account_min: 2,
        account_max: 64,
        secret_field: "api_key",
        mobile: false,
        family: Family::Dealer,
    },
    Portal {
        function: "integration-connect-justdial",
        provider_key: "justdial",
        label: "Justdial",
        default_name: "Justdial Seller Leads",
        account_field: "vendor_mobile",
        account_min: 10,
        account_max: 20,
        secret_field: "api_key",
        mobile: true,
        family: Family::Dealer,
    },
    Portal {
        function: "integration-connect-indiamart",
        provider_key: "indiamart",
        label: "IndiaMART",
        default_name: "IndiaMART Seller Leads",
        account_field: "mobile",
        account_min: 10,
        account_max: 20,
        secret_field: "crm_key",
        mobile: true,
        family: Family::IndiaMart,
    },
];

struct Input {
    organization_id: String,
    connection_id: Option<String>,
    display_name: String,
    scope_mode: String,
    branch_ids: Vec<String>,
    default_team_id: Option<String>,
    account: String,
    secret: Option<String>,
}

fn input(portal: &Portal, body: &Value) -> Result<Input, Invalid> {
    let object: &Map<String, Value> = check::object(body)?;
    let display_name = match object.get("display_name") {
        None => portal.default_name.to_owned(),
        Some(value) => check::string(value, true, 2, 120)?,
    };
    let scope_mode = match object.get("scope_mode") {
        None => "ALL_BRANCHES".to_owned(),
        Some(_) => check::one_of(object, "scope_mode", &SCOPE_MODES)?,
    };
    let account = check::string(
        object.get(portal.account_field).ok_or(Invalid)?,
        true,
        portal.account_min,
        portal.account_max,
    )?;
    let secret = match object.get(portal.secret_field) {
        None => None,
        Some(Value::String(text)) if check::js_trim(text).is_empty() => None,
        Some(value) => Some(check::string(value, true, 6, 256)?),
    };
    let input = Input {
        organization_id: check::uuid_field(object, "organization_id")?,
        connection_id: object.get("connection_id").map(check::uuid).transpose()?,
        display_name,
        scope_mode,
        branch_ids: check::uuid_list(object, "branch_ids", 100)?,
        default_team_id: object.get("default_team_id").map(check::uuid).transpose()?,
        account,
        secret,
    };
    let complete = input.connection_id.is_some() || input.secret.is_some();
    (complete && scope_shaped(&input.scope_mode, &input.branch_ids))
        .then_some(input)
        .ok_or(Invalid)
}

/// `value.replace(/[^\d]/g, '').slice(-10)`.
fn last_ten_digits(value: &str) -> String {
    let digits: Vec<char> = value.chars().filter(char::is_ascii_digit).collect();
    digits[digits.len().saturating_sub(10)..].iter().collect()
}

fn connect_failed(portal: &Portal, request: &FnRequest) -> Response {
    let code = format!("{}_CONNECT_FAILED", portal.provider_key.to_uppercase());
    let message = match portal.family {
        Family::Dealer => format!("Could not establish {} connection.", portal.label),
        // The TS sent the raw error text here; a generic message keeps database and
        // provider details out of the browser.
        Family::IndiaMart => "Could not establish IndiaMART connection.".to_owned(),
    };
    fail(
        &code,
        &message,
        StatusCode::INTERNAL_SERVER_ERROR,
        &request.request_id,
    )
}

async fn run_portal(state: FnState, request: FnRequest, portal: Portal) -> Response {
    if let Some(refused) = post_only(&request, &request.request_id) {
        return refused;
    }
    match connect(&state, &request, &portal).await {
        Ok(response) => response,
        Err(Broken) => connect_failed(&portal, &request),
    }
}

/// The stored credential of a connection, decrypted.
async fn stored_payload(
    state: &FnState,
    tx: &mut Transaction<'static, Postgres>,
    organization_id: &str,
    connection_id: &str,
) -> Result<Option<Map<String, Value>>, Broken> {
    let row = sqlx::query(
        "select encrypted_payload from public.integration_credentials \
         where organization_id = $1::uuid and connected_account_id = $2::uuid",
    )
    .bind(organization_id)
    .bind(connection_id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(payload) = row.and_then(|row| row.get::<Option<Vec<u8>>, _>(0)) else {
        return Ok(None);
    };
    let cipher = state.cipher.as_ref().ok_or(Broken)?;
    cipher.decrypt_json(&payload).map(Some).map_err(|_| Broken)
}

/// `encodeURIComponent`.
pub(crate) fn encode_component(value: &str) -> String {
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

/// IndiaMART's enquiry listing: only an explicit key rejection refuses the connection;
/// an unreachable or unclear answer is accepted, as the TS did.
async fn indiamart_rejects(state: &FnState, mobile: &str, key: &str) -> bool {
    let base = std::env::var("INDIAMART_API_URL")
        .unwrap_or_else(|_| "https://mapi.indiamart.com/wservce/enquiry/listing".into());
    let url = format!(
        "{}/GLUSR_MOBILE/{}/GLUSR_MOBILE_KEY/{}/",
        base.trim_end_matches('/'),
        encode_component(mobile),
        encode_component(key),
    );
    let Ok(response) = state
        .http
        .get(url)
        .timeout(Duration::from_secs(8))
        .send_observed("indiamart")
        .await
    else {
        return false;
    };
    let Ok(payload) = response.json::<Value>().await else {
        return false;
    };
    let code = payload.get("CODE").and_then(Value::as_f64);
    if code == Some(200.0) || payload.get("STATUS").and_then(Value::as_str) == Some("SUCCESS") {
        return false;
    }
    match payload.get("MESSAGE") {
        None | Some(Value::Null) => false,
        Some(Value::String(message)) if !message.is_empty() => {
            code == Some(401.0) || code == Some(403.0) || message.contains("Key does not match")
        }
        Some(Value::String(_)) | Some(Value::Bool(false)) => false,
        // `json.MESSAGE.includes` threw on a non-string, which the TS caught and accepted.
        Some(Value::Number(number)) if number.as_f64() == Some(0.0) => false,
        Some(_) => code == Some(401.0) || code == Some(403.0),
    }
}

/// The webhook URL with `?key=` set, as `withPortalWebhookKey`.
fn webhook_url(portal: &Portal, connection_id: &Uuid, webhook_key: &str) -> Result<String, Broken> {
    let base = match portal.family {
        Family::Dealer => match std::env::var("SUPABASE_URL") {
            Ok(url) => format!("{url}/functions/v1"),
            Err(_) => crate::common::public_edge_base_url(),
        },
        Family::IndiaMart => std::env::var("PUBLIC_EDGE_FUNCTION_BASE_URL")
            .ok()
            .map(|value| value.strip_suffix('/').map(str::to_owned).unwrap_or(value))
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| {
                format!(
                    "{}/api",
                    std::env::var("APP_BASE_URL")
                        .unwrap_or_else(|_| "http://localhost:3000".into())
                )
            }),
    };
    let mut url = reqwest::Url::parse(&format!(
        "{base}/provider-webhook-{}?connection_id={connection_id}",
        portal.provider_key
    ))
    .map_err(|_| Broken)?;
    let pairs: Vec<(String, String)> = url
        .query_pairs()
        .filter(|(name, _)| name != "key")
        .map(|(name, value)| (name.into_owned(), value.into_owned()))
        .collect();
    url.query_pairs_mut()
        .clear()
        .extend_pairs(pairs)
        .append_pair("key", webhook_key);
    Ok(url.to_string())
}

async fn connect(
    state: &FnState,
    request: &FnRequest,
    portal: &Portal,
) -> Result<Response, Broken> {
    let request_id = &request.request_id;
    let body = json_body(&request.body).ok_or(Broken)?;
    let Ok(input) = input(portal, &body) else {
        return Ok(fail(
            "INVALID_PAYLOAD",
            &format!("{} connection settings are invalid.", portal.label),
            StatusCode::UNPROCESSABLE_ENTITY,
            request_id,
        ));
    };
    let Some(user) = auth_user(state, request).await else {
        return Ok(unauthenticated(request_id));
    };
    let permitted = kit::rpc(
        state,
        request,
        "authorize_integration_scope",
        json!({
            "target_organization_id": input.organization_id,
            "target_permission": "integration.manage",
            "target_scope_mode": input.scope_mode,
            "target_branch_ids": input.branch_ids,
        }),
    )
    .await
    .is_ok_and(|value| truthy(&value));
    if !permitted {
        return Ok(fail(
            "BRANCH_SCOPE_DENIED",
            "The connection scope exceeds your authority.",
            StatusCode::FORBIDDEN,
            request_id,
        ));
    }
    if let Some(connection_id) = &input.connection_id
        && !may_manage_connection(state, request, &input.organization_id, connection_id).await
    {
        return Ok(fail(
            "CONNECTION_SCOPE_DENIED",
            "You cannot replace this connection.",
            StatusCode::FORBIDDEN,
            request_id,
        ));
    }

    let mut tx = service_tx(state).await?;
    let stored = match &input.connection_id {
        Some(connection_id) => {
            stored_payload(state, &mut tx, &input.organization_id, connection_id).await?
        }
        None => None,
    };
    let secret = input
        .secret
        .clone()
        .or_else(|| {
            stored
                .as_ref()
                .and_then(|stored| stored.get(portal.secret_field))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_owned)
        })
        .ok_or(Broken)?;
    let account = if portal.mobile {
        last_ten_digits(&input.account)
    } else {
        input.account.clone()
    };
    let account_label = match (portal.family, portal.mobile) {
        (Family::Dealer, false) => format!("{} Dealer ({account})", portal.label),
        _ => format!("{} (+91 {account})", portal.label),
    };
    if portal.family == Family::IndiaMart && indiamart_rejects(state, &account, &secret).await {
        return Ok(fail(
            "INVALID_CREDENTIALS",
            "IndiaMART CRM key is invalid or does not match mobile number.",
            StatusCode::BAD_REQUEST,
            request_id,
        ));
    }

    let mut connection_id = match &input.connection_id {
        Some(id) => Some(Uuid::parse_str(id).map_err(|_| Broken)?),
        None => {
            sqlx::query_scalar::<_, Uuid>(
                "select id from public.connected_accounts where organization_id = $1::uuid \
             and provider_key = $2 and external_account_id = $3 and deleted_at is null limit 1",
            )
            .bind(&input.organization_id)
            .bind(portal.provider_key)
            .bind(&account)
            .fetch_optional(&mut *tx)
            .await?
        }
    };
    let now = Utc::now();
    let team = input.default_team_id.as_deref();
    match portal.family {
        Family::Dealer => {
            let config = json!({
                portal.account_field: account,
                "lead_source": portal.label,
                "auto_round_robin": true,
                "default_team_id": team,
                "account_label": account_label,
            });
            connection_id = Some(match connection_id {
                Some(id) => {
                    sqlx::query_scalar(
                        "update public.connected_accounts set display_name = $2, \
                         scope_mode = $3::public.branch_scope_mode, status = 'CONNECTED', \
                         external_account_id = $4, connection_config = $5, \
                         default_team_id = $6::uuid, last_tested_at = $7, \
                         last_error_code = null, deleted_at = null \
                         where id = $1 returning id",
                    )
                    .bind(id)
                    .bind(&input.display_name)
                    .bind(&input.scope_mode)
                    .bind(&account)
                    .bind(&config)
                    .bind(team)
                    .bind(now)
                    .fetch_one(&mut *tx)
                    .await?
                }
                None => {
                    sqlx::query_scalar(
                        "insert into public.connected_accounts (organization_id, provider_key, \
                         display_name, scope_mode, status, external_account_id, \
                         connection_config, default_team_id, created_by, last_tested_at, \
                         last_error_code) values ($1::uuid, $2, $3, $4::public.branch_scope_mode, \
                         'CONNECTED', $5, $6, $7::uuid, $8, $9, null) returning id",
                    )
                    .bind(&input.organization_id)
                    .bind(portal.provider_key)
                    .bind(&input.display_name)
                    .bind(&input.scope_mode)
                    .bind(&account)
                    .bind(&config)
                    .bind(team)
                    .bind(user.id)
                    .bind(now)
                    .fetch_one(&mut *tx)
                    .await?
                }
            });
        }
        Family::IndiaMart => {
            connection_id = Some(match connection_id {
                Some(id) => {
                    sqlx::query(
                        "update public.connected_accounts set display_name = $3, \
                         scope_mode = $4::public.branch_scope_mode, status = 'CONNECTED', \
                         auth_type = 'API_KEY', external_account_id = $5, \
                         default_team_id = $6::uuid, connected_at = $7, last_tested_at = $7, \
                         last_error_code = null, deleted_at = null \
                         where id = $1 and organization_id = $2::uuid",
                    )
                    .bind(id)
                    .bind(&input.organization_id)
                    .bind(&input.display_name)
                    .bind(&input.scope_mode)
                    .bind(&account)
                    .bind(team)
                    .bind(now)
                    .execute(&mut *tx)
                    .await?;
                    id
                }
                None => {
                    sqlx::query_scalar(
                        "insert into public.connected_accounts (organization_id, provider_key, \
                         display_name, scope_mode, status, auth_type, external_account_id, \
                         default_team_id, connected_at, last_tested_at, created_by) \
                         values ($1::uuid, $2, $3, $4::public.branch_scope_mode, 'CONNECTED', \
                         'API_KEY', $5, $6::uuid, $7, $7, $8) returning id",
                    )
                    .bind(&input.organization_id)
                    .bind(portal.provider_key)
                    .bind(&input.display_name)
                    .bind(&input.scope_mode)
                    .bind(&account)
                    .bind(team)
                    .bind(now)
                    .bind(user.id)
                    .fetch_one(&mut *tx)
                    .await?
                }
            });
        }
    }
    let connection_id = connection_id.ok_or(Broken)?;

    let stored_now = stored_payload(
        state,
        &mut tx,
        &input.organization_id,
        &connection_id.to_string(),
    )
    .await?;
    let webhook_key = stored_now
        .as_ref()
        .and_then(|stored| stored.get("webhook_key"))
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| platform::crypto::random_base64url(24));
    let credential = match portal.family {
        Family::Dealer => json!({
            portal.account_field: account,
            portal.secret_field: secret,
            "webhook_key": webhook_key,
        }),
        Family::IndiaMart => json!({
            "mobile": account,
            "crm_key": secret,
            "webhook_key": webhook_key,
            "connected_at": kit::iso(now),
        }),
    };
    let encrypted = state
        .cipher
        .as_ref()
        .ok_or(Broken)?
        .encrypt_json_bytes(&credential)
        .map_err(|_| Broken)?;
    let key_version: i32 = match portal.family {
        Family::Dealer => 1,
        Family::IndiaMart => {
            sqlx::query_scalar::<_, i32>(
                "select key_version from public.integration_credentials \
                 where connected_account_id = $1",
            )
            .bind(connection_id)
            .fetch_optional(&mut *tx)
            .await?
            .unwrap_or(0)
                + 1
        }
    };
    sqlx::query(
        "insert into public.integration_credentials (organization_id, connected_account_id, \
         encrypted_payload, key_version, cipher_version, replaced_by) \
         values ($1::uuid, $2, $3, $4, 'AES-256-GCM-v1', $5) \
         on conflict (connected_account_id) do update set \
         organization_id = excluded.organization_id, encrypted_payload = excluded.encrypted_payload, \
         key_version = excluded.key_version, cipher_version = excluded.cipher_version, \
         replaced_by = excluded.replaced_by, updated_at = now()",
    )
    .bind(&input.organization_id)
    .bind(connection_id)
    .bind(&encrypted)
    .bind(key_version)
    .bind(user.id)
    .execute(&mut *tx)
    .await?;

    sqlx::query(
        "update public.integration_branch_mappings set deleted_at = $2 \
         where connected_account_id = $1 and deleted_at is null",
    )
    .bind(connection_id)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    if input.scope_mode != "ALL_BRANCHES" && !input.branch_ids.is_empty() {
        for branch_id in &input.branch_ids {
            sqlx::query(
                "insert into public.integration_branch_mappings (organization_id, \
                 connected_account_id, branch_id, external_resource_type, external_resource_id) \
                 values ($1::uuid, $2, $3::uuid, 'CONNECTION_SCOPE', $3) \
                 on conflict (connected_account_id, branch_id, external_resource_type, \
                 external_resource_id) do update set deleted_at = null",
            )
            .bind(&input.organization_id)
            .bind(connection_id)
            .bind(branch_id)
            .execute(&mut *tx)
            .await?;
        }
    }
    if portal.family == Family::Dealer {
        sqlx::query(
            "insert into public.audit_logs (organization_id, actor_id, action, resource_type, \
             resource_id, request_id, metadata) values ($1::uuid, $2, $3, 'connected_account', \
             $4, $5::uuid, $6)",
        )
        .bind(&input.organization_id)
        .bind(user.id)
        .bind(if input.connection_id.is_some() {
            "integration.reconnected"
        } else {
            "integration.connected"
        })
        .bind(connection_id.to_string())
        .bind(&request_id.0)
        .bind(json!({
            "provider_key": portal.provider_key,
            "scope_mode": input.scope_mode,
            portal.account_field: account,
            "team_id": team,
        }))
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;

    let status = match portal.family {
        Family::Dealer => StatusCode::OK,
        Family::IndiaMart => StatusCode::CREATED,
    };
    Ok(ok(
        json!({
            "connection_id": connection_id,
            "account_label": account_label,
            "status": "CONNECTED",
            "webhook_url": webhook_url(portal, &connection_id, &webhook_key)?,
        }),
        status,
        request_id,
    ))
}

// ------------------------------------------------------------ integration-connect-portal-inbox

const MAX_KEYWORDS_PER_RULE: usize = 10;
const MAX_KEYWORD_LENGTH: usize = 60;
const MAX_SENDER_DOMAINS: usize = 5;
const EMAIL_FIELDS: [&str; 7] = [
    "customer_name",
    "phone",
    "email",
    "location",
    "interested_model",
    "campaign",
    "message",
];
const CAPTURE_MODES: [&str; 3] = ["REST_OF_LINE", "NEXT_WORD", "NEXT_LINE"];

enum Mailbox {
    New {
        host: String,
        port: i64,
        address: String,
        password: Option<String>,
    },
    Shared {
        source_connection_id: String,
    },
}

struct InboxInput {
    organization_id: String,
    connection_id: Option<String>,
    provider_key: String,
    display_name: String,
    scope_mode: String,
    branch_ids: Vec<String>,
    default_team_id: Option<String>,
    mailbox: Mailbox,
    sender_domains: Vec<String>,
    poll_interval_minutes: i64,
    parse_rules: Vec<(String, Vec<String>, String)>,
}

fn regex_match(pattern: &str, value: &str) -> bool {
    fancy_regex::Regex::new(pattern)
        .ok()
        .and_then(|regex| regex.is_match(value).ok())
        .unwrap_or(false)
}

/// Public mail hosts only: an admin-entered host must not point the worker at a private
/// network name.
fn imap_host(value: &Value) -> Result<String, Invalid> {
    let host = check::js_trim(value.as_str().ok_or(Invalid)?).to_lowercase();
    let public = check::js_len(&host) <= 253
        && regex_match(
            r"^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$",
            &host,
        )
        && !regex_match(r"(^|\.)(localhost|local|internal|lan|home|corp)$", &host);
    public.then_some(host).ok_or(Invalid)
}

/// A JSON number equal to one of `allowed` (`z.literal` compares by value).
fn literal_number(value: &Value, allowed: &[i64]) -> Result<i64, Invalid> {
    let number = value.as_f64().ok_or(Invalid)?;
    allowed
        .iter()
        .copied()
        .find(|candidate| (*candidate as f64) == number)
        .ok_or(Invalid)
}

fn mailbox(value: &Value) -> Result<Mailbox, Invalid> {
    let object = check::object(value)?;
    match object.get("mode").and_then(Value::as_str) {
        Some("NEW") => {
            let address_raw = object
                .get("address")
                .and_then(Value::as_str)
                .ok_or(Invalid)?;
            let address = check::js_trim(address_raw).to_lowercase();
            if check::js_len(&address) > 254
                || !regex_match(r"^[^\s@]+@[^\s@]+\.[^\s@]+$", &address)
            {
                return Err(Invalid);
            }
            let password = match object.get("password") {
                None => None,
                Some(Value::String(text)) if check::js_trim(text).is_empty() => None,
                Some(value) => Some(check::string(value, false, 4, 256)?),
            };
            Ok(Mailbox::New {
                host: imap_host(object.get("imap_host").ok_or(Invalid)?)?,
                port: match object.get("imap_port") {
                    None => 993,
                    Some(value) => literal_number(value, &[993, 143])?,
                },
                address,
                password,
            })
        }
        Some("SHARED") => Ok(Mailbox::Shared {
            source_connection_id: check::uuid_field(object, "source_connection_id")?,
        }),
        _ => Err(Invalid),
    }
}

fn inbox_input(body: &Value) -> Result<InboxInput, Invalid> {
    let object = check::object(body)?;
    let sender_domains = object
        .get("sender_domains")
        .and_then(Value::as_array)
        .ok_or(Invalid)?;
    if sender_domains.is_empty() || sender_domains.len() > MAX_SENDER_DOMAINS {
        return Err(Invalid);
    }
    let sender_domains = sender_domains
        .iter()
        .map(|value| check::string(value, true, 3, 254))
        .collect::<Result<Vec<_>, _>>()?;
    let rules = object
        .get("parse_rules")
        .and_then(Value::as_array)
        .ok_or(Invalid)?;
    if rules.len() < 2 || rules.len() > EMAIL_FIELDS.len() {
        return Err(Invalid);
    }
    let parse_rules = rules
        .iter()
        .map(|rule| {
            let rule = check::object(rule)?;
            let keywords = rule
                .get("keywords")
                .and_then(Value::as_array)
                .ok_or(Invalid)?;
            if keywords.is_empty() || keywords.len() > MAX_KEYWORDS_PER_RULE {
                return Err(Invalid);
            }
            Ok((
                check::one_of(rule, "field", &EMAIL_FIELDS)?,
                keywords
                    .iter()
                    .map(|keyword| check::string(keyword, true, 1, MAX_KEYWORD_LENGTH))
                    .collect::<Result<Vec<_>, _>>()?,
                check::one_of(rule, "capture", &CAPTURE_MODES)?,
            ))
        })
        .collect::<Result<Vec<_>, Invalid>>()?;
    let input = InboxInput {
        organization_id: check::uuid_field(object, "organization_id")?,
        connection_id: object.get("connection_id").map(check::uuid).transpose()?,
        provider_key: check::one_of(
            object,
            "provider_key",
            &integrations::portal_email::PORTAL_INBOX_PROVIDER_KEYS,
        )?,
        display_name: check::string(object.get("display_name").ok_or(Invalid)?, true, 2, 120)?,
        scope_mode: check::one_of(object, "scope_mode", &SCOPE_MODES)?,
        branch_ids: check::uuid_list(object, "branch_ids", 100)?,
        default_team_id: object.get("default_team_id").map(check::uuid).transpose()?,
        mailbox: mailbox(object.get("mailbox").ok_or(Invalid)?)?,
        sender_domains,
        poll_interval_minutes: literal_number(
            object.get("poll_interval_minutes").ok_or(Invalid)?,
            &[10, 20, 30],
        )?,
        parse_rules,
    };
    let fields: Vec<&str> = input
        .parse_rules
        .iter()
        .map(|rule| rule.0.as_str())
        .collect();
    let mut unique = fields.clone();
    unique.sort_unstable();
    unique.dedup();
    let valid = scope_shaped(&input.scope_mode, &input.branch_ids)
        && input
            .sender_domains
            .iter()
            .all(|domain| integrations::portal_email::normalize_sender_domain(domain).is_some())
        && unique.len() == fields.len()
        && fields.contains(&"customer_name")
        && fields.contains(&"phone");
    valid.then_some(input).ok_or(Invalid)
}

/// `[...new Set(values)]`: first occurrence order.
fn unique_in_order(values: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut seen = Vec::new();
    for value in values {
        if !seen.contains(&value) {
            seen.push(value);
        }
    }
    seen
}

fn inbox_rpc_failure(
    error: &gateway::GatewayError,
    request_id: &platform::envelope::RequestId,
) -> Option<Response> {
    let known = match error.message.as_str() {
        "PORTAL_INBOX_PASSWORD_REQUIRED" => Some(("Enter the mailbox app password.", 422)),
        "PORTAL_INBOX_SOURCE_INVALID" => {
            Some(("The shared mailbox connection is not available.", 422))
        }
        "PORTAL_INBOX_SOURCE_IN_USE" => Some((
            "Other portals share this mailbox. Keep its own mailbox, or move them first.",
            409,
        )),
        "PORTAL_INBOX_CONNECTION_NOT_FOUND" => Some(("The connection was not found.", 404)),
        "INVALID_PORTAL_INBOX_CONNECTION" => Some(("The connection settings are invalid.", 422)),
        _ => None,
    };
    if let Some((message, status)) = known {
        let status = StatusCode::from_u16(status).unwrap_or(StatusCode::UNPROCESSABLE_ENTITY);
        return Some(fail(&error.message, message, status, request_id));
    }
    (error.code == "23505").then(|| {
        fail(
            "PORTAL_INBOX_ALREADY_CONNECTED",
            "This portal is already connected to this mailbox.",
            StatusCode::CONFLICT,
            request_id,
        )
    })
}

async fn integration_connect_portal_inbox(state: FnState, request: FnRequest) -> Response {
    if let Some(refused) = post_only(&request, &request.request_id) {
        return refused;
    }
    match inbox_connect(&state, &request).await {
        Ok(response) => response,
        Err(Broken) => fail(
            "PORTAL_INBOX_CONNECT_FAILED",
            "The mailbox connection could not be saved.",
            StatusCode::INTERNAL_SERVER_ERROR,
            &request.request_id,
        ),
    }
}

async fn inbox_connect(state: &FnState, request: &FnRequest) -> Result<Response, Broken> {
    let request_id = &request.request_id;
    let Some(input) = json_body(&request.body).and_then(|body| inbox_input(&body).ok()) else {
        return Ok(fail(
            "INVALID_PAYLOAD",
            "Mailbox connection settings are invalid.",
            StatusCode::UNPROCESSABLE_ENTITY,
            request_id,
        ));
    };
    let Some(user) = auth_user(state, request).await else {
        return Ok(unauthenticated(request_id));
    };
    let permitted = kit::rpc(
        state,
        request,
        "authorize_integration_scope",
        json!({
            "target_organization_id": input.organization_id,
            "target_permission": "integration.manage",
            "target_scope_mode": input.scope_mode,
            "target_branch_ids": input.branch_ids,
        }),
    )
    .await
    .is_ok_and(|value| truthy(&value));
    if !permitted {
        return Ok(fail(
            "BRANCH_SCOPE_DENIED",
            "The connection scope exceeds your authority.",
            StatusCode::FORBIDDEN,
            request_id,
        ));
    }
    let shared_source = match &input.mailbox {
        Mailbox::Shared {
            source_connection_id,
        } => Some(source_connection_id.clone()),
        Mailbox::New { .. } => None,
    };
    for connection_id in [input.connection_id.as_ref(), shared_source.as_ref()]
        .into_iter()
        .flatten()
    {
        if !may_manage_connection(state, request, &input.organization_id, connection_id).await {
            return Ok(fail(
                "CONNECTION_SCOPE_DENIED",
                "You cannot manage this mailbox connection.",
                StatusCode::FORBIDDEN,
                request_id,
            ));
        }
    }

    let (address, host, port, encrypted) = match &input.mailbox {
        Mailbox::Shared {
            source_connection_id,
        } => {
            let mut tx = service_tx(state).await?;
            let source = sqlx::query(
                "select external_account_id, connection_config from public.connected_accounts \
                 where id = $1::uuid and organization_id = $2::uuid and deleted_at is null",
            )
            .bind(source_connection_id)
            .bind(&input.organization_id)
            .fetch_optional(&mut *tx)
            .await?;
            tx.commit().await?;
            let source = source.map(|row| {
                (
                    row.get::<Option<String>, _>(0),
                    row.get::<Option<Value>, _>(1).unwrap_or(Value::Null),
                )
            });
            let Some((Some(address), config)) = source.filter(|(address, config)| {
                address.as_deref().is_some_and(|text| !text.is_empty())
                    && config.get("ingest_mode").and_then(Value::as_str) == Some("EMAIL_INBOX")
            }) else {
                return Ok(fail(
                    "PORTAL_INBOX_SOURCE_INVALID",
                    "The shared mailbox connection is not available.",
                    StatusCode::UNPROCESSABLE_ENTITY,
                    request_id,
                ));
            };
            let host = match config.get("imap_host") {
                None | Some(Value::Null) => String::new(),
                Some(Value::String(text)) => text.clone(),
                Some(other) => other.to_string(),
            };
            let port = match config.get("imap_port") {
                None | Some(Value::Null) => json!(993),
                Some(Value::Number(number)) => json!(number),
                Some(Value::String(text)) => text
                    .trim()
                    .parse::<f64>()
                    .ok()
                    .map_or(Value::Null, |number| json!(number)),
                Some(_) => Value::Null,
            };
            (address, host, port, None)
        }
        Mailbox::New {
            host,
            port,
            address,
            password,
        } => {
            // A blank password keeps the stored one, but only for the same mailbox.
            let mut stored_password = None;
            if let (Some(connection_id), None) = (&input.connection_id, password) {
                let mut tx = service_tx(state).await?;
                let stored =
                    stored_payload(state, &mut tx, &input.organization_id, connection_id).await?;
                tx.commit().await?;
                if let Some(stored) = stored
                    && stored.get("imap_username").and_then(Value::as_str) == Some(address.as_str())
                {
                    stored_password = stored
                        .get("imap_password")
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                }
            }
            let Some(secret) =
                crate::connect::resolve_secret(password.as_deref(), stored_password.as_deref())
            else {
                return Ok(fail(
                    "PORTAL_INBOX_PASSWORD_REQUIRED",
                    "Enter the mailbox app password.",
                    StatusCode::UNPROCESSABLE_ENTITY,
                    request_id,
                ));
            };
            let credential = json!({
                "imap_host": host,
                "imap_port": port,
                "imap_username": address,
                "imap_password": secret,
            });
            let encrypted = state
                .cipher
                .as_ref()
                .ok_or(Broken)?
                .encrypt_json(&credential)
                .map_err(|_| Broken)?;
            (address.clone(), host.clone(), json!(port), Some(encrypted))
        }
    };

    let sender_domains = unique_in_order(
        input
            .sender_domains
            .iter()
            .filter_map(|domain| integrations::portal_email::normalize_sender_domain(domain)),
    );
    let parse_rules: Vec<Value> = input
        .parse_rules
        .iter()
        .map(|(field, keywords, capture)| {
            json!({
                "field": field,
                "keywords": unique_in_order(keywords.iter().cloned()),
                "capture": capture,
            })
        })
        .collect();
    let saved = kit::service_rpc(
        state,
        "save_portal_inbox_connection",
        json!({
            "target_organization_id": input.organization_id,
            "target_actor_id": user.id,
            "target_connection_id": input.connection_id,
            "target_provider_key": input.provider_key,
            "target_display_name": input.display_name,
            "target_scope_mode": input.scope_mode,
            "target_branch_ids": input.branch_ids,
            "target_default_team_id": input.default_team_id,
            "target_mailbox_address": address,
            "target_encrypted_payload": encrypted,
            "target_mailbox_source_connection_id": shared_source,
            "target_poll_interval_minutes": input.poll_interval_minutes,
            "target_connection_config": {
                "connection_type": "PORTAL_EMAIL_INBOX",
                "imap_host": host,
                "imap_port": port,
                "sender_domains": sender_domains,
                "parse_rules": parse_rules,
            },
            "target_request_id": request_id.0,
        }),
    )
    .await;
    let saved = match saved {
        Ok(saved) => saved,
        Err(error) => return inbox_rpc_failure(&error, request_id).ok_or(Broken),
    };
    let connection_id = saved
        .get("connection_id")
        .and_then(Value::as_str)
        .ok_or(Broken)?
        .to_owned();

    // The first check runs now rather than on the next schedule tick.
    let queued = match jobs::spec::find("portal-inbox-sync") {
        Some(task) => jobs::Queue::new(state.db.clone())
            .enqueue(
                task,
                &json!({
                    "connectionId": connection_id,
                    "organizationId": input.organization_id,
                    "mode": "test",
                }),
                Some(&format!(
                    "portal-inbox-test:{connection_id}:{}",
                    request_id.0
                )),
                None,
            )
            .await
            .is_ok(),
        None => false,
    };
    if !queued {
        let mut tx = service_tx(state).await?;
        sqlx::query(
            "update public.connected_accounts set last_error_code = 'PORTAL_INBOX_TEST_NOT_QUEUED' \
             where id = $1::uuid and organization_id = $2::uuid",
        )
        .bind(&connection_id)
        .bind(&input.organization_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
    }
    let status = if input.connection_id.is_some() {
        StatusCode::OK
    } else {
        StatusCode::CREATED
    };
    Ok(ok(
        json!({ "connection_id": connection_id, "status": "AUTHORIZING", "test_queued": queued }),
        status,
        request_id,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_the_last_ten_digits() {
        assert_eq!(last_ten_digits("+91 98450-12345"), "9845012345");
        assert_eq!(last_ten_digits("12345"), "12345");
    }

    #[test]
    fn checks_the_portal_schema() {
        let org = "11111111-1111-4111-8111-111111111111";
        let justdial = &PORTALS[2];
        assert!(
            input(
                justdial,
                &json!({"organization_id": org, "vendor_mobile": "9845012345"})
            )
            .is_err()
        );
        let parsed = input(
            justdial,
            &json!({"organization_id": org, "vendor_mobile": " 9845012345 ", "api_key": "abcdef"}),
        )
        .unwrap();
        assert_eq!(parsed.display_name, "Justdial Seller Leads");
        assert_eq!(parsed.scope_mode, "ALL_BRANCHES");
    }

    #[test]
    fn sets_the_key_on_the_webhook_url() {
        let id = Uuid::nil();
        let url = webhook_url(&PORTALS[3], &id, "a+b/c").unwrap();
        assert!(url.ends_with(&format!(
            "provider-webhook-indiamart?connection_id={id}&key=a%2Bb%2Fc"
        )));
    }
}
