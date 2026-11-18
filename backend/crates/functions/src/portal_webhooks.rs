//! `provider-webhook-cardekho`, `-carwale`, `-indiamart` and `-justdial`: a lead portal
//! posts one lead or an array of them. The connection is named in the URL and the shared
//! webhook key rides along as `?key=` (portals cannot sign requests). Each lead that
//! parses goes through `ingest_provider_lead`; one that does not is skipped.
//!
//! Difference from the TS, fixing a defect: the routing branch comes from a live mapping.
//! The TS took any mapping row, soft-deleted ones included, so a connection moved to
//! another branch could keep routing leads to the old one.

use axum::http::StatusCode;
use axum::response::Response;
use chrono::Utc;
use serde_json::{Map, Value, json};
use sqlx::Row;
use uuid::Uuid;

use crate::common::{Broken, parse_text_body, query_param};
use crate::core::service_tx;
use crate::kit::{self, fail, ok, post_only};
use crate::{FnRequest, FnState, Registry};

pub fn register(registry: &mut Registry) {
    for portal in PORTALS {
        registry.register(
            portal.function,
            kit::handler(move |state, request| receive(state, request, portal)),
        );
    }
}

/// The fields a portal's payload may carry, first match wins.
struct Fields {
    lead_id: &'static [&'static str],
    name: &'static [&'static str],
    phone: &'static [&'static str],
    email: &'static [&'static str],
    model: &'static [&'static str],
    note: &'static [&'static str],
}

#[derive(Clone, Copy)]
struct Portal {
    function: &'static str,
    provider_key: &'static str,
    source: &'static str,
    failure_code: &'static str,
    /// IndiaMART reads only `connection_id`; the others also take `account_id`.
    account_id_alias: bool,
    campaign: &'static str,
    detail_fallback: &'static str,
    fields: &'static Fields,
}

const PORTALS: [Portal; 4] = [
    Portal {
        function: "provider-webhook-cardekho",
        provider_key: "cardekho",
        source: "CarDekho",
        failure_code: "CARDEKHO_WEBHOOK_FAILED",
        account_id_alias: true,
        campaign: "CarDekho Marketplace",
        detail_fallback: "CarDekho Inbound Lead",
        fields: &Fields {
            lead_id: &["lead_id", "leadId", "enquiry_id", "enquiryId", "id"],
            name: &[
                "name",
                "customer_name",
                "customerName",
                "buyer_name",
                "buyerName",
            ],
            phone: &[
                "mobile",
                "phone",
                "contact_no",
                "contactNo",
                "mobile_number",
                "mobileNumber",
            ],
            email: &["email", "email_id", "emailId", "customer_email"],
            model: &[
                "model",
                "car_model",
                "carModel",
                "variant",
                "version",
                "make",
            ],
            note: &["remarks", "comments", "message", "notes", "description"],
        },
    },
    Portal {
        function: "provider-webhook-carwale",
        provider_key: "carwale",
        source: "CarWale",
        failure_code: "CARWALE_WEBHOOK_FAILED",
        account_id_alias: true,
        campaign: "CarWale Portal",
        detail_fallback: "CarWale Inbound Lead",
        fields: &Fields {
            lead_id: &["LeadId", "lead_id", "EnquiryId", "enquiry_id", "id"],
            name: &[
                "CustomerName",
                "customer_name",
                "Name",
                "name",
                "buyer_name",
            ],
            phone: &[
                "CustomerPhone",
                "customer_phone",
                "Phone",
                "phone",
                "Mobile",
                "mobile",
            ],
            email: &["CustomerEmail", "customer_email", "Email", "email"],
            model: &[
                "CarName",
                "car_name",
                "Model",
                "model",
                "MakeModel",
                "make_model",
                "Variant",
                "variant",
            ],
            note: &[
                "Comments",
                "comments",
                "Description",
                "description",
                "Notes",
                "notes",
            ],
        },
    },
    Portal {
        function: "provider-webhook-indiamart",
        provider_key: "indiamart",
        source: "IndiaMART",
        failure_code: "INDIAMART_WEBHOOK_FAILED",
        account_id_alias: false,
        campaign: "IndiaMART Marketplace",
        detail_fallback: "IndiaMART Direct Query",
        fields: &Fields {
            lead_id: &["UNIQUE_QUERY_ID", "unique_query_id", "lead_id", "id"],
            name: &["SENDER_NAME", "sender_name", "name", "customer_name"],
            phone: &[
                "SENDER_MOBILE",
                "sender_mobile",
                "mobile",
                "phone",
                "SENDER_PHONE",
            ],
            email: &["SENDER_EMAIL", "sender_email", "email"],
            model: &[
                "PRODUCT_NAME",
                "product_name",
                "model",
                "SUBJECT",
                "subject",
            ],
            note: &["QUERY_MESSAGE", "query_message", "message"],
        },
    },
    Portal {
        function: "provider-webhook-justdial",
        provider_key: "justdial",
        source: "Justdial",
        failure_code: "JUSTDIAL_WEBHOOK_FAILED",
        account_id_alias: true,
        campaign: "Justdial Marketplace",
        detail_fallback: "Justdial Verified Lead",
        fields: &Fields {
            lead_id: &["leadid", "lead_id", "leadId", "enquiryid", "id"],
            name: &[
                "name",
                "customer_name",
                "customerName",
                "caller_name",
                "lead_name",
            ],
            phone: &[
                "mobile",
                "phone",
                "contact_number",
                "caller_number",
                "lead_phone",
                "tel",
            ],
            email: &["email", "email_id", "emailId", "customer_email"],
            model: &[
                "category",
                "service",
                "enquiry_for",
                "product",
                "interested_in",
            ],
            note: &["message", "description", "comments", "notes", "query"],
        },
    },
];

/// `text`: a trimmed non-empty string, or a finite number as text.
fn text(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(text) if !text.trim().is_empty() => Some(text.trim().to_owned()),
        Value::Number(number) => Some(number.to_string()),
        _ => None,
    }
}

fn first(root: &Map<String, Value>, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|key| text(root.get(*key)))
}

/// `normalizeProviderPhone`: keep digits and `+`; ten digits become an Indian number.
fn normalize_provider_phone(phone: &str) -> String {
    let kept: String = phone
        .chars()
        .filter(|c| c.is_ascii_digit() || *c == '+')
        .collect();
    if kept.starts_with('+') {
        return kept;
    }
    let stripped = kept.trim_start_matches('0');
    if stripped.chars().count() == 10 {
        format!("+91{stripped}")
    } else {
        format!("+{stripped}")
    }
}

struct Lead {
    lead_id: String,
    customer_name: String,
    phone: String,
    email: Option<String>,
    model: Option<String>,
    note: Option<String>,
    raw: Value,
}

/// The portal adapter's `parse…`; `None` is a payload it throws on.
fn parse(portal: &Portal, payload: &Value) -> Option<Lead> {
    let root = payload.as_object()?;
    let fields = portal.fields;
    let customer_name = first(root, fields.name)?;
    let phone = first(root, fields.phone)?;
    let email = first(root, fields.email).filter(|email| email.contains('@'));
    Some(Lead {
        lead_id: first(root, fields.lead_id).unwrap_or_else(|| {
            format!("{}-{}", portal.provider_key, Utc::now().timestamp_millis())
        }),
        customer_name,
        phone: normalize_provider_phone(&phone),
        email,
        model: first(root, fields.model),
        note: first(root, fields.note),
        raw: payload.clone(),
    })
}

async fn receive(state: FnState, request: FnRequest, portal: Portal) -> Response {
    if let Some(refused) = post_only(&request, &request.request_id) {
        return refused;
    }
    let request_id = &request.request_id;
    let query = request.query.as_deref();
    let named = query_param(query, "connection_id").or_else(|| {
        portal
            .account_id_alias
            .then(|| query_param(query, "account_id"))
            .flatten()
    });
    let Some(connection_id) = named.filter(|id| crate::check::is_uuid(id)) else {
        return fail(
            "INVALID_CONNECTION",
            "A valid provider connection is required.",
            StatusCode::BAD_REQUEST,
            request_id,
        );
    };
    match handle(&state, &request, &portal, &connection_id).await {
        Ok(response) => response,
        Err(Broken) => fail(
            portal.failure_code,
            &format!("Could not process {} webhook.", portal.source),
            StatusCode::INTERNAL_SERVER_ERROR,
            request_id,
        ),
    }
}

async fn handle(
    state: &FnState,
    request: &FnRequest,
    portal: &Portal,
    connection_id: &str,
) -> Result<Response, Broken> {
    let request_id = &request.request_id;
    let Ok(body) = parse_text_body(&request.body, usize::MAX) else {
        return Ok(fail(
            "INVALID_JSON",
            "Malformed JSON payload.",
            StatusCode::BAD_REQUEST,
            request_id,
        ));
    };
    let leads = match body {
        Value::Array(items) => items,
        other => vec![other],
    };

    let mut tx = service_tx(state).await?;
    let connection = sqlx::query(
        "select organization_id, default_team_id from public.connected_accounts \
         where id = $1::uuid and provider_key = $2 and status = 'CONNECTED' \
         and deleted_at is null",
    )
    .bind(connection_id)
    .bind(portal.provider_key)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(connection) = connection else {
        return Ok(fail(
            "CONNECTION_NOT_FOUND",
            &format!("Active {} connection not found.", portal.source),
            StatusCode::NOT_FOUND,
            request_id,
        ));
    };
    let organization_id: Uuid = connection.get(0);
    let team_id: Option<Uuid> = connection.get(1);

    let payload: Option<Vec<u8>> = sqlx::query_scalar(
        "select encrypted_payload from public.integration_credentials \
         where organization_id = $1 and connected_account_id = $2::uuid",
    )
    .bind(organization_id)
    .bind(connection_id)
    .fetch_optional(&mut *tx)
    .await?
    .flatten();
    let stored_key = match payload {
        Some(payload) => {
            let cipher = state.cipher.as_ref().ok_or(Broken)?;
            let stored: Map<String, Value> = cipher.decrypt_json(&payload).map_err(|_| Broken)?;
            stored
                .get("webhook_key")
                .and_then(Value::as_str)
                .filter(|key| !key.is_empty())
                .map(str::to_owned)
        }
        None => None,
    };
    let Some(stored_key) = stored_key else {
        return Ok(fail(
            "WEBHOOK_KEY_NOT_CONFIGURED",
            "Reconnect this integration to generate its webhook URL.",
            StatusCode::CONFLICT,
            request_id,
        ));
    };
    // `?key=` wins even when empty; the header is for callers that can set one.
    let supplied = query_param(request.query.as_deref(), "key")
        .or_else(|| {
            request
                .headers
                .get("x-webhook-key")
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned)
        })
        .unwrap_or_default();
    if supplied.is_empty()
        || !platform::crypto::constant_time_eq(supplied.as_bytes(), stored_key.as_bytes())
    {
        return Ok(fail(
            "INVALID_WEBHOOK_KEY",
            "The webhook key is invalid.",
            StatusCode::FORBIDDEN,
            request_id,
        ));
    }

    let mapped: Option<Uuid> = sqlx::query_scalar(
        "select branch_id from public.integration_branch_mappings \
         where connected_account_id = $1::uuid and deleted_at is null \
         order by created_at, branch_id limit 1",
    )
    .bind(connection_id)
    .fetch_optional(&mut *tx)
    .await?;
    let branch_id = match mapped {
        Some(branch) => Some(branch),
        None => {
            sqlx::query_scalar(
                "select id from public.branches where organization_id = $1 and active = true \
                 and deleted_at is null order by created_at, id limit 1",
            )
            .bind(organization_id)
            .fetch_optional(&mut *tx)
            .await?
        }
    };
    tx.commit().await?;
    let Some(branch_id) = branch_id else {
        return Ok(fail(
            "NO_BRANCH_AVAILABLE",
            "No active branch available for lead routing.",
            StatusCode::CONFLICT,
            request_id,
        ));
    };

    let mut ingested = 0;
    for payload in &leads {
        let Some(lead) = parse(portal, payload) else {
            continue;
        };
        let detail = lead.note.as_ref().map_or_else(
            || portal.detail_fallback.to_owned(),
            |note| format!("{}: {note}", portal.source),
        );
        let saved = kit::service_rpc(
            state,
            "ingest_provider_lead",
            json!({
                "target_organization_id": organization_id,
                "target_connection_id": connection_id,
                "target_branch_id": branch_id,
                "target_team_id": team_id,
                "target_external_lead_id": lead.lead_id,
                "target_source": portal.source,
                "target_source_detail": detail,
                "target_campaign": portal.campaign,
                "target_customer_name": lead.customer_name,
                "target_phone": lead.phone,
                "target_normalized_phone": lead.phone,
                "target_email": lead.email,
                "target_interested_model": lead.model,
                "target_raw_payload": lead.raw,
                "target_request_id": Uuid::new_v4(),
            }),
        )
        .await;
        if saved.is_ok() {
            ingested += 1;
        }
    }
    Ok(ok(
        json!({ "accepted": true, "ingested": ingested }),
        StatusCode::CREATED,
        request_id,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_portal_phones_like_the_ts() {
        assert_eq!(normalize_provider_phone("098450 11111"), "+919845011111");
        assert_eq!(normalize_provider_phone("+91 98450-11111"), "+919845011111");
        assert_eq!(normalize_provider_phone("44 20 7946 0958"), "+442079460958");
    }

    #[test]
    fn parses_each_portal_shape() {
        let carwale = &PORTALS[1];
        let lead = parse(
            carwale,
            &json!({"LeadId": 77, "CustomerName": " Ravi ", "Mobile": "9845011111",
                    "Email": "no-at", "CarName": "City", "Comments": "Call me"}),
        )
        .expect("parses");
        assert_eq!(lead.lead_id, "77");
        assert_eq!(lead.customer_name, "Ravi");
        assert_eq!(lead.email, None);
        assert_eq!(lead.note.as_deref(), Some("Call me"));
        assert!(parse(carwale, &json!({"CustomerName": "No phone"})).is_none());
        assert!(parse(carwale, &json!([1])).is_none());
    }
}
