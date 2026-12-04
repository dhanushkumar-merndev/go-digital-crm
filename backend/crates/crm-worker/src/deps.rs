//! What the task handlers share beyond `JobCtx`: the connector-secret cipher, object
//! storage, and provider settings. Everything optional is optional because the
//! TypeScript jobs read these lazily and failed only the step that needed one, with a
//! `<NAME>_MISSING` code; the same codes are kept here.

use platform::config::optional;
use platform::crypto::{CryptoError, SecretCipher};
use platform::s3::{Presigner, S3Config};
use serde::de::DeserializeOwned;
use std::sync::Arc;
use uuid::Uuid;

use jobs::JobCtx;

/// A step or send failure: a stored code (`DRIP_RECIPIENT_INVALID`) or, like a thrown
/// non-code error in the TS, free text that the caller replaces with its fallback.
pub type Failure = String;

pub struct Deps {
    pub cipher: Option<SecretCipher>,
    pub storage: Option<Presigner>,
    pub graph_version: Option<String>,
    pub graph_base_url: String,
    pub template_language: Option<String>,
    pub brevo_api_key: Option<String>,
    /// Sender address of platform email sent in a dealership's name (`MAIL_FROM_EMAIL`).
    pub mail_from_email: Option<String>,
    pub brevo_base_url: String,
    pub msg91_flow_url: String,
    /// DigitalAdd SMS panel; plain HTTP until the panel offers HTTPS.
    pub digitaladd_base_url: String,
    /// LinkedIn, X and YouTube API bases; the env overrides point stress runs at the fakes.
    pub social: integrations::social::Endpoints,
    pub linkedin_api_version: Option<String>,
    /// Firebase Cloud Messaging; `None` turns browser push off.
    pub fcm: Option<Arc<integrations::fcm::Fcm>>,
    /// The CRM's public origin; a push opens `{app_base_url}/?open=...`.
    pub app_base_url: Option<String>,
}

impl Deps {
    pub fn from_env() -> anyhow::Result<Self> {
        let cipher = optional("INTEGRATION_ENCRYPTION_KEY")
            .map(|key| SecretCipher::from_base64url(&key))
            .transpose()
            .map_err(|error| anyhow::anyhow!("INTEGRATION_ENCRYPTION_KEY: {error}"))?;
        let storage = match S3Config::from_env() {
            Ok(config) => Some(Presigner::new(config)),
            Err(error) => {
                tracing::warn!(%error, "object storage not configured");
                None
            }
        };
        Ok(Self {
            cipher,
            storage,
            graph_version: optional("META_GRAPH_API_VERSION"),
            // Overridable so stress runs point at the fake provider server.
            graph_base_url: optional("META_GRAPH_BASE_URL")
                .unwrap_or_else(|| "https://graph.facebook.com".into()),
            template_language: optional("META_TEMPLATE_LANGUAGE"),
            brevo_api_key: optional("BREVO_API_KEY"),
            mail_from_email: optional("MAIL_FROM_EMAIL"),
            brevo_base_url: optional("BREVO_API_URL")
                .unwrap_or_else(|| "https://api.brevo.com/v3".into()),
            msg91_flow_url: optional("MSG91_FLOW_URL")
                .unwrap_or_else(|| integrations::msg91::FLOW_URL.into()),
            digitaladd_base_url: integrations::digitaladd::base_url_from_env(),
            social: integrations::social::Endpoints::from_env(),
            linkedin_api_version: optional("LINKEDIN_API_VERSION"),
            fcm: integrations::fcm::Fcm::from_env().map(Arc::new),
            app_base_url: optional("APP_BASE_URL")
                .map(|url| url.trim().trim_end_matches('/').to_owned()),
        })
    }

    pub fn graph_version(&self) -> Result<&str, Failure> {
        self.graph_version
            .as_deref()
            .ok_or_else(|| "META_GRAPH_API_VERSION_MISSING".into())
    }

    pub fn graph_url(&self, path: &str) -> Result<String, Failure> {
        Ok(format!(
            "{}/{}/{path}",
            self.graph_base_url.trim_end_matches('/'),
            self.graph_version()?
        ))
    }

    pub fn storage(&self) -> Result<&Presigner, Failure> {
        self.storage
            .as_ref()
            .ok_or_else(|| "TIGRIS_ENDPOINT_MISSING".into())
    }

    pub fn template_language<'a>(&'a self, preferred: Option<&'a str>) -> &'a str {
        preferred
            .filter(|value| !value.is_empty())
            .or(self.template_language.as_deref())
            .unwrap_or("en")
    }

    /// The decrypted credential of a connected account, or `not_found` when it has none.
    pub async fn credential<T: DeserializeOwned>(
        &self,
        ctx: &JobCtx,
        connected_account_id: Uuid,
        organization_id: Uuid,
        not_found: &str,
    ) -> Result<T, Failure> {
        let mut tx = ctx.service_tx().await.map_err(|error| error.to_string())?;
        let payload: Option<Vec<u8>> = sqlx::query_scalar(
            "select encrypted_payload from public.integration_credentials \
             where connected_account_id = $1 and organization_id = $2",
        )
        .bind(connected_account_id)
        .bind(organization_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|error| error.to_string())?;
        tx.commit().await.map_err(|error| error.to_string())?;
        let payload = payload.ok_or_else(|| not_found.to_owned())?;
        let cipher = self
            .cipher
            .as_ref()
            .ok_or_else(|| "INTEGRATION_ENCRYPTION_KEY_MISSING".to_owned())?;
        cipher.decrypt_json(&payload).map_err(|error| match error {
            CryptoError::UnsupportedVersion => "INTEGRATION_CREDENTIAL_VERSION_UNSUPPORTED".into(),
            // Wrong key or damaged payload: name it, so a stuck message says why.
            _ => "INTEGRATION_CREDENTIAL_DECRYPT_FAILED".into(),
        })
    }
}

/// `/^[A-Z0-9_]{3,100}$/` or the queue's fallback, as every TS queue stored it.
pub fn stored_code(failure: &str, fallback: &str) -> String {
    integrations::provider::safe_code(failure, fallback)
}

pub fn worker_id(queue: &str) -> String {
    format!("crm-worker:{queue}:{}", Uuid::new_v4())
}
