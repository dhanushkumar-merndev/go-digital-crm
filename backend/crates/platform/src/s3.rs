//! S3-compatible object storage (Tigris) through presigned
//! URLs only. A presigned URL is short-lived and carries its own signature, so the same
//! code serves a browser download, a job's server-side upload, and a purge delete, and no
//! vendor SDK is needed.
//!
//! Signing is AWS Signature Version 4 with an unsigned payload, as the S3 presign
//! documentation describes. Addressing is virtual-hosted (`bucket.endpoint/key`) unless
//! `force_path_style` is set (`TIGRIS_FORCE_PATH_STYLE`), for stores that need it.

use chrono::{DateTime, Utc};
use ring::{digest, hmac};

#[derive(Debug, Clone)]
pub struct S3Config {
    /// `https://t3.storage.dev`.
    pub endpoint: String,
    pub region: String,
    pub bucket: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    pub force_path_style: bool,
}

#[derive(Debug, thiserror::Error)]
pub enum S3ConfigError {
    #[error("MISSING_{0}")]
    Missing(&'static str),
    #[error("INVALID_TIGRIS_ENDPOINT")]
    InvalidEndpoint,
}

impl S3Config {
    /// Reads the same variables the Edge Functions used (`TIGRIS_*`).
    pub fn from_env() -> Result<Self, S3ConfigError> {
        let required = |name: &'static str| {
            std::env::var(name)
                .ok()
                .map(|value| value.trim().to_owned())
                .filter(|value| !value.is_empty())
                .ok_or(S3ConfigError::Missing(name))
        };
        let endpoint = required("TIGRIS_ENDPOINT")?;
        if !(endpoint.starts_with("https://") || endpoint.starts_with("http://")) {
            return Err(S3ConfigError::InvalidEndpoint);
        }
        Ok(Self {
            endpoint: endpoint.trim_end_matches('/').to_owned(),
            region: std::env::var("TIGRIS_REGION")
                .ok()
                .map(|value| value.trim().to_owned())
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| "auto".into()),
            bucket: required("TIGRIS_BUCKET")?,
            access_key_id: required("TIGRIS_ACCESS_KEY_ID")?,
            secret_access_key: required("TIGRIS_SECRET_ACCESS_KEY")?,
            force_path_style: matches!(
                std::env::var("TIGRIS_FORCE_PATH_STYLE").as_deref(),
                Ok("true" | "1")
            ),
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Method {
    Get,
    Put,
    Delete,
    Head,
    Post,
}

impl Method {
    fn as_str(self) -> &'static str {
        match self {
            Self::Get => "GET",
            Self::Put => "PUT",
            Self::Delete => "DELETE",
            Self::Head => "HEAD",
            Self::Post => "POST",
        }
    }
}

/// S3 allows at most seven days; the CRM uses minutes.
pub const MAX_EXPIRES_SECONDS: u64 = 7 * 24 * 3600;

#[derive(Debug, Clone)]
pub struct Presigner {
    config: S3Config,
}

impl Presigner {
    pub fn new(config: S3Config) -> Self {
        Self { config }
    }

    pub fn bucket(&self) -> &str {
        &self.config.bucket
    }

    /// A URL valid for `expires_seconds` for `method` on `key` in `bucket` (the
    /// configured bucket when `None`). `extra` adds signed query parameters such as
    /// `response-content-disposition`.
    pub fn presign(
        &self,
        method: Method,
        bucket: Option<&str>,
        key: &str,
        expires_seconds: u64,
        extra: &[(&str, &str)],
    ) -> String {
        self.presign_at(method, bucket, key, expires_seconds, extra, Utc::now())
    }

    /// Like `presign`, but `headers` are signed too and the request must send them with
    /// exactly these values (an upload's `x-amz-checksum-sha256`, `content-type`).
    pub fn presign_with_headers(
        &self,
        method: Method,
        bucket: Option<&str>,
        key: &str,
        expires_seconds: u64,
        headers: &[(&str, &str)],
    ) -> String {
        self.sign_url(
            method,
            bucket,
            key,
            expires_seconds,
            &[],
            headers,
            Utc::now(),
        )
    }

    /// Signed query parameters and signed headers together, for the multipart upload
    /// calls (`?uploads`, `?partNumber=&uploadId=`).
    pub fn presign_signed(
        &self,
        method: Method,
        bucket: Option<&str>,
        key: &str,
        expires_seconds: u64,
        query: &[(&str, &str)],
        headers: &[(&str, &str)],
    ) -> String {
        self.sign_url(
            method,
            bucket,
            key,
            expires_seconds,
            query,
            headers,
            Utc::now(),
        )
    }

    pub fn presign_at(
        &self,
        method: Method,
        bucket: Option<&str>,
        key: &str,
        expires_seconds: u64,
        extra: &[(&str, &str)],
        now: DateTime<Utc>,
    ) -> String {
        self.sign_url(method, bucket, key, expires_seconds, extra, &[], now)
    }

    #[allow(clippy::too_many_arguments)]
    fn sign_url(
        &self,
        method: Method,
        bucket: Option<&str>,
        key: &str,
        expires_seconds: u64,
        extra: &[(&str, &str)],
        headers: &[(&str, &str)],
        now: DateTime<Utc>,
    ) -> String {
        let config = &self.config;
        let bucket = bucket.unwrap_or(&config.bucket);
        let (scheme, authority) = config
            .endpoint
            .split_once("://")
            .unwrap_or(("https", config.endpoint.as_str()));
        let encoded_key = encode(key.trim_start_matches('/'), false);
        let (host, path) = if config.force_path_style {
            (authority.to_owned(), format!("/{bucket}/{encoded_key}"))
        } else {
            (format!("{bucket}.{authority}"), format!("/{encoded_key}"))
        };

        let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
        let date = &amz_date[..8];
        let scope = format!("{date}/{}/s3/aws4_request", config.region);
        let credential = format!("{}/{scope}", config.access_key_id);
        let expires = expires_seconds.clamp(1, MAX_EXPIRES_SECONDS).to_string();

        let mut signed: Vec<(String, String)> = headers
            .iter()
            .map(|(name, value)| (name.to_ascii_lowercase(), value.trim().to_owned()))
            .chain(std::iter::once(("host".to_owned(), host.clone())))
            .collect();
        signed.sort();
        let signed_names = signed
            .iter()
            .map(|(name, _)| name.as_str())
            .collect::<Vec<_>>()
            .join(";");
        let canonical_headers: String = signed
            .iter()
            .map(|(name, value)| format!("{name}:{value}\n"))
            .collect();

        let mut query: Vec<(String, String)> = vec![
            ("X-Amz-Algorithm".into(), "AWS4-HMAC-SHA256".into()),
            ("X-Amz-Credential".into(), credential),
            ("X-Amz-Date".into(), amz_date.clone()),
            ("X-Amz-Expires".into(), expires),
            ("X-Amz-SignedHeaders".into(), signed_names.clone()),
        ];
        query.extend(
            extra
                .iter()
                .map(|(name, value)| ((*name).to_owned(), (*value).to_owned())),
        );
        let mut encoded: Vec<(String, String)> = query
            .iter()
            .map(|(name, value)| (encode(name, true), encode(value, true)))
            .collect();
        encoded.sort();
        let canonical_query = encoded
            .iter()
            .map(|(name, value)| format!("{name}={value}"))
            .collect::<Vec<_>>()
            .join("&");

        let canonical_request = format!(
            "{}\n{path}\n{canonical_query}\n{canonical_headers}\n{signed_names}\nUNSIGNED-PAYLOAD",
            method.as_str()
        );
        let string_to_sign = format!(
            "AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}",
            hex::encode(digest::digest(
                &digest::SHA256,
                canonical_request.as_bytes()
            ))
        );
        let mut signing_key = sign(
            format!("AWS4{}", config.secret_access_key).as_bytes(),
            date.as_bytes(),
        );
        for part in [config.region.as_bytes(), b"s3", b"aws4_request"] {
            signing_key = sign(&signing_key, part);
        }
        let signature = hex::encode(sign(&signing_key, string_to_sign.as_bytes()));
        format!("{scheme}://{host}{path}?{canonical_query}&X-Amz-Signature={signature}")
    }
}

fn sign(key: &[u8], data: &[u8]) -> Vec<u8> {
    hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, key), data)
        .as_ref()
        .to_vec()
}

/// SigV4 `UriEncode`: unreserved characters stay, everything else is `%XX`; `/` stays
/// in a path and is encoded in a query value.
fn encode(value: &str, encode_slash: bool) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        let keep = byte.is_ascii_alphanumeric()
            || matches!(byte, b'-' | b'_' | b'.' | b'~')
            || (byte == b'/' && !encode_slash);
        if keep {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    /// The worked example in the AWS "Authenticating Requests: Using Query Parameters"
    /// documentation (GET examplebucket/test.txt, 86400 s, 2013-05-24T00:00:00Z).
    #[test]
    fn matches_the_aws_documented_presign_example() {
        let presigner = Presigner::new(S3Config {
            endpoint: "https://s3.amazonaws.com".into(),
            region: "us-east-1".into(),
            bucket: "examplebucket".into(),
            access_key_id: "AKIAIOSFODNN7EXAMPLE".into(),
            secret_access_key: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY".into(),
            force_path_style: false,
        });
        let now = Utc
            .with_ymd_and_hms(2013, 5, 24, 0, 0, 0)
            .single()
            .expect("valid date");
        let url = presigner.presign_at(Method::Get, None, "test.txt", 86_400, &[], now);
        assert!(url.starts_with("https://examplebucket.s3.amazonaws.com/test.txt?"));
        assert!(url.ends_with(
            "X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404"
        ));
    }

    #[test]
    fn path_style_and_key_encoding() {
        let presigner = Presigner::new(S3Config {
            endpoint: "http://s3.internal:9000".into(),
            region: "auto".into(),
            bucket: "crm".into(),
            access_key_id: "k".into(),
            secret_access_key: "s".into(),
            force_path_style: true,
        });
        let url = presigner.presign(
            Method::Put,
            None,
            "org/a b/ä.mp3",
            60,
            &[("response-content-disposition", "attachment; filename=\"x\"")],
        );
        assert!(url.starts_with("http://s3.internal:9000/crm/org/a%20b/%C3%A4.mp3?"));
        assert!(url.contains("response-content-disposition=attachment%3B%20filename%3D%22x%22"));
    }
}
