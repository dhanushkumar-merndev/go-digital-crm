//! `send-message`: an outbound reply in a lead's WhatsApp chat, for a user with
//! `message.send` on the conversation's branch.
//!
//! - A text in a personal WhatsApp chat goes through `personal_whatsapp_send_prepare`
//!   (or `_send_for_lead` when the client names the lead it expects), which checks the
//!   owner, role, scope, reply window and rate limits, then to the signed personal
//!   gateway. A chat that is not personal falls through to the official path.
//! - Everything else goes to the WhatsApp Business Platform: plain text inside the
//!   24-hour window, a raw template, or a CRM template (`crm_template`) whose Meta name
//!   and body the server resolves itself, so the client cannot send an unapproved
//!   template or record a body different from what the customer got.
//!
//! The client's `application_message_id` names the message. A repeat returns the stored
//! outcome; a `RETRY` row is claimed and sent again; a `PENDING` attempt older than two
//! minutes is parked for reconciliation. A provider call that gives no answer leaves the
//! message `PENDING_RECONCILIATION` with an outbox event, because it may have been sent.
//!
//! The Graph base URL comes from `META_GRAPH_BASE_URL` (the real host by default) and its
//! version from `META_GRAPH_API_VERSION`.
//!
//! Difference from the TS: the stored `request_hash` is the same SHA-256 over the same
//! JSON, with object keys in JavaScript's order (array-index keys first). A non-integer
//! number inside raw template `components` (never sent by the CRM) may print differently
//! from `JSON.stringify`, which only means a repeat of such a request from before the
//! move reads as a different request.

use std::cmp::Ordering;
use std::sync::LazyLock;
use std::time::Duration;

use axum::http::{Method, StatusCode};
use axum::response::Response;
use chrono::{DateTime, Utc};
use fancy_regex::{Captures, Regex};
use integrations::personal_whatsapp::{PersonalGateway, personal_error};
use integrations::whatsapp_cloud::{WhatsAppCloud, WhatsAppCredential};
use platform::crypto::sha256_base64url;
use platform::envelope::RequestId;
use serde_json::{Map, Value, json};
use sqlx::Row;

use crate::check::{self, Checked, Invalid, js_len, js_trim};
use crate::common::Broken;
use crate::core::{service_tx, truthy, unauthenticated};
use crate::kit::{self, auth_user, fail, json_body, ok, post_only, rpc, service_rpc};
use crate::{FnRequest, FnState, Registry};

pub fn register(registry: &mut Registry) {
    registry.register("send-message", kit::handler(send_message));
}

const ACCEPTED: StatusCode = StatusCode::ACCEPTED;
const CONFLICT: StatusCode = StatusCode::CONFLICT;
const UNPROCESSABLE: StatusCode = StatusCode::UNPROCESSABLE_ENTITY;
const PROVIDER_TIMEOUT: Duration = Duration::from_secs(60);
/// Gateway rejections that happen before WhatsApp is asked to send.
const REJECTED_BEFORE_SEND: [&str; 4] = [
    "PERSONAL_WHATSAPP_SEND_DENIED",
    "PERSONAL_WHATSAPP_DISCONNECTED",
    "PERSONAL_WHATSAPP_SESSION_REVOKED",
    "PERSONAL_WHATSAPP_LEASE_LOST",
];

enum Content {
    Text {
        body: String,
    },
    Template {
        name: String,
        language_code: String,
        components: Vec<Value>,
    },
    CrmTemplate {
        template_id: String,
        variables: Map<String, Value>,
    },
}

impl Content {
    fn kind(&self) -> &'static str {
        match self {
            Content::Text { .. } => "text",
            Content::Template { .. } => "template",
            Content::CrmTemplate { .. } => "crm_template",
        }
    }

    /// The parsed content as zod returned it: its own keys in schema order, defaults
    /// filled, strings trimmed.
    fn to_json(&self) -> Value {
        match self {
            Content::Text { body } => json!({ "type": "text", "body": body }),
            Content::Template {
                name,
                language_code,
                components,
            } => json!({
                "type": "template",
                "name": name,
                "language_code": language_code,
                "components": components,
            }),
            Content::CrmTemplate {
                template_id,
                variables,
            } => json!({
                "type": "crm_template",
                "template_id": template_id,
                "variables": variables,
            }),
        }
    }

    fn variable(&self, name: &str) -> Option<&str> {
        match self {
            Content::CrmTemplate { variables, .. } => variables.get(name).and_then(Value::as_str),
            _ => None,
        }
    }
}

struct Input {
    organization_id: String,
    conversation_id: String,
    application_message_id: String,
    /// `None`: the key was absent. `Some(None)`: sent as null, which still selects the
    /// lead-aware prepare, as `!== undefined` did.
    expected_lead_id: Option<Option<String>>,
    content: Content,
}

fn content(value: &Value) -> Checked<Content> {
    let object = check::object(value)?;
    match check::required(object, "type")?.as_str().ok_or(Invalid)? {
        "text" => Ok(Content::Text {
            body: check::string_field(object, "body", true, 1, 4096)?,
        }),
        "template" => {
            let components = match object.get("components") {
                None => Vec::new(),
                Some(Value::Array(items)) if items.len() <= 20 => {
                    if !items.iter().all(Value::is_object) {
                        return Err(Invalid);
                    }
                    items.clone()
                }
                Some(_) => return Err(Invalid),
            };
            Ok(Content::Template {
                name: check::string_field(object, "name", true, 1, 512)?,
                language_code: check::string_field(object, "language_code", true, 2, 20)?,
                components,
            })
        }
        "crm_template" => {
            let mut variables = Map::new();
            match object.get("variables") {
                None => {}
                Some(Value::Object(given)) => {
                    for (key, value) in given {
                        if js_len(key) > 40 {
                            return Err(Invalid);
                        }
                        variables.insert(
                            key.clone(),
                            Value::String(check::string(value, true, 1, 1024)?),
                        );
                    }
                }
                Some(_) => return Err(Invalid),
            }
            Ok(Content::CrmTemplate {
                template_id: check::uuid_field(object, "template_id")?,
                variables,
            })
        }
        _ => Err(Invalid),
    }
}

fn input(body: &Value) -> Checked<Input> {
    let object = check::object(body)?;
    Ok(Input {
        organization_id: check::uuid_field(object, "organization_id")?,
        conversation_id: check::uuid_field(object, "conversation_id")?,
        application_message_id: check::uuid_field(object, "application_message_id")?,
        expected_lead_id: match object.get("expected_lead_id") {
            None => None,
            Some(_) => Some(check::nullish_uuid_field(object, "expected_lead_id")?),
        },
        content: content(check::required(object, "content")?)?,
    })
}

/// A key `JSON.parse` would list first: a canonical array index below 2^32 - 1.
fn array_index(key: &str) -> Option<u64> {
    let canonical = key == "0" || (!key.starts_with('0') && !key.is_empty());
    let index: u64 = key
        .parse()
        .ok()
        .filter(|_| canonical && key.bytes().all(|b| b.is_ascii_digit()))?;
    (index < u32::MAX as u64).then_some(index)
}

/// The value with every object's keys in the order `JSON.stringify` writes them.
fn js_ordered(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(js_ordered).collect()),
        Value::Object(object) => {
            let mut indexed: Vec<(u64, &String)> = object
                .keys()
                .filter_map(|key| array_index(key).map(|index| (index, key)))
                .collect();
            indexed.sort_unstable();
            let mut ordered = Map::new();
            for (_, key) in &indexed {
                ordered.insert((*key).clone(), js_ordered(&object[key.as_str()]));
            }
            for (key, item) in object {
                if array_index(key).is_none() {
                    ordered.insert(key.clone(), js_ordered(item));
                }
            }
            Value::Object(ordered)
        }
        other => other.clone(),
    }
}

/// `localeCompare(other, 'en', { numeric: true })` for placeholder names: digit runs
/// compare as numbers, letters without case first.
fn natural_cmp(left: &str, right: &str) -> Ordering {
    fn chunks(text: &str) -> Vec<(bool, String)> {
        let mut out: Vec<(bool, String)> = Vec::new();
        for c in text.chars() {
            let digit = c.is_ascii_digit();
            match out.last_mut() {
                Some((was_digit, chunk)) if *was_digit == digit => chunk.push(c),
                _ => out.push((digit, c.to_string())),
            }
        }
        out
    }
    let (a, b) = (chunks(left), chunks(right));
    for ((a_digit, a_text), (b_digit, b_text)) in a.iter().zip(&b) {
        let order = match (a_digit, b_digit) {
            (true, true) => {
                let a_num = a_text.trim_start_matches('0');
                let b_num = b_text.trim_start_matches('0');
                a_num.len().cmp(&b_num.len()).then_with(|| a_num.cmp(b_num))
            }
            (true, false) => Ordering::Less,
            (false, true) => Ordering::Greater,
            (false, false) => a_text
                .to_lowercase()
                .cmp(&b_text.to_lowercase())
                .then_with(|| b_text.cmp(a_text)),
        };
        if order != Ordering::Equal {
            return order;
        }
    }
    a.len().cmp(&b.len())
}

fn ordered_placeholders(placeholders: &[String]) -> Vec<String> {
    let mut unique: Vec<String> = Vec::new();
    for name in placeholders {
        if !unique.contains(name) {
            unique.push(name.clone());
        }
    }
    unique.sort_by(|a, b| natural_cmp(a, b));
    unique
}

static PLACEHOLDER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\{\{\s*([A-Za-z0-9_]{1,40})\s*\}\}").unwrap_or_else(|_| unreachable!())
});

/// Fills `{{name}}` from the variables (`prefix` + name); an unknown one stays as is.
fn fill(text: &str, prefix: &str, content: &Content) -> String {
    PLACEHOLDER
        .replace_all(text, |captures: &Captures| {
            let whole = captures.get(0).map_or("", |m| m.as_str());
            let name = captures.get(1).map_or("", |m| m.as_str());
            content
                .variable(&format!("{prefix}{name}"))
                .map_or_else(|| whole.to_owned(), |value| js_trim(value).to_owned())
        })
        .into_owned()
}

fn missing(content: &Content, names: &[String]) -> bool {
    names.iter().any(|name| {
        content
            .variable(name)
            .is_none_or(|value| js_trim(value).is_empty())
    })
}

struct Resolved {
    name: String,
    language_code: String,
    body: String,
    components: Vec<Value>,
}

struct Conversation {
    id: String,
    branch_id: Option<String>,
    connection_id: Option<String>,
    external_contact: Option<String>,
    external_thread_id: Option<String>,
    service_window_expires_at: Option<DateTime<Utc>>,
    channel: Option<String>,
    status: Option<String>,
}

struct Existing {
    id: String,
    provider_message_id: Option<String>,
    delivery_status: Option<String>,
    request_hash: Option<String>,
    last_attempt_at: Option<DateTime<Utc>>,
    attempt_count: Option<i32>,
}

/// The message being sent, for the "result unknown" path.
struct Active {
    id: String,
    organization_id: String,
    connection_id: String,
    application_message_id: String,
}

/// `client.from('conversations')...maybeSingle()` as the caller, so RLS decides what is
/// visible. An error read as no row.
async fn conversation(state: &FnState, request: &FnRequest, input: &Input) -> Option<Conversation> {
    let mut tx = state
        .db
        .begin_as(&kit::caller(request), true, true)
        .await
        .ok()?;
    let row = sqlx::query(
        "select id::text, branch_id::text, connection_id::text, external_contact, \
                service_window_expires_at, channel::text, status::text, external_thread_id \
         from public.conversations where id = $1::uuid and organization_id = $2::uuid",
    )
    .bind(&input.conversation_id)
    .bind(&input.organization_id)
    .fetch_optional(&mut *tx)
    .await
    .ok()??;
    let _ = tx.commit().await;
    Some(Conversation {
        id: row.get(0),
        branch_id: row.get(1),
        connection_id: row.get(2),
        external_contact: row.get(3),
        service_window_expires_at: row.get(4),
        channel: row.get(5),
        status: row.get(6),
        external_thread_id: row.get(7),
    })
}

async fn outbox(
    state: &FnState,
    organization_id: &str,
    event: &str,
    message_id: &str,
    payload: Value,
) {
    let insert = async {
        let mut tx = service_tx(state).await?;
        sqlx::query(
            "insert into public.domain_outbox (organization_id, event_type, aggregate_type, aggregate_id, payload) \
             values ($1::uuid, $2, 'conversation_message', $3::uuid, $4)",
        )
        .bind(organization_id)
        .bind(event)
        .bind(message_id)
        .bind(payload)
        .execute(&mut *tx)
        .await?;
        tx.commit().await
    };
    // The TS ignored the insert's error.
    let _ = insert.await;
}

async fn send_message(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(refused) = post_only(&request, &request_id) {
        return refused;
    }
    let mut active: Option<Active> = None;
    match run(&state, &request, &mut active).await {
        Ok(response) => response,
        Err(Broken) => match active {
            Some(active) => {
                let parked = async {
                    let mut tx = service_tx(&state).await?;
                    sqlx::query(
                        "update public.conversation_messages set delivery_status = 'PENDING_RECONCILIATION', \
                           safe_error_code = 'SEND_RESULT_UNKNOWN' \
                         where id = $1::uuid and provider_status_at is null",
                    )
                    .bind(&active.id)
                    .execute(&mut *tx)
                    .await?;
                    tx.commit().await
                };
                let _ = parked.await;
                outbox(
                    &state,
                    &active.organization_id,
                    "message.status.reconcile",
                    &active.id,
                    json!({
                        "connection_id": active.connection_id,
                        "application_message_id": active.application_message_id,
                    }),
                )
                .await;
                ok(
                    json!({
                        "message_id": active.id,
                        "provider_message_id": null,
                        "status": "PENDING_RECONCILIATION",
                        "duplicate": false,
                    }),
                    ACCEPTED,
                    &request_id,
                )
            }
            None => fail(
                "MESSAGE_SEND_FAILED",
                "The message could not be sent. Use the reference ID when contacting support.",
                StatusCode::INTERNAL_SERVER_ERROR,
                &request_id,
            ),
        },
    }
}

/// The personal WhatsApp path. `Ok(None)`: not a personal chat, go on to the official one.
async fn personal(
    state: &FnState,
    prepared: Result<Value, gateway::GatewayError>,
    request_id: &RequestId,
) -> Result<Option<Response>, Broken> {
    let prepared = match prepared {
        Ok(value) => value,
        Err(error) if error.message == "PERSONAL_WHATSAPP_NOT_FOUND" => Value::Null,
        Err(error) => {
            return Ok(Some(fail(
                personal_error(&error.message),
                "Personal WhatsApp reply is unavailable.",
                CONFLICT,
                request_id,
            )));
        }
    };
    if !truthy(&prepared) {
        return Ok(None);
    }
    if prepared.get("duplicate").is_some_and(truthy) {
        return Ok(Some(ok(prepared, ACCEPTED, request_id)));
    }
    let sent = match PersonalGateway::from_env() {
        Ok(client) => {
            client
                .call(
                    Method::POST,
                    "/v1/messages",
                    &prepared,
                    integrations::personal_whatsapp::DEFAULT_TIMEOUT,
                )
                .await
        }
        Err(code) => Err(code.to_owned()),
    };
    let error = match sent {
        Ok(result) => return Ok(Some(ok(result, ACCEPTED, request_id))),
        Err(error) => error,
    };
    let code = personal_error(&error);
    let rejected = REJECTED_BEFORE_SEND.contains(&code);
    tracing::warn!(
        code,
        rejected,
        connection = ?prepared.get("connection_id"),
        "send-message: personal WhatsApp gateway did not confirm the send"
    );
    // REJECTED: nothing reached WhatsApp, so it is stored as failed without counting
    // toward the 30-minute anti-ban pause (migration 202612100052).
    let _ = service_rpc(
        state,
        "personal_whatsapp_send_result",
        json!({
            "target_connection_id": prepared.get("connection_id"),
            "target_message_id": prepared.get("message_id"),
            "target_status": if rejected { "REJECTED" } else { "UNKNOWN" },
        }),
    )
    .await;
    if rejected {
        return Ok(Some(fail(
            code,
            "WhatsApp rejected the send before dispatch.",
            CONFLICT,
            request_id,
        )));
    }
    Ok(Some(ok(
        json!({ "message_id": prepared.get("message_id"), "status": "UNKNOWN" }),
        ACCEPTED,
        request_id,
    )))
}

/// A CRM template: one the admin registered, else a Meta template switched on for this
/// connection. `Err` is the refusal to return.
async fn resolve_template(
    state: &FnState,
    input: &Input,
    template_id: &str,
    connection_id: Option<&str>,
    request_id: &RequestId,
) -> Result<Result<Resolved, Response>, Broken> {
    let variables_required = || {
        fail(
            "WHATSAPP_TEMPLATE_VARIABLES_REQUIRED",
            "Fill in every template field before sending.",
            UNPROCESSABLE,
            request_id,
        )
    };
    let content = &input.content;
    let mut tx = service_tx(state).await?;
    let template = sqlx::query(
        "select provider_template_id, content, placeholders, channel::text, status::text \
         from public.templates \
         where organization_id = $1::uuid and id = $2::uuid and deleted_at is null",
    )
    .bind(&input.organization_id)
    .bind(template_id)
    .fetch_optional(&mut *tx)
    .await
    .ok()
    .flatten();
    if let Some(template) = &template {
        let provider_template_id: Option<String> = template.get(0);
        let stored: Option<Value> = template.get(1);
        let placeholders: Option<Value> = template.try_get(2).ok().flatten();
        let channel: Option<String> = template.get(3);
        let status: Option<String> = template.get(4);
        let body = stored
            .as_ref()
            .and_then(|c| c.get("body"))
            .and_then(Value::as_str);
        let approved = status
            .as_deref()
            .is_some_and(|s| s.eq_ignore_ascii_case("APPROVED"));
        let whatsapp = channel
            .as_deref()
            .is_some_and(|c| matches!(c.to_uppercase().as_str(), "WHATSAPP" | "WHATSAPP_BUSINESS"));
        if let (Some(body), Some(name)) = (body, provider_template_id.filter(|n| !n.is_empty()))
            && approved
            && whatsapp
        {
            let names: Vec<String> = match placeholders {
                Some(Value::Array(items)) => items
                    .iter()
                    .map(|item| match item {
                        Value::String(text) => text.clone(),
                        other => other.to_string(),
                    })
                    .collect(),
                _ => Vec::new(),
            };
            let names = ordered_placeholders(&names);
            if missing(content, &names) {
                tx.commit().await?;
                return Ok(Err(variables_required()));
            }
            let language = std::env::var("META_TEMPLATE_LANGUAGE")
                .ok()
                .map(|value| value.trim().to_owned())
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| "en".into());
            let components = if names.is_empty() {
                Vec::new()
            } else {
                vec![json!({
                    "type": "body",
                    "parameters": names
                        .iter()
                        .map(|name| json!({ "type": "text", "text": js_trim(content.variable(name).unwrap_or_default()) }))
                        .collect::<Vec<_>>(),
                })]
            };
            tx.commit().await?;
            return Ok(Ok(Resolved {
                name,
                language_code: language,
                body: fill(body, "", content),
                components,
            }));
        }
        tx.commit().await?;
        return Ok(Err(not_approved(request_id)));
    }
    let meta = match connection_id {
        Some(connection_id) => sqlx::query(
            "select name, language, parameter_format, header_text, body, footer_text, fields \
             from public.whatsapp_business_templates \
             where organization_id = $1::uuid and id = $2::uuid and connected_account_id = $3::uuid \
               and enabled and supported and meta_status = 'APPROVED' and removed_from_meta_at is null",
        )
        .bind(&input.organization_id)
        .bind(template_id)
        .bind(connection_id)
        .fetch_optional(&mut *tx)
        .await
        .ok()
        .flatten(),
        None => None,
    };
    tx.commit().await?;
    let Some(meta) = meta else {
        return Ok(Err(not_approved(request_id)));
    };
    let name: String = meta.get(0);
    let language: String = meta.get(1);
    let format: Option<String> = meta.try_get(2).ok().flatten();
    let header: Option<String> = meta.get(3);
    let body: Option<String> = meta.get(4);
    let footer: Option<String> = meta.get(5);
    let fields: Vec<String> = match meta.try_get::<Option<Value>, _>(6).ok().flatten() {
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| match item {
                Value::String(text) => text.clone(),
                other => other.to_string(),
            })
            .collect(),
        _ => Vec::new(),
    };
    if missing(content, &fields) {
        return Ok(Err(variables_required()));
    }
    let named = format.as_deref() == Some("NAMED");
    let parameters_for = |prefix: &str| -> Vec<Value> {
        fields
            .iter()
            .filter_map(|key| key.strip_prefix(prefix).map(|rest| (key, rest)))
            .map(|(key, rest)| {
                let text = js_trim(content.variable(key).unwrap_or_default());
                if named {
                    json!({ "type": "text", "parameter_name": rest, "text": text })
                } else {
                    json!({ "type": "text", "text": text })
                }
            })
            .collect()
    };
    let header_parameters = parameters_for("header:");
    let body_parameters = parameters_for("body:");
    let mut components = Vec::new();
    if !header_parameters.is_empty() {
        components.push(json!({ "type": "header", "parameters": header_parameters }));
    }
    if !body_parameters.is_empty() {
        components.push(json!({ "type": "body", "parameters": body_parameters }));
    }
    for (key, index) in fields
        .iter()
        .filter_map(|key| key.strip_prefix("button:").map(|index| (key, index)))
    {
        let text = js_trim(content.variable(key).unwrap_or_default());
        components.push(json!({
            "type": "button",
            "sub_type": "url",
            "index": index,
            "parameters": [{ "type": "text", "text": text }],
        }));
    }
    let parts = [
        header
            .filter(|h| !h.is_empty())
            .map(|h| fill(&h, "header:", content)),
        Some(fill(body.as_deref().unwrap_or_default(), "body:", content)),
        footer,
    ];
    let body = parts
        .into_iter()
        .flatten()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    Ok(Ok(Resolved {
        name,
        language_code: language,
        body,
        components,
    }))
}

fn not_approved(request_id: &RequestId) -> Response {
    fail(
        "WHATSAPP_TEMPLATE_NOT_APPROVED",
        "Select an approved WhatsApp template.",
        UNPROCESSABLE,
        request_id,
    )
}

async fn run(
    state: &FnState,
    request: &FnRequest,
    active: &mut Option<Active>,
) -> Result<Response, Broken> {
    let request_id = &request.request_id;
    // Sign-in first: a caller without a verified user token learns nothing about the
    // payload rules (AGENTS.md section 13, step 1). `auth_user` below still confirms the
    // session is live.
    if kit::verified_user_id(request).is_none() {
        return Ok(unauthenticated(request_id));
    }
    let body = json_body(&request.body).ok_or(Broken)?;
    let Ok(input) = input(&body) else {
        return Ok(fail(
            "INVALID_PAYLOAD",
            "Message request is invalid.",
            UNPROCESSABLE,
            request_id,
        ));
    };

    let prepare = async {
        let Content::Text { body } = &input.content else {
            return None;
        };
        let (name, mut args) = match &input.expected_lead_id {
            None => ("personal_whatsapp_send_prepare", Map::new()),
            Some(lead) => {
                let mut args = Map::new();
                args.insert("expected_lead_id".into(), json!(lead));
                ("personal_whatsapp_send_for_lead", args)
            }
        };
        args.insert(
            "target_conversation_id".into(),
            json!(input.conversation_id),
        );
        args.insert(
            "target_application_message_id".into(),
            json!(input.application_message_id),
        );
        args.insert("target_body".into(), json!(body));
        Some(rpc(state, request, name, Value::Object(args)).await)
    };
    let (user, prepared, conversation) = tokio::join!(
        auth_user(state, request),
        prepare,
        conversation(state, request, &input)
    );
    let Some(user) = user else {
        return Ok(unauthenticated(request_id));
    };
    if let Some(prepared) = prepared
        && let Some(response) = personal(state, prepared, request_id).await?
    {
        return Ok(response);
    }

    let Some(conversation) = conversation else {
        return Ok(fail(
            "CONVERSATION_NOT_FOUND",
            "The conversation was not found.",
            StatusCode::NOT_FOUND,
            request_id,
        ));
    };
    let permitted = rpc(
        state,
        request,
        "authorize_action",
        json!({
            "target_organization_id": input.organization_id,
            "target_permission": "message.send",
            "target_branch_id": conversation.branch_id,
        }),
    )
    .await;
    if !permitted.as_ref().is_ok_and(truthy) {
        return Ok(fail(
            "PERMISSION_DENIED",
            "You cannot send this message.",
            StatusCode::FORBIDDEN,
            request_id,
        ));
    }
    if matches!(
        conversation.channel.as_deref(),
        Some("FACEBOOK_MESSENGER" | "INSTAGRAM_MESSAGING")
    ) && conversation.status.as_deref() == Some("OPEN")
    {
        return meta_reply(state, request, &input, &conversation, user.id).await;
    }
    if conversation.channel.as_deref() != Some("WHATSAPP_BUSINESS")
        || conversation.status.as_deref() != Some("OPEN")
    {
        return Ok(fail(
            "CONVERSATION_NOT_SENDABLE",
            "This conversation cannot accept an outbound message.",
            CONFLICT,
            request_id,
        ));
    }
    if matches!(input.content, Content::Text { .. })
        && conversation
            .service_window_expires_at
            .is_none_or(|expires| expires <= Utc::now())
    {
        return Ok(fail(
            "WHATSAPP_TEMPLATE_REQUIRED",
            "The customer-service window has closed; select an approved template.",
            CONFLICT,
            request_id,
        ));
    }
    let resolved = match &input.content {
        Content::CrmTemplate { template_id, .. } => {
            match resolve_template(
                state,
                &input,
                template_id,
                conversation.connection_id.as_deref(),
                request_id,
            )
            .await?
            {
                Ok(resolved) => Some(resolved),
                Err(refused) => return Ok(refused),
            }
        }
        _ => None,
    };
    let recipient = integrations::whatsapp_cloud::digits(
        conversation.external_contact.as_deref().unwrap_or_default(),
    );
    if !(7..=20).contains(&recipient.len()) {
        return Ok(fail(
            "RECIPIENT_NOT_CONFIGURED",
            "The conversation recipient is invalid.",
            CONFLICT,
            request_id,
        ));
    }

    // The connection, its secret and any earlier attempt, read with the service role.
    let mut tx = service_tx(state).await?;
    let connection_id: Option<String> = match &conversation.connection_id {
        Some(id) => sqlx::query_scalar(
            "select id::text from public.connected_accounts \
             where id = $1::uuid and organization_id = $2::uuid and provider_key = 'whatsapp_cloud' \
               and status = 'CONNECTED' and deleted_at is null",
        )
        .bind(id)
        .bind(&input.organization_id)
        .fetch_optional(&mut *tx)
        .await
        .ok()
        .flatten(),
        None => None,
    };
    let secret: Option<Vec<u8>> = match &connection_id {
        Some(id) => sqlx::query_scalar(
            "select encrypted_payload from public.integration_credentials where connected_account_id = $1::uuid",
        )
        .bind(id)
        .fetch_optional(&mut *tx)
        .await
        .ok()
        .flatten(),
        None => None,
    };
    let existing = sqlx::query(
        "select id::text, provider_message_id, delivery_status::text, request_hash, last_attempt_at, attempt_count \
         from public.conversation_messages \
         where organization_id = $1::uuid and application_message_id = $2::uuid",
    )
    .bind(&input.organization_id)
    .bind(&input.application_message_id)
    .fetch_optional(&mut *tx)
    .await
    .ok()
    .flatten()
    .map(|row| Existing {
        id: row.get(0),
        provider_message_id: row.get(1),
        delivery_status: row.get(2),
        request_hash: row.get(3),
        last_attempt_at: row.get(4),
        attempt_count: row.get(5),
    });
    tx.commit().await?;

    let (Some(connection_id), Some(secret)) = (connection_id, secret) else {
        return Ok(fail(
            "WHATSAPP_CONNECTION_UNAVAILABLE",
            "The WhatsApp connection is unavailable.",
            CONFLICT,
            request_id,
        ));
    };
    // Server settings missing: no retry can fix this, so say so instead of a bare 500.
    let graph_version = std::env::var("META_GRAPH_API_VERSION")
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    let (Some(cipher), Some(graph_version)) = (state.cipher.as_ref(), graph_version) else {
        tracing::error!(
            cipher = state.cipher.is_some(),
            "send-message: INTEGRATION_ENCRYPTION_KEY or META_GRAPH_API_VERSION is not set"
        );
        return Ok(fail(
            "WHATSAPP_NOT_CONFIGURED",
            "Official WhatsApp is not set up on this server.",
            StatusCode::SERVICE_UNAVAILABLE,
            request_id,
        ));
    };
    // A key stored under another encryption key (a restored production copy, or a rotated
    // key) cannot be read: the connection's credential has to be entered again.
    let Ok(credential) = cipher.decrypt_json::<WhatsAppCredential>(&secret) else {
        tracing::warn!(connection = %connection_id, "send-message: stored WhatsApp credential cannot be decrypted");
        return Ok(fail(
            "WHATSAPP_CREDENTIAL_UNREADABLE",
            "Reconnect Official WhatsApp: its saved access token cannot be read.",
            CONFLICT,
            request_id,
        ));
    };
    let hashed = js_ordered(&json!({
        "conversation_id": conversation.id,
        "recipient": recipient,
        "content": input.content.to_json(),
    }));
    let request_hash = sha256_base64url(&serde_json::to_string(&hashed).map_err(|_| Broken)?);

    let mut message: Option<String> = None;
    if let Some(existing) = &existing {
        if existing.request_hash.as_deref() != Some(request_hash.as_str()) {
            return Ok(fail(
                "IDEMPOTENCY_PAYLOAD_MISMATCH",
                "This message key was already used for different content.",
                CONFLICT,
                request_id,
            ));
        }
        let mut tx = service_tx(state).await?;
        if existing.delivery_status.as_deref() == Some("RETRY") {
            message = sqlx::query_scalar(
                "update public.conversation_messages set delivery_status = 'PENDING', safe_error_code = null, \
                   attempt_count = $2, last_attempt_at = now() \
                 where id = $1::uuid and delivery_status = 'RETRY' returning id::text",
            )
            .bind(&existing.id)
            .bind(existing.attempt_count.unwrap_or(0) + 1)
            .fetch_optional(&mut *tx)
            .await
            .ok()
            .flatten();
        }
        let stale_pending = message.is_none()
            && existing.delivery_status.as_deref() == Some("PENDING")
            && existing
                .last_attempt_at
                .is_some_and(|at| at < Utc::now() - chrono::Duration::minutes(2));
        if stale_pending {
            let _ = sqlx::query(
                "update public.conversation_messages set delivery_status = 'PENDING_RECONCILIATION', \
                   safe_error_code = 'SEND_RESULT_UNKNOWN' where id = $1::uuid and delivery_status = 'PENDING'",
            )
            .bind(&existing.id)
            .execute(&mut *tx)
            .await;
        }
        tx.commit().await?;
        if message.is_none() {
            if stale_pending {
                outbox(
                    state,
                    &input.organization_id,
                    "message.status.reconcile",
                    &existing.id,
                    json!({ "connection_id": connection_id, "application_message_id": input.application_message_id }),
                )
                .await;
            }
            return Ok(ok(
                json!({
                    "message_id": existing.id,
                    "provider_message_id": existing.provider_message_id,
                    "status": if stale_pending { Some("PENDING_RECONCILIATION") } else { existing.delivery_status.as_deref() },
                    "duplicate": true,
                }),
                ACCEPTED,
                request_id,
            ));
        }
    }

    let sent_at = Utc::now();
    let message_id = match message {
        Some(id) => id,
        None => {
            let mut metadata = Map::new();
            if let Some(lead) = &input.expected_lead_id {
                metadata.insert("expected_lead_id".into(), json!(lead));
            }
            match (&input.content, &resolved) {
                (
                    Content::Template {
                        name,
                        language_code,
                        components,
                    },
                    _,
                ) => {
                    metadata.insert("message_type".into(), json!("template"));
                    metadata.insert("template_name".into(), json!(name));
                    metadata.insert("language_code".into(), json!(language_code));
                    metadata.insert("components".into(), json!(components));
                }
                (Content::CrmTemplate { template_id, .. }, Some(resolved)) => {
                    metadata.insert("message_type".into(), json!("template"));
                    metadata.insert("template_id".into(), json!(template_id));
                    metadata.insert("template_name".into(), json!(resolved.name));
                    metadata.insert("language_code".into(), json!(resolved.language_code));
                }
                _ => {
                    metadata.insert("message_type".into(), json!("text"));
                }
            }
            let stored_body = match &input.content {
                Content::Text { body } => Some(body.clone()),
                _ => resolved.as_ref().map(|resolved| resolved.body.clone()),
            };
            let mut tx = service_tx(state).await?;
            let inserted = sqlx::query_scalar::<_, String>(
                "insert into public.conversation_messages (organization_id, conversation_id, application_message_id, \
                   direction, body, delivery_status, sent_by, sent_at, request_hash, attempt_count, last_attempt_at, metadata) \
                 values ($1::uuid, $2::uuid, $3::uuid, 'OUTBOUND', $4, 'PENDING', $5, $6, $7, 1, $6, $8) \
                 returning id::text",
            )
            .bind(&input.organization_id)
            .bind(&conversation.id)
            .bind(&input.application_message_id)
            .bind(stored_body)
            .bind(user.id)
            .bind(sent_at)
            .bind(&request_hash)
            .bind(Value::Object(metadata))
            .fetch_one(&mut *tx)
            .await;
            match inserted {
                Ok(id) => {
                    tx.commit().await?;
                    id
                }
                Err(error) => {
                    let database = error.as_database_error();
                    if database.is_some_and(|db| db.message() == "LEAD_CONTEXT_CHANGED") {
                        return Ok(fail(
                            "LEAD_CONTEXT_CHANGED",
                            "The working lead changed. Review it before sending.",
                            CONFLICT,
                            request_id,
                        ));
                    }
                    if database.and_then(|db| db.code()).as_deref() == Some("23505") {
                        return Ok(ok(
                            json!({ "duplicate": true, "status": "PENDING" }),
                            ACCEPTED,
                            request_id,
                        ));
                    }
                    return Err(Broken);
                }
            }
        }
    };
    *active = Some(Active {
        id: message_id.clone(),
        organization_id: input.organization_id.clone(),
        connection_id: connection_id.clone(),
        application_message_id: input.application_message_id.clone(),
    });

    let provider_body = match (&input.content, &resolved) {
        (Content::Text { body }, _) => json!({
            "messaging_product": "whatsapp",
            "recipient_type": "individual",
            "to": recipient,
            "type": "text",
            "text": { "preview_url": false, "body": body },
            "biz_opaque_callback_data": input.application_message_id,
        }),
        (
            Content::Template {
                name,
                language_code,
                components,
            },
            _,
        ) => json!({
            "messaging_product": "whatsapp",
            "recipient_type": "individual",
            "to": recipient,
            "type": "template",
            "template": { "name": name, "language": { "code": language_code }, "components": components },
            "biz_opaque_callback_data": input.application_message_id,
        }),
        (Content::CrmTemplate { .. }, Some(resolved)) => json!({
            "messaging_product": "whatsapp",
            "recipient_type": "individual",
            "to": recipient,
            "type": "template",
            "template": {
                "name": resolved.name,
                "language": { "code": resolved.language_code },
                "components": resolved.components,
            },
            "biz_opaque_callback_data": input.application_message_id,
        }),
        (Content::CrmTemplate { .. }, None) => return Err(Broken),
    };
    let base = std::env::var("META_GRAPH_BASE_URL")
        .ok()
        .filter(|url| !url.trim().is_empty())
        .unwrap_or_else(|| "https://graph.facebook.com".into());
    let cloud = WhatsAppCloud::new(state.http.clone(), graph_version).with_base_url(base.trim());
    // No answer at all: the outer handler parks the message for reconciliation.
    let (status, answer) = cloud
        .post_message(&credential, &provider_body, PROVIDER_TIMEOUT)
        .await
        .map_err(|_| Broken)?;
    let provider_message_id = answer
        .pointer("/messages/0/id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .filter(|_| (200..300).contains(&status));

    let Some(provider_message_id) = provider_message_id else {
        let retryable = status == 429 || status >= 500;
        let error = answer.get("error").filter(|e| e.is_object());
        let field = |key: &str| {
            error
                .and_then(|e| e.get(key))
                .filter(|v| !v.is_null())
                .cloned()
        };
        let clip = |value: Option<&Value>, max: usize| -> String {
            let text = match value {
                Some(Value::String(text)) => text.clone(),
                Some(Value::Null) | None => String::new(),
                Some(other) => other.to_string(),
            };
            let units: Vec<u16> = text.encode_utf16().take(max).collect();
            String::from_utf16_lossy(&units)
        };
        let provider_error = json!({
            "code": field("code"),
            "subcode": field("error_subcode"),
            "title": clip(error.and_then(|e| e.get("message")), 200),
            "details": clip(error.and_then(|e| e.pointer("/error_data/details")), 300),
            "http_status": status,
        });
        let mut tx = service_tx(state).await?;
        sqlx::query(
            "update public.conversation_messages set delivery_status = $2, \
               safe_error_code = 'WHATSAPP_PROVIDER_REJECTED', \
               metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('provider_error', $3::jsonb) \
             where id = $1::uuid and provider_status_at is null",
        )
        .bind(&message_id)
        .bind(if retryable { "RETRY" } else { "FAILED" })
        .bind(&provider_error)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        if retryable {
            outbox(
                state,
                &input.organization_id,
                "message.send.retry",
                &message_id,
                json!({ "connection_id": connection_id, "application_message_id": input.application_message_id }),
            )
            .await;
        }
        *active = None;
        let details = provider_error["details"].as_str().unwrap_or_default();
        let title = provider_error["title"].as_str().unwrap_or_default();
        return Ok(ok(
            json!({
                "message_id": message_id,
                "provider_message_id": null,
                "status": if retryable { "RETRY" } else { "FAILED" },
                "duplicate": false,
                "provider_error_code": provider_error["code"],
                "provider_error": if !details.is_empty() { Some(details) } else if !title.is_empty() { Some(title) } else { None },
            }),
            if retryable { ACCEPTED } else { UNPROCESSABLE },
            request_id,
        ));
    };

    let mut tx = service_tx(state).await?;
    sqlx::query(
        "update public.conversation_messages set provider_message_id = $2, delivery_status = 'SENT' \
         where id = $1::uuid and provider_status_at is null",
    )
    .bind(&message_id)
    .bind(provider_message_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    // The TS did not check these two.
    let side_effects = async {
        let mut tx = service_tx(state).await?;
        sqlx::query("update public.conversations set last_message_at = $2 where id = $1::uuid")
            .bind(&conversation.id)
            .bind(sent_at)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        let mut tx = service_tx(state).await?;
        sqlx::query(
            "insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, \
               branch_id, request_id, metadata) \
             values ($1::uuid, $2, 'message.sent', 'conversation_message', $3, $4::uuid, $5::uuid, $6)",
        )
        .bind(&input.organization_id)
        .bind(user.id)
        .bind(&message_id)
        .bind(&conversation.branch_id)
        .bind(&request_id.0)
        .bind(json!({ "channel": "WHATSAPP_BUSINESS", "content_type": input.content.kind() }))
        .execute(&mut *tx)
        .await?;
        tx.commit().await
    };
    let _: Result<(), sqlx::Error> = side_effects.await;
    *active = None;
    Ok(ok(
        json!({
            "message_id": message_id,
            "provider_message_id": provider_message_id,
            "status": "SENT",
            "duplicate": false,
        }),
        ACCEPTED,
        request_id,
    ))
}

/// A reply in a Facebook Messenger or Instagram Direct thread, through the Page's Send API
/// (`POST /{page-id}/messages`, `messaging_type: RESPONSE`). Text only, and only inside
/// the 24-hour window the customer's last message opened: Meta allows a standard
/// response nowhere else, and the CRM sends no message tags.
async fn meta_reply(
    state: &FnState,
    request: &FnRequest,
    input: &Input,
    conversation: &Conversation,
    user_id: uuid::Uuid,
) -> Result<Response, Broken> {
    let request_id = &request.request_id;
    let instagram = conversation.channel.as_deref() == Some("INSTAGRAM_MESSAGING");
    let channel_name = if instagram { "Instagram" } else { "Messenger" };
    let Content::Text { body } = &input.content else {
        return Ok(fail(
            "META_TEXT_ONLY",
            &format!("{channel_name} replies are plain text."),
            UNPROCESSABLE,
            request_id,
        ));
    };
    if conversation
        .service_window_expires_at
        .is_none_or(|expires| expires <= Utc::now())
    {
        return Ok(fail(
            "META_REPLY_WINDOW_CLOSED",
            &format!(
                "Meta allows a {channel_name} reply only within 24 hours of the customer's last message."
            ),
            CONFLICT,
            request_id,
        ));
    }
    // Instagram: 1,000 bytes of UTF-8; Messenger: 2,000 characters.
    if (instagram && body.len() > 1000) || (!instagram && body.chars().count() > 2000) {
        return Ok(fail(
            "MESSAGE_TOO_LONG",
            if instagram {
                "An Instagram message can be up to 1,000 bytes. Shorten it."
            } else {
                "A Messenger message can be up to 2,000 characters. Shorten it."
            },
            UNPROCESSABLE,
            request_id,
        ));
    }
    let prefix = if instagram { "ig:" } else { "fb:" };
    let recipient = conversation
        .external_thread_id
        .as_deref()
        .and_then(|thread| thread.strip_prefix(prefix))
        .filter(|id| (3..=40).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit()));
    let Some(recipient) = recipient else {
        return Ok(fail(
            "RECIPIENT_NOT_CONFIGURED",
            "The conversation recipient is invalid.",
            CONFLICT,
            request_id,
        ));
    };

    let mut tx = service_tx(state).await?;
    let secret: Option<Vec<u8>> = match &conversation.connection_id {
        Some(id) => sqlx::query_scalar(
            "select credential.encrypted_payload from public.integration_credentials credential \
             join public.connected_accounts connection on connection.id = credential.connected_account_id \
             where connection.id = $1::uuid and connection.organization_id = $2::uuid \
               and connection.provider_key = 'meta' and connection.status = 'CONNECTED' \
               and connection.deleted_at is null",
        )
        .bind(id)
        .bind(&input.organization_id)
        .fetch_optional(&mut *tx)
        .await
        .ok()
        .flatten(),
        None => None,
    };
    let existing = sqlx::query(
        "select id::text, provider_message_id, delivery_status, body \
         from public.conversation_messages \
         where organization_id = $1::uuid and application_message_id = $2::uuid",
    )
    .bind(&input.organization_id)
    .bind(&input.application_message_id)
    .fetch_optional(&mut *tx)
    .await
    .ok()
    .flatten();
    tx.commit().await?;
    if let Some(existing) = existing {
        let stored: Option<String> = existing.get(3);
        if stored.as_deref() != Some(body.as_str()) {
            return Ok(fail(
                "IDEMPOTENCY_PAYLOAD_MISMATCH",
                "This message key was already used for different content.",
                CONFLICT,
                request_id,
            ));
        }
        let id: String = existing.get(0);
        let provider: Option<String> = existing.get(1);
        let status: Option<String> = existing.get(2);
        return Ok(ok(
            json!({ "message_id": id, "provider_message_id": provider, "status": status, "duplicate": true }),
            ACCEPTED,
            request_id,
        ));
    }
    let unavailable = || {
        fail(
            "META_CONNECTION_UNAVAILABLE",
            &format!("The {channel_name} connection is unavailable. Reconnect the Facebook Page."),
            CONFLICT,
            request_id,
        )
    };
    let (Some(secret), Some(cipher)) = (secret, state.cipher.as_ref()) else {
        return Ok(unavailable());
    };
    let Ok(credential) = cipher.decrypt_json::<Map<String, Value>>(&secret) else {
        return Ok(unavailable());
    };
    let text = |key: &str| {
        credential
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    };
    let (Some(page_id), Some(token), Some(version)) = (
        text("page_id"),
        text("page_access_token"),
        text("graph_api_version"),
    ) else {
        return Ok(unavailable());
    };

    let sent_at = Utc::now();
    let mut metadata = Map::new();
    metadata.insert("message_type".into(), json!("text"));
    if let Some(lead) = &input.expected_lead_id {
        metadata.insert("expected_lead_id".into(), json!(lead));
    }
    let mut tx = service_tx(state).await?;
    let inserted = sqlx::query_scalar::<_, String>(
        "insert into public.conversation_messages (organization_id, conversation_id, application_message_id, \
           direction, body, delivery_status, sent_by, sent_at, attempt_count, last_attempt_at, metadata) \
         values ($1::uuid, $2::uuid, $3::uuid, 'OUTBOUND', $4, 'PENDING', $5, $6, 1, $6, $7) \
         returning id::text",
    )
    .bind(&input.organization_id)
    .bind(&conversation.id)
    .bind(&input.application_message_id)
    .bind(body)
    .bind(user_id)
    .bind(sent_at)
    .bind(Value::Object(metadata))
    .fetch_one(&mut *tx)
    .await;
    let message_id = match inserted {
        Ok(id) => {
            tx.commit().await?;
            id
        }
        Err(error) => {
            let database = error.as_database_error();
            if database.is_some_and(|db| db.message() == "LEAD_CONTEXT_CHANGED") {
                return Ok(fail(
                    "LEAD_CONTEXT_CHANGED",
                    "The working lead changed. Review it before sending.",
                    CONFLICT,
                    request_id,
                ));
            }
            if database.and_then(|db| db.code()).as_deref() == Some("23505") {
                return Ok(ok(
                    json!({ "duplicate": true, "status": "PENDING" }),
                    ACCEPTED,
                    request_id,
                ));
            }
            return Err(Broken);
        }
    };

    let base = std::env::var("META_GRAPH_BASE_URL")
        .ok()
        .filter(|url| !url.trim().is_empty())
        .unwrap_or_else(|| "https://graph.facebook.com".into());
    let app_proof = text("app_secret")
        .map(|secret| platform::crypto::hmac_sha256_hex(secret.as_bytes(), token.as_bytes()));
    let mut url = format!(
        "{}/{}/{}/messages",
        base.trim().trim_end_matches('/'),
        version,
        page_id
    );
    if let Some(proof) = &app_proof {
        url.push_str("?appsecret_proof=");
        url.push_str(proof);
    }
    let answer = state
        .http
        .post(url)
        .bearer_auth(&token)
        .json(&json!({
            "recipient": { "id": recipient },
            "messaging_type": "RESPONSE",
            "message": { "text": body },
        }))
        .timeout(Duration::from_secs(30))
        .send()
        .await;
    let (status, reply) = match answer {
        Ok(response) => {
            let status = response.status().as_u16();
            (
                status,
                response.json::<Value>().await.unwrap_or(Value::Null),
            )
        }
        // No answer: Meta may or may not have delivered it, so say exactly that.
        Err(_) => (0, Value::Null),
    };
    let provider_message_id = reply
        .get("message_id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty() && (200..300).contains(&status))
        .map(str::to_owned);
    let mut tx = service_tx(state).await?;
    let Some(provider_message_id) = provider_message_id else {
        let error = reply.get("error");
        let code = error
            .and_then(|e| e.get("code"))
            .cloned()
            .unwrap_or(Value::Null);
        let title: String = error
            .and_then(|e| e.get("message"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .chars()
            .take(200)
            .collect();
        let safe = if status == 0 {
            "META_SEND_RESULT_UNKNOWN"
        } else {
            "META_PROVIDER_REJECTED"
        };
        sqlx::query(
            "update public.conversation_messages set delivery_status = 'FAILED', safe_error_code = $2, \
               metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('provider_error', $3::jsonb) \
             where id = $1::uuid",
        )
        .bind(&message_id)
        .bind(safe)
        .bind(json!({ "code": code, "title": title, "http_status": status }))
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        return Ok(ok(
            json!({
                "message_id": message_id,
                "provider_message_id": null,
                "status": "FAILED",
                "duplicate": false,
                "provider_error_code": code,
                "provider_error": if status == 0 {
                    Some(format!("{channel_name} did not answer. Check the chat in {channel_name} before sending again."))
                } else if title.is_empty() { None } else { Some(title) },
            }),
            UNPROCESSABLE,
            request_id,
        ));
    };
    sqlx::query(
        "update public.conversation_messages set provider_message_id = $2, delivery_status = 'SENT' \
         where id = $1::uuid",
    )
    .bind(&message_id)
    .bind(&provider_message_id)
    .execute(&mut *tx)
    .await?;
    sqlx::query("update public.conversations set last_message_at = $2 where id = $1::uuid")
        .bind(&conversation.id)
        .bind(sent_at)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, \
           branch_id, request_id, metadata) \
         values ($1::uuid, $2, 'message.sent', 'conversation_message', $3, $4::uuid, $5::uuid, $6)",
    )
    .bind(&input.organization_id)
    .bind(user_id)
    .bind(&message_id)
    .bind(&conversation.branch_id)
    .bind(&request_id.0)
    .bind(json!({ "channel": conversation.channel, "content_type": "text" }))
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(ok(
        json!({
            "message_id": message_id,
            "provider_message_id": provider_message_id,
            "status": "SENT",
            "duplicate": false,
        }),
        ACCEPTED,
        request_id,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_follow_javascript_order() {
        let value: Value =
            serde_json::from_str(r#"{"b":1,"10":2,"a":{"2":0,"x":1,"1":2},"01":3,"0":4}"#)
                .unwrap_or_default();
        assert_eq!(
            serde_json::to_string(&js_ordered(&value)).unwrap_or_default(),
            r#"{"0":4,"10":2,"b":1,"a":{"1":2,"2":0,"x":1},"01":3}"#
        );
    }

    #[test]
    fn placeholders_sort_numerically_once() {
        let names: Vec<String> = ["10", "2", "1", "2", "name"].map(String::from).to_vec();
        assert_eq!(ordered_placeholders(&names), ["1", "2", "10", "name"]);
    }

    #[test]
    fn fills_known_and_keeps_unknown() {
        let mut variables = Map::new();
        variables.insert("body:name".into(), json!("Ravi"));
        let content = Content::CrmTemplate {
            template_id: String::new(),
            variables,
        };
        assert_eq!(
            fill("Hi {{ name }}, {{other}}", "body:", &content),
            "Hi Ravi, {{other}}"
        );
    }

    #[test]
    fn parses_like_the_zod_schema() {
        let base = |content: Value| {
            json!({
                "organization_id": "c55ef8d7-eda8-434d-911b-7927d38ce6e3",
                "conversation_id": "c55ef8d7-eda8-434d-911b-7927d38ce6e3",
                "application_message_id": "c55ef8d7-eda8-434d-911b-7927d38ce6e3",
                "content": content,
            })
        };
        assert!(input(&base(json!({ "type": "text", "body": "  hi " }))).is_ok());
        assert!(input(&base(json!({ "type": "text", "body": "   " }))).is_err());
        assert!(
            input(&base(
                json!({ "type": "template", "name": "x", "language_code": "e" })
            ))
            .is_err()
        );
        assert!(
            input(&base(
                json!({ "type": "template", "name": "x", "language_code": "en", "components": [1] })
            ))
            .is_err()
        );
        assert!(
            input(&base(
                json!({ "type": "crm_template", "template_id": "nope" })
            ))
            .is_err()
        );
        assert!(input(&base(json!({ "type": "video" }))).is_err());
        let mut with_null = base(json!({ "type": "text", "body": "hi" }));
        with_null["expected_lead_id"] = Value::Null;
        assert!(matches!(
            input(&with_null).map(|i| i.expected_lead_id),
            Ok(Some(None))
        ));
    }
}
