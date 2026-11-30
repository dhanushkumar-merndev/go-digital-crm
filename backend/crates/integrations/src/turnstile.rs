//! Cloudflare Turnstile server-side validation (`_shared/turnstile.ts`).
//! <https://developers.cloudflare.com/turnstile/get-started/server-side-validation/>
//! Tokens are single use and valid for 300 s, so the widget fetches a fresh one per submit.

use platform::outbound::ObservedSend;
use std::time::Duration;

use serde_json::{Map, Value};

pub const SITEVERIFY_URL: &str = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
pub const WEBSITE_CHAT_ACTION: &str = "website_chat";

/// Both keys from the environment, trimmed. Turnstile is on only when both are set.
#[derive(Debug, Clone, Default)]
pub struct TurnstileKeys {
    pub site_key: Option<String>,
    pub secret: Option<String>,
}

impl TurnstileKeys {
    pub fn from_env() -> Self {
        let read = |name: &str| {
            std::env::var(name)
                .ok()
                .map(|value| value.trim().to_owned())
                .filter(|value| !value.is_empty())
        };
        Self {
            site_key: read("TURNSTILE_SITE_KEY"),
            secret: read("TURNSTILE_SECRET_KEY"),
        }
    }

    /// `turnstileSiteKey()`: the site key the widget renders, only when both are set.
    pub fn public_site_key(&self) -> Option<&str> {
        self.secret.as_ref()?;
        self.site_key.as_deref()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    Passed { enforced: bool },
    Refused { code: &'static str },
}

pub struct Verify<'a> {
    pub keys: &'a TurnstileKeys,
    pub token: Option<&'a str>,
    pub remote_ip: Option<&'a str>,
    pub expected_action: &'a str,
    /// `PUBLIC_CRM_BASE_URL` / `APP_BASE_URL`: the token must come from the CRM's host.
    pub crm_base_url: Option<&'a str>,
    /// Sent so a retried siteverify call is not counted twice.
    pub idempotency_key: &'a str,
    /// The siteverify endpoint; the fakes replace it in tests.
    pub endpoint: &'a str,
}

/// `verifyTurnstile`.
pub async fn verify(http: &reqwest::Client, input: Verify<'_>) -> Outcome {
    let Some(secret) = input.keys.secret.as_deref() else {
        // Not configured: the widget renders no challenge and rate limits remain the guard.
        return Outcome::Passed { enforced: false };
    };
    if input.keys.public_site_key().is_none() {
        return Outcome::Passed { enforced: false };
    }
    let token = match input.token {
        Some(token) if !token.is_empty() && token.encode_utf16().count() <= 2048 => token,
        _ => {
            return Outcome::Refused {
                code: "CAPTCHA_REQUIRED",
            };
        }
    };
    let mut body = Map::new();
    body.insert("secret".into(), secret.into());
    body.insert("response".into(), token.into());
    body.insert("idempotency_key".into(), input.idempotency_key.into());
    if let Some(ip) = input.remote_ip {
        body.insert("remoteip".into(), ip.into());
    }
    let response = http
        .post(input.endpoint)
        .json(&Value::Object(body))
        .timeout(Duration::from_secs(5))
        .send_observed("turnstile")
        .await;
    let result: Value = match response {
        Ok(response) if response.status().is_success() => match response.json().await {
            Ok(value) => value,
            Err(_) => {
                return Outcome::Refused {
                    code: "CAPTCHA_UNAVAILABLE",
                };
            }
        },
        _ => {
            return Outcome::Refused {
                code: "CAPTCHA_UNAVAILABLE",
            };
        }
    };
    judge(&result, input.expected_action, input.crm_base_url)
}

/// The siteverify answer against the expected action and the CRM's hostname.
fn judge(result: &Value, expected_action: &str, crm_base_url: Option<&str>) -> Outcome {
    let refused = Outcome::Refused {
        code: "CAPTCHA_FAILED",
    };
    if result.get("success") != Some(&Value::Bool(true)) {
        return refused;
    }
    let text = |key: &str| {
        result
            .get(key)
            .and_then(Value::as_str)
            .filter(|v| !v.is_empty())
    };
    if let Some(action) = text("action")
        && action != expected_action
    {
        return refused;
    }
    if let (Some(base), Some(hostname)) = (crm_base_url.filter(|b| !b.is_empty()), text("hostname"))
    {
        // A malformed base URL is a deployment error; the token itself was valid.
        if let Ok(url) = reqwest::Url::parse(base)
            && url.host_str() != Some(hostname)
        {
            return refused;
        }
    }
    Outcome::Passed { enforced: true }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn siteverify_answers_are_judged_like_the_ts() {
        let pass = Outcome::Passed { enforced: true };
        let fail = Outcome::Refused {
            code: "CAPTCHA_FAILED",
        };
        let base = Some("https://crm.example.com/");
        assert_eq!(
            judge(&json!({ "success": true }), "website_chat", base),
            pass
        );
        assert_eq!(
            judge(&json!({ "success": false }), "website_chat", base),
            fail
        );
        assert_eq!(
            judge(
                &json!({ "success": true, "action": "other" }),
                "website_chat",
                base
            ),
            fail
        );
        assert_eq!(
            judge(
                &json!({ "success": true, "hostname": "evil.com" }),
                "website_chat",
                base
            ),
            fail
        );
        assert_eq!(
            judge(
                &json!({ "success": true, "hostname": "evil.com" }),
                "website_chat",
                Some("::")
            ),
            pass
        );
    }

    #[test]
    fn site_key_needs_both_keys() {
        let keys = TurnstileKeys {
            site_key: Some("site".into()),
            secret: None,
        };
        assert_eq!(keys.public_site_key(), None);
    }
}
