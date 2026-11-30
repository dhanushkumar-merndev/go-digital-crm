//! WhatsApp Business Platform (Cloud API) template sends.
//!
//! `POST https://graph.facebook.com/{version}/{phone_number_id}/messages`. The Graph API
//! version is configuration (`META_GRAPH_API_VERSION`), never hard-coded here.

use platform::outbound::ObservedSend;
use std::time::Duration;

use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Debug, Clone, Deserialize)]
pub struct WhatsAppCredential {
    pub access_token: String,
    pub phone_number_id: String,
    #[serde(default)]
    pub whatsapp_business_account_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct TemplateMessage<'a> {
    pub recipient: &'a str,
    pub template_name: &'a str,
    pub language: &'a str,
    pub components: Value,
    /// Echoed back in status webhooks so the CRM can match the delivery receipt.
    pub callback_data: &'a str,
}

/// Why a send failed. Callers turn this into their own stored codes, which differ per
/// queue (drip, review, bulk) exactly as they did in the TypeScript jobs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendFailure {
    RecipientInvalid,
    /// The request never got an answer (DNS, TLS, timeout).
    Network,
    RateLimited,
    /// Graph error 100.
    InvalidParameter,
    /// Graph errors 132000-132999: the template does not match what was sent.
    TemplateMismatch,
    /// Anything else, including provider 5xx.
    Rejected,
}

pub struct WhatsAppCloud {
    client: reqwest::Client,
    base_url: String,
    api_version: String,
}

/// Values sorted by key with numeric awareness (`1, 2, 10`), as the drip variables are.
pub fn ordered_variables(variables: &serde_json::Map<String, Value>) -> Vec<String> {
    let mut entries: Vec<(&String, &Value)> = variables.iter().collect();
    entries.sort_by(|(left, _), (right, _)| natural_cmp(left, right));
    entries
        .into_iter()
        .map(|(_, value)| match value {
            Value::String(text) => text.clone(),
            other => other.to_string(),
        })
        .collect()
}

fn natural_cmp(left: &str, right: &str) -> std::cmp::Ordering {
    match (left.parse::<u64>(), right.parse::<u64>()) {
        (Ok(a), Ok(b)) => a.cmp(&b),
        _ => left.cmp(right),
    }
}

pub fn digits(value: &str) -> String {
    value.chars().filter(char::is_ascii_digit).collect()
}

impl WhatsAppCloud {
    pub fn new(client: reqwest::Client, api_version: impl Into<String>) -> Self {
        Self {
            client,
            base_url: "https://graph.facebook.com".into(),
            api_version: api_version.into(),
        }
    }

    pub fn with_base_url(mut self, base_url: impl Into<String>) -> Self {
        self.base_url = base_url.into();
        self
    }

    /// Posts a ready-made `/messages` body (text or template). `Err` only when no answer
    /// came back, in which case the message may or may not have been sent.
    pub async fn post_message(
        &self,
        credential: &WhatsAppCredential,
        body: &Value,
        timeout: Duration,
    ) -> Result<(u16, Value), reqwest::Error> {
        let url = format!(
            "{}/{}/{}/messages",
            self.base_url.trim_end_matches('/'),
            self.api_version,
            credential.phone_number_id
        );
        let response = self
            .client
            .post(url)
            .bearer_auth(&credential.access_token)
            .json(body)
            .timeout(timeout)
            .send_observed("whatsapp-cloud")
            .await?;
        let status = response.status().as_u16();
        Ok((status, response.json().await.unwrap_or(Value::Null)))
    }

    /// Sends a template; returns the WhatsApp message ID.
    pub async fn send_template(
        &self,
        credential: &WhatsAppCredential,
        message: &TemplateMessage<'_>,
    ) -> Result<String, SendFailure> {
        let recipient = digits(message.recipient);
        if !(7..=20).contains(&recipient.len()) {
            return Err(SendFailure::RecipientInvalid);
        }
        let body = json!({
            "messaging_product": "whatsapp",
            "recipient_type": "individual",
            "to": recipient,
            "type": "template",
            "template": {
                "name": message.template_name,
                "language": { "code": message.language },
                "components": message.components,
            },
            "biz_opaque_callback_data": message.callback_data,
        });
        let url = format!(
            "{}/{}/{}/messages",
            self.base_url.trim_end_matches('/'),
            self.api_version,
            credential.phone_number_id
        );
        let response = self
            .client
            .post(url)
            .bearer_auth(&credential.access_token)
            .json(&body)
            .timeout(Duration::from_secs(30))
            .send_observed("whatsapp-cloud")
            .await
            .map_err(|_| SendFailure::Network)?;
        let status = response.status();
        let payload: Value = response.json().await.unwrap_or(Value::Null);
        if let (true, Some(id)) = (
            status.is_success(),
            payload.pointer("/messages/0/id").and_then(Value::as_str),
        ) {
            return Ok(id.to_owned());
        }
        Err(classify(
            status.as_u16(),
            payload.pointer("/error/code").and_then(Value::as_i64),
        ))
    }
}

pub fn classify(status: u16, graph_code: Option<i64>) -> SendFailure {
    if status == 429 {
        SendFailure::RateLimited
    } else if graph_code == Some(100) {
        SendFailure::InvalidParameter
    } else if graph_code.is_some_and(|code| (132_000..133_000).contains(&code)) {
        SendFailure::TemplateMismatch
    } else {
        SendFailure::Rejected
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn orders_variables_numerically() {
        let map = serde_json::from_value::<serde_json::Map<String, Value>>(
            json!({"10": "j", "2": "b", "1": "a"}),
        )
        .unwrap();
        assert_eq!(ordered_variables(&map), vec!["a", "b", "j"]);
        assert_eq!(digits("+91 98450-12345"), "919845012345");
    }

    #[test]
    fn classifies_graph_errors() {
        assert_eq!(classify(429, None), SendFailure::RateLimited);
        assert_eq!(classify(400, Some(100)), SendFailure::InvalidParameter);
        assert_eq!(classify(400, Some(132_001)), SendFailure::TemplateMismatch);
        assert_eq!(classify(500, None), SendFailure::Rejected);
    }
}
