//! Firebase Cloud Messaging HTTP v1: one web push per registered browser token.
//!
//! - Auth: a service account signs a JWT (RS256, scope `firebase.messaging`) that Google's
//!   token endpoint exchanges for an access token (OAuth 2.0 JWT bearer grant). The token
//!   is cached until five minutes before it expires.
//! - Send: `POST {api}/v1/projects/{project}/messages:send` with `message.token`, a
//!   `notification` (title, body), `webpush.fcm_options.link` and string `data`.
//! - Only `UNREGISTERED` (HTTP 404) means the token is dead; the caller revokes it. Every
//!   other failure is a safe code and the token is kept.
//!
//! Configured by FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY (the
//! service account's PKCS#8 PEM; `\n` escapes are accepted). Unset means push is off.
//! FCM_API_BASE_URL and GOOGLE_OAUTH_TOKEN_URL point tests at fakes.

use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use platform::config::optional;
use platform::outbound::ObservedSend;
use reqwest::Client;
use ring::rand::SystemRandom;
use ring::signature::{RSA_PKCS1_SHA256, RsaKeyPair};
use serde_json::{Value, json};
use tokio::sync::Mutex;

const SCOPE: &str = "https://www.googleapis.com/auth/firebase.messaging";
const TIMEOUT: Duration = Duration::from_secs(15);
/// FCM rejects payloads over 4 KB; titles and bodies are trimmed well under that.
const TITLE_MAX: usize = 120;
const BODY_MAX: usize = 400;

pub struct Fcm {
    project_id: String,
    client_email: String,
    key: RsaKeyPair,
    api_base: String,
    token_url: String,
    cached: Mutex<Option<(String, Instant)>>,
}

impl std::fmt::Debug for Fcm {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Fcm")
            .field("project_id", &self.project_id)
            .finish_non_exhaustive()
    }
}

/// One push to one browser.
#[derive(Debug, Clone)]
pub struct Push<'a> {
    pub title: &'a str,
    pub body: &'a str,
    /// Absolute https URL opened when the notification is clicked.
    pub link: &'a str,
    pub notification_id: &'a str,
    pub event_type: &'a str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SendError {
    /// The token is no longer valid; stop sending to it.
    Unregistered,
    /// A safe code; the token is kept.
    Failed(String),
}

fn clip(value: &str, max: usize) -> String {
    let value = value.trim();
    if value.chars().count() <= max {
        return value.to_owned();
    }
    let mut clipped: String = value.chars().take(max - 1).collect();
    clipped.push('…');
    clipped
}

/// The DER bytes of a PKCS#8 PEM private key.
fn pem_to_der(pem: &str) -> Option<Vec<u8>> {
    let pem = pem.replace("\\n", "\n");
    let body: String = pem
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with("-----"))
        .collect();
    STANDARD.decode(body).ok()
}

impl Fcm {
    /// Push is off unless all three settings are present and the key parses.
    pub fn from_env() -> Option<Self> {
        let project_id = optional("FIREBASE_PROJECT_ID")?;
        let client_email = optional("FIREBASE_CLIENT_EMAIL")?;
        let private_key = optional("FIREBASE_PRIVATE_KEY")?;
        let fcm = Self::new(&project_id, &client_email, &private_key);
        if fcm.is_none() {
            tracing::warn!("FIREBASE_PRIVATE_KEY is not a PKCS#8 RSA key; web push is off");
        }
        let mut fcm = fcm?;
        if let Some(base) = optional("FCM_API_BASE_URL") {
            fcm.api_base = base.trim_end_matches('/').to_owned();
        }
        if let Some(url) = optional("GOOGLE_OAUTH_TOKEN_URL") {
            fcm.token_url = url;
        }
        Some(fcm)
    }

    pub fn new(project_id: &str, client_email: &str, private_key_pem: &str) -> Option<Self> {
        let project_ok = !project_id.is_empty()
            && project_id
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
        if !project_ok || !client_email.contains('@') {
            return None;
        }
        let key = RsaKeyPair::from_pkcs8(&pem_to_der(private_key_pem)?).ok()?;
        Some(Self {
            project_id: project_id.to_owned(),
            client_email: client_email.to_owned(),
            key,
            api_base: "https://fcm.googleapis.com".into(),
            token_url: "https://oauth2.googleapis.com/token".into(),
            cached: Mutex::new(None),
        })
    }

    #[cfg(test)]
    fn with_endpoints(mut self, api_base: &str, token_url: &str) -> Self {
        self.api_base = api_base.to_owned();
        self.token_url = token_url.to_owned();
        self
    }

    fn assertion(&self) -> Result<String, String> {
        let now = chrono::Utc::now().timestamp();
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"RS256","typ":"JWT"}"#);
        let claims = URL_SAFE_NO_PAD.encode(
            json!({
                "iss": self.client_email,
                "scope": SCOPE,
                "aud": self.token_url,
                "iat": now,
                "exp": now + 3600,
            })
            .to_string(),
        );
        let signing_input = format!("{header}.{claims}");
        let mut signature = vec![0; self.key.public().modulus_len()];
        self.key
            .sign(
                &RSA_PKCS1_SHA256,
                &SystemRandom::new(),
                signing_input.as_bytes(),
                &mut signature,
            )
            .map_err(|_| "FCM_SIGNING_FAILED".to_owned())?;
        Ok(format!(
            "{signing_input}.{}",
            URL_SAFE_NO_PAD.encode(signature)
        ))
    }

    async fn access_token(&self, http: &Client) -> Result<String, String> {
        let mut cached = self.cached.lock().await;
        if let Some((token, until)) = cached.as_ref()
            && Instant::now() < *until
        {
            return Ok(token.clone());
        }
        let assertion = self.assertion()?;
        let mut form = reqwest::Url::parse("form:").expect("static URL");
        form.query_pairs_mut().extend_pairs([
            ("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer"),
            ("assertion", assertion.as_str()),
        ]);
        let response = http
            .post(&self.token_url)
            .header("content-type", "application/x-www-form-urlencoded")
            .body(form.query().unwrap_or_default().to_owned())
            .timeout(TIMEOUT)
            .send_observed("fcm")
            .await
            .map_err(|_| "FCM_UNAVAILABLE".to_owned())?;
        if !response.status().is_success() {
            return Err("FCM_AUTH_FAILED".into());
        }
        let body: Value = response
            .json()
            .await
            .map_err(|_| "FCM_AUTH_FAILED".to_owned())?;
        let token = body
            .get("access_token")
            .and_then(Value::as_str)
            .filter(|token| !token.is_empty())
            .ok_or_else(|| "FCM_AUTH_FAILED".to_owned())?
            .to_owned();
        let lifetime = body
            .get("expires_in")
            .and_then(Value::as_u64)
            .unwrap_or(3600);
        let until = Instant::now() + Duration::from_secs(lifetime.saturating_sub(300).max(60));
        *cached = Some((token.clone(), until));
        Ok(token)
    }

    pub async fn send(&self, http: &Client, token: &str, push: &Push<'_>) -> Result<(), SendError> {
        let access = self.access_token(http).await.map_err(SendError::Failed)?;
        let title = clip(push.title, TITLE_MAX);
        let body = clip(push.body, BODY_MAX);
        let message = json!({ "message": {
            "token": token,
            "notification": { "title": title, "body": body },
            "data": {
                "notification_id": push.notification_id,
                "event_type": push.event_type,
                "url": push.link,
                "title": title,
                "body": body,
            },
            "webpush": {
                "fcm_options": { "link": push.link },
                "notification": { "icon": "/icon.png", "tag": push.notification_id },
            },
        }});
        let response = http
            .post(format!(
                "{}/v1/projects/{}/messages:send",
                self.api_base, self.project_id
            ))
            .bearer_auth(&access)
            .json(&message)
            .timeout(TIMEOUT)
            .send_observed("fcm")
            .await
            .map_err(|_| SendError::Failed("FCM_UNAVAILABLE".into()))?;
        let status = response.status().as_u16();
        if (200..300).contains(&status) {
            return Ok(());
        }
        if status == 401 {
            // A stale cached access token: drop it so the next send signs a new one.
            *self.cached.lock().await = None;
        }
        let body: Value = response.json().await.unwrap_or(Value::Null);
        let unregistered = body
            .pointer("/error/details")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .any(|detail| detail.get("errorCode").and_then(Value::as_str) == Some("UNREGISTERED"));
        if status == 404 || unregistered {
            return Err(SendError::Unregistered);
        }
        Err(SendError::Failed(
            match status {
                401 | 403 => "FCM_AUTH_FAILED",
                429 => "FCM_RATE_LIMITED",
                500..=599 => "FCM_UNAVAILABLE",
                _ => "FCM_REJECTED",
            }
            .into(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::Router;
    use axum::http::{HeaderMap, StatusCode};
    use axum::response::IntoResponse;
    use axum::routing::post;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// A throwaway 2048-bit RSA key generated for these tests only (PKCS#8 DER, base64,
    /// stored without PEM armour so secret scanners do not flag a fixture).
    const TEST_KEY_B64: &str = include_str!("../tests/fixtures/fcm-test-key.b64");

    fn test_key() -> String {
        format!("-----BEGIN PRIVATE KEY-----\n{TEST_KEY_B64}\n-----END PRIVATE KEY-----\n")
    }

    #[test]
    fn rejects_bad_settings() {
        let key = test_key();
        assert!(Fcm::new("my-project", "svc@example.iam.gserviceaccount.com", &key).is_some());
        assert!(Fcm::new("My Project", "svc@x", &key).is_none());
        assert!(Fcm::new("p", "no-at-sign", &key).is_none());
        assert!(Fcm::new("p", "svc@x", "not a key").is_none());
        let escaped = key.replace('\n', "\\n");
        assert!(Fcm::new("p", "svc@x", &escaped).is_some());
        assert_eq!(clip("  abc  ", 5), "abc");
        assert_eq!(clip("abcdef", 4), "abc…");
    }

    #[tokio::test]
    async fn signs_once_sends_and_reports_dead_tokens() {
        let token_calls = Arc::new(AtomicUsize::new(0));
        let counter = token_calls.clone();
        let app = Router::new()
            .route(
                "/token",
                post(move |body: String| {
                    let counter = counter.clone();
                    async move {
                        counter.fetch_add(1, Ordering::SeqCst);
                        assert!(body.contains(
                            "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer"
                        ));
                        let jwt = body.split("assertion=").nth(1).unwrap_or_default();
                        assert_eq!(jwt.split('.').count(), 3, "{jwt}");
                        axum::Json(json!({ "access_token": "ya29.test", "expires_in": 3599 }))
                    }
                }),
            )
            .route(
                "/v1/projects/my-project/messages:send",
                post(|headers: HeaderMap, body: String| async move {
                    assert_eq!(
                        headers.get("authorization").and_then(|v| v.to_str().ok()),
                        Some("Bearer ya29.test")
                    );
                    let message: Value = serde_json::from_str(&body).unwrap();
                    match message.pointer("/message/token").and_then(Value::as_str) {
                        Some("dead-token") => (
                            StatusCode::NOT_FOUND,
                            axum::Json(json!({ "error": { "status": "NOT_FOUND", "details": [
                                { "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError",
                                  "errorCode": "UNREGISTERED" }
                            ]}})),
                        )
                            .into_response(),
                        Some("busy-token") => StatusCode::TOO_MANY_REQUESTS.into_response(),
                        _ => {
                            assert_eq!(
                                message.pointer("/message/webpush/fcm_options/link"),
                                Some(&json!("https://crm.example/?open=lead:1"))
                            );
                            assert_eq!(
                                message.pointer("/message/data/event_type"),
                                Some(&json!("LEAD_SLA_BREACHED"))
                            );
                            axum::Json(json!({ "name": "projects/my-project/messages/1" }))
                                .into_response()
                        }
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await });

        let fcm = Fcm::new(
            "my-project",
            "svc@example.iam.gserviceaccount.com",
            &test_key(),
        )
        .unwrap()
        .with_endpoints(&base, &format!("{base}/token"));
        let http = Client::new();
        let push = Push {
            title: "Lead waiting",
            body: "Ravi Kumar has not been called",
            link: "https://crm.example/?open=lead:1",
            notification_id: "n1",
            event_type: "LEAD_SLA_BREACHED",
        };
        assert_eq!(fcm.send(&http, "good-token", &push).await, Ok(()));
        assert_eq!(
            fcm.send(&http, "dead-token", &push).await,
            Err(SendError::Unregistered)
        );
        assert_eq!(
            fcm.send(&http, "busy-token", &push).await,
            Err(SendError::Failed("FCM_RATE_LIMITED".into()))
        );
        assert_eq!(
            token_calls.load(Ordering::SeqCst),
            1,
            "access token is cached"
        );
    }
}
