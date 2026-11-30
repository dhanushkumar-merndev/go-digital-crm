//! DigitalAdd SMS (sms.thedigitaladd.in), a DLT template SMS panel. API v2, from the panel's
//! own OpenAPI document (`/swagger/v1/swagger.json`) and its Developer API page:
//!
//!   GET  {base}/api/v2/Balance?ApiKey=&ClientId=          credits, used as the connection test
//!   GET  {base}/api/v2/Template?ApiKey=&ClientId=         registered templates and their text
//!   POST {base}/api/v2/SendSMS   JSON SingleSmsApiModel   one SMS
//!
//! Every answer is `{ ErrorCode, ErrorDescription, Data }`; `ErrorCode` 0 is success.
//!
//! Unlike MSG91 the panel does not fill a template in for us: the request carries the full
//! message text plus the DLT template id and the principal entity (PE) id, and DLT scrubbing
//! drops a text that does not match the registered template. So the text is always built
//! from the panel's own copy of the template, never from a CRM copy that could drift.
//!
//! The panel is served over plain HTTP only (no TLS listener on 443, checked 2026-11-27).
//! The base URL is a server setting (`DIGITALADD_BASE_URL`) so an HTTPS address can replace
//! it without a code change. Until then the account's IP lock (error 011) is what makes a
//! key read off the network useless. Keys never appear in errors, logs or `Debug` output.

use std::collections::HashMap;
use std::fmt;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use platform::outbound::ObservedSend;
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::provider::ProviderError;

pub const PROVIDER_KEY: &str = "digitaladd";
pub const BASE_URL: &str = "http://sms.thedigitaladd.in";
/// How long the panel's template list is reused before it is read again.
const TEMPLATE_TTL: Duration = Duration::from_secs(600);
const PLACEHOLDER: &str = "{#var#}";

#[derive(Clone, Deserialize)]
pub struct DigitalAddCredential {
    pub api_key: String,
    pub client_id: String,
    pub sender_id: String,
    /// DLT principal entity id.
    pub entity_id: String,
}

impl fmt::Debug for DigitalAddCredential {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DigitalAddCredential")
            .field("api_key", &"<redacted>")
            .field("client_id", &"<redacted>")
            .field("sender_id", &self.sender_id)
            .field("entity_id", &self.entity_id)
            .finish()
    }
}

/// `DIGITALADD_BASE_URL`, else the panel's address. Anything that is not an http(s) URL
/// falls back to the default rather than sending a key somewhere unexpected.
pub fn base_url_from_env() -> String {
    std::env::var("DIGITALADD_BASE_URL")
        .ok()
        .map(|value| value.trim().trim_end_matches('/').to_owned())
        .filter(|value| {
            reqwest::Url::parse(value).is_ok_and(|url| {
                matches!(url.scheme(), "http" | "https") && url.host_str().is_some()
            })
        })
        .unwrap_or_else(|| BASE_URL.to_owned())
}

pub fn valid_sender_id(value: &str) -> bool {
    value.len() == 6 && value.bytes().all(|byte| byte.is_ascii_alphabetic())
}

/// DLT entity and template ids are long numbers (19 digits today).
pub fn valid_dlt_id(value: &str) -> bool {
    (10..=25).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_digit())
}

/// 10-digit Indian mobiles gain the 91 prefix, like MSG91.
pub fn normalize_mobile(value: &str) -> Result<String, ProviderError> {
    crate::msg91::normalize_mobile(value)
}

/// A template as the panel registered it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Template {
    pub dlt_template_id: String,
    pub text: String,
}

/// Variables in send order: `VAR1, VAR2 … VAR10` by their number, then any other names.
pub fn ordered_values(variables: &Map<String, Value>) -> Vec<String> {
    let number = |key: &str| -> Option<u32> {
        let digits: String = key
            .chars()
            .rev()
            .take_while(char::is_ascii_digit)
            .collect::<String>()
            .chars()
            .rev()
            .collect();
        digits.parse().ok()
    };
    let mut entries: Vec<(&String, &Value)> = variables.iter().collect();
    entries.sort_by(
        |(left, _), (right, _)| match (number(left), number(right)) {
            (Some(a), Some(b)) => a.cmp(&b).then_with(|| left.cmp(right)),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => left.cmp(right),
        },
    );
    entries
        .into_iter()
        .map(|(_, value)| match value {
            Value::String(text) => text.clone(),
            Value::Null => String::new(),
            other => other.to_string(),
        })
        .collect()
}

/// Fills each `{#var#}` in order. Too few values is refused, since DLT would drop the text;
/// extra values are ignored, as MSG91 ignores unused variables.
pub fn fill_template(text: &str, values: &[String]) -> Result<String, ProviderError> {
    let lower = text.to_ascii_lowercase();
    let slots = lower.matches(PLACEHOLDER).count();
    if slots > values.len() {
        return Err(ProviderError::permanent("DRIP_SMS_TEMPLATE_INVALID"));
    }
    let mut out = String::with_capacity(text.len() + 32);
    let mut rest = text;
    let mut rest_lower = lower.as_str();
    for value in values.iter().take(slots) {
        let at = rest_lower.find(PLACEHOLDER).unwrap_or(rest.len());
        out.push_str(&rest[..at]);
        out.push_str(value);
        rest = &rest[at + PLACEHOLDER.len()..];
        rest_lower = &rest_lower[at + PLACEHOLDER.len()..];
    }
    out.push_str(rest);
    let message = out.trim();
    if message.is_empty() || message.chars().count() > 2000 {
        return Err(ProviderError::permanent("DRIP_SMS_TEMPLATE_INVALID"));
    }
    Ok(message.to_owned())
}

/// 8 (UCS2) for text outside plain ASCII, such as Tamil or Hindi; 0 (GSM) otherwise.
pub fn data_coding(message: &str) -> u8 {
    if message.is_ascii() { 0 } else { 8 }
}

pub fn send_body(
    credential: &DigitalAddCredential,
    template: &Template,
    message: &str,
    recipient: &str,
) -> Result<Value, ProviderError> {
    let coding = data_coding(message);
    Ok(json!({
        "SenderId": credential.sender_id.trim(),
        "Is_Unicode": coding == 8,
        "Is_Flash": false,
        "IsRegisteredForDelivery": true,
        "DataCoding": coding,
        "Message": message,
        "MobileNumbers": normalize_mobile(recipient)?,
        "PrincipleEntityId": credential.entity_id.trim(),
        "TemplateId": template.dlt_template_id,
        "ApiKey": credential.api_key.trim(),
        "ClientId": credential.client_id.trim(),
    }))
}

fn error_code(payload: &Value) -> Option<i64> {
    let field = payload
        .get("ErrorCode")
        .or_else(|| payload.get("errorCode"))?;
    match field {
        Value::Number(number) => number.as_i64(),
        Value::String(text) => text.trim().parse().ok(),
        _ => None,
    }
}

fn data(payload: &Value) -> Option<&Value> {
    payload
        .get("Data")
        .or_else(|| payload.get("data"))
        .filter(|value| !value.is_null())
}

/// The panel's error codes as the CRM's stable codes.
pub fn failure(code: i64) -> ProviderError {
    match code {
        7 | 10 | 1 => ProviderError::permanent("DRIP_SMS_AUTH_FAILED"),
        9 | 1047 | 1090 => ProviderError::permanent("DRIP_SMS_ACCOUNT_INACTIVE"),
        11 => ProviderError::permanent("DRIP_SMS_IP_NOT_ALLOWED"),
        13 | 1092 => ProviderError::permanent("DRIP_SMS_RECIPIENT_INVALID"),
        3 | 15 | 1029 => ProviderError::permanent("DRIP_SMS_SENDER_INVALID"),
        12 | 24 | 1026 | 1091 => ProviderError::permanent("DRIP_SMS_TEMPLATE_INVALID"),
        // Topping up the account fixes it, so a later attempt can succeed.
        1025 => ProviderError::retryable("DRIP_SMS_NO_CREDITS"),
        6 | 33 | 34 | 36 | 1093 | 1094 | 1095 => {
            ProviderError::retryable("DRIP_SMS_PROVIDER_UNAVAILABLE")
        }
        _ => ProviderError::permanent("DRIP_SMS_REJECTED"),
    }
}

fn http_failure(status: u16) -> Option<ProviderError> {
    match status {
        401 | 403 => Some(ProviderError::permanent("DRIP_SMS_AUTH_FAILED")),
        429 => Some(ProviderError::retryable("DRIP_SMS_RATE_LIMITED")),
        500.. => Some(ProviderError::retryable("DRIP_SMS_PROVIDER_UNAVAILABLE")),
        _ => None,
    }
}

/// The message id from a send answer. The OpenAPI document types `Data` as a string; the
/// Developer API page shows a list of `{ MobileNumber, MessageId }`. Both are read.
pub fn classify_send(status: u16, payload: &Value) -> Result<String, ProviderError> {
    if let Some(error) = http_failure(status) {
        return Err(error);
    }
    match error_code(payload) {
        Some(0) => {}
        Some(code) => return Err(failure(code)),
        None => return Err(ProviderError::retryable("DRIP_SMS_PROVIDER_UNAVAILABLE")),
    }
    let id = match data(payload) {
        Some(Value::String(text)) => Some(text.trim().to_owned()),
        Some(Value::Array(items)) => items.iter().find_map(|item| {
            item.get("MessageId")
                .or_else(|| item.get("messageId"))
                .map(|id| match id {
                    Value::String(text) => text.trim().to_owned(),
                    other => other.to_string(),
                })
        }),
        Some(Value::Object(item)) => {
            item.get("MessageId")
                .or_else(|| item.get("messageId"))
                .map(|id| match id {
                    Value::String(text) => text.trim().to_owned(),
                    other => other.to_string(),
                })
        }
        _ => None,
    };
    // Accepted without an id still means sent; never resend it as if it failed.
    Ok(id
        .filter(|id| !id.is_empty() && id.len() <= 200)
        .unwrap_or_else(|| "accepted".to_owned()))
}

pub fn classify_balance(status: u16, payload: &Value) -> Result<f64, ProviderError> {
    if let Some(error) = http_failure(status) {
        return Err(error);
    }
    match error_code(payload) {
        Some(0) => {}
        Some(code) => return Err(failure(code)),
        None => return Err(ProviderError::retryable("DRIP_SMS_PROVIDER_UNAVAILABLE")),
    }
    let credits = match data(payload) {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|item| item.get("Credits").or_else(|| item.get("credits")))
            .filter_map(Value::as_f64)
            .sum(),
        _ => 0.0,
    };
    Ok(credits)
}

pub fn classify_templates(status: u16, payload: &Value) -> Result<Vec<Template>, ProviderError> {
    if let Some(error) = http_failure(status) {
        return Err(error);
    }
    match error_code(payload) {
        Some(0) => {}
        Some(code) => return Err(failure(code)),
        None => return Err(ProviderError::retryable("DRIP_SMS_PROVIDER_UNAVAILABLE")),
    }
    let Some(Value::Array(items)) = data(payload) else {
        return Ok(Vec::new());
    };
    let text = |item: &Value, keys: &[&str]| -> Option<String> {
        keys.iter().find_map(|key| match item.get(*key) {
            Some(Value::String(text)) => Some(text.trim().to_owned()),
            Some(Value::Number(number)) => Some(number.to_string()),
            _ => None,
        })
    };
    let flag = |item: &Value, keys: &[&str]| -> bool {
        keys.iter()
            .find_map(|key| item.get(*key).and_then(Value::as_bool))
            .unwrap_or(true)
    };
    Ok(items
        .iter()
        .filter(|item| {
            flag(item, &["IsApproved", "isApproved"]) && flag(item, &["IsActive", "isActive"])
        })
        .filter_map(|item| {
            Some(Template {
                dlt_template_id: text(item, &["DltTemplateId", "dltTemplateId"])
                    .filter(|id| !id.is_empty())?,
                text: text(item, &["MessageTemplate", "messageTemplate"])
                    .filter(|text| !text.is_empty())?,
            })
        })
        .collect())
}

fn query_url(
    base: &str,
    path: &str,
    credential: &DigitalAddCredential,
) -> Result<reqwest::Url, ProviderError> {
    let mut url = reqwest::Url::parse(&format!("{base}{path}"))
        .map_err(|_| ProviderError::permanent("DRIP_SMS_PROVIDER_UNAVAILABLE"))?;
    url.query_pairs_mut()
        .append_pair("ApiKey", credential.api_key.trim())
        .append_pair("ClientId", credential.client_id.trim());
    Ok(url)
}

async fn get_json(
    client: &reqwest::Client,
    url: reqwest::Url,
) -> Result<(u16, Value), ProviderError> {
    // The error is dropped, not formatted: reqwest puts the URL (and so the key) in it.
    let response = client
        .get(url)
        .header("accept", "application/json")
        .timeout(Duration::from_secs(20))
        .send_observed("digitaladd")
        .await
        .map_err(|_| ProviderError::retryable("DRIP_SMS_PROVIDER_UNAVAILABLE"))?;
    let status = response.status().as_u16();
    Ok((status, response.json().await.unwrap_or(Value::Null)))
}

fn check_credential(credential: &DigitalAddCredential) -> Result<(), ProviderError> {
    if credential.api_key.trim().is_empty() || credential.client_id.trim().is_empty() {
        return Err(ProviderError::permanent("DRIP_SMS_AUTH_FAILED"));
    }
    Ok(())
}

/// Credits left on the account. Proves the key, client id and IP lock without sending.
pub async fn balance(
    client: &reqwest::Client,
    base: &str,
    credential: &DigitalAddCredential,
) -> Result<f64, ProviderError> {
    check_credential(credential)?;
    let (status, payload) =
        get_json(client, query_url(base, "/api/v2/Balance", credential)?).await?;
    classify_balance(status, &payload)
}

pub async fn templates(
    client: &reqwest::Client,
    base: &str,
    credential: &DigitalAddCredential,
) -> Result<Vec<Template>, ProviderError> {
    check_credential(credential)?;
    let (status, payload) =
        get_json(client, query_url(base, "/api/v2/Template", credential)?).await?;
    classify_templates(status, &payload)
}

type TemplateCache = Mutex<HashMap<String, (Instant, Vec<Template>)>>;

fn template_cache() -> &'static TemplateCache {
    static CACHE: std::sync::OnceLock<TemplateCache> = std::sync::OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// The template with this DLT id, from a ten-minute cache keyed by connection so a batch
/// does not re-read the list (and resend the key) for every message. A miss re-reads once,
/// since a template approved a minute ago is not in the cached list yet.
async fn find_template(
    client: &reqwest::Client,
    base: &str,
    credential: &DigitalAddCredential,
    cache_key: &str,
    dlt_template_id: &str,
) -> Result<Template, ProviderError> {
    let cached = template_cache()
        .lock()
        .ok()
        .and_then(|cache| cache.get(cache_key).cloned())
        .filter(|(at, _)| at.elapsed() < TEMPLATE_TTL)
        .and_then(|(_, list)| {
            list.into_iter()
                .find(|t| t.dlt_template_id == dlt_template_id)
        });
    if let Some(template) = cached {
        return Ok(template);
    }
    let list = templates(client, base, credential).await?;
    if let Ok(mut cache) = template_cache().lock() {
        cache.insert(cache_key.to_owned(), (Instant::now(), list.clone()));
    }
    list.into_iter()
        .find(|template| template.dlt_template_id == dlt_template_id)
        .ok_or_else(|| ProviderError::permanent("DRIP_SMS_TEMPLATE_INVALID"))
}

/// One template SMS. `template_id` is the DLT template id the CRM template records;
/// `cache_key` names the connection.
pub async fn send_template_sms(
    client: &reqwest::Client,
    base: &str,
    credential: &DigitalAddCredential,
    cache_key: &str,
    template_id: &str,
    recipient: &str,
    variables: &Map<String, Value>,
) -> Result<String, ProviderError> {
    check_credential(credential)?;
    if !valid_sender_id(credential.sender_id.trim()) {
        return Err(ProviderError::permanent("DRIP_SMS_SENDER_INVALID"));
    }
    if !valid_dlt_id(credential.entity_id.trim()) {
        return Err(ProviderError::permanent("DRIP_SMS_ENTITY_INVALID"));
    }
    let template_id = template_id.trim();
    if !valid_dlt_id(template_id) {
        return Err(ProviderError::permanent("DRIP_SMS_TEMPLATE_INVALID"));
    }
    let mobile = normalize_mobile(recipient)?;
    let template = find_template(client, base, credential, cache_key, template_id).await?;
    let message = fill_template(&template.text, &ordered_values(variables))?;
    let body = send_body(credential, &template, &message, &mobile)?;
    let url = format!("{base}/api/v2/SendSMS");
    let response = client
        .post(url)
        .header("accept", "application/json")
        .json(&body)
        .timeout(Duration::from_secs(30))
        .send_observed("digitaladd")
        .await
        .map_err(|_| ProviderError::retryable("DRIP_SMS_PROVIDER_UNAVAILABLE"))?;
    let status = response.status().as_u16();
    let payload: Value = response.json().await.unwrap_or(Value::Null);
    classify_send(status, &payload)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn credential() -> DigitalAddCredential {
        DigitalAddCredential {
            api_key: "key-secret".into(),
            client_id: "client-secret".into(),
            sender_id: "GODIGI".into(),
            entity_id: "1201160000000000001".into(),
        }
    }

    #[test]
    fn debug_hides_the_key_and_client_id() {
        let shown = format!("{:?}", credential());
        assert!(!shown.contains("key-secret"));
        assert!(!shown.contains("client-secret"));
        assert!(shown.contains("GODIGI"));
    }

    #[test]
    fn orders_variables_by_number() {
        let vars: Map<String, Value> = serde_json::from_value(json!({
            "VAR10": "ten", "VAR2": "two", "VAR1": "one", "name": "x"
        }))
        .unwrap();
        assert_eq!(ordered_values(&vars), vec!["one", "two", "ten", "x"]);
    }

    #[test]
    fn fills_dlt_placeholders_in_order() {
        let values = vec!["Ravi".to_owned(), "Elevate".to_owned()];
        assert_eq!(
            fill_template("Dear {#var#}, your {#VAR#} is ready.", &values).unwrap(),
            "Dear Ravi, your Elevate is ready."
        );
        // Extra values are ignored; too few are refused.
        assert_eq!(fill_template("Hi {#var#}", &values).unwrap(), "Hi Ravi");
        assert_eq!(
            fill_template("{#var#} {#var#} {#var#}", &values)
                .unwrap_err()
                .code,
            "DRIP_SMS_TEMPLATE_INVALID"
        );
    }

    #[test]
    fn unicode_text_uses_ucs2() {
        assert_eq!(data_coding("Hello"), 0);
        assert_eq!(data_coding("வணக்கம்"), 8);
    }

    #[test]
    fn builds_the_documented_send_body() {
        let template = Template {
            dlt_template_id: "1207160000000000002".into(),
            text: "Hi {#var#}".into(),
        };
        let body = send_body(&credential(), &template, "Hi Ravi", "98450 12345").unwrap();
        assert_eq!(body["MobileNumbers"], "919845012345");
        assert_eq!(body["TemplateId"], "1207160000000000002");
        assert_eq!(body["PrincipleEntityId"], "1201160000000000001");
        assert_eq!(body["SenderId"], "GODIGI");
        assert_eq!(body["DataCoding"], 0);
        assert_eq!(body["IsRegisteredForDelivery"], true);
    }

    #[test]
    fn reads_message_ids_in_both_documented_shapes() {
        assert_eq!(
            classify_send(
                200,
                &json!({"ErrorCode": 0, "Data": [{"MobileNumber": "91", "MessageId": "m-1"}]})
            )
            .unwrap(),
            "m-1"
        );
        assert_eq!(
            classify_send(200, &json!({"errorCode": 0, "data": "m-2"})).unwrap(),
            "m-2"
        );
        assert_eq!(
            classify_send(200, &json!({"ErrorCode": 0, "Data": null})).unwrap(),
            "accepted"
        );
    }

    #[test]
    fn classifies_panel_error_codes() {
        let code = |payload: Value| classify_send(200, &payload).unwrap_err();
        assert_eq!(code(json!({"ErrorCode": 7})).code, "DRIP_SMS_AUTH_FAILED");
        assert_eq!(
            code(json!({"ErrorCode": "011"})).code,
            "DRIP_SMS_IP_NOT_ALLOWED"
        );
        assert_eq!(
            code(json!({"ErrorCode": 24})).code,
            "DRIP_SMS_TEMPLATE_INVALID"
        );
        assert_eq!(
            code(json!({"ErrorCode": 13})).code,
            "DRIP_SMS_RECIPIENT_INVALID"
        );
        let credits = code(json!({"ErrorCode": 1025}));
        assert_eq!(credits.code, "DRIP_SMS_NO_CREDITS");
        assert!(credits.retryable);
        assert!(code(json!({"ErrorCode": 6})).retryable);
        assert!(!code(json!({"ErrorCode": 1044})).retryable);
        // An unreadable answer is retried, never counted as sent.
        assert!(classify_send(200, &Value::Null).unwrap_err().retryable);
        assert!(classify_send(503, &Value::Null).unwrap_err().retryable);
        assert_eq!(
            classify_send(401, &Value::Null).unwrap_err().code,
            "DRIP_SMS_AUTH_FAILED"
        );
    }

    #[test]
    fn reads_balance_and_approved_templates() {
        let balance = json!({"ErrorCode": 0, "Data": [{"Credits": 120.5}, {"credits": 10}]});
        assert_eq!(classify_balance(200, &balance).unwrap(), 130.5);
        assert_eq!(
            classify_balance(200, &json!({"ErrorCode": 7, "Data": null}))
                .unwrap_err()
                .code,
            "DRIP_SMS_AUTH_FAILED"
        );
        let list = json!({"ErrorCode": 0, "Data": [
            {"dltTemplateId": "1207160000000000002", "messageTemplate": "Hi {#var#}", "isApproved": true, "isActive": true},
            {"dltTemplateId": "1207160000000000003", "messageTemplate": "Old", "isApproved": false, "isActive": true},
            {"dltTemplateId": null, "messageTemplate": "No id"}
        ]});
        assert_eq!(
            classify_templates(200, &list).unwrap(),
            vec![Template {
                dlt_template_id: "1207160000000000002".into(),
                text: "Hi {#var#}".into()
            }]
        );
    }

    #[test]
    fn validates_dlt_fields() {
        assert!(valid_sender_id("GODIGI"));
        assert!(!valid_sender_id("GODIG1"));
        assert!(valid_dlt_id("1207160000000000002"));
        assert!(!valid_dlt_id("12AB"));
    }
}
