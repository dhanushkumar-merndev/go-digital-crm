//! OAuth for the social publishing providers.
//!
//! - LinkedIn: authorization code with the client secret; the connection is the first
//!   organization page the person administers (`organizationAcls`, role ADMINISTRATOR).
//!   Tokens last about 60 days; a refresh token is used when LinkedIn issued one, otherwise
//!   the dealership reconnects.
//! - X: authorization code with PKCE (S256) and HTTP Basic client authentication; tokens
//!   last two hours and refresh with `offline.access`.
//! - YouTube signs in through Google (the parent module); only the channel lookup is here.

use super::{
    Code, Config, Credential, OAuthClient, Provider, Value, expires_in, form_post, json, param,
    set, text, truthy,
};
use crate::js;
use chrono::Utc;

/// `Linkedin-Version` and Rest.li 2.0, which every `/rest` call needs.
pub(crate) fn linkedin_request(
    request: reqwest::RequestBuilder,
    access_token: &str,
    api_version: &str,
) -> reqwest::RequestBuilder {
    request
        .bearer_auth(access_token)
        .header("Linkedin-Version", api_version)
        .header("X-Restli-Protocol-Version", "2.0.0")
}

impl OAuthClient<'_> {
    pub(super) fn social_authorization_url(
        &self,
        provider: Provider,
        config: &Config,
        state: &str,
        redirect_uri: &str,
        code_challenge: &str,
    ) -> Result<String, Code> {
        if provider == Provider::LinkedIn {
            return Ok(self
                .url(
                    &self.endpoints.linkedin_www,
                    "/oauth/v2/authorization",
                    &[
                        ("response_type", "code"),
                        ("client_id", &config.client_id),
                        ("redirect_uri", redirect_uri),
                        ("state", state),
                        ("scope", &config.scopes),
                    ],
                )?
                .to_string());
        }
        Ok(self
            .url(
                &self.endpoints.x_www,
                "/i/oauth2/authorize",
                &[
                    ("response_type", "code"),
                    ("client_id", &config.client_id),
                    ("redirect_uri", redirect_uri),
                    ("state", state),
                    ("scope", &config.scopes),
                    ("code_challenge", code_challenge),
                    ("code_challenge_method", "S256"),
                ],
            )?
            .to_string())
    }

    pub(super) async fn social_exchange(
        &self,
        provider: Provider,
        config: &Config,
        code: &str,
        redirect_uri: &str,
        code_verifier: Option<&str>,
    ) -> Result<Credential, Code> {
        let token = if provider == Provider::LinkedIn {
            self.json(
                form_post(
                    self.http,
                    &format!("{}/oauth/v2/accessToken", self.endpoints.linkedin_www),
                    &[
                        ("grant_type", "authorization_code"),
                        ("code", code),
                        ("redirect_uri", redirect_uri),
                        ("client_id", &config.client_id),
                        ("client_secret", &config.client_secret),
                    ],
                ),
                "LINKEDIN_TOKEN_EXCHANGE_FAILED",
            )
            .await?
        } else {
            let verifier = code_verifier
                .filter(|v| !v.is_empty())
                .ok_or_else(|| "X_TOKEN_EXCHANGE_FAILED".to_owned())?;
            self.json(
                form_post(
                    self.http,
                    &format!("{}/2/oauth2/token", self.endpoints.x_api),
                    &[
                        ("grant_type", "authorization_code"),
                        ("code", code),
                        ("redirect_uri", redirect_uri),
                        ("code_verifier", verifier),
                        ("client_id", &config.client_id),
                    ],
                )
                .basic_auth(&config.client_id, Some(&config.client_secret)),
                "X_TOKEN_EXCHANGE_FAILED",
            )
            .await?
        };
        let token = token.as_object().cloned().unwrap_or_default();
        let access_token = param(&token, "access_token");
        let (account_id, label) = if provider == Provider::LinkedIn {
            self.linkedin_page(&access_token, &config.api_version)
                .await?
        } else {
            self.x_profile(&access_token).await?
        };
        let mut credential = Credential::new();
        set(
            &mut credential,
            "access_token",
            token.get("access_token").cloned(),
        );
        set(
            &mut credential,
            "refresh_token",
            token.get("refresh_token").cloned(),
        );
        set(
            &mut credential,
            "granted_scope",
            token.get("scope").cloned(),
        );
        set(
            &mut credential,
            "expires_at",
            expires_in(token.get("expires_in")).map(Value::from),
        );
        set(
            &mut credential,
            "external_account_id",
            Some(Value::from(account_id)),
        );
        set(
            &mut credential,
            "external_account_label",
            Some(Value::from(label)),
        );
        Ok(credential)
    }

    /// The first approved ADMINISTRATOR page: `(urn:li:organization:N, page name)`.
    async fn linkedin_page(
        &self,
        access_token: &str,
        api_version: &str,
    ) -> Result<(String, String), Code> {
        const FAILED: &str = "LINKEDIN_PAGE_LOOKUP_FAILED";
        let url = self.url(
            &self.endpoints.linkedin_api,
            "/rest/organizationAcls",
            &[
                ("q", "roleAssignee"),
                ("role", "ADMINISTRATOR"),
                ("state", "APPROVED"),
            ],
        )?;
        let acls = self
            .json(
                linkedin_request(self.get(url), access_token, api_version),
                FAILED,
            )
            .await?;
        let urn = acls
            .get("elements")
            .and_then(Value::as_array)
            .and_then(|elements| {
                elements.iter().find_map(|element| {
                    element
                        .get("organization")
                        .or_else(|| element.get("organizationTarget"))
                        .and_then(Value::as_str)
                        .filter(|urn| urn.starts_with("urn:li:organization:"))
                })
            })
            .ok_or_else(|| "LINKEDIN_NO_ADMIN_PAGE".to_owned())?
            .to_owned();
        let id = urn.trim_start_matches("urn:li:organization:");
        // The name is only a label: a failed lookup keeps the connection.
        let name = match self.url(
            &self.endpoints.linkedin_api,
            &format!("/rest/organizations/{id}"),
            &[],
        ) {
            Ok(url) => self
                .json(
                    linkedin_request(self.get(url), access_token, api_version),
                    FAILED,
                )
                .await
                .ok()
                .and_then(|page| {
                    page.get("localizedName")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                }),
            Err(_) => None,
        };
        let label = name.unwrap_or_else(|| format!("LinkedIn page {id}"));
        Ok((urn, label))
    }

    /// `(user id, @username)` of the signed-in X account.
    async fn x_profile(&self, access_token: &str) -> Result<(String, String), Code> {
        let me = self
            .json(
                self.http
                    .get(format!("{}/2/users/me", self.endpoints.x_api))
                    .bearer_auth(access_token),
                "X_PROFILE_LOOKUP_FAILED",
            )
            .await?;
        let data = me.get("data").cloned().unwrap_or(Value::Null);
        let id = data
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .ok_or_else(|| "X_PROFILE_LOOKUP_FAILED".to_owned())?;
        let label = data
            .get("username")
            .and_then(Value::as_str)
            .map_or_else(|| "X account".to_owned(), |name| format!("@{name}"));
        Ok((id.to_owned(), label))
    }

    /// `(channel id, channel title)` of the YouTube channel the Google account owns.
    pub(super) async fn youtube_channel(
        &self,
        access_token: &str,
    ) -> Result<(String, String), Code> {
        let url = self.url(
            &self.endpoints.youtube_api,
            "/youtube/v3/channels",
            &[("part", "snippet"), ("mine", "true")],
        )?;
        let body = self
            .json(
                self.get(url).bearer_auth(access_token),
                "YOUTUBE_CHANNEL_LOOKUP_FAILED",
            )
            .await?;
        let channel = body
            .get("items")
            .and_then(Value::as_array)
            .and_then(|items| items.first())
            .ok_or_else(|| "YOUTUBE_NO_CHANNEL".to_owned())?;
        let id = channel
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .ok_or_else(|| "YOUTUBE_NO_CHANNEL".to_owned())?;
        let title = channel
            .pointer("/snippet/title")
            .and_then(Value::as_str)
            .unwrap_or("YouTube channel");
        Ok((id.to_owned(), title.to_owned()))
    }

    pub(super) async fn social_test(
        &self,
        provider: Provider,
        credential: &Credential,
    ) -> Result<(Value, Value), Code> {
        let token = param(credential, "access_token");
        let (id, label) = match provider {
            Provider::LinkedIn => {
                let config = super::configuration(provider)?;
                self.linkedin_page(&token, &config.api_version).await?
            }
            Provider::X => self.x_profile(&token).await?,
            _ => self.youtube_channel(&token).await?,
        };
        Ok((json!(id), json!(label)))
    }

    /// Refreshes within 5 minutes of expiry. Without a refresh token (LinkedIn issues one
    /// only to some apps) an expired token means reconnecting.
    pub(super) async fn social_refresh(
        &self,
        provider: Provider,
        credential: Credential,
    ) -> Result<(Credential, bool), Code> {
        let expires_at = text(&credential, "expires_at")
            .and_then(js::parse_date)
            .map_or(i64::MAX, |at| at.timestamp_millis());
        if expires_at > Utc::now().timestamp_millis() + 5 * 60_000 {
            return Ok((credential, false));
        }
        let reconnect = if provider == Provider::LinkedIn {
            "LINKEDIN_RECONNECT_REQUIRED"
        } else {
            "X_RECONNECT_REQUIRED"
        };
        if !truthy(credential.get("refresh_token")) {
            return Err(reconnect.into());
        }
        let config = super::configuration(provider)?;
        self.refresh_with(provider, &config, credential, reconnect)
            .await
    }

    async fn refresh_with(
        &self,
        provider: Provider,
        config: &Config,
        credential: Credential,
        reconnect: &str,
    ) -> Result<(Credential, bool), Code> {
        let refresh_token = param(&credential, "refresh_token");
        let request = if provider == Provider::LinkedIn {
            form_post(
                self.http,
                &format!("{}/oauth/v2/accessToken", self.endpoints.linkedin_www),
                &[
                    ("grant_type", "refresh_token"),
                    ("refresh_token", &refresh_token),
                    ("client_id", &config.client_id),
                    ("client_secret", &config.client_secret),
                ],
            )
        } else {
            form_post(
                self.http,
                &format!("{}/2/oauth2/token", self.endpoints.x_api),
                &[
                    ("grant_type", "refresh_token"),
                    ("refresh_token", &refresh_token),
                    ("client_id", &config.client_id),
                ],
            )
            .basic_auth(&config.client_id, Some(&config.client_secret))
        };
        let token = self.json(request, reconnect).await?;
        let token = token.as_object().cloned().unwrap_or_default();
        let mut next = credential.clone();
        set(
            &mut next,
            "access_token",
            token.get("access_token").cloned(),
        );
        // X rotates the refresh token on every use; LinkedIn may not send a new one.
        if truthy(token.get("refresh_token")) {
            set(
                &mut next,
                "refresh_token",
                token.get("refresh_token").cloned(),
            );
        }
        set(
            &mut next,
            "expires_at",
            expires_in(token.get("expires_in"))
                .map(Value::from)
                .or_else(|| credential.get("expires_at").cloned()),
        );
        Ok((next, true))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::Router;
    use axum::extract::Query;
    use axum::http::HeaderMap;
    use axum::routing::{get, post};
    use std::collections::HashMap;

    fn config() -> Config {
        Config {
            client_id: "client".into(),
            client_secret: "secret".into(),
            api_version: "202611".into(),
            scopes: "w_organization_social".into(),
        }
    }

    async fn fake() -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let base = format!("http://{}", listener.local_addr().expect("addr"));
        let app = Router::new()
            .route(
                "/oauth/v2/accessToken",
                post(|body: String| async move {
                    let refreshed = body.contains("grant_type=refresh_token");
                    axum::Json(json!({
                        "access_token": if refreshed { "li-new" } else { "li-token" },
                        "expires_in": 5_184_000,
                    }))
                }),
            )
            .route(
                "/rest/organizationAcls",
                get(
                    |headers: HeaderMap, Query(q): Query<HashMap<String, String>>| async move {
                        assert_eq!(headers["x-restli-protocol-version"], "2.0.0");
                        assert_eq!(headers["linkedin-version"], "202611");
                        assert_eq!(q["role"], "ADMINISTRATOR");
                        axum::Json(json!({ "elements": [
                            { "organization": "urn:li:organization:5", "role": "ADMINISTRATOR" }
                        ]}))
                    },
                ),
            )
            .route(
                "/rest/organizations/5",
                get(|| async { axum::Json(json!({ "localizedName": "Demo Motors" })) }),
            )
            .route(
                "/2/oauth2/token",
                post(|headers: HeaderMap, body: String| async move {
                    // Confidential client: Basic client:secret.
                    assert_eq!(headers["authorization"], "Basic Y2xpZW50OnNlY3JldA==");
                    if body.contains("grant_type=refresh_token") {
                        return axum::Json(json!({
                            "access_token": "x-new", "refresh_token": "x-r2", "expires_in": 7200,
                        }));
                    }
                    assert!(body.contains("code_verifier=verifier-1"), "{body}");
                    axum::Json(json!({
                        "access_token": "x-token", "refresh_token": "x-r1", "expires_in": 7200,
                        "scope": "tweet.write",
                    }))
                }),
            )
            .route(
                "/2/users/me",
                get(|| async { axum::Json(json!({ "data": { "id": "42", "username": "demo" } })) }),
            )
            .route(
                "/youtube/v3/channels",
                get(|Query(q): Query<HashMap<String, String>>| async move {
                    assert_eq!(q["mine"], "true");
                    axum::Json(json!({ "items": [
                        { "id": "UC1", "snippet": { "title": "Demo Motors TV" } }
                    ]}))
                }),
            );
        tokio::spawn(async move { axum::serve(listener, app).await.ok() });
        base
    }

    fn client<'a>(http: &'a reqwest::Client, base: &str) -> OAuthClient<'a> {
        let mut client = OAuthClient::new(http);
        client.endpoints.linkedin_www = base.into();
        client.endpoints.linkedin_api = base.into();
        client.endpoints.x_api = base.into();
        client.endpoints.youtube_api = base.into();
        client
    }

    #[tokio::test]
    async fn linkedin_connects_the_administered_page() {
        let base = fake().await;
        let http = reqwest::Client::new();
        let credential = client(&http, &base)
            .social_exchange(
                Provider::LinkedIn,
                &config(),
                "code",
                "https://crm/cb",
                None,
            )
            .await
            .expect("exchanged");
        assert_eq!(credential["access_token"], "li-token");
        assert_eq!(credential["external_account_id"], "urn:li:organization:5");
        assert_eq!(credential["external_account_label"], "Demo Motors");
        assert!(credential.contains_key("expires_at"));
        // No refresh token and expired: the dealership reconnects.
        let mut expired = credential.clone();
        expired.insert("expires_at".into(), json!("2020-01-01T00:00:00Z"));
        let refused = client(&http, &base)
            .social_refresh(Provider::LinkedIn, expired)
            .await;
        assert_eq!(refused.unwrap_err(), "LINKEDIN_RECONNECT_REQUIRED");
    }

    #[tokio::test]
    async fn x_uses_pkce_and_rotates_refresh_tokens() {
        let base = fake().await;
        let http = reqwest::Client::new();
        let oauth = client(&http, &base);
        let url = oauth
            .social_authorization_url(Provider::X, &config(), "state-1", "https://crm/cb", "chal")
            .expect("url");
        assert!(url.contains("code_challenge=chal") && url.contains("code_challenge_method=S256"));
        let missing = oauth
            .social_exchange(Provider::X, &config(), "code", "https://crm/cb", None)
            .await;
        assert_eq!(missing.unwrap_err(), "X_TOKEN_EXCHANGE_FAILED");
        let mut credential = oauth
            .social_exchange(
                Provider::X,
                &config(),
                "code",
                "https://crm/cb",
                Some("verifier-1"),
            )
            .await
            .expect("exchanged");
        assert_eq!(credential["external_account_id"], "42");
        assert_eq!(credential["external_account_label"], "@demo");
        credential.insert("expires_at".into(), json!("2020-01-01T00:00:00Z"));
        let (next, refreshed) = oauth
            .refresh_with(Provider::X, &config(), credential, "X_RECONNECT_REQUIRED")
            .await
            .expect("refreshed");
        assert!(refreshed);
        assert_eq!(next["access_token"], "x-new");
        assert_eq!(next["refresh_token"], "x-r2");
    }

    #[tokio::test]
    async fn youtube_reads_the_owned_channel() {
        let base = fake().await;
        let http = reqwest::Client::new();
        let (id, title) = client(&http, &base)
            .youtube_channel("token")
            .await
            .expect("channel");
        assert_eq!((id.as_str(), title.as_str()), ("UC1", "Demo Motors TV"));
    }
}
