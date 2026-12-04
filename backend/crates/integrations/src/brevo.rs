//! Brevo transactional email (`POST /v3/smtp/email`): a dealership's own template by
//! `templateId`, or a platform email built from the CRM template (`send_html`).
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

/// A platform email: our Brevo account, the CRM template's own subject and body, sent in
/// the dealership's name. Platform email is charged from Credits (202612040001).
pub struct HtmlEmail<'a> {
    pub api_key: &'a str,
    pub recipient: &'a str,
    pub sender_email: &'a str,
    pub sender_name: &'a str,
    pub subject: &'a str,
    pub html: &'a str,
    pub tags: &'a [&'a str],
    pub idempotency_key: &'a str,
}

pub async fn send_html(
    client: &reqwest::Client,
    base_url: &str,
    email: &HtmlEmail<'_>,
) -> Result<String, SendFailure> {
    if !valid_email(email.recipient) {
        return Err(SendFailure::RecipientInvalid);
    }
    let response = client
        .post(format!("{}/smtp/email", base_url.trim_end_matches('/')))
        .header("api-key", email.api_key)
        .header("accept", "application/json")
        .header("idempotency-key", email.idempotency_key)
        .json(&html_payload(email))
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

/// The `POST /v3/smtp/email` body for a platform email.
pub fn html_payload(email: &HtmlEmail<'_>) -> Value {
    json!({
        "sender": { "email": email.sender_email.trim(), "name": email.sender_name.trim() },
        "to": [{ "email": email.recipient.trim() }],
        "subject": email.subject,
        "htmlContent": email.html,
        "tags": email.tags,
    })
}

/// The CRM template body as email HTML. `{{name}}` placeholders take the request's
/// variables; every value and the template text are HTML-escaped, so neither a variable
/// nor the stored body can add markup. Blank lines start a paragraph, single newlines are
/// line breaks. A placeholder with no value is left out.
pub fn render_html(body: &str, variables: &serde_json::Map<String, Value>) -> String {
    let filled = fill(body, variables, escape_html);
    let paragraphs: Vec<String> = filled
        .replace("\r\n", "\n")
        .split("\n\n")
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .map(|part| format!("<p>{}</p>", part.replace('\n', "<br>")))
        .collect();
    format!(
        "<!doctype html><html><body style=\"font-family:Arial,sans-serif;font-size:15px;\
         line-height:1.5;color:#111\">{}</body></html>",
        paragraphs.join("")
    )
}

/// The subject line with its placeholders filled, as plain text (no HTML).
pub fn render_subject(subject: &str, variables: &serde_json::Map<String, Value>) -> String {
    let filled = fill(subject, variables, |text| text.to_owned());
    let line: String = filled.split_whitespace().collect::<Vec<_>>().join(" ");
    line.chars().take(200).collect()
}

fn fill(
    text: &str,
    variables: &serde_json::Map<String, Value>,
    encode: impl Fn(&str) -> String,
) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find("{{") {
        out.push_str(&encode(&rest[..start]));
        let after = &rest[start + 2..];
        let Some(end) = after.find("}}") else {
            out.push_str(&encode(&rest[start..]));
            return out;
        };
        let key = after[..end].trim();
        if let Some(value) = variables.get(key) {
            let value = match value {
                Value::String(text) => text.clone(),
                Value::Null => String::new(),
                other => other.to_string(),
            };
            out.push_str(&encode(&value));
        }
        rest = &after[end + 2..];
    }
    out.push_str(&encode(rest));
    out
}

fn escape_html(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            other => out.push(other),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vars() -> serde_json::Map<String, Value> {
        json!({ "name": "Ravi <b>", "model": "City" })
            .as_object()
            .cloned()
            .unwrap_or_default()
    }

    #[test]
    fn renders_escaped_paragraphs() {
        let html = render_html(
            "Hi {{ name }},\nyour {{model}} is ready.\n\n<i>Thanks</i> {{missing}}",
            &vars(),
        );
        assert!(html.contains("<p>Hi Ravi &lt;b&gt;,<br>your City is ready.</p>"));
        assert!(html.contains("<p>&lt;i&gt;Thanks&lt;/i&gt;</p>"));
        assert!(!html.contains("<b>"));
    }

    #[test]
    fn an_open_placeholder_stays_text() {
        assert!(render_html("Total {{ amount", &vars()).contains("<p>Total {{ amount</p>"));
    }

    #[test]
    fn subject_is_one_plain_line() {
        assert_eq!(
            render_subject("Your {{model}}\n booking", &vars()),
            "Your City booking"
        );
        assert_eq!(render_subject(&"x".repeat(300), &vars()).len(), 200);
    }

    #[test]
    fn platform_payload_names_the_dealership() {
        let payload = html_payload(&HtmlEmail {
            api_key: "k",
            recipient: " ravi@example.in ",
            sender_email: "no-reply@dealercrm.in",
            sender_name: "Royal Honda",
            subject: "Hello",
            html: "<p>x</p>",
            tags: &["go-digital-crm"],
            idempotency_key: "i",
        });
        assert_eq!(payload["sender"]["name"], "Royal Honda");
        assert_eq!(payload["to"][0]["email"], "ravi@example.in");
        assert!(payload.get("templateId").is_none());
    }

    #[test]
    fn checks_addresses_like_the_ts_regex() {
        assert!(valid_email("ravi@example.in"));
        assert!(!valid_email("ravi@example"));
        assert!(!valid_email("ra vi@example.in"));
        assert!(!valid_email("@example.in"));
    }
}
