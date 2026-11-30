//! `whatsapp-templates-sync`: pulls every message template from the WhatsApp Business
//! Account behind one Official WhatsApp connection into the CRM catalog, where a Client
//! Admin chooses which approved ones agents may send. Meta stays the source of truth for
//! approval; nothing synced here is enabled automatically.
//!
//! `GET /{WABA_ID}/message_templates` needs `whatsapp_business_management` on the stored
//! token and pages with `paging.next`.
//!
//! Difference from the TS, fixing a defect: `paging.next` is followed only while it points
//! at the configured Graph host. The TS fetched whatever URL the reply named, with the
//! dealership's access token attached.

use platform::outbound::ObservedSend;
use std::time::Duration;

use axum::http::StatusCode;
use axum::response::Response;
use platform::envelope::RequestId;
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::check;
use crate::common::{Broken, audit};
use crate::connections::{may_manage_connection, unauthenticated};
use crate::core::{service_tx, truthy};
use crate::kit::{self, auth_user, fail, json_body, ok, post_only};
use crate::portal_connect::encode_component;
use crate::{FnRequest, FnState, Registry};

pub fn register(registry: &mut Registry) {
    registry.register("whatsapp-templates-sync", kit::handler(templates_sync));
}

const MAX_PAGES: usize = 20;
const GRAPH_TIMEOUT: Duration = Duration::from_secs(20);

// ------------------------------------------------------------------ normalizing

/// `String(value ?? '')` for the identifiers Meta sends as strings or numbers.
fn js_text(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Number(number)) => match number.as_f64() {
            Some(n) if n.fract() == 0.0 && n.abs() < 1e21 => format!("{n:.0}"),
            _ => number.to_string(),
        },
        Some(Value::Bool(flag)) => flag.to_string(),
        Some(Value::Array(_)) | Some(Value::Object(_)) => "[object Object]".into(),
    }
}

/// `value?.toUpperCase()`: only a string has one.
fn upper(value: Option<&Value>) -> Option<String> {
    value.and_then(Value::as_str).map(str::to_uppercase)
}

/// `value ?? null`.
fn or_null(value: Option<&Value>) -> Value {
    value.cloned().unwrap_or(Value::Null)
}

/// The names in `{{ name }}` placeholders, each once. Positional parameters go to Meta in
/// number order; named ones in text order.
fn placeholders(text: Option<&Value>) -> Vec<String> {
    let text = text.and_then(Value::as_str).unwrap_or_default();
    let chars: Vec<char> = text.chars().collect();
    let name_char = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let mut found: Vec<String> = Vec::new();
    let mut i = 0;
    while i + 1 < chars.len() {
        if chars[i] != '{' || chars[i + 1] != '{' {
            i += 1;
            continue;
        }
        let mut j = i + 2;
        while j < chars.len() && check::is_js_space(chars[j]) {
            j += 1;
        }
        let start = j;
        while j < chars.len() && name_char(chars[j]) {
            j += 1;
        }
        let name_len = j - start;
        while j < chars.len() && check::is_js_space(chars[j]) {
            j += 1;
        }
        let closed = j + 1 < chars.len() && chars[j] == '}' && chars[j + 1] == '}';
        if (1..=40).contains(&name_len) && closed {
            let name: String = chars[start..start + name_len].iter().collect();
            if !found.contains(&name) {
                found.push(name);
            }
            i = j + 2;
        } else {
            i += 1;
        }
    }
    if found
        .iter()
        .all(|name| name.bytes().all(|b| b.is_ascii_digit()))
    {
        found.sort_by(|left, right| {
            let number = |text: &str| text.parse::<f64>().unwrap_or(0.0);
            number(left).total_cmp(&number(right))
        });
    }
    found
}

fn has_placeholder(text: Option<&Value>) -> bool {
    !placeholders(text).is_empty()
}

/// The inbox can fill body and text-header variables. Everything else needs a value it
/// has no way to collect yet, so those templates are listed but locked.
fn normalize(template: &Value) -> Value {
    let empty = Vec::new();
    let components = template
        .get("components")
        .and_then(Value::as_array)
        .unwrap_or(&empty);
    let part = |kind: &str| {
        components
            .iter()
            .find(|part| upper(part.get("type")).as_deref() == Some(kind))
    };
    let header = part("HEADER");
    let body = part("BODY");
    let footer = part("FOOTER");
    let buttons = part("BUTTONS")
        .and_then(|part| part.get("buttons"))
        .and_then(Value::as_array)
        .unwrap_or(&empty);
    let category = upper(template.get("category")).unwrap_or_default();
    let header_format = header.and_then(|header| upper(header.get("format")));

    let unsupported: Option<String> = if category == "AUTHENTICATION" {
        Some("Authentication (OTP) templates".into())
    } else if components.iter().any(|part| {
        matches!(
            upper(part.get("type")).as_deref(),
            Some("CAROUSEL" | "LIMITED_TIME_OFFER")
        )
    }) {
        Some("Carousel and offer templates".into())
    } else if let Some(format) = header_format
        .as_deref()
        .filter(|f| !f.is_empty() && *f != "TEXT")
    {
        Some(format!("{} header", format.to_lowercase()))
    } else if buttons.iter().any(|button| {
        let kind = upper(button.get("type")).unwrap_or_default();
        matches!(
            kind.as_str(),
            "COPY_CODE" | "OTP" | "FLOW" | "CATALOG" | "MPM"
        ) || (kind == "URL" && placeholders(button.get("url")).len() > 1)
    }) {
        Some("Buttons that need a value".into())
    } else {
        None
    };

    let header_text = header.and_then(|header| {
        let text = header.get("text");
        let plain_header =
            header_format.as_deref().is_none_or(str::is_empty) && text.is_some_and(truthy);
        (header_format.as_deref() == Some("TEXT") || plain_header)
            .then_some(text)
            .flatten()
    });
    let fields: Vec<String> = placeholders(header_text)
        .into_iter()
        .map(|name| format!("header:{name}"))
        .chain(
            placeholders(body.and_then(|body| body.get("text")))
                .into_iter()
                .map(|name| format!("body:{name}")),
        )
        // A link button may end in one variable (https://site/{{1}}); Meta takes its value by
        // the button's position, so the field is named after that index.
        .chain(
            buttons
                .iter()
                .enumerate()
                .filter(|(_, button)| {
                    upper(button.get("type")).as_deref() == Some("URL")
                        && has_placeholder(button.get("url"))
                })
                .map(|(index, _)| format!("button:{index}")),
        )
        .collect();
    json!({
        "meta_template_id": js_text(template.get("id")),
        "name": js_text(template.get("name")),
        "language": js_text(template.get("language")),
        "category": or_null(template.get("category")),
        "status": template
            .get("status")
            .filter(|status| !status.is_null())
            .cloned()
            .unwrap_or_else(|| json!("UNKNOWN")),
        "parameter_format": if upper(template.get("parameter_format")).as_deref() == Some("NAMED") {
            "NAMED"
        } else {
            "POSITIONAL"
        },
        "header_text": or_null(header_text),
        "body": body
            .and_then(|body| body.get("text"))
            .filter(|text| !text.is_null())
            .cloned()
            .unwrap_or_else(|| json!("")),
        "footer_text": or_null(footer.and_then(|footer| footer.get("text"))),
        "buttons": buttons
            .iter()
            .map(|button| json!({
                "type": or_null(button.get("type")),
                "text": or_null(button.get("text")),
                "url": or_null(button.get("url")),
                "phone_number": or_null(button.get("phone_number")),
            }))
            .collect::<Vec<_>>(),
        "fields": fields,
        "supported": unsupported.is_none(),
        "unsupported_reason": unsupported,
    })
}

// ------------------------------------------------------------------ handler

fn sync_failed(request_id: &RequestId) -> Response {
    fail(
        "TEMPLATE_SYNC_FAILED",
        "Templates could not be synced. Use the reference ID when contacting support.",
        StatusCode::INTERNAL_SERVER_ERROR,
        request_id,
    )
}

/// The Graph error a failed page is reported as.
fn page_failure(status: u16, payload: Option<&Value>) -> (&'static str, &'static str) {
    let graph_code = payload
        .and_then(|payload| payload.get("error"))
        .and_then(|error| error.get("code"))
        .and_then(Value::as_f64);
    let code = if status == 429 {
        "META_RATE_LIMITED"
    } else if graph_code == Some(190.0) || status == 401 {
        "META_TOKEN_INVALID"
    } else if status == 403 || graph_code == Some(200.0) || graph_code == Some(10.0) {
        "META_PERMISSION_MISSING"
    } else {
        "META_TEMPLATES_UNAVAILABLE"
    };
    let message = match code {
        "META_PERMISSION_MISSING" => {
            "The WhatsApp token needs the whatsapp_business_management permission."
        }
        "META_TOKEN_INVALID" => {
            "The WhatsApp access token is invalid or expired. Replace the credential."
        }
        _ => "Meta did not return the templates. Try again shortly.",
    };
    (code, message)
}

/// The connection's encrypted credential, when the connection is a live Official WhatsApp
/// one in this organization. Read errors count as "not found", as the TS ignored them.
async fn stored_credential(
    state: &FnState,
    organization_id: &str,
    connection_id: &str,
) -> Result<Option<Option<Vec<u8>>>, Broken> {
    let mut tx = service_tx(state).await?;
    let found: Option<Uuid> = sqlx::query_scalar(
        "select id from public.connected_accounts \
         where id = $1::uuid and organization_id = $2::uuid and provider_key = 'whatsapp_cloud' \
         and status = 'CONNECTED' and deleted_at is null",
    )
    .bind(connection_id)
    .bind(organization_id)
    .fetch_optional(&mut *tx)
    .await
    .ok()
    .flatten();
    let Some(found) = found else {
        tx.commit().await?;
        return Ok(None);
    };
    let payload: Option<Vec<u8>> = sqlx::query_scalar(
        "select encrypted_payload from public.integration_credentials \
         where organization_id = $1::uuid and connected_account_id = $2",
    )
    .bind(organization_id)
    .bind(found)
    .fetch_optional(&mut *tx)
    .await
    .ok()
    .flatten();
    tx.commit().await?;
    Ok(Some(payload))
}

/// Same scheme, host and port as the configured Graph base.
pub(crate) fn same_origin(left: &reqwest::Url, right: &reqwest::Url) -> bool {
    left.scheme() == right.scheme()
        && left.host_str() == right.host_str()
        && left.port_or_known_default() == right.port_or_known_default()
}

async fn templates_sync(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(refused) = post_only(&request, &request_id) {
        return refused;
    }
    match sync_run(&state, &request).await {
        Ok(response) => response,
        Err(Broken) => sync_failed(&request_id),
    }
}

async fn sync_run(state: &FnState, request: &FnRequest) -> Result<Response, Broken> {
    let request_id = &request.request_id;
    let body = json_body(&request.body).ok_or(Broken)?;
    let parsed = check::object(&body).and_then(|object| {
        Ok((
            check::uuid_field(object, "organization_id")?,
            check::uuid_field(object, "connection_id")?,
        ))
    });
    let Ok((organization_id, connection_id)) = parsed else {
        return Ok(fail(
            "INVALID_PAYLOAD",
            "The template sync request is invalid.",
            StatusCode::UNPROCESSABLE_ENTITY,
            request_id,
        ));
    };
    let Some(user) = auth_user(state, request).await else {
        return Ok(unauthenticated(request_id));
    };
    if !may_manage_connection(state, request, &organization_id, &connection_id).await {
        return Ok(fail(
            "PERMISSION_DENIED",
            "You cannot manage this connection.",
            StatusCode::FORBIDDEN,
            request_id,
        ));
    }
    let Some(payload) = stored_credential(state, &organization_id, &connection_id).await? else {
        return Ok(fail(
            "CONNECTION_NOT_FOUND",
            "The Official WhatsApp connection was not found.",
            StatusCode::NOT_FOUND,
            request_id,
        ));
    };
    let Some(payload) = payload else {
        return Ok(fail(
            "CREDENTIAL_NOT_CONFIGURED",
            "Replace the credential first.",
            StatusCode::CONFLICT,
            request_id,
        ));
    };
    let credential: Map<String, Value> = state
        .cipher
        .as_ref()
        .ok_or(Broken)?
        .decrypt_json(&payload)
        .map_err(|_| Broken)?;
    let text = |key: &str| {
        credential
            .get(key)
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
    };
    let Some(waba_id) = text("whatsapp_business_account_id") else {
        return Ok(fail(
            "WABA_NOT_CONFIGURED",
            "This connection has no WhatsApp Business Account ID. Replace the credential.",
            StatusCode::CONFLICT,
            request_id,
        ));
    };
    let access_token = credential
        .get("access_token")
        .map(|token| js_text(Some(token)))
        .unwrap_or_else(|| "undefined".into());
    let version = std::env::var("META_GRAPH_API_VERSION")
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .ok_or(Broken)?;

    let graph = integrations::oauth::Endpoints::from_env().graph;
    let mut first = reqwest::Url::parse(&format!(
        "{}/{version}/{}/message_templates",
        graph.trim_end_matches('/'),
        encode_component(waba_id)
    ))
    .map_err(|_| Broken)?;
    first
        .query_pairs_mut()
        .append_pair(
            "fields",
            "id,name,language,status,category,parameter_format,components",
        )
        .append_pair("limit", "100");
    let origin = first.clone();
    let mut templates: Vec<Value> = Vec::new();
    let mut next: Option<reqwest::Url> = Some(first);
    let mut pages = 0;
    let mut refused = false;
    while let Some(url) = next.take().filter(|_| pages < MAX_PAGES) {
        pages += 1;
        // A request that never got an answer threw in the TS.
        let response = state
            .http
            .get(url)
            .bearer_auth(&access_token)
            .timeout(GRAPH_TIMEOUT)
            .send_observed("meta-graph")
            .await
            .map_err(|_| Broken)?;
        let status = response.status();
        let page: Option<Value> = response
            .json::<Value>()
            .await
            .ok()
            .filter(|page| !page.is_null());
        let page = match page {
            Some(page) if status.is_success() => page,
            page => {
                let (code, message) = page_failure(status.as_u16(), page.as_ref());
                audit(
                    state,
                    &organization_id,
                    user.id,
                    "whatsapp_template.sync_failed",
                    ("connected_account", &connection_id),
                    request_id,
                    json!({ "code": code, "http_status": status.as_u16() }),
                )
                .await;
                return Ok(fail(code, message, StatusCode::BAD_GATEWAY, request_id));
            }
        };
        if let Some(Value::Array(items)) = page.get("data") {
            templates.extend(items.iter().cloned());
        }
        let named = page
            .get("paging")
            .and_then(|paging| paging.get("next"))
            .and_then(Value::as_str)
            .filter(|next| !next.is_empty());
        next = named
            .and_then(|next| reqwest::Url::parse(next).ok())
            .filter(|next| same_origin(next, &origin));
        // A page elsewhere is not fetched, so the catalog is incomplete.
        refused |= named.is_some() && next.is_none();
    }
    let truncated = next.is_some() || refused;

    let normalized: Vec<Value> = templates
        .iter()
        .map(normalize)
        .filter(|item| {
            ["meta_template_id", "name", "language"]
                .iter()
                .all(|key| item[key].as_str().is_some_and(|text| !text.is_empty()))
        })
        .collect();
    let approved = normalized
        .iter()
        .filter(|item| {
            item["status"].as_str().map(str::to_uppercase).as_deref() == Some("APPROVED")
        })
        .count();
    let result = kit::service_rpc(
        state,
        "sync_whatsapp_business_templates",
        json!({
            "target_organization_id": organization_id,
            "target_connection_id": connection_id,
            "target_templates": normalized,
        }),
    )
    .await
    .map_err(|_| Broken)?;
    let mut metadata = result.as_object().cloned().unwrap_or_default();
    metadata.insert("truncated".into(), json!(truncated));
    audit(
        state,
        &organization_id,
        user.id,
        "whatsapp_template.synced",
        ("connected_account", &connection_id),
        request_id,
        Value::Object(metadata),
    )
    .await;
    let removed = match result.get("removed") {
        None | Some(Value::Null) => json!(0),
        Some(value) => check::js_number(value).map_or(Value::Null, check::js_value),
    };
    Ok(ok(
        json!({
            "synced": normalized.len(),
            "approved": approved,
            "removed": removed,
            "truncated": truncated,
        }),
        StatusCode::OK,
        request_id,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_placeholders() {
        assert_eq!(
            placeholders(Some(&json!("Hi {{2}} and {{ 1 }}, {{2}} {{10}}"))),
            vec!["1", "2", "10"]
        );
        assert_eq!(
            placeholders(Some(&json!("{{{name}} {{ model_x }} {{bad-name}}"))),
            vec!["name", "model_x"]
        );
        assert!(placeholders(Some(&json!(format!("{{{{{}}}}}", "a".repeat(41))))).is_empty());
        assert!(placeholders(None).is_empty());
    }

    #[test]
    fn normalizes_templates() {
        let item = normalize(&json!({
            "id": 123, "name": "offer", "language": "en", "status": "APPROVED",
            "category": "MARKETING",
            "components": [
                { "type": "HEADER", "format": "TEXT", "text": "Hi {{1}}" },
                { "type": "body", "text": "Your {{2}} is {{1}}" },
                { "type": "BUTTONS", "buttons": [{ "type": "QUICK_REPLY", "text": "Yes" }] },
            ],
        }));
        assert_eq!(item["meta_template_id"], "123");
        assert_eq!(item["fields"], json!(["header:1", "body:1", "body:2"]));
        assert_eq!(item["supported"], true);
        assert_eq!(item["footer_text"], Value::Null);
        assert_eq!(
            item["buttons"],
            json!([{ "type": "QUICK_REPLY", "text": "Yes", "url": null, "phone_number": null }])
        );

        let image = normalize(&json!({
            "components": [{ "type": "HEADER", "format": "IMAGE" }],
        }));
        assert_eq!(image["unsupported_reason"], "image header");
        assert_eq!(image["status"], "UNKNOWN");
        assert_eq!(image["body"], "");
        let url = normalize(&json!({
            "components": [{ "type": "BUTTONS", "buttons": [{ "type": "url", "url": "https://x/{{1}}" }] }],
        }));
        assert_eq!(url["supported"], true);
        assert_eq!(url["fields"], json!(["button:0"]));
        assert_eq!(url["buttons"][0]["url"], "https://x/{{1}}");
        let two = normalize(&json!({
            "components": [{ "type": "BUTTONS", "buttons": [{ "type": "URL", "url": "https://x/{{1}}/{{2}}" }] }],
        }));
        assert_eq!(two["unsupported_reason"], "Buttons that need a value");
        let otp = normalize(&json!({ "category": "authentication" }));
        assert_eq!(otp["unsupported_reason"], "Authentication (OTP) templates");
    }

    #[test]
    fn classifies_page_failures() {
        assert_eq!(page_failure(429, None).0, "META_RATE_LIMITED");
        assert_eq!(
            page_failure(400, Some(&json!({ "error": { "code": 190 } }))).0,
            "META_TOKEN_INVALID"
        );
        assert_eq!(
            page_failure(400, Some(&json!({ "error": { "code": 10 } }))).0,
            "META_PERMISSION_MISSING"
        );
        assert_eq!(page_failure(500, None).0, "META_TEMPLATES_UNAVAILABLE");
    }
}
