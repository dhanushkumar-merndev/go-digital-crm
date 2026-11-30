//! `provider-sync-leads`: pulls Meta Lead Ads leads that the webhook did not deliver. An
//! unpublished app receives no leadgen webhooks, and a missed delivery is never resent.
//! Each lead is queued as the same `META_LEADGEN` receipt the webhook writes, so the
//! provider-event dispatch fetches, normalizes and assigns it unchanged, and the
//! `(connection, leadgen:<id>)` key makes webhook and sync deliveries idempotent.
//!
//! The Graph base comes from `META_GRAPH_BASE_URL` (the real host by default), and a
//! `paging.next` URL is followed only while it points at that same origin, because Meta
//! embeds the access token in it.

use platform::outbound::ObservedSend;
use std::collections::HashSet;
use std::time::Duration;

use axum::http::StatusCode;
use axum::response::Response;
use chrono::Utc;
use integrations::js;
use platform::crypto::sha256_base64url;
use platform::envelope::RequestId;
use serde_json::{Map, Value, json};
use sqlx::Row;

use crate::check;
use crate::common::{Broken, audit};
use crate::connections::{decrypt, may_manage_connection, unauthenticated};
use crate::core::service_tx;
use crate::kit::{self, auth_user, fail, iso, json_body, ok, post_only};
use crate::portal_connect::encode_component;
use crate::whatsapp_templates::same_origin;
use crate::{FnRequest, FnState, Registry};

pub fn register(registry: &mut Registry) {
    registry.register("provider-sync-leads", kit::handler(sync_leads));
}

const MAX_FORMS_PER_PAGE: u32 = 50;
const MAX_LEAD_PAGES_PER_FORM: usize = 5;
const MAX_LEADS_PER_SYNC: usize = 500;
const GRAPH_TIMEOUT: Duration = Duration::from_secs(15);

/// Why a sync stopped after it started. `Graph` carries the safe code the TS
/// `GraphFailure` carried; everything else is the generic failure.
#[derive(Debug, PartialEq)]
enum Stop {
    Graph(&'static str),
    Other,
}

impl From<Broken> for Stop {
    fn from(_: Broken) -> Self {
        Stop::Other
    }
}

impl From<sqlx::Error> for Stop {
    fn from(_: sqlx::Error) -> Self {
        Stop::Other
    }
}

struct Input {
    organization_id: String,
    connection_id: String,
    since_hours: i64,
}

fn input(body: &Value) -> Result<Input, check::Invalid> {
    let object = check::object(body)?;
    let since_hours = match object.get("since_hours") {
        None => 168,
        Some(value) => check::int(value)?,
    };
    if !(1..=720).contains(&since_hours) {
        return Err(check::Invalid);
    }
    Ok(Input {
        organization_id: check::uuid_field(object, "organization_id")?,
        connection_id: check::uuid_field(object, "connection_id")?,
        since_hours,
    })
}

/// `graphGet`: the page on success, otherwise the classified failure.
fn classify(code: Option<i64>) -> &'static str {
    match code {
        Some(190) => "META_PAGE_RECONNECT_REQUIRED",
        Some(10) | Some(200..=299) => "META_LEADS_PERMISSION_MISSING",
        Some(4 | 17 | 32 | 613) => "META_RATE_LIMITED",
        _ => "META_GRAPH_REQUEST_FAILED",
    }
}

async fn graph_get(state: &FnState, url: reqwest::Url, token: &str) -> Result<Value, Stop> {
    let response = state
        .http
        .get(url)
        .bearer_auth(token)
        .timeout(GRAPH_TIMEOUT)
        .send_observed("meta-graph")
        .await
        .map_err(|_| Stop::Graph("META_GRAPH_UNREACHABLE"))?;
    let status = response.status();
    let body: Option<Value> = response
        .json::<Value>()
        .await
        .ok()
        .filter(|body| !body.is_null());
    match body {
        Some(body) if status.is_success() => Ok(body),
        body => {
            let code = body
                .as_ref()
                .and_then(|body| body.get("error"))
                .and_then(|error| error.get("code"))
                .and_then(Value::as_f64)
                .filter(|code| code.fract() == 0.0)
                .map(|code| code as i64);
            Err(Stop::Graph(classify(code)))
        }
    }
}

fn items(page: &Value) -> &[Value] {
    page.get("data")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default()
}

/// The receipt JSON the webhook writes, and its own payload hash.
fn receipt(page_id: &str, form_id: &str, lead_id: &str, occurred_at: &str) -> (String, Value) {
    let event = json!({
        "eventId": format!("leadgen:{lead_id}"),
        "leadId": lead_id,
        "pageId": page_id,
        "formId": form_id,
        "occurredAt": occurred_at,
    });
    let hash = sha256_base64url(&event.to_string());
    (
        format!("leadgen:{lead_id}"),
        json!({ "payload_hash": hash, "payload": { "event": event, "origin": "SYNC" } }),
    )
}

async fn sync_leads(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(refused) = post_only(&request, &request_id) {
        return refused;
    }
    let mut connection_id: Option<String> = None;
    match run(&state, &request, &mut connection_id).await {
        Ok(response) => response,
        Err(stop) => {
            let code = match stop {
                Stop::Graph(code) => code,
                Stop::Other => "META_LEAD_SYNC_FAILED",
            };
            if let Some(connection_id) = connection_id {
                let _ = set_error(&state, &connection_id, Some(code)).await;
            }
            let message = match code {
                "META_PAGE_RECONNECT_REQUIRED" => {
                    "The Page access token expired. Replace the Meta credential."
                }
                "META_LEADS_PERMISSION_MISSING" => {
                    "The Page token lacks leads_retrieval or Page admin access. Reconnect with lead permissions."
                }
                "META_RATE_LIMITED" => {
                    "Meta is rate limiting this Page. Try again in a few minutes."
                }
                _ => "Leads could not be synced from Meta.",
            };
            fail(code, message, StatusCode::BAD_GATEWAY, &request_id)
        }
    }
}

/// `last_error_code`, plus `last_sync_at` after a successful sync.
async fn set_error(
    state: &FnState,
    connection_id: &str,
    code: Option<&str>,
) -> Result<(), sqlx::Error> {
    let mut tx = service_tx(state).await?;
    if code.is_some() {
        sqlx::query(
            "update public.connected_accounts set last_error_code = $2 where id = $1::uuid",
        )
        .bind(connection_id)
        .bind(code)
        .execute(&mut *tx)
        .await?;
    } else {
        sqlx::query(
            "update public.connected_accounts set last_sync_at = now(), last_error_code = null \
             where id = $1::uuid",
        )
        .bind(connection_id)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await
}

struct Connection {
    provider_key: String,
    status: String,
    secret: Option<Vec<u8>>,
    page_ids: Vec<String>,
}

async fn connection(
    state: &FnState,
    organization_id: &str,
    connection_id: &str,
) -> Result<Option<Connection>, sqlx::Error> {
    let mut tx = service_tx(state).await?;
    let Some(row) = sqlx::query(
        "select provider_key, status::text from public.connected_accounts \
         where id = $1::uuid and organization_id = $2::uuid and deleted_at is null",
    )
    .bind(connection_id)
    .bind(organization_id)
    .fetch_optional(&mut *tx)
    .await?
    else {
        tx.commit().await?;
        return Ok(None);
    };
    let secret: Option<Vec<u8>> = sqlx::query_scalar(
        "select encrypted_payload from public.integration_credentials \
         where connected_account_id = $1::uuid and organization_id = $2::uuid",
    )
    .bind(connection_id)
    .bind(organization_id)
    .fetch_optional(&mut *tx)
    .await?;
    let mapped: Vec<String> = sqlx::query_scalar(
        "select external_resource_id::text from public.integration_branch_mappings \
         where organization_id = $1::uuid and connected_account_id = $2::uuid \
           and external_resource_type = 'META_PAGE' and deleted_at is null",
    )
    .bind(organization_id)
    .bind(connection_id)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    // `Array.from(new Set(...))`: first occurrence order.
    let mut seen = HashSet::new();
    let page_ids = mapped
        .into_iter()
        .filter(|id| seen.insert(id.clone()))
        .collect();
    Ok(Some(Connection {
        provider_key: row.get(0),
        status: row.get(1),
        secret,
        page_ids,
    }))
}

async fn store(
    state: &FnState,
    organization_id: &str,
    connection_id: &str,
    receipts: &[(String, Value)],
) -> Result<usize, sqlx::Error> {
    let rows: Vec<Value> = receipts
        .iter()
        .map(|(event_id, row)| {
            json!({
                "provider_event_id": event_id,
                "payload_hash": row["payload_hash"],
                "payload": row["payload"],
            })
        })
        .collect();
    let mut tx = service_tx(state).await?;
    let ids: Vec<String> = sqlx::query_scalar(
        "insert into public.provider_events \
           (organization_id, connected_account_id, provider_event_id, event_type, payload_hash, payload, status) \
         select $2::uuid, $3::uuid, e.item->>'provider_event_id', 'META_LEADGEN', \
                e.item->>'payload_hash', e.item->'payload', 'RECEIVED' \
         from jsonb_array_elements($1) with ordinality as e(item, position) \
         order by e.position \
         on conflict (organization_id, connected_account_id, provider_event_id) do nothing \
         returning id::text",
    )
    .bind(Value::Array(rows))
    .bind(organization_id)
    .bind(connection_id)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(ids.len())
}

fn graph_url(graph: &str, version: &str, node: &str, edge: &str) -> Result<reqwest::Url, Stop> {
    reqwest::Url::parse(&format!(
        "{}/{version}/{}/{edge}",
        graph.trim_end_matches('/'),
        encode_component(node)
    ))
    .map_err(|_| Stop::Other)
}

async fn run(
    state: &FnState,
    request: &FnRequest,
    connection_id: &mut Option<String>,
) -> Result<Response, Stop> {
    let request_id: &RequestId = &request.request_id;
    let body = json_body(&request.body).ok_or(Stop::Other)?;
    let Ok(input) = input(&body) else {
        return Ok(fail(
            "INVALID_PAYLOAD",
            "Lead sync request is invalid.",
            StatusCode::UNPROCESSABLE_ENTITY,
            request_id,
        ));
    };
    let Some(user) = auth_user(state, request).await else {
        return Ok(unauthenticated(request_id));
    };
    if !may_manage_connection(state, request, &input.organization_id, &input.connection_id).await {
        return Ok(fail(
            "PERMISSION_DENIED",
            "You cannot sync this connection.",
            StatusCode::FORBIDDEN,
            request_id,
        ));
    }
    let Some(found) = connection(state, &input.organization_id, &input.connection_id).await? else {
        return Ok(fail(
            "CONNECTION_NOT_FOUND",
            "The connection was not found.",
            StatusCode::NOT_FOUND,
            request_id,
        ));
    };
    if found.provider_key != "meta" {
        return Ok(fail(
            "UNSUPPORTED_PROVIDER",
            "Lead sync is available for Meta only.",
            StatusCode::UNPROCESSABLE_ENTITY,
            request_id,
        ));
    }
    if found.status != "CONNECTED" {
        return Ok(fail(
            "CONNECTION_NOT_ACTIVE",
            "Reconnect Meta before syncing.",
            StatusCode::CONFLICT,
            request_id,
        ));
    }
    *connection_id = Some(input.connection_id.clone());
    let Some(secret) = found.secret else {
        return Ok(fail(
            "CREDENTIAL_NOT_CONFIGURED",
            "This provider credential has not been configured.",
            StatusCode::CONFLICT,
            request_id,
        ));
    };
    let credential = decrypt(state, &secret)?;
    // `credential.graph_api_version?.trim() ?? ''`; a value that is not text threw.
    let version = match credential.get("graph_api_version") {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(text)) => check::js_trim(text).to_owned(),
        Some(_) => return Err(Stop::Other),
    };
    if !is_graph_version(&version) {
        return Ok(fail(
            "META_GRAPH_API_VERSION_INVALID",
            "Replace the Meta credential.",
            StatusCode::CONFLICT,
            request_id,
        ));
    }
    if found.page_ids.is_empty() {
        return Ok(fail(
            "META_PAGE_NOT_MAPPED",
            "Map a Facebook Page to a branch first.",
            StatusCode::CONFLICT,
            request_id,
        ));
    }
    let tokens: Option<&Map<String, Value>> = credential
        .get("asset_access_tokens")
        .and_then(Value::as_object);

    let since = Utc::now() - chrono::Duration::hours(input.since_hours);
    let graph = integrations::oauth::Endpoints::from_env().graph;
    let mut receipts: Vec<(String, Value)> = Vec::new();
    let mut form_count = 0usize;
    'pages: for page_id in &found.page_ids {
        let Some(token) = tokens
            .and_then(|tokens| tokens.get(page_id))
            .and_then(Value::as_str)
            .filter(|token| !token.is_empty())
        else {
            return Err(Stop::Graph("META_PAGE_RECONNECT_REQUIRED"));
        };
        let mut forms_url = graph_url(&graph, &version, page_id, "leadgen_forms")?;
        forms_url
            .query_pairs_mut()
            .append_pair("fields", "id")
            .append_pair("limit", &MAX_FORMS_PER_PAGE.to_string());
        let forms = graph_get(state, forms_url, token).await?;
        for form in items(&forms) {
            let Some(form_id) = form
                .get("id")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
            else {
                continue;
            };
            form_count += 1;
            let mut first = graph_url(&graph, &version, form_id, "leads")?;
            first
                .query_pairs_mut()
                .append_pair("fields", "id,created_time")
                .append_pair("limit", "100");
            let origin = first.clone();
            let mut url = Some(first);
            let mut fetched = 0;
            while let Some(current) = url.take().filter(|_| fetched < MAX_LEAD_PAGES_PER_FORM) {
                fetched += 1;
                let leads = graph_get(state, current, token).await?;
                let mut reached_window_start = false;
                for lead in items(&leads) {
                    let lead_id = lead
                        .get("id")
                        .and_then(Value::as_str)
                        .filter(|id| !id.is_empty());
                    let created = lead
                        .get("created_time")
                        .and_then(Value::as_str)
                        .filter(|text| !text.is_empty())
                        .and_then(js::parse_date);
                    let (Some(lead_id), Some(created)) = (lead_id, created) else {
                        continue;
                    };
                    if created < since {
                        reached_window_start = true;
                        continue;
                    }
                    receipts.push(receipt(page_id, form_id, lead_id, &iso(created)));
                    if receipts.len() >= MAX_LEADS_PER_SYNC {
                        break 'pages;
                    }
                }
                if !reached_window_start {
                    url = next_page(&leads, &origin)?;
                }
            }
        }
    }

    let queued = if receipts.is_empty() {
        0
    } else {
        store(
            state,
            &input.organization_id,
            &input.connection_id,
            &receipts,
        )
        .await?
    };
    let synced_at = iso(Utc::now());
    let _ = set_error(state, &input.connection_id, None).await;
    audit(
        state,
        &input.organization_id,
        user.id,
        "integration.leads_synced",
        ("connected_account", &input.connection_id),
        request_id,
        json!({
            "provider_key": "meta",
            "since_hours": input.since_hours,
            "pages": found.page_ids.len(),
            "forms": form_count,
            "found": receipts.len(),
            "queued": queued,
        }),
    )
    .await;
    Ok(ok(
        json!({
            "connection_id": input.connection_id,
            "pages": found.page_ids.len(),
            "forms": form_count,
            "found": receipts.len(),
            "queued": queued,
            "already_received": receipts.len() - queued,
            "truncated": receipts.len() >= MAX_LEADS_PER_SYNC,
            "synced_at": synced_at,
        }),
        StatusCode::OK,
        request_id,
    ))
}

/// `/^v\d+\.\d+$/`.
fn is_graph_version(version: &str) -> bool {
    let Some(rest) = version.strip_prefix('v') else {
        return false;
    };
    let Some((major, minor)) = rest.split_once('.') else {
        return false;
    };
    [major, minor]
        .iter()
        .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
}

/// `nextPage`: a URL that does not parse threw; one on another origin is not followed.
fn next_page(page: &Value, origin: &reqwest::Url) -> Result<Option<reqwest::Url>, Stop> {
    let Some(next) = page
        .get("paging")
        .and_then(|paging| paging.get("next"))
        .and_then(Value::as_str)
        .filter(|next| !next.is_empty())
    else {
        return Ok(None);
    };
    let url = reqwest::Url::parse(next).map_err(|_| Stop::Other)?;
    Ok(same_origin(&url, origin).then_some(url))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_input() {
        let ok = input(&json!({
            "organization_id": "c55ef8d7-eda8-434d-911b-7927d38ce6e3",
            "connection_id": "c55ef8d7-eda8-434d-911b-7927d38ce6e3",
        }))
        .unwrap();
        assert_eq!(ok.since_hours, 168);
        for since in [json!(0), json!(721), json!(1.5), json!("5"), Value::Null] {
            assert!(
                input(&json!({
                    "organization_id": "c55ef8d7-eda8-434d-911b-7927d38ce6e3",
                    "connection_id": "c55ef8d7-eda8-434d-911b-7927d38ce6e3",
                    "since_hours": since,
                }))
                .is_err()
            );
        }
    }

    #[test]
    fn classifies_graph_errors() {
        assert_eq!(classify(Some(190)), "META_PAGE_RECONNECT_REQUIRED");
        assert_eq!(classify(Some(10)), "META_LEADS_PERMISSION_MISSING");
        assert_eq!(classify(Some(250)), "META_LEADS_PERMISSION_MISSING");
        assert_eq!(classify(Some(613)), "META_RATE_LIMITED");
        assert_eq!(classify(None), "META_GRAPH_REQUEST_FAILED");
    }

    #[test]
    fn checks_versions_and_next_pages() {
        assert!(is_graph_version("v21.0"));
        assert!(!is_graph_version("v21"));
        assert!(!is_graph_version("21.0"));
        assert!(!is_graph_version("v21.0.1"));
        let origin = reqwest::Url::parse("https://graph.facebook.com/v21.0/1/leads").unwrap();
        let same =
            json!({ "paging": { "next": "https://graph.facebook.com/v21.0/1/leads?after=x" } });
        let foreign = json!({ "paging": { "next": "https://evil.example/x" } });
        assert!(next_page(&same, &origin).unwrap().is_some());
        assert!(next_page(&foreign, &origin).unwrap().is_none());
        assert_eq!(
            next_page(&json!({ "paging": { "next": "not a url" } }), &origin),
            Err(Stop::Other)
        );
    }

    #[test]
    fn hashes_the_event_as_javascript_serializes_it() {
        let (id, row) = receipt("111", "f1", "900", "2023-11-14T22:13:20.000Z");
        assert_eq!(id, "leadgen:900");
        let text = r#"{"eventId":"leadgen:900","leadId":"900","pageId":"111","formId":"f1","occurredAt":"2023-11-14T22:13:20.000Z"}"#;
        assert_eq!(row["payload_hash"], json!(sha256_base64url(text)));
        assert_eq!(row["payload"]["origin"], json!("SYNC"));
    }
}
