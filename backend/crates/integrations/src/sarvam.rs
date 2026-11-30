//! Sarvam batch speech-to-text (`trigger/providers/sarvam-stt.ts`):
//! <https://docs.sarvam.ai/api-reference/speech-to-text/stt/job>
//!
//! The short REST endpoint stops at 30 seconds of audio, so call recordings go through
//! the batch job API: create, upload, start, poll, download. Speaker separation is on.
//! Errors leave as fixed codes; a network failure leaves as plain text so callers store
//! their own fallback. Provider bodies are never surfaced.

use platform::outbound::ObservedSend;
use std::time::Duration;

use serde_json::{Map, Value, json};

pub const DEFAULT_BASE_URL: &str = "https://api.sarvam.ai";

pub type SarvamResult<T> = Result<T, String>;

#[derive(Debug, Clone)]
pub struct Sarvam {
    client: reqwest::Client,
    api_key: String,
    /// `{base}/speech-to-text/job/v1`
    job_base: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Turn {
    pub speaker_id: String,
    pub text: String,
    pub start: Option<f64>,
    pub end: Option<f64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Transcript {
    pub transcript: String,
    pub language_code: Option<String>,
    pub turns: Vec<Turn>,
    pub duration_seconds: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JobStatus {
    Running,
    Completed { output_file: String },
    Failed,
}

pub struct Audio {
    pub body: reqwest::Body,
    pub size_bytes: u64,
    pub file_name: String,
    pub mime_type: String,
}

fn failure_code(status: u16) -> String {
    match status {
        401 | 403 => "SARVAM_AUTH_FAILED",
        429 => "SARVAM_RATE_LIMITED",
        500.. => "SARVAM_UNAVAILABLE",
        _ => "SARVAM_REQUEST_FAILED",
    }
    .into()
}

fn network(error: reqwest::Error) -> String {
    format!("sarvam: {}", error.without_url())
}

fn signed_url(map: Option<&Value>, file_name: &str) -> SarvamResult<String> {
    map.and_then(|map| map.get(file_name))
        .and_then(|entry| entry.get("file_url"))
        .and_then(Value::as_str)
        .filter(|url| url.starts_with("https://"))
        .map(str::to_owned)
        .ok_or_else(|| "SARVAM_MALFORMED_RESPONSE".into())
}

fn chars(text: &str, limit: usize) -> String {
    text.chars().take(limit).collect()
}

impl Sarvam {
    pub fn new(client: reqwest::Client, api_key: &str, base_url: &str) -> Self {
        Self {
            client,
            api_key: api_key.to_owned(),
            job_base: format!("{}/speech-to-text/job/v1", base_url.trim_end_matches('/')),
        }
    }

    async fn json(
        &self,
        method: reqwest::Method,
        url: &str,
        body: Option<Value>,
    ) -> SarvamResult<Map<String, Value>> {
        let mut request = self
            .client
            .request(method, url)
            .header("api-subscription-key", &self.api_key)
            .timeout(Duration::from_secs(60));
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send_observed("sarvam").await.map_err(network)?;
        if !response.status().is_success() {
            return Err(failure_code(response.status().as_u16()));
        }
        match response.json::<Value>().await {
            Ok(Value::Object(map)) => Ok(map),
            _ => Err("SARVAM_MALFORMED_RESPONSE".into()),
        }
    }

    /// Creates the job, uploads the recording (streamed, never buffered) and starts
    /// it. Returns Sarvam's job id.
    pub async fn submit(&self, model: &str, audio: Audio) -> SarvamResult<String> {
        let created = self
            .json(
                reqwest::Method::POST,
                &self.job_base,
                Some(json!({
                    "job_parameters": {
                        "model": model,
                        "mode": "transcribe",
                        "language_code": "unknown",
                        "with_diarization": true,
                        "num_speakers": 2,
                    }
                })),
            )
            .await?;
        let job_id = created
            .get("job_id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .ok_or_else(|| "SARVAM_MALFORMED_RESPONSE".to_owned())?
            .to_owned();

        let upload = self
            .json(
                reqwest::Method::POST,
                &format!("{}/upload-files", self.job_base),
                Some(json!({ "job_id": job_id, "files": [audio.file_name] })),
            )
            .await?;
        let upload_url = signed_url(upload.get("upload_urls"), &audio.file_name)?;
        let azure = upload
            .get("storage_container_type")
            .and_then(Value::as_str)
            .is_some_and(|kind| kind.starts_with("Azure"));
        let mut put = self
            .client
            .put(upload_url)
            .header("content-type", &audio.mime_type)
            .header("content-length", audio.size_bytes)
            .body(audio.body)
            .timeout(Duration::from_secs(10 * 60));
        if azure {
            put = put.header("x-ms-blob-type", "BlockBlob");
        }
        let put = put.send_observed("sarvam").await.map_err(network)?;
        if !put.status().is_success() {
            return Err("SARVAM_UPLOAD_FAILED".into());
        }

        self.json(
            reqwest::Method::POST,
            &format!("{}/{}/start", self.job_base, encode_component(&job_id)),
            None,
        )
        .await?;
        Ok(job_id)
    }

    pub async fn status(&self, job_id: &str) -> SarvamResult<JobStatus> {
        let status = self
            .json(
                reqwest::Method::GET,
                &format!("{}/{}/status", self.job_base, encode_component(job_id)),
                None,
            )
            .await?;
        Ok(parse_status(&status))
    }

    pub async fn download(&self, job_id: &str, output_file: &str) -> SarvamResult<Transcript> {
        let download = self
            .json(
                reqwest::Method::POST,
                &format!("{}/download-files", self.job_base),
                Some(json!({ "job_id": job_id, "files": [output_file] })),
            )
            .await?;
        let url = signed_url(download.get("download_urls"), output_file)?;
        let response = self
            .client
            .get(url)
            .timeout(Duration::from_secs(60))
            .send_observed("sarvam")
            .await
            .map_err(network)?;
        if !response.status().is_success() {
            return Err("SARVAM_RESULT_DOWNLOAD_FAILED".into());
        }
        parse_result(&response.json::<Value>().await.unwrap_or(Value::Null))
    }
}

/// `encodeURIComponent`
fn encode_component(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

pub fn parse_status(status: &Map<String, Value>) -> JobStatus {
    match status.get("job_state").and_then(Value::as_str) {
        Some("Accepted" | "Pending" | "Running") => return JobStatus::Running,
        Some("Completed" | "PartiallyCompleted") => {}
        _ => return JobStatus::Failed,
    }
    let details = status
        .get("job_details")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for detail in &details {
        if detail.get("state").and_then(Value::as_str) != Some("Success") {
            continue;
        }
        let Some(outputs) = detail.get("outputs").and_then(Value::as_array) else {
            continue;
        };
        if let Some(file) = outputs
            .iter()
            .find_map(|file| file.get("file_name").and_then(Value::as_str))
        {
            return JobStatus::Completed {
                output_file: file.to_owned(),
            };
        }
    }
    JobStatus::Failed
}

fn seconds(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|seconds| seconds.is_finite() && *seconds >= 0.0)
}

pub fn parse_result(payload: &Value) -> SarvamResult<Transcript> {
    let Some(record) = payload.as_object() else {
        return Err("SARVAM_MALFORMED_RESULT".into());
    };
    let entries = record
        .get("diarized_transcript")
        .and_then(|value| value.get("entries"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let turns: Vec<Turn> = entries
        .iter()
        .filter_map(Value::as_object)
        .filter_map(|entry| {
            let text = entry
                .get("transcript")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if text.is_empty() {
                return None;
            }
            let speaker = match entry.get("speaker_id") {
                None | Some(Value::Null) => "unknown".to_owned(),
                Some(Value::String(text)) => text.clone(),
                Some(other) => other.to_string(),
            };
            Some(Turn {
                speaker_id: chars(&speaker, 20),
                text: chars(text, 12_000),
                start: seconds(entry.get("start_time_seconds")),
                end: seconds(entry.get("end_time_seconds")),
            })
        })
        .collect();
    let transcript = match record
        .get("transcript")
        .and_then(Value::as_str)
        .map(str::trim)
    {
        Some(text) if !text.is_empty() => text.to_owned(),
        _ => turns
            .iter()
            .map(|turn| turn.text.as_str())
            .collect::<Vec<_>>()
            .join("\n"),
    };
    if transcript.is_empty() {
        return Err("SARVAM_EMPTY_TRANSCRIPT".into());
    }
    let chunk_ends: Vec<Option<f64>> = record
        .get("timestamps")
        .and_then(|value| value.get("end_time_seconds"))
        .and_then(Value::as_array)
        .map(|ends| ends.iter().map(|end| seconds(Some(end))).collect())
        .unwrap_or_default();
    let maximum = turns
        .iter()
        .map(|turn| turn.end)
        .chain(chunk_ends)
        .flatten()
        .fold(None, |best: Option<f64>, end| {
            Some(best.map_or(end, |best| best.max(end)))
        });
    let language_code = record
        .get("language_code")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|code| !code.is_empty())
        .map(|code| chars(code, 20));
    let turns = if turns.is_empty() {
        vec![Turn {
            speaker_id: "unknown".into(),
            text: chars(&transcript, 12_000),
            start: None,
            end: None,
        }]
    } else {
        turns
    };
    Ok(Transcript {
        transcript: chars(&transcript, 1_000_000),
        language_code,
        turns,
        duration_seconds: maximum.map(|end| end.ceil() as i64),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_status_and_result() {
        let running = json!({ "job_state": "Pending" });
        assert_eq!(
            parse_status(running.as_object().unwrap()),
            JobStatus::Running
        );
        let done = json!({ "job_state": "Completed", "job_details": [
            { "state": "Failed", "outputs": [{ "file_name": "x.json" }] },
            { "state": "Success", "outputs": [{}, { "file_name": "call.json" }] },
        ]});
        assert_eq!(
            parse_status(done.as_object().unwrap()),
            JobStatus::Completed {
                output_file: "call.json".into()
            }
        );
        let empty = json!({ "job_state": "Completed", "job_details": [] });
        assert_eq!(parse_status(empty.as_object().unwrap()), JobStatus::Failed);

        let result = parse_result(&json!({
            "transcript": "  ",
            "language_code": "hi-IN",
            "diarized_transcript": { "entries": [
                { "transcript": " Namaste ", "speaker_id": 0, "start_time_seconds": 0.5, "end_time_seconds": 2.2 },
                { "transcript": "", "speaker_id": "1" },
                { "transcript": "Haan ji", "speaker_id": "1", "end_time_seconds": 4.1 },
            ]},
            "timestamps": { "end_time_seconds": [3.0, null] },
        }))
        .unwrap();
        assert_eq!(result.transcript, "Namaste\nHaan ji");
        assert_eq!(result.turns.len(), 2);
        assert_eq!(result.turns[0].speaker_id, "0");
        assert_eq!(result.duration_seconds, Some(5));
        assert_eq!(result.language_code.as_deref(), Some("hi-IN"));
        assert_eq!(
            parse_result(&json!({ "transcript": "" })).unwrap_err(),
            "SARVAM_EMPTY_TRANSCRIPT"
        );
        let single = parse_result(&json!({ "transcript": "hello" })).unwrap();
        assert_eq!(single.turns[0].speaker_id, "unknown");
        assert_eq!(single.duration_seconds, None);
        assert_eq!(encode_component("a b/c"), "a%20b%2Fc");
    }
}
