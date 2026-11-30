//! MSG91 template SMS (Flow API v5). Port of `src/lib/providers/msg91-sms-adapter.ts`.
//!
//! Indian business SMS goes only through DLT-registered templates, so a send carries a
//! template ID plus values for its variables (VAR1, VAR2 ..., matched by name).
//!
//!   POST https://control.msg91.com/api/v5/flow
//!   authkey: <tenant authkey>
//!   { "template_id", "short_url": "0", "recipients": [{ "mobiles", ...variables }] }

use platform::outbound::ObservedSend;
use std::time::Duration;

use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::provider::ProviderError;

pub const FLOW_URL: &str = "https://control.msg91.com/api/v5/flow";

#[derive(Debug, Clone, Deserialize)]
pub struct Msg91Credential {
    pub authkey: String,
    #[serde(default)]
    pub sender_id: Option<String>,
}

/// 10-digit Indian mobiles gain the 91 prefix; anything else keeps its digits.
pub fn normalize_mobile(value: &str) -> Result<String, ProviderError> {
    let digits: String = value.chars().filter(char::is_ascii_digit).collect();
    let digits = digits.trim_start_matches('0');
    let mobile = if digits.len() == 10 {
        format!("91{digits}")
    } else {
        digits.to_owned()
    };
    if !(11..=15).contains(&mobile.len()) {
        return Err(ProviderError::permanent("DRIP_SMS_RECIPIENT_INVALID"));
    }
    Ok(mobile)
}

fn valid_template_id(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

fn valid_variable(key: &str) -> bool {
    (1..=40).contains(&key.len())
        && key
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
        && key != "mobiles"
}

pub fn request_body(
    credential: &Msg91Credential,
    template_id: &str,
    recipient: &str,
    variables: &Map<String, Value>,
) -> Result<Value, ProviderError> {
    let template_id = template_id.trim();
    if !valid_template_id(template_id) {
        return Err(ProviderError::permanent("DRIP_SMS_TEMPLATE_INVALID"));
    }
    let mut row = Map::new();
    row.insert(
        "mobiles".into(),
        Value::String(normalize_mobile(recipient)?),
    );
    for (key, value) in variables {
        if valid_variable(key) {
            let text = match value {
                Value::String(text) => text.clone(),
                other => other.to_string(),
            };
            row.insert(key.clone(), Value::String(text));
        }
    }
    let mut body = json!({
        "template_id": template_id,
        "short_url": "0",
        "recipients": [Value::Object(row)],
    });
    if let Some(sender) = credential
        .sender_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        body["sender"] = Value::String(sender.to_owned());
    }
    Ok(body)
}

/// MSG91 answers some failures with HTTP 200 and `type: "error"`.
pub fn classify(status: u16, payload: &Value) -> Result<String, ProviderError> {
    match status {
        401 | 403 => return Err(ProviderError::permanent("DRIP_SMS_AUTH_FAILED")),
        418 => return Err(ProviderError::permanent("DRIP_SMS_IP_NOT_ALLOWED")),
        429 => return Err(ProviderError::retryable("DRIP_SMS_RATE_LIMITED")),
        500.. => return Err(ProviderError::retryable("DRIP_SMS_PROVIDER_UNAVAILABLE")),
        _ => {}
    }
    let kind = payload
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_lowercase();
    let message = payload
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if (200..300).contains(&status) && kind == "success" && !message.is_empty() {
        return Ok(message.to_owned());
    }
    let lower = message.to_lowercase();
    let code = payload.get("code").map(|code| match code {
        Value::String(text) => text.clone(),
        other => other.to_string(),
    });
    if code.as_deref() == Some("418")
        || lower.contains("whitelist")
        || (lower.contains("ip") && (lower.contains("blocked") || lower.contains("allow")))
    {
        return Err(ProviderError::permanent("DRIP_SMS_IP_NOT_ALLOWED"));
    }
    if lower.contains("auth") {
        return Err(ProviderError::permanent("DRIP_SMS_AUTH_FAILED"));
    }
    if lower.contains("template") || lower.contains("flow") {
        return Err(ProviderError::permanent("DRIP_SMS_TEMPLATE_INVALID"));
    }
    Err(ProviderError::permanent("DRIP_SMS_REJECTED"))
}

pub async fn send_template_sms(
    client: &reqwest::Client,
    flow_url: &str,
    credential: &Msg91Credential,
    template_id: &str,
    recipient: &str,
    variables: &Map<String, Value>,
) -> Result<String, ProviderError> {
    let authkey = credential.authkey.trim();
    if authkey.is_empty() {
        return Err(ProviderError::permanent("DRIP_SMS_AUTH_FAILED"));
    }
    let body = request_body(credential, template_id, recipient, variables)?;
    let response = client
        .post(flow_url)
        .header("authkey", authkey)
        .header("accept", "application/json")
        .json(&body)
        .timeout(Duration::from_secs(30))
        .send_observed("msg91")
        .await
        .map_err(|_| ProviderError::retryable("DRIP_SMS_PROVIDER_UNAVAILABLE"))?;
    let status = response.status().as_u16();
    let payload: Value = response.json().await.unwrap_or(Value::Null);
    classify(status, &payload)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_indian_mobiles() {
        assert_eq!(normalize_mobile("098450 12345").unwrap(), "919845012345");
        assert_eq!(normalize_mobile("+91 98450 12345").unwrap(), "919845012345");
        assert!(normalize_mobile("12345").is_err());
    }

    #[test]
    fn builds_the_documented_body() {
        let credential = Msg91Credential {
            authkey: "k".into(),
            sender_id: Some("GODIGI".into()),
        };
        let vars =
            serde_json::from_value(json!({"VAR1": "Ravi", "mobiles": "x", "bad key": 1})).unwrap();
        let body = request_body(&credential, "tmpl_1", "9845012345", &vars).unwrap();
        assert_eq!(body["recipients"][0]["mobiles"], "919845012345");
        assert_eq!(body["recipients"][0]["VAR1"], "Ravi");
        assert!(body["recipients"][0].get("bad key").is_none());
        assert_eq!(body["sender"], "GODIGI");
        assert!(request_body(&credential, "bad id!", "9845012345", &vars).is_err());
    }

    #[test]
    fn classifies_provider_answers() {
        assert_eq!(
            classify(200, &json!({"type": "success", "message": "req-1"})).unwrap(),
            "req-1"
        );
        let code = |status, payload| classify(status, &payload).unwrap_err();
        assert!(code(429, Value::Null).retryable);
        assert_eq!(
            code(
                200,
                json!({"type": "error", "message": "IP not whitelisted"})
            )
            .code,
            "DRIP_SMS_IP_NOT_ALLOWED"
        );
        assert_eq!(
            code(200, json!({"type": "error", "message": "Invalid flow id"})).code,
            "DRIP_SMS_TEMPLATE_INVALID"
        );
        assert_eq!(code(401, Value::Null).code, "DRIP_SMS_AUTH_FAILED");
    }
}
