//! Provider adapters. Provider specifics (URLs, payload shapes, versions) stay in here,
//! never in handlers or domain code.

pub mod ai_provider;
pub mod brevo;
pub mod digitaladd;
pub mod email;
pub mod fcm;
pub mod google_ads;
pub mod groq;
pub mod js;
pub mod lead_forms;
pub mod meta_ads;
pub mod msg91;
pub mod oauth;
pub mod personal_whatsapp;
pub mod portal_email;
pub mod provider;
pub mod provider_receipts;
pub mod sarvam;
pub mod social;
pub mod social_comments;
pub mod turnstile;
pub mod voice;
pub mod whatsapp_cloud;

/// One shared HTTP client per process (connection pooling, TLS session reuse).
pub fn http_client() -> Result<reqwest::Client, reqwest::Error> {
    reqwest::Client::builder()
        .user_agent("gdm-crm/1.0")
        .connect_timeout(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(60))
        .pool_idle_timeout(std::time::Duration::from_secs(90))
        .build()
}
