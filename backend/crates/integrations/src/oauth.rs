//! OAuth providers for lead sources: Meta, Google Ads and Google Business Profile, and for
//! social publishing: LinkedIn, YouTube and X (`social` below).
//! (`supabase/functions/_shared/provider-oauth.ts`). Token exchange and refresh, the
//! connection test and asset discovery. Every failure is the TS's safe error code
//! (`META_TOKEN_EXCHANGE_FAILED`, `MISSING_GOOGLE_OAUTH_CLIENT_ID`, …), never a provider
//! message, because the callers turn it into a user-facing failure.
//!
//! The stored credential stays a JSON object: callers add their own keys to it (Google's
//! `google_webhook_key`) and the TS spread it back unchanged on refresh.

use platform::outbound::ObservedSend;
use std::time::Duration;

use chrono::Utc;
use platform::config::optional;
use reqwest::{Method, Url};
use serde_json::{Map, Value, json};

use crate::js;

mod social;
pub(crate) use social::linkedin_request;

pub type Code = String;
pub type Credential = Map<String, Value>;

const PROVIDER_TIMEOUT: Duration = Duration::from_secs(15);
const GOOGLE_ADS_SCOPES: &str = "openid email https://www.googleapis.com/auth/adwords";
const GBP_SCOPES: &str = "openid email https://www.googleapis.com/auth/business.manage";
/// Upload videos, and read the channel the account owns (channels.list mine=true).
/// `force-ssl` reads and answers comments.
const YOUTUBE_SCOPES: &str = "openid email https://www.googleapis.com/auth/youtube.upload \
                              https://www.googleapis.com/auth/youtube.force-ssl \
                              https://www.googleapis.com/auth/youtube.readonly";
/// Post, upload images, read the account, and a refresh token (offline.access).
const X_SCOPES: &str = "tweet.read tweet.write users.read media.write offline.access";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Provider {
    Meta,
    GoogleAds,
    GoogleBusinessProfile,
    LinkedIn,
    YouTube,
    X,
}

impl Provider {
    pub fn from_key(key: &str) -> Option<Self> {
        match key {
            "meta" => Some(Self::Meta),
            "google_ads" => Some(Self::GoogleAds),
            "google_business_profile" => Some(Self::GoogleBusinessProfile),
            "linkedin" => Some(Self::LinkedIn),
            "youtube" => Some(Self::YouTube),
            "x" => Some(Self::X),
            _ => None,
        }
    }

    pub fn key(self) -> &'static str {
        match self {
            Self::Meta => "meta",
            Self::GoogleAds => "google_ads",
            Self::GoogleBusinessProfile => "google_business_profile",
            Self::LinkedIn => "linkedin",
            Self::YouTube => "youtube",
            Self::X => "x",
        }
    }
}

/// Provider base URLs. The defaults are the real hosts; the env overrides point the
/// stress and test runs at the fake provider server.
#[derive(Debug, Clone)]
pub struct Endpoints {
    pub facebook_www: String,
    pub graph: String,
    pub google_accounts: String,
    pub google_token: String,
    pub google_userinfo: String,
    pub google_ads: String,
    pub gbp_accounts: String,
    pub gbp_information: String,
    pub linkedin_www: String,
    pub linkedin_api: String,
    pub x_www: String,
    pub x_api: String,
    pub youtube_api: String,
}

impl Default for Endpoints {
    fn default() -> Self {
        Self {
            facebook_www: "https://www.facebook.com".into(),
            graph: "https://graph.facebook.com".into(),
            google_accounts: "https://accounts.google.com".into(),
            google_token: "https://oauth2.googleapis.com/token".into(),
            google_userinfo: "https://openidconnect.googleapis.com/v1/userinfo".into(),
            google_ads: "https://googleads.googleapis.com".into(),
            gbp_accounts: "https://mybusinessaccountmanagement.googleapis.com".into(),
            gbp_information: "https://mybusinessbusinessinformation.googleapis.com".into(),
            linkedin_www: "https://www.linkedin.com".into(),
            linkedin_api: "https://api.linkedin.com".into(),
            x_www: "https://x.com".into(),
            x_api: "https://api.x.com".into(),
            youtube_api: "https://www.googleapis.com".into(),
        }
    }
}

impl Endpoints {
    pub fn from_env() -> Self {
        let defaults = Self::default();
        let read = |name: &str, fallback: String| {
            optional(name)
                .map(|value| value.trim().trim_end_matches('/').to_owned())
                .unwrap_or(fallback)
        };
        Self {
            facebook_www: read("META_WWW_BASE_URL", defaults.facebook_www),
            graph: read("META_GRAPH_BASE_URL", defaults.graph),
            google_accounts: read("GOOGLE_ACCOUNTS_BASE_URL", defaults.google_accounts),
            google_token: read("GOOGLE_OAUTH_TOKEN_URL", defaults.google_token),
            google_userinfo: read("GOOGLE_USERINFO_URL", defaults.google_userinfo),
            google_ads: read("GOOGLE_ADS_BASE_URL", defaults.google_ads),
            gbp_accounts: read("GBP_ACCOUNTS_BASE_URL", defaults.gbp_accounts),
            gbp_information: read("GBP_INFORMATION_BASE_URL", defaults.gbp_information),
            linkedin_www: read("LINKEDIN_WWW_BASE_URL", defaults.linkedin_www),
            linkedin_api: read("LINKEDIN_API_BASE_URL", defaults.linkedin_api),
            x_www: read("X_WWW_BASE_URL", defaults.x_www),
            x_api: read("X_API_BASE_URL", defaults.x_api),
            youtube_api: read("YOUTUBE_API_BASE_URL", defaults.youtube_api),
        }
    }
}

/// `requiredEnvironment`: trimmed and non-empty, else `MISSING_<NAME>`.
fn required(name: &str) -> Result<String, Code> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("MISSING_{name}"))
}

struct Config {
    client_id: String,
    client_secret: String,
    api_version: String,
    scopes: String,
}

/// `configuration(provider)`, read in the same order so the same variable is reported
/// missing first.
fn configuration(provider: Provider) -> Result<Config, Code> {
    // LinkedIn versions its API monthly (`Linkedin-Version: YYYYMM`) and grants scopes per
    // app product, so both come from settings rather than code.
    if provider == Provider::LinkedIn {
        return Ok(Config {
            client_id: required("LINKEDIN_CLIENT_ID")?,
            client_secret: required("LINKEDIN_CLIENT_SECRET")?,
            api_version: required("LINKEDIN_API_VERSION")?,
            scopes: required("LINKEDIN_OAUTH_SCOPES")?,
        });
    }
    if provider == Provider::X {
        return Ok(Config {
            client_id: required("X_CLIENT_ID")?,
            client_secret: required("X_CLIENT_SECRET")?,
            api_version: "2".into(),
            scopes: optional("X_OAUTH_SCOPES").unwrap_or_else(|| X_SCOPES.into()),
        });
    }
    if provider == Provider::Meta {
        return Ok(Config {
            client_id: required("META_APP_ID")?,
            client_secret: required("META_APP_SECRET")?,
            api_version: required("META_GRAPH_API_VERSION")?,
            scopes: required("META_OAUTH_SCOPES")?,
        });
    }
    Ok(Config {
        client_id: required("GOOGLE_OAUTH_CLIENT_ID")?,
        client_secret: required("GOOGLE_OAUTH_CLIENT_SECRET")?,
        api_version: if provider == Provider::GoogleAds {
            required("GOOGLE_ADS_API_VERSION")?
        } else {
            "v1".into()
        },
        scopes: match provider {
            Provider::GoogleAds => GOOGLE_ADS_SCOPES.into(),
            Provider::YouTube => YOUTUBE_SCOPES.into(),
            _ => GBP_SCOPES.into(),
        },
    })
}

fn text<'a>(object: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    object.get(key).and_then(Value::as_str)
}

/// `metaGraphApiVersion`: a Meta Direct connection may pin its own Graph version.
pub fn meta_graph_api_version(credential: Option<&Credential>) -> Result<String, Code> {
    let direct = credential
        .filter(|c| text(c, "connection_type") == Some("META_DIRECT"))
        .and_then(|c| text(c, "graph_api_version"))
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_owned);
    let version = match direct {
        Some(version) => version,
        None => required("META_GRAPH_API_VERSION")?,
    };
    if !is_graph_version(&version) {
        return Err("META_GRAPH_API_VERSION_INVALID".into());
    }
    Ok(version)
}

/// `/^v\d+\.\d+$/`.
fn is_graph_version(version: &str) -> bool {
    let Some(rest) = version.strip_prefix('v') else {
        return false;
    };
    let mut parts = rest.split('.');
    let digits = |part: Option<&str>| {
        part.is_some_and(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
    };
    digits(parts.next()) && digits(parts.next()) && parts.next().is_none()
}

fn all_digits(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit())
}

/// `String(value)` for an id the provider may send as a number.
fn id_text(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(text) => Some(text.clone()),
        Value::Number(number) => Some(js::number_string(number)),
        _ => None,
    }
}

/// A form value as `URLSearchParams` writes it: a missing field becomes `"undefined"`.
fn param(object: &Map<String, Value>, key: &str) -> String {
    match object.get(key) {
        None => "undefined".into(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Null) => "null".into(),
        Some(Value::Number(number)) => js::number_string(number),
        Some(other) => other.to_string(),
    }
}

/// `value ?? fallback`, keeping whatever JSON the provider sent.
fn or_else(value: Option<&Value>, fallback: impl FnOnce() -> Value) -> Value {
    match value {
        Some(value) if !value.is_null() => value.clone(),
        _ => fallback(),
    }
}

fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Number(number)) => number.as_f64().is_some_and(|n| n != 0.0),
        Some(_) => true,
    }
}

/// `new Date(Date.now() + seconds * 1000).toISOString()`.
fn expires_in(seconds: Option<&Value>) -> Option<String> {
    let seconds = seconds.and_then(Value::as_f64).filter(|s| *s != 0.0)?;
    let millis = (seconds * 1000.0) as i64;
    Some(js::iso(Utc::now() + chrono::Duration::milliseconds(millis)))
}

fn set(credential: &mut Credential, key: &str, value: Option<Value>) {
    match value {
        Some(value) if !value.is_null() => {
            credential.insert(key.into(), value);
        }
        // JSON.stringify drops an undefined key.
        _ => {
            credential.remove(key);
        }
    }
}

/// `googleReviewUrl`: only an https link on a Google host is kept.
fn google_review_url(value: Option<&str>) -> Option<String> {
    let value = value?;
    if value.is_empty() || value.encode_utf16().count() > 2048 {
        return None;
    }
    let url = Url::parse(value).ok()?;
    let host = url.host_str()?.to_ascii_lowercase();
    let google = host == "google.com" || host.ends_with(".google.com") || host == "g.page";
    (url.scheme() == "https" && google).then(|| url.to_string())
}

pub struct OAuthClient<'a> {
    pub http: &'a reqwest::Client,
    pub endpoints: Endpoints,
}

impl<'a> OAuthClient<'a> {
    pub fn new(http: &'a reqwest::Client) -> Self {
        Self {
            http,
            endpoints: Endpoints::from_env(),
        }
    }

    /// `responseJson`: a non-2xx answer or a body that is not truthy JSON is `safe_code`.
    async fn json(&self, request: reqwest::RequestBuilder, safe_code: &str) -> Result<Value, Code> {
        let response = request
            .timeout(PROVIDER_TIMEOUT)
            .send_observed("oauth")
            .await
            .map_err(|_| safe_code.to_owned())?;
        let ok = response.status().is_success();
        let body: Option<Value> = response.json().await.ok();
        match body {
            Some(body) if ok && truthy(Some(&body)) => Ok(body),
            _ => Err(safe_code.to_owned()),
        }
    }

    fn get(&self, url: Url) -> reqwest::RequestBuilder {
        self.http.request(Method::GET, url)
    }

    fn url(&self, base: &str, path: &str, query: &[(&str, &str)]) -> Result<Url, Code> {
        let mut url = Url::parse(&format!("{base}{path}")).map_err(|_| "INVALID_PROVIDER_URL")?;
        if !query.is_empty() {
            url.query_pairs_mut().extend_pairs(query);
        }
        Ok(url)
    }

    /// `authorizationUrl`: the consent screen, with PKCE (S256).
    pub fn authorization_url(
        &self,
        provider: Provider,
        state: &str,
        redirect_uri: &str,
        code_challenge: &str,
    ) -> Result<String, Code> {
        let config = configuration(provider)?;
        if matches!(provider, Provider::LinkedIn | Provider::X) {
            return self.social_authorization_url(
                provider,
                &config,
                state,
                redirect_uri,
                code_challenge,
            );
        }
        if provider == Provider::Meta {
            let path = format!("/{}/dialog/oauth", config.api_version);
            return Ok(self
                .url(
                    &self.endpoints.facebook_www,
                    &path,
                    &[
                        ("client_id", &config.client_id),
                        ("redirect_uri", redirect_uri),
                        ("state", state),
                        ("response_type", "code"),
                        ("scope", &config.scopes),
                        ("code_challenge", code_challenge),
                        ("code_challenge_method", "S256"),
                    ],
                )?
                .to_string());
        }
        Ok(self
            .url(
                &self.endpoints.google_accounts,
                "/o/oauth2/v2/auth",
                &[
                    ("client_id", &config.client_id),
                    ("redirect_uri", redirect_uri),
                    ("state", state),
                    ("response_type", "code"),
                    ("scope", &config.scopes),
                    ("access_type", "offline"),
                    ("include_granted_scopes", "true"),
                    ("prompt", "consent"),
                    ("code_challenge", code_challenge),
                    ("code_challenge_method", "S256"),
                ],
            )?
            .to_string())
    }

    /// `exchangeOAuthCode`: Meta swaps for a long-lived token; Google returns a refresh
    /// token because the consent screen asked for offline access.
    pub async fn exchange_code(
        &self,
        provider: Provider,
        code: &str,
        redirect_uri: &str,
        code_verifier: Option<&str>,
    ) -> Result<Credential, Code> {
        let config = configuration(provider)?;
        if matches!(provider, Provider::LinkedIn | Provider::X) {
            return self
                .social_exchange(provider, &config, code, redirect_uri, code_verifier)
                .await;
        }
        if provider == Provider::Meta {
            let token_path = format!("/{}/oauth/access_token", config.api_version);
            let mut query = vec![
                ("client_id", config.client_id.as_str()),
                ("client_secret", config.client_secret.as_str()),
                ("redirect_uri", redirect_uri),
                ("code", code),
            ];
            if let Some(verifier) = code_verifier.filter(|v| !v.is_empty()) {
                query.push(("code_verifier", verifier));
            }
            let short = self
                .json(
                    self.get(self.url(&self.endpoints.graph, &token_path, &query)?),
                    "META_TOKEN_EXCHANGE_FAILED",
                )
                .await?;
            let short = short.as_object().cloned().unwrap_or_default();
            let short_token = param(&short, "access_token");
            let long = self
                .json(
                    self.get(self.url(
                        &self.endpoints.graph,
                        &token_path,
                        &[
                            ("grant_type", "fb_exchange_token"),
                            ("client_id", &config.client_id),
                            ("client_secret", &config.client_secret),
                            ("fb_exchange_token", &short_token),
                        ],
                    )?),
                    "META_LONG_LIVED_TOKEN_FAILED",
                )
                .await?;
            let long = long.as_object().cloned().unwrap_or_default();
            let long_token = param(&long, "access_token");
            let profile = self
                .json(
                    self.get(self.url(
                        &self.endpoints.graph,
                        &format!("/{}/me", config.api_version),
                        &[("fields", "id,name"), ("access_token", &long_token)],
                    )?),
                    "META_PROFILE_LOOKUP_FAILED",
                )
                .await?;
            let profile = profile.as_object().cloned().unwrap_or_default();
            let mut credential = Credential::new();
            set(
                &mut credential,
                "access_token",
                long.get("access_token").cloned(),
            );
            set(
                &mut credential,
                "token_type",
                Some(or_else(long.get("token_type"), || {
                    or_else(short.get("token_type"), || json!("bearer"))
                })),
            );
            set(
                &mut credential,
                "expires_at",
                expires_in(long.get("expires_in")).map(Value::from),
            );
            set(
                &mut credential,
                "external_account_id",
                profile.get("id").cloned(),
            );
            set(
                &mut credential,
                "external_account_label",
                Some(or_else(profile.get("name"), || {
                    json!("Meta business account")
                })),
            );
            return Ok(credential);
        }

        let mut form = vec![
            ("client_id", config.client_id.as_str()),
            ("client_secret", config.client_secret.as_str()),
            ("code", code),
            ("redirect_uri", redirect_uri),
            ("grant_type", "authorization_code"),
        ];
        if let Some(verifier) = code_verifier.filter(|v| !v.is_empty()) {
            form.push(("code_verifier", verifier));
        }
        let token = self
            .json(
                form_post(self.http, &self.endpoints.google_token, &form),
                "GOOGLE_TOKEN_EXCHANGE_FAILED",
            )
            .await?;
        let token = token.as_object().cloned().unwrap_or_default();
        let profile = self
            .json(
                self.http.get(&self.endpoints.google_userinfo).header(
                    "authorization",
                    format!("Bearer {}", param(&token, "access_token")),
                ),
                "GOOGLE_PROFILE_LOOKUP_FAILED",
            )
            .await?;
        let profile = profile.as_object().cloned().unwrap_or_default();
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
            "token_type",
            Some(or_else(token.get("token_type"), || json!("Bearer"))),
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
            profile.get("sub").cloned(),
        );
        set(
            &mut credential,
            "external_account_label",
            Some(or_else(profile.get("email"), || {
                json!("Google business account")
            })),
        );
        if provider == Provider::YouTube {
            // The channel, not the Google login, is what posts.
            let (channel_id, title) = self
                .youtube_channel(&param(&credential, "access_token"))
                .await?;
            set(
                &mut credential,
                "external_account_id",
                Some(Value::from(channel_id)),
            );
            set(
                &mut credential,
                "external_account_label",
                Some(Value::from(title)),
            );
        }
        Ok(credential)
    }

    fn google_ads_headers(
        &self,
        request: reqwest::RequestBuilder,
        credential: &Credential,
    ) -> Result<reqwest::RequestBuilder, Code> {
        let request = request.header(
            "authorization",
            format!("Bearer {}", param(credential, "access_token")),
        );
        // Google retired developer tokens on 2026-09-09: access now follows the Cloud project
        // behind the OAuth client, servers ignore the header, and a later major API version
        // will reject it. Send it only for a deployment that still sets one.
        Ok(match std::env::var("GOOGLE_ADS_DEVELOPER_TOKEN") {
            Ok(token) if !token.trim().is_empty() => {
                request.header("developer-token", token.trim())
            }
            _ => request,
        })
    }

    /// `testOAuthCredential`: one cheap read that proves the token still works.
    /// Returns `(account_id, account_label)`.
    pub async fn test_credential(
        &self,
        provider: Provider,
        credential: &Credential,
    ) -> Result<(Value, Value), Code> {
        if matches!(
            provider,
            Provider::LinkedIn | Provider::X | Provider::YouTube
        ) {
            return self.social_test(provider, credential).await;
        }
        if provider == Provider::Meta {
            let version = meta_graph_api_version(Some(credential))?;
            let access_token = param(credential, "access_token");
            let account = self
                .json(
                    self.get(self.url(
                        &self.endpoints.graph,
                        &format!("/{version}/me"),
                        &[("fields", "id,name"), ("access_token", &access_token)],
                    )?),
                    "META_CONNECTION_TEST_FAILED",
                )
                .await?;
            let account = account.as_object().cloned().unwrap_or_default();
            return Ok((
                account.get("id").cloned().unwrap_or(Value::Null),
                or_else(account.get("name"), || {
                    credential
                        .get("external_account_label")
                        .cloned()
                        .unwrap_or(Value::Null)
                }),
            ));
        }
        let config = configuration(provider)?;
        let account_id = credential
            .get("external_account_id")
            .cloned()
            .unwrap_or(Value::Null);
        if provider == Provider::GoogleAds {
            let request = self.google_ads_headers(
                self.http.get(format!(
                    "{}/{}/customers:listAccessibleCustomers",
                    self.endpoints.google_ads, config.api_version
                )),
                credential,
            )?;
            let body = self
                .json(request, "GOOGLE_ADS_CONNECTION_TEST_FAILED")
                .await?;
            let count = body
                .get("resourceNames")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            return Ok((
                account_id,
                json!(format!("{count} accessible Google Ads account(s)")),
            ));
        }
        let accounts = self
            .json(
                self.http
                    .get(format!("{}/v1/accounts", self.endpoints.gbp_accounts))
                    .header(
                        "authorization",
                        format!("Bearer {}", param(credential, "access_token")),
                    ),
                "GOOGLE_BUSINESS_PROFILE_CONNECTION_TEST_FAILED",
            )
            .await?;
        let count = accounts
            .get("accounts")
            .and_then(Value::as_array)
            .map_or(0, Vec::len);
        Ok((
            account_id,
            json!(format!("{count} Google Business Profile account(s)")),
        ))
    }

    /// `refreshOAuthCredential`: Google tokens within 5 minutes of expiry are refreshed;
    /// Meta long-lived tokens are not. Returns `(credential, refreshed)`.
    pub async fn refresh_credential(
        &self,
        provider: Provider,
        credential: Credential,
    ) -> Result<(Credential, bool), Code> {
        if provider == Provider::Meta {
            return Ok((credential, false));
        }
        if matches!(provider, Provider::LinkedIn | Provider::X) {
            return self.social_refresh(provider, credential).await;
        }
        let expires_at = text(&credential, "expires_at")
            .and_then(js::parse_date)
            .map_or(0, |at| at.timestamp_millis());
        if expires_at > Utc::now().timestamp_millis() + 5 * 60_000 {
            return Ok((credential, false));
        }
        if !truthy(credential.get("refresh_token")) {
            return Err("GOOGLE_RECONNECT_REQUIRED".into());
        }
        let config = configuration(provider)?;
        let refresh_token = param(&credential, "refresh_token");
        let token = self
            .json(
                form_post(
                    self.http,
                    &self.endpoints.google_token,
                    &[
                        ("client_id", config.client_id.as_str()),
                        ("client_secret", config.client_secret.as_str()),
                        ("refresh_token", refresh_token.as_str()),
                        ("grant_type", "refresh_token"),
                    ],
                ),
                "GOOGLE_TOKEN_REFRESH_FAILED",
            )
            .await?;
        let token = token.as_object().cloned().unwrap_or_default();
        let mut next = credential.clone();
        set(
            &mut next,
            "access_token",
            token.get("access_token").cloned(),
        );
        let keep = |key: &str, from: &str| {
            Some(or_else(token.get(from), || {
                credential.get(key).cloned().unwrap_or(Value::Null)
            }))
        };
        set(
            &mut next,
            "refresh_token",
            keep("refresh_token", "refresh_token"),
        );
        set(&mut next, "token_type", keep("token_type", "token_type"));
        set(&mut next, "granted_scope", keep("granted_scope", "scope"));
        set(
            &mut next,
            "expires_at",
            expires_in(token.get("expires_in"))
                .map(Value::from)
                .or_else(|| credential.get("expires_at").cloned()),
        );
        Ok((next, true))
    }

    /// Subscribes the app to a page's `leadgen` webhook with that page's own token
    /// (`integration-assets-map`). Any non-2xx answer is `META_PAGE_SUBSCRIPTION_FAILED`.
    pub async fn subscribe_meta_page(
        &self,
        graph_api_version: &str,
        page_id: &str,
        page_access_token: &str,
    ) -> Result<(), Code> {
        const FAILED: &str = "META_PAGE_SUBSCRIPTION_FAILED";
        let mut url = Url::parse(&self.endpoints.graph).map_err(|_| FAILED)?;
        url.path_segments_mut()
            .map_err(|()| FAILED)?
            .pop_if_empty()
            .extend([graph_api_version, page_id, "subscribed_apps"]);
        let response = form_post(self.http, url.as_str(), &[("subscribed_fields", "leadgen")])
            .header("authorization", format!("Bearer {page_access_token}"))
            .timeout(PROVIDER_TIMEOUT)
            .send_observed("meta-graph")
            .await
            .map_err(|_| FAILED)?;
        if response.status().is_success() {
            Ok(())
        } else {
            Err(FAILED.to_owned())
        }
    }

    /// `discoverProviderAssets`: the pages, ad accounts, campaigns, lead forms or business
    /// locations a connection can map to branches. Returns `(assets, asset_access_tokens)`.
    pub async fn discover_assets(
        &self,
        provider: Provider,
        credential: &Credential,
        parent_asset_id: Option<&str>,
    ) -> Result<(Vec<Value>, Map<String, Value>), Code> {
        match provider {
            Provider::Meta => self.discover_meta(credential).await,
            Provider::GoogleAds => self.discover_google_ads(credential, parent_asset_id).await,
            Provider::GoogleBusinessProfile => self.discover_gbp(credential).await,
            // One connection is one page, channel or account: nothing to map.
            Provider::LinkedIn | Provider::YouTube | Provider::X => Ok((Vec::new(), Map::new())),
        }
    }

    async fn discover_meta(
        &self,
        credential: &Credential,
    ) -> Result<(Vec<Value>, Map<String, Value>), Code> {
        if text(credential, "connection_type") == Some("META_DIRECT")
            && let Some(page_id) = text(credential, "page_id").filter(|id| !id.is_empty())
            && let Some(token) = credential
                .get("asset_access_tokens")
                .and_then(Value::as_object)
                .and_then(|tokens| tokens.get(page_id))
                .filter(|token| truthy(Some(token)))
        {
            let label = text(credential, "external_account_label")
                .filter(|label| !label.is_empty())
                .map_or_else(|| format!("Page {page_id}"), str::to_owned);
            let mut tokens = Map::new();
            tokens.insert(page_id.into(), token.clone());
            return Ok((
                vec![json!({ "id": page_id, "type": "META_PAGE", "label": label })],
                tokens,
            ));
        }
        let config = configuration(Provider::Meta)?;
        let url = self.url(
            &self.endpoints.graph,
            &format!("/{}/me/accounts", config.api_version),
            &[
                (
                    "fields",
                    "id,name,access_token,instagram_business_account{id,username,name}",
                ),
                ("limit", "100"),
            ],
        )?;
        let result = self
            .json(
                self.get(url).header(
                    "authorization",
                    format!("Bearer {}", param(credential, "access_token")),
                ),
                "META_ASSET_DISCOVERY_FAILED",
            )
            .await?;
        let mut assets = Vec::new();
        let mut tokens = Map::new();
        for page in result
            .get("data")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let Some(page) = page.as_object() else {
                continue;
            };
            let Some(page_id) = id_text(page.get("id")).filter(|id| all_digits(id)) else {
                continue;
            };
            assets.push(json!({
                "id": page.get("id"),
                "type": "META_PAGE",
                "label": or_else(page.get("name"), || json!(format!("Page {page_id}"))),
            }));
            let page_token = page.get("access_token").filter(|t| truthy(Some(t)));
            if let Some(token) = page_token {
                tokens.insert(page_id.clone(), token.clone());
            }
            let Some(instagram) = page
                .get("instagram_business_account")
                .and_then(Value::as_object)
            else {
                continue;
            };
            let Some(instagram_id) = id_text(instagram.get("id")).filter(|id| all_digits(id))
            else {
                continue;
            };
            let label = if truthy(instagram.get("username")) {
                json!(format!("@{}", param(instagram, "username")))
            } else {
                or_else(instagram.get("name"), || {
                    json!(format!("Instagram {instagram_id}"))
                })
            };
            assets.push(json!({
                "id": instagram.get("id"),
                "type": "INSTAGRAM_ACCOUNT",
                "label": label,
                "parent_id": page.get("id"),
            }));
            if let Some(token) = page_token {
                tokens.insert(instagram_id, token.clone());
            }
        }
        Ok((assets, tokens))
    }

    async fn discover_google_ads(
        &self,
        credential: &Credential,
        parent_asset_id: Option<&str>,
    ) -> Result<(Vec<Value>, Map<String, Value>), Code> {
        let config = configuration(Provider::GoogleAds)?;
        let request = self.google_ads_headers(
            self.http.get(format!(
                "{}/{}/customers:listAccessibleCustomers",
                self.endpoints.google_ads, config.api_version
            )),
            credential,
        )?;
        let result = self
            .json(request, "GOOGLE_ADS_ASSET_DISCOVERY_FAILED")
            .await?;
        let customers: Vec<String> = result
            .get("resourceNames")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter_map(|name| name.strip_prefix("customers/"))
            .filter(|id| all_digits(id))
            .take(200)
            .map(str::to_owned)
            .collect();
        let mut assets: Vec<Value> = customers
            .iter()
            .map(|id| {
                json!({ "id": id, "type": "GOOGLE_ADS_CUSTOMER", "label": format!("Google Ads {id}") })
            })
            .collect();
        let Some(parent) = parent_asset_id else {
            return Ok((assets, Map::new()));
        };
        if !all_digits(parent) || !customers.iter().any(|id| id == parent) {
            return Err("GOOGLE_ADS_CUSTOMER_NOT_ACCESSIBLE".into());
        }
        let search_url = format!(
            "{}/{}/customers/{parent}/googleAds:search",
            self.endpoints.google_ads, config.api_version
        );
        let search = |query: &'static str, safe_code: &'static str| {
            let request = self.google_ads_headers(self.http.post(&search_url), credential);
            async move {
                let request = request?
                    .header("content-type", "application/json")
                    .body(json!({ "query": query }).to_string());
                self.json(request, safe_code).await
            }
        };
        let campaigns = search(
            "SELECT campaign.id, campaign.name, campaign.status FROM campaign WHERE campaign.status != 'REMOVED' LIMIT 200",
            "GOOGLE_ADS_CAMPAIGN_DISCOVERY_FAILED",
        )
        .await?;
        let forms = search(
            "SELECT asset.id, asset.name, asset.type FROM asset WHERE asset.type = 'LEAD_FORM' LIMIT 200",
            "GOOGLE_ADS_LEAD_FORM_DISCOVERY_FAILED",
        )
        .await?;
        let rows = |body: &Value, key: &str| -> Vec<Map<String, Value>> {
            body.get("results")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|row| row.get(key).and_then(Value::as_object).cloned())
                .collect()
        };
        for campaign in rows(&campaigns, "campaign") {
            let Some(id) = text(&campaign, "id").filter(|id| all_digits(id)) else {
                continue;
            };
            assets.push(json!({
                "id": id,
                "type": "GOOGLE_ADS_CAMPAIGN",
                "label": or_else(campaign.get("name"), || json!(format!("Campaign {id}"))),
                "parent_id": parent,
                "metadata": { "status": or_else(campaign.get("status"), || Value::Null) },
            }));
        }
        for form in rows(&forms, "asset") {
            let Some(id) = text(&form, "id").filter(|id| all_digits(id)) else {
                continue;
            };
            assets.push(json!({
                "id": id,
                "type": "GOOGLE_ADS_LEAD_FORM",
                "label": or_else(form.get("name"), || json!(format!("Lead form {id}"))),
                "parent_id": parent,
            }));
        }
        Ok((assets, Map::new()))
    }

    async fn discover_gbp(
        &self,
        credential: &Credential,
    ) -> Result<(Vec<Value>, Map<String, Value>), Code> {
        let bearer = format!("Bearer {}", param(credential, "access_token"));
        let accounts = self
            .json(
                self.http
                    .get(format!(
                        "{}/v1/accounts?pageSize=20",
                        self.endpoints.gbp_accounts
                    ))
                    .header("authorization", &bearer),
                "GBP_ACCOUNT_DISCOVERY_FAILED",
            )
            .await?;
        let mut assets = Vec::new();
        let accounts: Vec<Map<String, Value>> = accounts
            .get("accounts")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .take(20)
            .filter_map(|account| account.as_object().cloned())
            .collect();
        for account in accounts {
            let Some(account_name) =
                text(&account, "name").filter(|name| resource_name(name, "accounts/"))
            else {
                continue;
            };
            let url = self.url(
                &self.endpoints.gbp_information,
                &format!("/v1/{account_name}/locations"),
                &[
                    ("readMask", "name,title,storeCode,metadata"),
                    ("pageSize", "100"),
                ],
            )?;
            let locations = self
                .json(
                    self.get(url).header("authorization", &bearer),
                    "GBP_LOCATION_DISCOVERY_FAILED",
                )
                .await?;
            for location in locations
                .get("locations")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_object)
            {
                let Some(name) = text(location, "name").filter(|n| resource_name(n, "locations/"))
                else {
                    continue;
                };
                let metadata = location.get("metadata").and_then(Value::as_object);
                let place_id = metadata
                    .and_then(|m| m.get("placeId"))
                    .filter(|v| !v.is_null());
                let review_url = google_review_url(
                    metadata
                        .and_then(|m| m.get("newReviewUri"))
                        .and_then(Value::as_str),
                )
                .map(Value::from)
                .or_else(|| {
                    let place = place_id?.as_str()?;
                    is_token(place).then(|| {
                        json!(format!(
                            "https://search.google.com/local/writereview?placeid={place}"
                        ))
                    })
                })
                .unwrap_or(Value::Null);
                assets.push(json!({
                    "id": name,
                    "type": "GBP_LOCATION",
                    "label": or_else(location.get("title"), || {
                        or_else(location.get("storeCode"), || json!(name))
                    }),
                    "parent_id": account_name,
                    "metadata": {
                        "account_name": or_else(account.get("accountName"), || json!(account_name)),
                        "store_code": or_else(location.get("storeCode"), || Value::Null),
                        "place_id": place_id.cloned().unwrap_or(Value::Null),
                        "review_url": review_url,
                    },
                }));
                if assets.len() >= 200 {
                    break;
                }
            }
            if assets.len() >= 200 {
                break;
            }
        }
        Ok((assets, Map::new()))
    }
}

/// A `URLSearchParams` body (`application/x-www-form-urlencoded`).
fn form_post(http: &reqwest::Client, url: &str, pairs: &[(&str, &str)]) -> reqwest::RequestBuilder {
    let mut encoder = Url::parse("form:").expect("static URL");
    encoder.query_pairs_mut().extend_pairs(pairs);
    http.post(url)
        .header("content-type", "application/x-www-form-urlencoded")
        .body(encoder.query().unwrap_or_default().to_owned())
}

/// `/^[A-Za-z0-9_-]+$/`.
fn is_token(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// `/^accounts\/[A-Za-z0-9_-]+$/` and the `locations/` form.
fn resource_name(value: &str, prefix: &str) -> bool {
    value.strip_prefix(prefix).is_some_and(is_token)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn graph_versions_and_resource_names_follow_the_ts_patterns() {
        assert!(is_graph_version("v21.0"));
        assert!(!is_graph_version("v21"));
        assert!(!is_graph_version("21.0"));
        assert!(!is_graph_version("v21.0.1"));
        assert!(resource_name("accounts/123_ab-C", "accounts/"));
        assert!(!resource_name("accounts/", "accounts/"));
        assert!(!resource_name("accounts/1/2", "accounts/"));
    }

    #[test]
    fn review_links_keep_only_google_https() {
        assert_eq!(
            google_review_url(Some("https://g.page/r/abc/review")).as_deref(),
            Some("https://g.page/r/abc/review")
        );
        assert_eq!(google_review_url(Some("https://evil.com/x")), None);
        assert_eq!(google_review_url(Some("http://google.com/x")), None);
        assert_eq!(
            google_review_url(Some("https://maps.google.com")).as_deref(),
            Some("https://maps.google.com/")
        );
    }

    #[test]
    fn missing_form_values_read_like_url_search_params() {
        let mut object = Map::new();
        object.insert("a".into(), json!(5));
        assert_eq!(param(&object, "a"), "5");
        assert_eq!(param(&object, "b"), "undefined");
    }
}
