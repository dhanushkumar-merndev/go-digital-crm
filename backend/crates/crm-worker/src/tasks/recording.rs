//! `provider-recording-ingest` and the stuck-recording sweep of the per-minute pass.
//! Port of `trigger/provider-recording-ingest.ts`.
//!
//! A provider recording URL is temporary input: the file is streamed into private
//! object storage while it is hashed and size-capped, then recorded in `object_files`
//! and the call recording is marked READY. Only https URLs on the configured host
//! allowlist are fetched, and every redirect is checked against it again.

use platform::outbound::ObservedSend;
use std::time::Duration;

use chrono::Utc;
use jobs::{ClaimedJob, JobCtx, JobError, JobResult};
use platform::config::optional;
use reqwest::Url;
use ring::digest;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::deps::Deps;
use crate::storage::{self, StreamUpload};

pub const INGEST_MAX_ATTEMPTS: i32 = 7;
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const ALLOWED_MIME_TYPES: [&str; 6] = [
    "audio/mpeg",
    "audio/mp4",
    "audio/wav",
    "audio/x-wav",
    "audio/ogg",
    "audio/webm",
];

/// What `safeIngestErrorCode` reduced a thrown error to.
#[derive(Debug)]
enum IngestError {
    /// A code the task raised itself.
    Code(String),
    /// An object storage call failed (`$metadata` on an AWS SDK error).
    Storage,
    /// A database error with its SQLSTATE.
    Database(String),
    Timeout,
    /// Anything else, never stored by its raw text.
    Other,
}

impl IngestError {
    fn code(code: impl Into<String>) -> Self {
        Self::Code(code.into())
    }

    fn stored(&self) -> String {
        match self {
            Self::Code(code) => {
                integrations::provider::safe_code(code, "PROVIDER_RECORDING_INGEST_FAILED")
            }
            Self::Storage => "TIGRIS_UPLOAD_FAILED".into(),
            Self::Database(code) => {
                let code: String = code.chars().filter(char::is_ascii_alphanumeric).collect();
                if code.is_empty() {
                    "PROVIDER_RECORDING_INGEST_FAILED".into()
                } else {
                    format!("DATABASE_{}", code.to_ascii_uppercase())
                        .chars()
                        .take(100)
                        .collect()
                }
            }
            Self::Timeout => "PROVIDER_RECORDING_TIMEOUT".into(),
            Self::Other => "PROVIDER_RECORDING_INGEST_FAILED".into(),
        }
    }
}

fn from_sqlx(error: &sqlx::Error) -> IngestError {
    match error.as_database_error().and_then(|db| db.code()) {
        Some(code) => IngestError::Database(code.into_owned()),
        None => IngestError::Other,
    }
}

/// A storage helper failure: a code (a missing setting) or a failed call.
fn from_storage(failure: String) -> IngestError {
    if integrations::provider::safe_code(&failure, "").is_empty() {
        IngestError::Storage
    } else {
        IngestError::Code(failure)
    }
}

fn required(name: &str) -> Result<String, IngestError> {
    optional(name).ok_or_else(|| IngestError::code(format!("{name}_MISSING")))
}

fn maximum_recording_bytes() -> Result<u64, IngestError> {
    let configured = match optional("MAX_RECORDING_BYTES") {
        None => 104_857_600,
        Some(text) => text
            .parse::<u64>()
            .map_err(|_| IngestError::code("MAX_RECORDING_BYTES_INVALID"))?,
    };
    if (1_048_576..=1_073_741_824).contains(&configured) {
        Ok(configured)
    } else {
        Err(IngestError::code("MAX_RECORDING_BYTES_INVALID"))
    }
}

fn accepted_mime_type(value: &str) -> Result<String, IngestError> {
    let normalized = value.split(';').next().unwrap_or("").trim().to_lowercase();
    if ALLOWED_MIME_TYPES.contains(&normalized.as_str()) {
        Ok(normalized)
    } else {
        Err(IngestError::code("PROVIDER_RECORDING_MIME_REJECTED"))
    }
}

fn allowed_recording_hosts() -> Result<Vec<String>, IngestError> {
    let entries: Vec<String> = required("IVR_RECORDING_ALLOWED_HOSTS")?
        .split(',')
        .map(|entry| entry.trim().to_lowercase())
        .filter(|entry| !entry.is_empty())
        .collect();
    if entries.is_empty() {
        return Err(IngestError::code("IVR_RECORDING_ALLOWED_HOSTS_EMPTY"));
    }
    Ok(entries)
}

fn host_allowed(hostname: &str, allowed: &[String]) -> bool {
    allowed.iter().any(|entry| match entry.strip_prefix("*.") {
        // `*.example.com` allows subdomains only, never the bare domain.
        Some(domain) => hostname.ends_with(&entry[1..]) && hostname != domain,
        None => hostname == entry,
    })
}

fn validated_provider_url(url: Url, allowed: &[String]) -> Result<Url, IngestError> {
    let rejected = || IngestError::code("PROVIDER_RECORDING_URL_REJECTED");
    // The URL parser normalises IPv4 forms; IPv6 hosts keep their brackets.
    let domain = match url.host_str() {
        Some(host) if !host.starts_with('[') && host.parse::<std::net::Ipv4Addr>().is_err() => {
            host.to_lowercase()
        }
        _ => return Err(rejected()),
    };
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some_and(|fragment| !fragment.is_empty())
        || domain == "localhost"
        || domain.ends_with(".localhost")
    {
        return Err(rejected());
    }
    if !host_allowed(&domain, allowed) {
        return Err(IngestError::code("PROVIDER_RECORDING_HOST_NOT_ALLOWED"));
    }
    Ok(url)
}

/// Follows at most three redirects by hand, validating each target.
async fn fetch_recording(
    client: &reqwest::Client,
    initial: Url,
    allowed: &[String],
) -> Result<reqwest::Response, IngestError> {
    let mut url = validated_provider_url(initial, allowed)?;
    for _ in 0..=3 {
        let response = client
            .get(url.clone())
            .send_observed("recording-download")
            .await
            .map_err(|error| {
                if error.is_timeout() {
                    IngestError::Timeout
                } else {
                    IngestError::Other
                }
            })?;
        if ![301, 302, 303, 307, 308].contains(&response.status().as_u16()) {
            return Ok(response);
        }
        let location = response
            .headers()
            .get("location")
            .and_then(|value| value.to_str().ok())
            .ok_or_else(|| IngestError::code("PROVIDER_RECORDING_REDIRECT_INVALID"))?;
        let next = url.join(location).map_err(|_| IngestError::Other)?;
        url = validated_provider_url(next, allowed)?;
    }
    Err(IngestError::code("PROVIDER_RECORDING_TOO_MANY_REDIRECTS"))
}

fn recording_file_name(call_id: &str, mime_type: &str) -> String {
    let extension = match mime_type {
        "audio/mpeg" => "mp3",
        "audio/wav" | "audio/x-wav" => "wav",
        other => other.split('/').nth(1).unwrap_or("audio"),
    };
    let day = Utc::now().format("%Y-%m-%d");
    let prefix: String = call_id.chars().take(8).collect();
    format!("call-recording-{day}-{prefix}.{extension}")
}

fn text_field<'a>(payload: &'a Value, key: &str) -> Option<&'a str> {
    payload.get(key).and_then(Value::as_str)
}

/// A payload id the database would have rejected: PostgREST answered `22P02`.
fn uuid_field(payload: &Value, key: &str) -> Result<Uuid, IngestError> {
    text_field(payload, key)
        .and_then(|text| Uuid::parse_str(text).ok())
        .ok_or_else(|| IngestError::Database("22P02".into()))
}

/// The recording as stored in object storage.
struct Stored {
    bucket: String,
    key: String,
    mime_type: String,
    size: u64,
    checksum: String,
}

async fn transfer(
    ctx: &JobCtx,
    deps: &Deps,
    source: Url,
    requested_mime: &str,
    maximum: u64,
    key: String,
) -> Result<Stored, IngestError> {
    let client = reqwest::Client::builder()
        .user_agent("gdm-crm/1.0")
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .build()
        .map_err(|_| IngestError::Other)?;
    let mut response = fetch_recording(&client, source, &allowed_recording_hosts()?).await?;
    if !response.status().is_success() {
        return Err(IngestError::code(format!(
            "PROVIDER_RECORDING_DOWNLOAD_{}",
            response.status().as_u16()
        )));
    }
    let header_mime = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .unwrap_or(requested_mime)
        .to_owned();
    let mime_type = accepted_mime_type(&header_mime)?;
    if mime_type != requested_mime {
        return Err(IngestError::code("PROVIDER_RECORDING_MIME_MISMATCH"));
    }
    let declared = response
        .headers()
        .get("content-length")
        .and_then(|value| value.to_str().ok())
        .and_then(|text| text.trim().parse::<u64>().ok())
        .unwrap_or(0);
    if declared > maximum {
        return Err(IngestError::code("PROVIDER_RECORDING_TOO_LARGE"));
    }

    let mut upload = StreamUpload::new(&ctx.http, deps, &key, &mime_type);
    let mut hasher = digest::Context::new(&digest::SHA256);
    let mut size: u64 = 0;
    let streamed = async {
        while let Some(chunk) = response.chunk().await.map_err(|error| {
            if error.is_timeout() {
                IngestError::Timeout
            } else {
                IngestError::Other
            }
        })? {
            size += chunk.len() as u64;
            if size > maximum {
                return Err(IngestError::code("PROVIDER_RECORDING_TOO_LARGE"));
            }
            hasher.update(&chunk);
            upload.push(&chunk).await.map_err(from_storage)?;
        }
        Ok(())
    }
    .await;
    if let Err(error) = streamed {
        upload.abort().await;
        return Err(error);
    }
    let bucket = upload.finish().await.map_err(from_storage)?;
    Ok(Stored {
        bucket,
        key,
        mime_type,
        size,
        checksum: hex::encode(hasher.finish().as_ref()),
    })
}

async fn ingest(ctx: &JobCtx, deps: &Deps, payload: &Value) -> Result<Value, IngestError> {
    for name in [
        "TIGRIS_ENDPOINT",
        "TIGRIS_BUCKET",
        "TIGRIS_ACCESS_KEY_ID",
        "TIGRIS_SECRET_ACCESS_KEY",
    ] {
        required(name)?;
    }
    let maximum = maximum_recording_bytes()?;
    let expected = match payload.get("expectedBytes") {
        None => None,
        Some(value) => Some(
            value
                .as_u64()
                .filter(|bytes| *bytes <= maximum && *bytes < (1 << 53))
                .ok_or_else(|| IngestError::code("PROVIDER_RECORDING_EXPECTED_SIZE_INVALID"))?,
        ),
    };
    let requested_mime =
        accepted_mime_type(text_field(payload, "mimeType").ok_or(IngestError::Other)?)?;
    // TeleCMI recordings were fetched by file name with the connection's secret; TeleCMI
    // is not part of the Rust backend, so such a job fails with a clear code.
    if text_field(payload, "provider") == Some("telecmi") {
        return Err(IngestError::code("TELECMI_NOT_USED"));
    }
    let raw = text_field(payload, "providerRecordingUrl")
        .filter(|url| !url.is_empty())
        .ok_or_else(|| IngestError::code("PROVIDER_RECORDING_URL_REQUIRED"))?;
    let source = Url::parse(raw).map_err(|_| IngestError::Other)?;

    let call = text_field(payload, "callId")
        .unwrap_or("undefined")
        .to_owned();
    let key = format!(
        "{}/call-recordings/{call}/{}",
        text_field(payload, "organizationId").unwrap_or("undefined"),
        text_field(payload, "recordingId").unwrap_or("undefined"),
    );

    let stored = tokio::time::timeout(
        DOWNLOAD_TIMEOUT,
        transfer(ctx, deps, source, &requested_mime, maximum, key),
    )
    .await
    .map_err(|_| IngestError::Timeout)??;

    if expected.is_some_and(|bytes| bytes != stored.size) {
        storage::delete_object(&ctx.http, deps, &stored.bucket, &stored.key)
            .await
            .map_err(|_| IngestError::Storage)?;
        return Err(IngestError::code("PROVIDER_RECORDING_SIZE_MISMATCH"));
    }

    let organization = uuid_field(payload, "organizationId")?;
    let branch = uuid_field(payload, "branchId")?;
    let call_id = uuid_field(payload, "callId")?;
    let recording_id = uuid_field(payload, "recordingId")?;
    let mut tx = ctx.service_tx().await.map_err(|_| IngestError::Other)?;
    let object_file_id: Uuid = sqlx::query_scalar(
        "insert into public.object_files (organization_id, branch_id, resource_type, resource_id, \
           bucket, object_key, mime_type, size_bytes, checksum, original_file_name, uploaded_by) \
         values ($1, $2, 'call', $3, $4, $5, $6, $7, $8, $9, null) \
         on conflict (bucket, object_key) do update set \
           organization_id = excluded.organization_id, branch_id = excluded.branch_id, \
           resource_type = excluded.resource_type, resource_id = excluded.resource_id, \
           mime_type = excluded.mime_type, size_bytes = excluded.size_bytes, \
           checksum = excluded.checksum, original_file_name = excluded.original_file_name, \
           uploaded_by = excluded.uploaded_by \
         returning id",
    )
    .bind(organization)
    .bind(branch)
    .bind(call_id)
    .bind(&stored.bucket)
    .bind(&stored.key)
    .bind(&stored.mime_type)
    .bind(stored.size as i64)
    .bind(&stored.checksum)
    .bind(recording_file_name(&call, &stored.mime_type))
    .fetch_one(&mut *tx)
    .await
    .map_err(|error| from_sqlx(&error))?;
    let updated: Option<Uuid> = sqlx::query_scalar(
        "update public.call_recordings set object_file_id = $1, status = 'READY', \
           checksum = $2, failure_code = null \
         where id = $3 and organization_id = $4 and call_id = $5 returning id",
    )
    .bind(object_file_id)
    .bind(&stored.checksum)
    .bind(recording_id)
    .bind(organization)
    .bind(call_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|error| from_sqlx(&error))?;
    if updated.is_none() {
        return Err(IngestError::code("CALL_RECORDING_NOT_FOUND"));
    }
    tx.commit().await.map_err(|error| from_sqlx(&error))?;
    Ok(json!({
        "objectFileId": object_file_id,
        "sizeBytes": stored.size,
        "checksum": stored.checksum,
    }))
}

/// Best effort, like the TS: a stuck recording says why in the CRM.
async fn record_failure(ctx: &JobCtx, payload: &Value, attempt: i32, code: &str) {
    let (Ok(recording), Ok(organization)) = (
        uuid_field(payload, "recordingId"),
        uuid_field(payload, "organizationId"),
    ) else {
        return;
    };
    let final_attempt = attempt >= INGEST_MAX_ATTEMPTS;
    let Ok(mut tx) = ctx.service_tx().await else {
        return;
    };
    let result = sqlx::query(
        "update public.call_recordings set failure_code = $1, ingest_attempts = $2, \
           last_ingest_attempt_at = now(), \
           status = case when $3 then 'FAILED' else status end \
         where id = $4 and organization_id = $5 and status <> 'READY'",
    )
    .bind(code)
    .bind(attempt)
    .bind(final_attempt)
    .bind(recording)
    .bind(organization)
    .execute(&mut *tx)
    .await;
    if result.is_ok() {
        let _ = tx.commit().await;
    }
}

pub async fn run(ctx: &JobCtx, deps: &Deps, job: &ClaimedJob) -> JobResult {
    match ingest(ctx, deps, &job.payload).await {
        Ok(result) => Ok(result),
        Err(error) => {
            let code = error.stored();
            record_failure(ctx, &job.payload, job.attempts, &code).await;
            Err(JobError::retry(code))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hosts(list: &[&str]) -> Vec<String> {
        list.iter().map(|host| (*host).to_owned()).collect()
    }

    #[test]
    fn checks_hosts_like_the_ts() {
        let allowed = hosts(&["rest.telecmi.com", "*.exotel.com"]);
        assert!(host_allowed("rest.telecmi.com", &allowed));
        assert!(host_allowed("rec.exotel.com", &allowed));
        assert!(!host_allowed("exotel.com", &allowed));
        assert!(!host_allowed("evil-exotel.com", &allowed));
        let check = |raw: &str| {
            validated_provider_url(Url::parse(raw).unwrap(), &allowed)
                .map(|_| ())
                .map_err(|error| error.stored())
        };
        assert_eq!(check("https://rest.telecmi.com/v2/play?file=a.mp3"), Ok(()));
        assert_eq!(
            check("http://rest.telecmi.com/x"),
            Err("PROVIDER_RECORDING_URL_REJECTED".into())
        );
        assert_eq!(
            check("https://u:p@rest.telecmi.com/x"),
            Err("PROVIDER_RECORDING_URL_REJECTED".into())
        );
        assert_eq!(
            check("https://127.0.0.1/x"),
            Err("PROVIDER_RECORDING_URL_REJECTED".into())
        );
        assert_eq!(
            check("https://a.localhost/x"),
            Err("PROVIDER_RECORDING_URL_REJECTED".into())
        );
        assert_eq!(
            check("https://other.com/x"),
            Err("PROVIDER_RECORDING_HOST_NOT_ALLOWED".into())
        );
    }

    #[test]
    fn maps_errors_like_the_ts() {
        assert_eq!(
            IngestError::Database("23505".into()).stored(),
            "DATABASE_23505"
        );
        assert_eq!(IngestError::Storage.stored(), "TIGRIS_UPLOAD_FAILED");
        assert_eq!(
            IngestError::code("bad text").stored(),
            "PROVIDER_RECORDING_INGEST_FAILED"
        );
        assert_eq!(
            accepted_mime_type("Audio/MPEG; charset=x").unwrap(),
            "audio/mpeg"
        );
        assert!(recording_file_name("12345678-aaaa", "audio/x-wav").ends_with("-12345678.wav"));
        assert!(recording_file_name("12345678", "audio/ogg").ends_with(".ogg"));
    }
}
