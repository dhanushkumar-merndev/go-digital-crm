//! Email adapters behind `platform::email::EmailSender`.
//!
//! - Brevo transactional API in production (`BREVO_API_KEY`).
//! - Mailpit's send API locally (`MAILPIT_URL`), so nothing leaves the machine.
//! - In-memory when neither is set.

use platform::outbound::ObservedSend;
use std::sync::Arc;
use std::time::Duration;

use futures::future::BoxFuture;
use platform::email::{EmailError, EmailSender, MemoryEmailSender, OutgoingEmail, SentEmail};
use serde_json::{Value, json};

#[derive(Debug, Clone)]
pub struct Sender {
    pub email: String,
    pub name: String,
}

pub struct BrevoSender {
    client: reqwest::Client,
    api_key: String,
    base_url: String,
    from: Sender,
}

impl BrevoSender {
    pub fn new(client: reqwest::Client, api_key: String, from: Sender) -> Self {
        Self {
            client,
            api_key,
            base_url: "https://api.brevo.com/v3".into(),
            from,
        }
    }

    pub fn with_base_url(mut self, base_url: impl Into<String>) -> Self {
        self.base_url = base_url.into();
        self
    }
}

impl EmailSender for BrevoSender {
    fn send<'a>(
        &'a self,
        email: &'a OutgoingEmail,
    ) -> BoxFuture<'a, Result<SentEmail, EmailError>> {
        Box::pin(async move {
            let body = json!({
                "sender": { "email": self.from.email, "name": self.from.name },
                "to": [{ "email": email.to }],
                "subject": email.subject,
                "htmlContent": email.html,
                "textContent": email.text,
                "tags": [email.tag],
            });
            let response = self
                .client
                .post(format!("{}/smtp/email", self.base_url))
                .header("api-key", &self.api_key)
                .header("accept", "application/json")
                .json(&body)
                .timeout(Duration::from_secs(15))
                .send_observed("brevo")
                .await
                .map_err(|error| EmailError::Unavailable(sanitize(&error.to_string())))?;
            let status = response.status();
            let payload: Value = response.json().await.unwrap_or(Value::Null);
            if status.is_success() {
                return Ok(SentEmail {
                    provider_message_id: payload
                        .get("messageId")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                });
            }
            let message = payload
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("request failed");
            let detail = format!("brevo {status}: {}", sanitize(message));
            if status.is_server_error() || status.as_u16() == 429 {
                Err(EmailError::Unavailable(detail))
            } else {
                Err(EmailError::Rejected(detail))
            }
        })
    }
}

pub struct MailpitSender {
    client: reqwest::Client,
    base_url: String,
    from: Sender,
}

impl MailpitSender {
    pub fn new(client: reqwest::Client, base_url: impl Into<String>, from: Sender) -> Self {
        Self {
            client,
            base_url: base_url.into(),
            from,
        }
    }
}

impl EmailSender for MailpitSender {
    fn send<'a>(
        &'a self,
        email: &'a OutgoingEmail,
    ) -> BoxFuture<'a, Result<SentEmail, EmailError>> {
        Box::pin(async move {
            let body = json!({
                "From": { "Email": self.from.email, "Name": self.from.name },
                "To": [{ "Email": email.to }],
                "Subject": email.subject,
                "HTML": email.html,
                "Text": email.text,
                "Tags": [email.tag],
            });
            let response = self
                .client
                .post(format!(
                    "{}/api/v1/send",
                    self.base_url.trim_end_matches('/')
                ))
                .json(&body)
                .timeout(Duration::from_secs(10))
                .send_observed("mailpit")
                .await
                .map_err(|error| EmailError::Unavailable(error.to_string()))?;
            if !response.status().is_success() {
                return Err(EmailError::Rejected(format!(
                    "mailpit {}",
                    response.status()
                )));
            }
            let payload: Value = response.json().await.unwrap_or(Value::Null);
            Ok(SentEmail {
                provider_message_id: payload.get("ID").and_then(Value::as_str).map(str::to_owned),
            })
        })
    }
}

/// Provider messages can echo request data; keep them short and single-line.
fn sanitize(message: &str) -> String {
    message
        .chars()
        .filter(|c| !c.is_control())
        .take(200)
        .collect()
}

/// Picks the adapter from configuration: Brevo, then Mailpit, then in-memory.
pub fn from_config(
    client: reqwest::Client,
    brevo_api_key: Option<String>,
    mailpit_url: Option<String>,
    from: Sender,
) -> Arc<dyn EmailSender> {
    if let Some(key) = brevo_api_key.filter(|key| !key.is_empty()) {
        tracing::info!("email: brevo");
        // The same base URL setting the worker and the functions read, so a stress run
        // with a fake Brevo never sends login mail to the real one.
        let sender = BrevoSender::new(client, key, from);
        return match std::env::var("BREVO_API_URL")
            .ok()
            .filter(|url| !url.trim().is_empty())
        {
            Some(url) => Arc::new(sender.with_base_url(url.trim().trim_end_matches('/'))),
            None => Arc::new(sender),
        };
    }
    if let Some(url) = mailpit_url.filter(|url| !url.is_empty()) {
        tracing::info!(%url, "email: mailpit");
        return Arc::new(MailpitSender::new(client, url, from));
    }
    tracing::warn!("email: no provider configured, messages are kept in memory only");
    Arc::new(MemoryEmailSender::default())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_provider_messages() {
        assert_eq!(sanitize("bad\nkey\u{0}"), "badkey");
        assert_eq!(sanitize(&"x".repeat(500)).len(), 200);
    }
}
