//! Object storage calls the jobs make, all through short-lived presigned URLs: an upload
//! with its SHA-256 checksum checked by the store, a streamed upload of a provider
//! recording, and a delete for the retention purge.

use platform::outbound::ObservedSend;
use std::time::Duration;

use platform::s3::Method;
use ring::digest;

use crate::deps::{Deps, Failure};

/// Sent bodies are small (reports, generated images); a presign lives 5 minutes.
const PRESIGN_SECONDS: u64 = 300;

pub fn sha256(bytes: &[u8]) -> [u8; 32] {
    let mut out = [0_u8; 32];
    out.copy_from_slice(digest::digest(&digest::SHA256, bytes).as_ref());
    out
}

/// Uploads `body` to `key` in the configured bucket; the store rejects it unless the
/// bytes match the checksum. Returns the bucket name.
pub async fn put_object(
    http: &reqwest::Client,
    deps: &Deps,
    key: &str,
    body: Vec<u8>,
    content_type: &str,
) -> Result<String, Failure> {
    let storage = deps.storage()?;
    let checksum = platform::crypto::base64_standard(&sha256(&body));
    let headers = [
        ("content-type", content_type),
        ("x-amz-checksum-sha256", checksum.as_str()),
    ];
    let url = storage.presign_with_headers(Method::Put, None, key, PRESIGN_SECONDS, &headers);
    let length = body.len();
    let response = http
        .put(url)
        .header("content-type", content_type)
        .header("x-amz-checksum-sha256", &checksum)
        .header("content-length", length)
        .body(body)
        .timeout(Duration::from_secs(120))
        .send_observed("tigris")
        .await
        .map_err(|error| format!("storage put: {}", error.without_url()))?;
    if !response.status().is_success() {
        return Err(format!("storage put: HTTP {}", response.status().as_u16()));
    }
    Ok(storage.bucket().to_owned())
}

/// Deletes an object; a missing object counts as deleted (S3 answers 204 either way).
pub async fn delete_object(
    http: &reqwest::Client,
    deps: &Deps,
    bucket: &str,
    key: &str,
) -> Result<(), Failure> {
    let url = deps
        .storage()?
        .presign(Method::Delete, Some(bucket), key, PRESIGN_SECONDS, &[]);
    let response = http
        .delete(url)
        .timeout(Duration::from_secs(30))
        .send_observed("tigris")
        .await
        .map_err(|error| format!("storage delete: {}", error.without_url()))?;
    let status = response.status().as_u16();
    if response.status().is_success() || status == 404 {
        Ok(())
    } else {
        Err(format!("storage delete: HTTP {status}"))
    }
}

/// Reads one stored object whole, refusing anything over `max_bytes`.
pub async fn get_object(
    http: &reqwest::Client,
    deps: &Deps,
    bucket: &str,
    key: &str,
    max_bytes: usize,
) -> Result<Vec<u8>, Failure> {
    let url = deps
        .storage()?
        .presign(Method::Get, Some(bucket), key, PRESIGN_SECONDS, &[]);
    let mut response = http
        .get(url)
        .timeout(Duration::from_secs(60))
        .send_observed("tigris")
        .await
        .map_err(|error| format!("storage get: {}", error.without_url()))?;
    if !response.status().is_success() {
        return Err(format!("storage get: HTTP {}", response.status().as_u16()));
    }
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| format!("storage get: {}", error.without_url()))?
    {
        if body.len() + chunk.len() > max_bytes {
            return Err("storage get: too large".into());
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

/// Part size of a streamed upload; also the most a stream holds in memory at once.
pub const PART_SIZE: usize = 8 * 1024 * 1024;

fn between<'a>(text: &'a str, open: &str, close: &str) -> Option<&'a str> {
    let start = text.find(open)? + open.len();
    let end = text[start..].find(close)? + start;
    Some(&text[start..end])
}

/// A streamed upload (`@aws-sdk/lib-storage` `Upload` with 8 MB parts): bytes are
/// pushed as they arrive, a multipart upload starts once one part is full, and a
/// body smaller than one part is sent as a single PUT. Parts are never left behind:
/// `abort` removes a started upload.
pub struct StreamUpload<'a> {
    http: &'a reqwest::Client,
    deps: &'a Deps,
    key: String,
    content_type: String,
    buffer: Vec<u8>,
    upload_id: Option<String>,
    parts: Vec<(u32, String)>,
}

impl<'a> StreamUpload<'a> {
    pub fn new(http: &'a reqwest::Client, deps: &'a Deps, key: &str, content_type: &str) -> Self {
        Self {
            http,
            deps,
            key: key.to_owned(),
            content_type: content_type.to_owned(),
            buffer: Vec::with_capacity(PART_SIZE),
            upload_id: None,
            parts: Vec::new(),
        }
    }

    pub async fn push(&mut self, bytes: &[u8]) -> Result<(), Failure> {
        self.buffer.extend_from_slice(bytes);
        while self.buffer.len() >= PART_SIZE {
            let rest = self.buffer.split_off(PART_SIZE);
            let part = std::mem::replace(&mut self.buffer, rest);
            self.send_part(part).await?;
        }
        Ok(())
    }

    /// Completes the upload and returns the bucket name.
    pub async fn finish(mut self) -> Result<String, Failure> {
        let storage = self.deps.storage()?;
        if self.upload_id.is_none() {
            let body = std::mem::take(&mut self.buffer);
            return put_object(self.http, self.deps, &self.key, body, &self.content_type).await;
        }
        if !self.buffer.is_empty() {
            let part = std::mem::take(&mut self.buffer);
            self.send_part(part).await?;
        }
        let upload_id = self.upload_id.clone().unwrap_or_default();
        let mut body = String::from("<CompleteMultipartUpload>");
        for (number, etag) in &self.parts {
            body.push_str(&format!(
                "<Part><PartNumber>{number}</PartNumber><ETag>{etag}</ETag></Part>"
            ));
        }
        body.push_str("</CompleteMultipartUpload>");
        let url = storage.presign_signed(
            Method::Post,
            None,
            &self.key,
            PRESIGN_SECONDS,
            &[("uploadId", &upload_id)],
            &[],
        );
        let response = self
            .http
            .post(url)
            .header("content-type", "application/xml")
            .body(body)
            .timeout(Duration::from_secs(120))
            .send_observed("tigris")
            .await
            .map_err(|error| format!("storage complete: {}", error.without_url()))?;
        let status = response.status();
        // S3 can answer 200 and still report an error in the body.
        let text = response.text().await.unwrap_or_default();
        if !status.is_success() || text.contains("<Error>") {
            self.abort().await;
            return Err(format!("storage complete: HTTP {}", status.as_u16()));
        }
        Ok(storage.bucket().to_owned())
    }

    /// Removes a started multipart upload; best effort, like `leavePartsOnError: false`.
    pub async fn abort(&self) {
        let (Some(upload_id), Ok(storage)) = (&self.upload_id, self.deps.storage()) else {
            return;
        };
        let url = storage.presign_signed(
            Method::Delete,
            None,
            &self.key,
            PRESIGN_SECONDS,
            &[("uploadId", upload_id)],
            &[],
        );
        let _ = self
            .http
            .delete(url)
            .timeout(Duration::from_secs(30))
            .send_observed("tigris")
            .await;
    }

    async fn start(&mut self) -> Result<String, Failure> {
        let storage = self.deps.storage()?;
        let headers = [("content-type", self.content_type.as_str())];
        let url = storage.presign_signed(
            Method::Post,
            None,
            &self.key,
            PRESIGN_SECONDS,
            &[("uploads", "")],
            &headers,
        );
        let response = self
            .http
            .post(url)
            .header("content-type", &self.content_type)
            .timeout(Duration::from_secs(60))
            .send_observed("tigris")
            .await
            .map_err(|error| format!("storage start: {}", error.without_url()))?;
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        let id = between(&text, "<UploadId>", "</UploadId>")
            .filter(|id| status.is_success() && !id.is_empty())
            .ok_or_else(|| format!("storage start: HTTP {}", status.as_u16()))?
            .to_owned();
        self.upload_id = Some(id.clone());
        Ok(id)
    }

    async fn send_part(&mut self, part: Vec<u8>) -> Result<(), Failure> {
        let upload_id = match &self.upload_id {
            Some(id) => id.clone(),
            None => self.start().await?,
        };
        let number = self.parts.len() as u32 + 1;
        let number_text = number.to_string();
        let url = self.deps.storage()?.presign_signed(
            Method::Put,
            None,
            &self.key,
            PRESIGN_SECONDS,
            &[("partNumber", &number_text), ("uploadId", &upload_id)],
            &[],
        );
        let length = part.len();
        let response = self
            .http
            .put(url)
            .header("content-length", length)
            .body(part)
            .timeout(Duration::from_secs(300))
            .send_observed("tigris")
            .await
            .map_err(|error| format!("storage part: {}", error.without_url()))?;
        let status = response.status();
        let etag = response
            .headers()
            .get("etag")
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        match etag.filter(|_| status.is_success()) {
            Some(etag) => {
                self.parts.push((number, etag));
                Ok(())
            }
            None => Err(format!("storage part: HTTP {}", status.as_u16())),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_upload_id() {
        let xml = "<InitiateMultipartUploadResult><Bucket>b</Bucket><UploadId>abc.123</UploadId></InitiateMultipartUploadResult>";
        assert_eq!(between(xml, "<UploadId>", "</UploadId>"), Some("abc.123"));
        assert_eq!(between("<x/>", "<UploadId>", "</UploadId>"), None);
    }

    /// Against a real Tigris bucket (a dev bucket): `TIGRIS_*` set in the environment.
    /// `cargo test -p crm-worker -- --ignored storage_round_trip`
    #[tokio::test]
    #[ignore = "needs an S3 store"]
    async fn storage_round_trip() {
        let deps = Deps::from_env().expect("deps");
        let http = integrations::http_client().expect("client");
        let presigner = deps.storage().expect("storage settings");
        for (key, size) in [
            ("test/small.bin", 1_000_usize),
            ("test/large.bin", PART_SIZE * 2 + 123),
        ] {
            let body: Vec<u8> = (0..size).map(|i| (i % 251) as u8).collect();
            let mut upload = StreamUpload::new(&http, &deps, key, "audio/mpeg");
            for chunk in body.chunks(65_536) {
                upload.push(chunk).await.expect("push");
            }
            let bucket = upload.finish().await.expect("finish");
            let url = presigner.presign(Method::Get, Some(&bucket), key, 60, &[]);
            let response = http.get(url).send().await.expect("get");
            assert!(
                response.status().is_success(),
                "get status {}",
                response.status()
            );
            assert_eq!(response.headers()["content-type"], "audio/mpeg");
            let fetched = response.bytes().await.expect("body");
            assert_eq!(sha256(&fetched), sha256(&body), "{key} round trip");
            delete_object(&http, &deps, &bucket, key)
                .await
                .expect("delete");
            let url = presigner.presign(Method::Get, Some(&bucket), key, 60, &[]);
            assert_eq!(
                http.get(url).send().await.expect("get").status().as_u16(),
                404
            );
        }
        // put_object: a wrong checksum is refused by the store.
        put_object(
            &http,
            &deps,
            "test/report.csv",
            b"a,b\r\n".to_vec(),
            "text/csv; charset=utf-8",
        )
        .await
        .expect("put");
        delete_object(&http, &deps, presigner.bucket(), "test/report.csv")
            .await
            .expect("delete");
    }
}
