//! Readers for stored provider event receipts. Port of
//! `src/lib/providers/provider-event-receipts.ts` and the event extraction in
//! `whatsapp-cloud-adapter.ts`. A receipt that fails a check is rejected with a fixed
//! code and is never retried.

use chrono::{DateTime, Utc};
use serde_json::{Map, Value};

use crate::js;
use crate::lead_forms::{GoogleLeadEnvelope, parse_google_envelope};

/// `InvalidProviderReceiptError`: the code is stored and the event is not retried.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InvalidReceipt(pub &'static str);

type ReceiptResult<T> = Result<T, InvalidReceipt>;

fn invalid<T>(code: &'static str) -> ReceiptResult<T> {
    Err(InvalidReceipt(code))
}

fn assert_payload_size(payload: &Value, maximum_bytes: usize) -> ReceiptResult<()> {
    let serialized = serde_json::to_string(payload)
        .map_err(|_| InvalidReceipt("PROVIDER_EVENT_PAYLOAD_INVALID"))?;
    if serialized.len() > maximum_bytes {
        return invalid("PROVIDER_EVENT_PAYLOAD_TOO_LARGE");
    }
    Ok(())
}

fn assert_event_id(actual: &str, expected: &str) -> ReceiptResult<()> {
    if actual == expected {
        Ok(())
    } else {
        invalid("PROVIDER_EVENT_ID_MISMATCH")
    }
}

#[derive(Debug, Clone)]
pub struct MetaLeadReceipt {
    pub event_id: String,
    pub lead_id: String,
    pub page_id: String,
    pub form_id: Option<String>,
}

pub fn read_meta_lead_receipt(
    payload: &Value,
    expected_event_id: &str,
) -> ReceiptResult<MetaLeadReceipt> {
    assert_payload_size(payload, 64_000)?;
    let event = js::record(payload.get("event"));
    let field = |key: &str| event.and_then(|event| event.get(key));
    let lead_id = js::bounded_text(field("leadId"), 255);
    let page_id = js::bounded_text(field("pageId"), 255);
    let event_id = js::bounded_text(field("eventId"), 300);
    let form_present = field("formId").is_some();
    let form_id = js::bounded_text(field("formId"), 255);
    let occurred_at = js::bounded_text(field("occurredAt"), 64);
    let (Some(lead_id), Some(page_id), Some(event_id)) = (lead_id, page_id, event_id) else {
        return invalid("META_LEAD_RECEIPT_INVALID");
    };
    if form_present && form_id.is_none() {
        return invalid("META_LEAD_RECEIPT_INVALID");
    }
    if occurred_at.is_some_and(|at| js::parse_date(&at).is_none()) {
        return invalid("META_LEAD_RECEIPT_INVALID");
    }
    assert_event_id(&event_id, expected_event_id)?;
    assert_event_id(&event_id, &format!("leadgen:{lead_id}"))?;
    Ok(MetaLeadReceipt {
        event_id,
        lead_id,
        page_id,
        form_id,
    })
}

/// The Google receipt without its `google_key`, and the parsed envelope.
pub fn read_google_lead_receipt(
    payload: &Value,
    expected_event_id: &str,
) -> ReceiptResult<(GoogleLeadEnvelope, Map<String, Value>)> {
    assert_payload_size(payload, 256_000)?;
    let Some(receipt) = payload.as_object() else {
        return invalid("GOOGLE_LEAD_RECEIPT_INVALID");
    };
    if !receipt
        .get("user_column_data")
        .and_then(Value::as_array)
        .is_some_and(|columns| columns.len() <= 100)
    {
        return invalid("GOOGLE_LEAD_RECEIPT_INVALID");
    }
    let mut safe = receipt.clone();
    safe.remove("google_key");
    let mut keyed = safe.clone();
    keyed.insert(
        "google_key".into(),
        Value::String("verified-at-webhook-ingress".into()),
    );
    let envelope = parse_google_envelope(&Value::Object(keyed))
        .map_err(|_| InvalidReceipt("GOOGLE_LEAD_RECEIPT_INVALID"))?;
    if envelope.is_test {
        return invalid("GOOGLE_TEST_EVENT_NOT_DISPATCHABLE");
    }
    let too_long = |value: &Option<String>| value.as_deref().is_some_and(|v| js::length(v) > 255);
    if js::length(&envelope.lead_id) > 255
        || too_long(&envelope.form_id)
        || too_long(&envelope.campaign_id)
    {
        return invalid("GOOGLE_LEAD_RECEIPT_INVALID");
    }
    assert_event_id(
        &format!("google-lead:{}", envelope.lead_id),
        expected_event_id,
    )?;
    Ok((envelope, safe))
}

#[derive(Debug, Clone)]
pub struct WhatsAppInbound {
    pub event_id: String,
    pub sender: String,
    pub sender_name: Option<String>,
    pub sent_at: String,
    pub message_type: String,
    pub body: Option<String>,
    pub provider_payload: Map<String, Value>,
}

#[derive(Debug, Clone)]
pub struct WhatsAppStatus {
    pub event_id: String,
    pub provider_message_id: String,
    pub application_message_id: Option<String>,
    pub status: String,
    pub occurred_at: String,
}

/// The adapter's `timestamp`: provider seconds to ISO, or now when unreadable.
fn provider_timestamp(value: Option<&Value>) -> String {
    js::text_or_number(value)
        .and_then(|text| js::finite_number(&text))
        .filter(|seconds| *seconds > 0.0)
        .and_then(|seconds| DateTime::<Utc>::from_timestamp_millis((seconds * 1000.0) as i64))
        .map_or_else(|| js::iso(Utc::now()), js::iso)
}

fn valid_provider_timestamp(value: Option<&Value>) -> bool {
    js::bounded_text(value, 20)
        .and_then(|text| js::finite_number(&text))
        .is_some_and(|seconds| seconds > 0.0)
}

fn digits_7_to_20(text: &str) -> bool {
    (7..=20).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_digit())
}

fn inbound_body(message: &Map<String, Value>) -> Option<String> {
    let nested = |key: &str, field: &str| {
        js::text_or_number(js::record(message.get(key)).and_then(|inner| inner.get(field)))
    };
    match js::text_or_number(message.get("type")).as_deref() {
        Some("text") => nested("text", "body"),
        Some("button") => nested("button", "text"),
        Some("interactive") => {
            let interactive = js::record(message.get("interactive"));
            let title = |key: &str| {
                js::text_or_number(
                    interactive
                        .and_then(|inner| js::record(inner.get(key)))
                        .and_then(|reply| reply.get("title")),
                )
            };
            title("button_reply").or_else(|| title("list_reply"))
        }
        _ => None,
    }
}

/// `whatsappStoredPayload`: the receipt is either the provider object itself or a
/// wrapper that names the phone number it arrived on.
fn whatsapp_stored_payload(
    payload: &Value,
    expected_phone_number_id: &str,
) -> ReceiptResult<(Map<String, Value>, Option<String>)> {
    let Some(root) = payload.as_object() else {
        return invalid("WHATSAPP_RECEIPT_INVALID");
    };
    if !root.contains_key("provider_payload") {
        return Ok((root.clone(), None));
    }
    let phone_number_id = js::bounded_text(root.get("phone_number_id"), 255);
    let provider_payload = js::record(root.get("provider_payload"));
    let (Some(phone_number_id), Some(provider_payload)) = (phone_number_id, provider_payload)
    else {
        return invalid("WHATSAPP_RECEIPT_ROUTE_MISMATCH");
    };
    if phone_number_id != expected_phone_number_id {
        return invalid("WHATSAPP_RECEIPT_ROUTE_MISMATCH");
    }
    let sender_name = js::bounded_text(root.get("sender_name"), 200);
    if root.contains_key("sender_name") && sender_name.is_none() {
        return invalid("WHATSAPP_INBOUND_RECEIPT_INVALID");
    }
    Ok((provider_payload.clone(), sender_name))
}

pub fn read_whatsapp_inbound_receipt(
    payload: &Value,
    phone_number_id: &str,
    expected_event_id: &str,
) -> ReceiptResult<WhatsAppInbound> {
    assert_payload_size(payload, 262_144)?;
    let (receipt, sender_name) = whatsapp_stored_payload(payload, phone_number_id)?;
    let id = js::bounded_text(receipt.get("id"), 512);
    let sender = js::bounded_text(receipt.get("from"), 32).filter(|sender| digits_7_to_20(sender));
    let (Some(id), Some(sender)) = (id, sender) else {
        return invalid("WHATSAPP_INBOUND_RECEIPT_INVALID");
    };
    if js::bounded_text(receipt.get("type"), 64).is_none()
        || !valid_provider_timestamp(receipt.get("timestamp"))
    {
        return invalid("WHATSAPP_INBOUND_RECEIPT_INVALID");
    }
    let body = inbound_body(&receipt);
    if body
        .as_deref()
        .is_some_and(|body| js::length(body) > 65_535)
    {
        return invalid("WHATSAPP_INBOUND_RECEIPT_INVALID");
    }
    let message = WhatsAppInbound {
        event_id: format!("whatsapp-message:{id}"),
        sender,
        sender_name,
        sent_at: provider_timestamp(receipt.get("timestamp")),
        message_type: js::text_or_number(receipt.get("type")).unwrap_or_else(|| "unknown".into()),
        body,
        provider_payload: receipt,
    };
    assert_event_id(&message.event_id, expected_event_id)?;
    Ok(message)
}

pub fn read_whatsapp_status_receipt(
    payload: &Value,
    phone_number_id: &str,
    expected_event_id: &str,
) -> ReceiptResult<WhatsAppStatus> {
    assert_payload_size(payload, 256_000)?;
    let (receipt, _) = whatsapp_stored_payload(payload, phone_number_id)?;
    let id = js::bounded_text(receipt.get("id"), 512);
    let recipient_ok = js::bounded_text(receipt.get("recipient_id"), 32)
        .is_some_and(|recipient| digits_7_to_20(&recipient));
    let state = js::bounded_text(receipt.get("status"), 32);
    let (Some(id), true, Some(state), true) = (
        id,
        recipient_ok,
        state,
        valid_provider_timestamp(receipt.get("timestamp")),
    ) else {
        return invalid("WHATSAPP_STATUS_RECEIPT_INVALID");
    };
    let status = state.to_uppercase();
    if !["SENT", "DELIVERED", "READ", "FAILED"].contains(&status.as_str()) {
        return invalid("WHATSAPP_STATUS_UNSUPPORTED");
    }
    let event_id = format!("whatsapp-status:{id}:{state}");
    assert_event_id(&event_id, expected_event_id)?;
    Ok(WhatsAppStatus {
        event_id,
        provider_message_id: id,
        application_message_id: js::text_or_number(receipt.get("biz_opaque_callback_data")),
        status,
        occurred_at: provider_timestamp(receipt.get("timestamp")),
    })
}

/// `providerEventRetryDelaySeconds`: 30 s doubling to an hour, with a stable jitter
/// from the event id so a burst does not retry in lockstep.
pub fn retry_delay_seconds(attempt_count: i64, event_id: &str) -> i64 {
    let attempt = attempt_count.clamp(1, 8);
    let base = (30 * 2_i64.pow((attempt - 1) as u32)).min(3_600);
    let mut hash: u64 = 0;
    for character in event_id.chars() {
        let mut units = [0_u16; 2];
        let first = character.encode_utf16(&mut units)[0];
        hash = (hash * 31 + u64::from(first)) % (1 << 32);
    }
    let jitter = (hash % (base as u64 / 4 + 1)) as i64;
    (base + jitter).min(3_600)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_meta_receipts() {
        let payload = json!({ "event": { "eventId": "leadgen:9", "leadId": "9", "pageId": "p1" } });
        let receipt = read_meta_lead_receipt(&payload, "leadgen:9").unwrap();
        assert_eq!(
            (receipt.lead_id.as_str(), receipt.page_id.as_str()),
            ("9", "p1")
        );
        assert_eq!(
            read_meta_lead_receipt(&payload, "leadgen:8").unwrap_err().0,
            "PROVIDER_EVENT_ID_MISMATCH"
        );
        let with_null_form = json!({ "event": { "eventId": "leadgen:9", "leadId": "9", "pageId": "p1", "formId": null } });
        assert_eq!(
            read_meta_lead_receipt(&with_null_form, "leadgen:9")
                .unwrap_err()
                .0,
            "META_LEAD_RECEIPT_INVALID"
        );
    }

    #[test]
    fn reads_google_receipts() {
        let payload = json!({ "lead_id": "g1", "google_key": "secret", "user_column_data": [] });
        let (envelope, safe) = read_google_lead_receipt(&payload, "google-lead:g1").unwrap();
        assert_eq!(envelope.lead_id, "g1");
        assert!(!safe.contains_key("google_key"));
        let test = json!({ "lead_id": "g1", "is_test": true, "user_column_data": [] });
        assert_eq!(
            read_google_lead_receipt(&test, "google-lead:g1")
                .unwrap_err()
                .0,
            "GOOGLE_TEST_EVENT_NOT_DISPATCHABLE"
        );
    }

    #[test]
    fn reads_whatsapp_receipts() {
        let wrapped = json!({
            "phone_number_id": "PN1", "sender_name": "Ravi",
            "provider_payload": {
                "id": "wamid.1", "from": "919876543210", "type": "interactive",
                "timestamp": "1700000000",
                "interactive": { "list_reply": { "title": "Book test drive" } }
            }
        });
        let message =
            read_whatsapp_inbound_receipt(&wrapped, "PN1", "whatsapp-message:wamid.1").unwrap();
        assert_eq!(message.body.as_deref(), Some("Book test drive"));
        assert_eq!(message.sender_name.as_deref(), Some("Ravi"));
        assert_eq!(message.sent_at, "2023-11-14T22:13:20.000Z");
        assert_eq!(
            read_whatsapp_inbound_receipt(&wrapped, "PN2", "x")
                .unwrap_err()
                .0,
            "WHATSAPP_RECEIPT_ROUTE_MISMATCH"
        );
        let numeric_time =
            json!({ "id": "a", "from": "919876543210", "type": "text", "timestamp": 1700000000 });
        assert_eq!(
            read_whatsapp_inbound_receipt(&numeric_time, "PN1", "x")
                .unwrap_err()
                .0,
            "WHATSAPP_INBOUND_RECEIPT_INVALID"
        );

        let status = json!({ "id": "wamid.1", "recipient_id": "919876543210", "status": "read",
                             "timestamp": "1700000000", "biz_opaque_callback_data": "abc" });
        let read =
            read_whatsapp_status_receipt(&status, "PN1", "whatsapp-status:wamid.1:read").unwrap();
        assert_eq!(read.status, "READ");
        assert_eq!(read.application_message_id.as_deref(), Some("abc"));
        let deleted = json!({ "id": "w", "recipient_id": "919876543210", "status": "deleted", "timestamp": "1" });
        assert_eq!(
            read_whatsapp_status_receipt(&deleted, "PN1", "x")
                .unwrap_err()
                .0,
            "WHATSAPP_STATUS_UNSUPPORTED"
        );
    }

    #[test]
    fn delays_like_the_ts() {
        // hash("ab") = 97 * 31 + 98 = 3105; base 30 -> jitter 3105 % 8 = 1.
        assert_eq!(retry_delay_seconds(1, "ab"), 31);
        assert_eq!(retry_delay_seconds(0, "ab"), 31);
        assert_eq!(retry_delay_seconds(20, "ab"), 3_600);
    }
}
