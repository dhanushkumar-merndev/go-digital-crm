//! Brevo transactional template email (`POST /v3/smtp/email` with `templateId`).
//! Plain auth mail goes through `email::BrevoSender`; this is the business path that
//! sends a dealership's approved Brevo template with its params.

use platform::outbound::ObservedSend;
use std::time::Duration;

use serde_json::{Value, json};

/// Why a send failed; each caller maps it to its stored codes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendFailure {
    RecipientInvalid,
    Network,
    RateLimited,
    Rejected,
}

pub struct TemplateEmail<'a> {
    pub api_key: &'a str,
    pub recipient: &'a str,
    pub template_id: i64,
    pub params: &'a Value,
    pub tags: &'a [&'a str],
    /// Brevo drops a repeat of the same key, so a retried job never sends twice.
    pub idempotency_key: &'a str,
}

pub fn valid_email(value: &str) -> bool {
    let value = value.trim();
    let Some((local, domain)) = value.split_once('@') else {
        return false;
    };
    !local.is_empty()
        && !value.chars().any(char::is_whitespace)
        && !domain.contains('@')
        && domain
            .split_once('.')
            .is_some_and(|(host, tld)| !host.is_empty() && !tld.is_empty())
}

pub async fn send_template(
    client: &reqwest::Client,
    base_url: &str,
    email: &TemplateEmail<'_>,
) -> Result<String, SendFailure> {
    if !valid_email(email.recipient) {
        return Err(SendFailure::RecipientInvalid);
    }
    let response = client
        .post(format!("{}/smtp/email", base_url.trim_end_matches('/')))
        .header("api-key", email.api_key)
        .header("accept", "application/json")
        .header("idempotency-key", email.idempotency_key)
        .json(&json!({
            "to": [{ "email": email.recipient.trim() }],
            "templateId": email.template_id,
            "params": email.params,
            "tags": email.tags,
        }))
        .timeout(Duration::from_secs(30))
        .send_observed("brevo")
        .await
        .map_err(|_| SendFailure::Network)?;
    let status = response.status();
    let payload: Value = response.json().await.unwrap_or(Value::Null);
    match payload.get("messageId").and_then(Value::as_str) {
        Some(id) if status.is_success() => Ok(id.to_owned()),
        _ if status.as_u16() == 429 => Err(SendFailure::RateLimited),
        _ => Err(SendFailure::Rejected),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_addresses_like_the_ts_regex() {
        assert!(valid_email("ravi@example.in"));
        assert!(!valid_email("ravi@example"));
        assert!(!valid_email("ra vi@example.in"));
        assert!(!valid_email("@example.in"));
    }
}
