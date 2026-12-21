//! Tenant AI provider keys (`_shared/ai-provider.ts`): OpenRouter for text, image and
//! analysis, Google AI (Gemini) for text and image, Groq for text. All three speak the
//! OpenAI-compatible API for text and the model list; Google makes images through its own
//! Interactions API instead (the worker calls it). The base URLs come from
//! `OPENROUTER_BASE_URL`, `GOOGLE_AI_BASE_URL` and `GROQ_BASE_URL`, the same settings the
//! worker reads, so tests point them at a fake server.

use platform::outbound::ObservedSend;
use std::time::Duration;

use serde_json::{Map, Value};

pub const OPENROUTER_BASE_URL: &str = "https://openrouter.ai/api/v1";
/// Google's OpenAI-compatible endpoint (text, model list). Bearer auth with the API key.
pub const GOOGLE_AI_BASE_URL: &str = "https://generativelanguage.googleapis.com/v1beta/openai";
/// Google's native API root, where `/interactions` makes images (`x-goog-api-key`).
pub const GOOGLE_AI_NATIVE_BASE_URL: &str = "https://generativelanguage.googleapis.com/v1beta";

/// The four model slots a connection can fill, in the order the TS lists them.
pub const MODEL_SLOTS: [&str; 4] = [
    "text_model",
    "image_model",
    "transcription_model",
    "analysis_model",
];

fn env_base(name: &str, fallback: &str) -> String {
    std::env::var(name)
        .ok()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| fallback.to_owned())
        .trim_end_matches('/')
        .to_owned()
}

/// The OpenAI-compatible base URL for `openrouter`, `google_ai` or `groq`.
pub fn base_url(provider_key: &str) -> String {
    match provider_key {
        "openrouter" => env_base("OPENROUTER_BASE_URL", OPENROUTER_BASE_URL),
        "google_ai" => env_base("GOOGLE_AI_BASE_URL", GOOGLE_AI_BASE_URL),
        _ => env_base("GROQ_BASE_URL", crate::groq::DEFAULT_BASE_URL),
    }
}

/// Google's native API root (image generation through `/interactions`).
pub fn google_native_base_url() -> String {
    env_base("GOOGLE_AI_NATIVE_BASE_URL", GOOGLE_AI_NATIVE_BASE_URL)
}

/// Google lists models as `models/<id>`; the id alone is what a request names.
fn model_id(listed: &str) -> &str {
    listed.trim().trim_start_matches("models/")
}

/// `configuredModelIds`: the filled slots, trimmed.
pub fn configured_models(models: &Map<String, Value>) -> Vec<String> {
    MODEL_SLOTS
        .iter()
        .filter_map(|slot| models.get(*slot).and_then(Value::as_str))
        .filter(|model| !model.is_empty())
        .map(|model| model.trim().to_owned())
        .collect()
}

/// `testAiProviderCredential`: the key lists models and every chosen model is among them.
/// Returns the account label stored on the connection; the error is a code only, never
/// a provider response.
pub async fn test_credential(
    http: &reqwest::Client,
    provider_key: &str,
    api_key: &str,
    models: &Map<String, Value>,
) -> Result<&'static str, &'static str> {
    let selected = configured_models(models);
    if selected.is_empty() {
        return Err("AI_MODEL_REQUIRED");
    }
    let response = http
        .get(format!("{}/models", base_url(provider_key)))
        .bearer_auth(api_key)
        .timeout(Duration::from_secs(20))
        .send_observed("ai-provider")
        .await
        .map_err(|_| "AI_PROVIDER_AUTH_FAILED")?;
    if !response.status().is_success() {
        return Err("AI_PROVIDER_AUTH_FAILED");
    }
    let payload: Value = response.json().await.unwrap_or(Value::Null);
    let available: std::collections::HashSet<&str> = payload
        .get("data")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|model| model.get("id").and_then(Value::as_str))
        .map(model_id)
        .filter(|id| !id.is_empty())
        .collect();
    if selected
        .iter()
        .any(|model| !available.contains(model.as_str()))
    {
        return Err("AI_MODEL_UNAVAILABLE");
    }
    Ok(match provider_key {
        "openrouter" => "OpenRouter API key",
        "google_ai" => "Google AI API key",
        _ => "Groq API key",
    })
}

/// One OpenAI-compatible chat completion. `Some((status_ok, payload))` once the provider
/// answered with JSON; `None` when it could not be reached, timed out or answered with
/// something that is not JSON. Callers apply their own rules to the reply.
pub async fn chat(
    http: &reqwest::Client,
    base_url: &str,
    api_key: &str,
    body: &Value,
    timeout: Duration,
) -> Option<(bool, Value)> {
    let response = http
        .post(format!(
            "{}/chat/completions",
            base_url.trim_end_matches('/')
        ))
        .bearer_auth(api_key)
        .json(body)
        .timeout(timeout)
        .send_observed("ai-provider")
        .await
        .ok()?;
    let status_ok = response.status().is_success();
    let payload: Value = response.json().await.ok()?;
    Some((status_ok, payload))
}

/// `payload?.choices?.[0]?.message?.content`.
pub fn reply_content(payload: &Value) -> Option<&Value> {
    payload
        .get("choices")
        .and_then(|choices| choices.get(0))
        .and_then(|choice| choice.get("message"))
        .and_then(|message| message.get("content"))
}

/// `payload?.error` is truthy.
pub fn reply_error(payload: &Value) -> bool {
    payload.get("error").is_some_and(|error| match error {
        Value::Null | Value::Bool(false) => false,
        Value::String(text) => !text.is_empty(),
        Value::Number(number) => number.as_f64().is_some_and(|n| n != 0.0),
        _ => true,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn lists_filled_slots_in_order() {
        let models = json!({
            "analysis_model": " a/b ",
            "text_model": "t",
            "image_model": "",
            "other": "x",
        });
        assert_eq!(
            configured_models(models.as_object().unwrap()),
            vec!["t".to_owned(), "a/b".to_owned()]
        );
    }

    #[test]
    fn google_model_names_match_without_the_prefix() {
        assert_eq!(
            model_id("models/gemini-3.1-flash-image"),
            "gemini-3.1-flash-image"
        );
        assert_eq!(model_id(" openai/gpt-5.4-mini "), "openai/gpt-5.4-mini");
        assert!(base_url("google_ai").ends_with("/v1beta/openai"));
        assert!(google_native_base_url().ends_with("/v1beta"));
    }
}
