//! AI call processing step of the per-minute pass. Port of
//! `trigger/ai-call-processing.ts`.
//!
//! Recordings are transcribed on the platform's Sarvam account (speaker separation
//! on), then translated and summarised on the platform's Groq account. Tenants pay in
//! AI credits priced in SQL (`quote_ai_call_credits`), so the estimate and the charge
//! agree. A Sarvam job is asynchronous: a pass either submits it and parks the job, or
//! collects a finished one. It never waits on the provider.

use platform::outbound::ObservedSend;
use std::time::Duration;

use chrono::{DateTime, Utc};
use integrations::groq::{Groq, SourceTurn};
use integrations::sarvam::{Audio, JobStatus, Sarvam};
use jobs::JobCtx;
use platform::config::optional;
use platform::s3::Method;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::deps::{Deps, Failure, stored_code, worker_id};
use crate::tasks::{StepResult, truthy};

/// Sarvam accepts up to two hours; a job still running after three is lost.
const MAX_AUDIO_SECONDS: f64 = 2.0 * 60.0 * 60.0;
const PROVIDER_TIMEOUT_MS: i64 = 3 * 60 * 60 * 1000;
/// With no known length, the hold assumes a low phone-recorder bitrate, which
/// over-estimates; the charge is settled on the real length.
const CONSERVATIVE_BITS_PER_SECOND: f64 = 32_000.0;

/// Failures another attempt cannot fix end the job at once.
const TERMINAL_CODES: [&str; 6] = [
    "INSUFFICIENT_CREDITS",
    "AI_FEATURE_DISABLED",
    "SARVAM_JOB_FAILED",
    "SARVAM_TIMEOUT",
    "SARVAM_AUDIO_TOO_LONG",
    "SARVAM_EMPTY_TRANSCRIPT",
];

#[derive(Deserialize)]
struct Job {
    id: Uuid,
    organization_id: Uuid,
    call_id: Uuid,
    recording_id: Uuid,
    lease_token: String,
    object_bucket: String,
    object_key: String,
    mime_type: String,
    #[serde(default)]
    size_bytes: Value,
    known_duration_seconds: Option<f64>,
    provider_job_id: Option<String>,
    provider_submitted_at: Option<String>,
    /// Kept as sent, so it goes back to SQL in the same numeric form.
    #[serde(default)]
    credits_held: Value,
    generation: i64,
}

struct Providers {
    sarvam: Sarvam,
    sarvam_model: String,
    groq: Groq,
    groq_model: String,
}

fn required(name: &str) -> Result<String, Failure> {
    optional(name).ok_or_else(|| format!("{name}_MISSING"))
}

fn providers(ctx: &JobCtx) -> Result<Providers, Failure> {
    let sarvam_key = required("SARVAM_API_KEY")?;
    let sarvam_model = optional("SARVAM_STT_MODEL").unwrap_or_else(|| "saaras:v3".into());
    let groq_key = required("GROQ_API_KEY")?;
    let groq_model = required("GROQ_ANALYSIS_MODEL")?;
    let sarvam_base = optional("SARVAM_BASE_URL")
        .unwrap_or_else(|| integrations::sarvam::DEFAULT_BASE_URL.into());
    let groq_base =
        optional("GROQ_BASE_URL").unwrap_or_else(|| integrations::groq::DEFAULT_BASE_URL.into());
    Ok(Providers {
        sarvam: Sarvam::new(ctx.http.clone(), &sarvam_key, &sarvam_base),
        sarvam_model,
        groq: Groq::new(ctx.http.clone(), &groq_key, &groq_base),
        groq_model,
    })
}

fn reference_prefix(job: &Job) -> String {
    format!(
        "ai-call:{}:{}:g{}",
        job.id, job.recording_id, job.generation
    )
}

/// `Number(value)` for a size column that may come back as text.
fn js_number(value: &Value) -> f64 {
    match value {
        Value::Number(number) => number.as_f64().unwrap_or(f64::NAN),
        Value::String(text) if text.trim().is_empty() => 0.0,
        Value::String(text) => text.trim().parse().unwrap_or(f64::NAN),
        Value::Null => 0.0,
        Value::Bool(flag) => f64::from(u8::from(*flag)),
        _ => f64::NAN,
    }
}

fn as_f64(value: &Value) -> Option<f64> {
    value.as_f64()
}

async fn quote_credits(ctx: &JobCtx, seconds: f64) -> Result<Value, Failure> {
    let seconds = seconds.ceil().clamp(1.0, 86_400.0) as i64;
    match ctx
        .rpc(
            "quote_ai_call_credits",
            json!({ "target_seconds": seconds }),
        )
        .await
    {
        Ok(value @ Value::Number(_)) => Ok(value),
        _ => Err("AI_CREDIT_QUOTE_FAILED".into()),
    }
}

async fn reserve_credits(
    ctx: &JobCtx,
    organization_id: Uuid,
    amount: &Value,
    reference: &str,
) -> Result<String, Failure> {
    let result = ctx
        .rpc(
            "reserve_ai_credits",
            json!({
                "target_organization_id": organization_id,
                "target_amount": amount,
                "target_feature": "call_transcription",
                "target_reference_id": reference,
            }),
        )
        .await;
    match result {
        Ok(data) if truthy(&data) => Ok(match data {
            Value::String(id) => id,
            other => other.to_string(),
        }),
        Ok(_) => Err("AI_CREDIT_RESERVATION_FAILED".into()),
        Err(error) => {
            let text = error.to_string();
            Err(if text.contains("INSUFFICIENT_CREDITS") {
                "INSUFFICIENT_CREDITS"
            } else if text.contains("AI_FEATURE_DISABLED") {
                "AI_FEATURE_DISABLED"
            } else if text.contains("AI_CREDIT_REFERENCE_REVERSED") {
                "AI_CREDIT_REFERENCE_REVERSED"
            } else {
                "AI_CREDIT_RESERVATION_FAILED"
            }
            .into())
        }
    }
}

async fn rpc_true(ctx: &JobCtx, name: &str, args: Value, code: &str) -> Result<(), Failure> {
    match ctx.rpc(name, args).await {
        Ok(Value::Bool(true)) => Ok(()),
        _ => Err(code.into()),
    }
}

enum Outcome {
    Submitted,
    Waiting,
    Completed,
}

/// Pass 1: hold the estimated credits, then hand the recording to Sarvam.
async fn submit(
    ctx: &JobCtx,
    deps: &Deps,
    job: &Job,
    providers: &Providers,
) -> Result<Outcome, Failure> {
    let size = js_number(&job.size_bytes);
    if !(size.is_finite() && size.fract() == 0.0 && size > 0.0 && size <= 9_007_199_254_740_991.0) {
        return Err("CALL_RECORDING_EMPTY".into());
    }
    let estimated = job
        .known_duration_seconds
        .unwrap_or_else(|| (size * 8.0 / CONSERVATIVE_BITS_PER_SECOND).ceil());
    if job
        .known_duration_seconds
        .is_some_and(|known| known != 0.0 && known > MAX_AUDIO_SECONDS)
    {
        return Err("SARVAM_AUDIO_TOO_LONG".into());
    }
    let held = quote_credits(ctx, estimated.min(MAX_AUDIO_SECONDS)).await?;
    reserve_credits(
        ctx,
        job.organization_id,
        &held,
        &format!("{}:hold", reference_prefix(job)),
    )
    .await?;

    let url = deps.storage()?.presign(
        Method::Get,
        Some(&job.object_bucket),
        &job.object_key,
        900,
        &[],
    );
    let object = ctx
        .http
        .get(url)
        .timeout(Duration::from_secs(10 * 60))
        .send_observed("tigris")
        .await
        .map_err(|error| format!("storage get: {}", error.without_url()))?;
    if !object.status().is_success() {
        return Err(format!("storage get: HTTP {}", object.status().as_u16()));
    }
    let extension: String = job
        .object_key
        .rsplit('.')
        .next()
        .unwrap_or("")
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .collect();
    let extension = if extension.is_empty() {
        "audio".to_owned()
    } else {
        extension.to_lowercase()
    };
    let provider_job_id = providers
        .sarvam
        .submit(
            &providers.sarvam_model,
            Audio {
                body: reqwest::Body::wrap_stream(object.bytes_stream()),
                size_bytes: size as u64,
                file_name: format!("call-{}.{extension}", job.call_id),
                mime_type: job.mime_type.clone(),
            },
        )
        .await?;
    rpc_true(
        ctx,
        "record_ai_call_provider_submission",
        json!({
            "target_job_id": job.id,
            "target_lease_token": job.lease_token,
            "target_provider_job_id": provider_job_id,
            "target_credits_held": held,
        }),
        "AI_CALL_PROCESSING_LEASE_LOST",
    )
    .await?;
    Ok(Outcome::Submitted)
}

/// Charges the real length: the hold is committed when it already matches, otherwise
/// released and replaced by the exact amount. If the exact amount no longer fits the
/// balance, the job is charged what was held.
async fn settle_credits(
    ctx: &JobCtx,
    job: &Job,
    actual_seconds: f64,
) -> Result<(String, Value), Failure> {
    let held = job.credits_held.clone();
    if !truthy(&held) {
        return Err("AI_CREDIT_HOLD_MISSING".into());
    }
    let prefix = reference_prefix(job);
    let hold_reference = format!("{prefix}:hold");
    let actual = quote_credits(ctx, actual_seconds).await?;
    if as_f64(&actual) == as_f64(&held) {
        let id = reserve_credits(ctx, job.organization_id, &held, &hold_reference).await?;
        return Ok((id, held));
    }
    let release = async {
        let hold_id = reserve_credits(ctx, job.organization_id, &held, &hold_reference).await?;
        ctx.rpc(
            "reverse_ai_credit_reservation",
            json!({ "target_reservation_id": hold_id }),
        )
        .await
        .map_err(|_| Failure::from("AI_CREDIT_RELEASE_FAILED"))?;
        Ok::<(), Failure>(())
    }
    .await;
    match release {
        // Already released by an earlier pass of this job.
        Err(code) if code != "AI_CREDIT_REFERENCE_REVERSED" => return Err(code),
        _ => {}
    }
    match reserve_credits(
        ctx,
        job.organization_id,
        &actual,
        &format!("{prefix}:charge"),
    )
    .await
    {
        Ok(id) => Ok((id, actual)),
        Err(code) if code == "INSUFFICIENT_CREDITS" => {
            let id = reserve_credits(
                ctx,
                job.organization_id,
                &held,
                &format!("{prefix}:charge-held"),
            )
            .await?;
            Ok((id, held))
        }
        Err(code) => Err(code),
    }
}

async fn call_started_at(ctx: &JobCtx, job: &Job) -> Option<DateTime<Utc>> {
    let mut tx = ctx.service_tx().await.ok()?;
    let started: Option<Option<DateTime<Utc>>> = sqlx::query_scalar(
        "select started_at from public.calls where id = $1 and organization_id = $2",
    )
    .bind(job.call_id)
    .bind(job.organization_id)
    .fetch_optional(&mut *tx)
    .await
    .ok()?;
    let _ = tx.commit().await;
    started.flatten()
}

/// Pass 2 and later: collect Sarvam's result, translate, summarise, charge, complete.
async fn collect(
    ctx: &JobCtx,
    job: &Job,
    providers: &Providers,
    provider_job_id: &str,
) -> Result<Outcome, Failure> {
    if let Some(submitted) = job
        .provider_submitted_at
        .as_deref()
        .and_then(|text| DateTime::parse_from_rfc3339(text).ok())
        && (Utc::now() - submitted.with_timezone(&Utc)).num_milliseconds() > PROVIDER_TIMEOUT_MS
    {
        return Err("SARVAM_TIMEOUT".into());
    }
    let output_file = match providers.sarvam.status(provider_job_id).await? {
        JobStatus::Running => {
            rpc_true(
                ctx,
                "defer_ai_call_provider_poll",
                json!({ "target_job_id": job.id, "target_lease_token": job.lease_token }),
                "AI_CALL_PROCESSING_LEASE_LOST",
            )
            .await?;
            return Ok(Outcome::Waiting);
        }
        JobStatus::Failed => return Err("SARVAM_JOB_FAILED".into()),
        JobStatus::Completed { output_file } => output_file,
    };

    let result = providers
        .sarvam
        .download(provider_job_id, &output_file)
        .await?;
    let duration = (result
        .duration_seconds
        .map(|seconds| seconds as f64)
        .or(job.known_duration_seconds)
        .unwrap_or(1.0))
    .clamp(1.0, 86_400.0);
    let reference: String = format!("sarvam:{}:{provider_job_id}", providers.sarvam_model)
        .chars()
        .take(200)
        .collect();
    rpc_true(
        ctx,
        "save_ai_call_provider_transcript",
        json!({
            "target_job_id": job.id,
            "target_lease_token": job.lease_token,
            "target_raw_transcript": result.transcript,
            "target_language": result.language_code,
            "target_speaker_turns": result.turns.iter().map(|turn| json!({
                "speaker": "UNKNOWN",
                "text": turn.text,
                "original_text": turn.text,
                "start": turn.start,
                "end": turn.end,
            })).collect::<Vec<_>>(),
            "target_audio_duration_seconds": duration.round() as i64,
            "target_provider_reference": reference,
        }),
        "AI_TRANSCRIPTION_SAVE_FAILED",
    )
    .await?;

    let source: Vec<SourceTurn> = result
        .turns
        .iter()
        .map(|turn| SourceTurn {
            speaker_id: turn.speaker_id.clone(),
            text: turn.text.clone(),
        })
        .collect();
    let translation = providers
        .groq
        .translate_turns(
            &providers.groq_model,
            result.language_code.as_deref(),
            &source,
        )
        .await?;
    let turns: Vec<Value> = result
        .turns
        .iter()
        .enumerate()
        .map(|(index, turn)| {
            let speaker = translation
                .roles
                .get(&turn.speaker_id)
                .map_or("UNKNOWN", String::as_str);
            json!({
                "speaker": speaker,
                "text": translation.english.get(index).unwrap_or(&turn.text),
                "original_text": turn.text,
                "start": turn.start,
                "end": turn.end,
            })
        })
        .collect();
    let english_transcript = turns
        .iter()
        .map(|turn| {
            let speaker = turn["speaker"].as_str().unwrap_or("UNKNOWN");
            let label = if speaker == "UNKNOWN" {
                "SPEAKER"
            } else {
                speaker
            };
            format!("{label}: {}", turn["text"].as_str().unwrap_or(""))
        })
        .collect::<Vec<_>>()
        .join("\n");
    let analysis = providers
        .groq
        .analyze_call(
            &providers.groq_model,
            &english_transcript,
            call_started_at(ctx, job).await,
        )
        .await?;
    rpc_true(
        ctx,
        "save_ai_call_analysis_result",
        json!({
            "target_job_id": job.id,
            "target_lease_token": job.lease_token,
            "target_normalized_transcript": english_transcript,
            "target_speaker_turns": turns,
            "target_separation_method": "PROVIDER_DIARIZATION",
            "target_summary": analysis.summary,
            "target_suggestions": analysis.fields,
            "target_analysis_model_reference": format!("groq:{}", providers.groq_model),
        }),
        "AI_ANALYSIS_SAVE_FAILED",
    )
    .await?;

    let (reservation_id, charged) = settle_credits(ctx, job, duration).await?;
    match ctx
        .rpc(
            "commit_ai_credit_reservation",
            json!({ "target_reservation_id": reservation_id }),
        )
        .await
    {
        Ok(data) if truthy(&data) => {}
        _ => return Err("AI_CREDIT_COMMIT_FAILED".into()),
    }
    rpc_true(
        ctx,
        "complete_ai_call_processing_job",
        json!({
            "target_job_id": job.id,
            "target_lease_token": job.lease_token,
            "target_billing_mode": "PLATFORM_CREDITS",
            "target_credits_consumed": charged,
        }),
        "AI_CALL_PROCESSING_LEASE_LOST",
    )
    .await?;
    Ok(Outcome::Completed)
}

async fn process(ctx: &JobCtx, deps: &Deps, job: &Job) -> Result<Outcome, Failure> {
    let providers = providers(ctx)?;
    match job.provider_job_id.as_deref().filter(|id| !id.is_empty()) {
        Some(provider_job_id) => collect(ctx, job, &providers, provider_job_id).await,
        None => submit(ctx, deps, job, &providers).await,
    }
}

pub async fn run(ctx: &JobCtx, deps: &Deps) -> StepResult {
    let rows = ctx
        .rpc(
            "claim_ai_call_processing_jobs",
            json!({ "target_worker_id": worker_id("ai-call-processing"), "target_batch_size": 2 }),
        )
        .await
        .map_err(|error| error.to_string())?;
    let jobs: Vec<Job> = match rows {
        Value::Null => Vec::new(),
        other => serde_json::from_value(other).map_err(|error| format!("claim rows: {error}"))?,
    };
    // The TS built its storage client here and failed the pass without one.
    if !jobs.is_empty() {
        deps.storage()?;
    }
    let (mut submitted, mut waiting, mut completed, mut retried, mut failed) = (0, 0, 0, 0, 0);
    for job in &jobs {
        match process(ctx, deps, job).await {
            Ok(Outcome::Submitted) => submitted += 1,
            Ok(Outcome::Waiting) => waiting += 1,
            Ok(Outcome::Completed) => completed += 1,
            Err(failure) => {
                let code = stored_code(&failure, "AI_CALL_PROCESSING_RETRY");
                let terminal = TERMINAL_CODES.contains(&code.as_str());
                tracing::warn!(job = %job.id, %code, "ai call processing failed");
                ctx.rpc(
                    if terminal {
                        "fail_ai_call_processing_job"
                    } else {
                        "retry_ai_call_processing_job"
                    },
                    json!({
                        "target_job_id": job.id,
                        "target_lease_token": job.lease_token,
                        "target_safe_error_code": code,
                    }),
                )
                .await
                .map_err(|error| error.to_string())?;
                if terminal {
                    failed += 1;
                } else {
                    retried += 1;
                }
            }
        }
    }
    Ok(json!({
        "claimed": jobs.len(),
        "submitted": submitted,
        "waiting": waiting,
        "completed": completed,
        "retried": retried,
        "failed": failed,
    }))
}
