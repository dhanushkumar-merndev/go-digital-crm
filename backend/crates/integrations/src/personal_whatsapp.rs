//! The signed client for the personal WhatsApp gateway (`_shared/personal-whatsapp.ts`
//! `personalGateway`). Every request carries `x-gateway-timestamp`, `x-gateway-nonce` and
//! an HMAC-SHA256 over `method\npath\ntimestamp\nnonce\nbody` with the shared secret.
//!
//! Difference from the TS: an `http:` gateway URL is accepted when
//! `PERSONAL_WHATSAPP_ALLOW_INSECURE_HTTP=true`, for a gateway reached over the private
//! compose network rather than the internet. Without that flag only `https:` is used.

use platform::outbound::ObservedSend;
use std::time::Duration;

use reqwest::{Method, Url, redirect};
use serde_json::Value;

pub const NOT_CONFIGURED: &str = "PERSONAL_WHATSAPP_NOT_CONFIGURED";
pub const UNAVAILABLE: &str = "PERSONAL_WHATSAPP_GATEWAY_UNAVAILABLE";
/// What `personalError` made of a thrown error it did not recognise.
pub const REQUEST_FAILED: &str = "PERSONAL_WHATSAPP_REQUEST_FAILED";
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(25);

/// `/^PERSONAL_WHATSAPP_[A-Z_]+$/`
pub fn is_gateway_code(text: &str) -> bool {
    text.strip_prefix("PERSONAL_WHATSAPP_").is_some_and(|rest| {
        !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_uppercase() || b == b'_')
    })
}

/// `personalError`: a known code passes through, anything else is `REQUEST_FAILED`.
pub fn personal_error(message: &str) -> &str {
    if is_gateway_code(message)
        || matches!(
            message,
            "UNAUTHENTICATED" | "IDEMPOTENCY_PAYLOAD_MISMATCH" | "LEAD_CONTEXT_CHANGED"
        )
    {
        message
    } else {
        REQUEST_FAILED
    }
}

#[derive(Clone)]
pub struct PersonalGateway {
    http: reqwest::Client,
    base: Url,
    secret: String,
}

impl PersonalGateway {
    /// Reads `PERSONAL_WHATSAPP_GATEWAY_URL` and `PERSONAL_WHATSAPP_SIGNING_SECRET`.
    /// `Err` is the code the TS threw.
    pub fn from_env() -> Result<Self, &'static str> {
        let base = std::env::var("PERSONAL_WHATSAPP_GATEWAY_URL").unwrap_or_default();
        let secret = std::env::var("PERSONAL_WHATSAPP_SIGNING_SECRET").unwrap_or_default();
        let insecure =
            std::env::var("PERSONAL_WHATSAPP_ALLOW_INSECURE_HTTP").as_deref() == Ok("true");
        Self::new(&base, &secret, insecure)
    }

    pub fn new(base: &str, secret: &str, allow_http: bool) -> Result<Self, &'static str> {
        if base.is_empty() || secret.is_empty() || secret.encode_utf16().count() < 32 {
            return Err(NOT_CONFIGURED);
        }
        // `new URL(base)` threw a TypeError, which `personalError` turned into this.
        let url = Url::parse(base).map_err(|_| REQUEST_FAILED)?;
        let scheme_ok = url.scheme() == "https" || (allow_http && url.scheme() == "http");
        if !scheme_ok
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
            || url.path() != "/"
        {
            return Err(NOT_CONFIGURED);
        }
        let http = reqwest::Client::builder()
            .user_agent("gdm-crm/1.0")
            .redirect(redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .build()
            .map_err(|_| NOT_CONFIGURED)?;
        Ok(Self {
            http,
            base: url,
            secret: secret.to_owned(),
        })
    }

    /// The signature over the exact body sent.
    fn signature(
        &self,
        method: &str,
        path: &str,
        timestamp: &str,
        nonce: &str,
        body: &str,
    ) -> String {
        platform::crypto::hmac_sha256_hex(
            self.secret.as_bytes(),
            [method, path, timestamp, nonce, body].join("\n").as_bytes(),
        )
    }

    /// `personalGateway(method, path, data, timeout)`. `Err` is the error code.
    pub async fn call(
        &self,
        method: Method,
        path: &str,
        data: &Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        let mut url = self.base.clone();
        url.set_path(path);
        let body = serde_json::to_string(data).map_err(|_| REQUEST_FAILED.to_owned())?;
        let timestamp = chrono::Utc::now().timestamp_millis().to_string();
        let nonce = uuid::Uuid::new_v4().to_string();
        let signature = self.signature(method.as_str(), path, &timestamp, &nonce, &body);
        let mut request = self
            .http
            .request(method.clone(), url)
            .timeout(timeout)
            .header("content-type", "application/json")
            .header("x-gateway-timestamp", &timestamp)
            .header("x-gateway-nonce", &nonce)
            .header("x-gateway-signature", signature);
        if method != Method::GET {
            request = request.body(body);
        }
        let failed = || REQUEST_FAILED.to_owned();
        let response = request
            .send_observed("personal-whatsapp")
            .await
            .map_err(|_| failed())?;
        let status = response.status();
        // `redirect: 'error'` made fetch throw on any redirect.
        if status.is_redirection() {
            return Err(failed());
        }
        let text = response.text().await.map_err(|_| failed())?;
        let result: Value = serde_json::from_str(&text).map_err(|_| failed())?;
        if !status.is_success() {
            return Err(result
                .get("error")
                .and_then(Value::as_str)
                .filter(|code| is_gateway_code(code))
                .unwrap_or(UNAVAILABLE)
                .to_owned());
        }
        Ok(result)
    }

    /// `checkPersonalGateway`: `GET /health` answering `{ ok: true }` within 4 s.
    pub async fn healthy(&self) -> bool {
        matches!(
            self.call(Method::GET, "/health", &Value::Object(Default::default()), Duration::from_secs(4))
                .await,
            Ok(result) if result.get("ok") == Some(&Value::Bool(true))
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &str = "0123456789abcdef0123456789abcdef";

    #[test]
    fn configuration_rules() {
        assert!(PersonalGateway::new("https://gw.example/", SECRET, false).is_ok());
        assert_eq!(
            PersonalGateway::new("https://gw.example/", "short", false).err(),
            Some(NOT_CONFIGURED)
        );
        assert_eq!(
            PersonalGateway::new("http://gw.example/", SECRET, false).err(),
            Some(NOT_CONFIGURED)
        );
        assert!(PersonalGateway::new("http://gw.example/", SECRET, true).is_ok());
        assert_eq!(
            PersonalGateway::new("https://gw.example/x", SECRET, false).err(),
            Some(NOT_CONFIGURED)
        );
        assert_eq!(
            PersonalGateway::new("https://u:p@gw.example/", SECRET, false).err(),
            Some(NOT_CONFIGURED)
        );
        assert_eq!(
            PersonalGateway::new("https://gw.example/?a=1", SECRET, false).err(),
            Some(NOT_CONFIGURED)
        );
        assert_eq!(
            PersonalGateway::new("not a url", SECRET, false).err(),
            Some(REQUEST_FAILED)
        );
    }

    #[test]
    fn signature_matches_the_gateway_formula() {
        let gateway = PersonalGateway::new("https://gw.example/", SECRET, false).unwrap();
        let expected = platform::crypto::hmac_sha256_hex(
            SECRET.as_bytes(),
            b"POST\n/v1/history\n1700000000000\nn-1\n{\"a\":1}",
        );
        assert_eq!(
            gateway.signature("POST", "/v1/history", "1700000000000", "n-1", "{\"a\":1}"),
            expected
        );
    }

    #[test]
    fn error_codes() {
        assert!(is_gateway_code("PERSONAL_WHATSAPP_CAPACITY"));
        assert!(!is_gateway_code("PERSONAL_WHATSAPP_"));
        assert!(!is_gateway_code("PERSONAL_WHATSAPP_bad"));
        assert_eq!(
            personal_error("LEAD_CONTEXT_CHANGED"),
            "LEAD_CONTEXT_CHANGED"
        );
        assert_eq!(personal_error("boom"), REQUEST_FAILED);
    }
}
