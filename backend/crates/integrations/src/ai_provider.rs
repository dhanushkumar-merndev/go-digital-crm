//! Tenant AI provider keys (`_shared/ai-provider.ts`): OpenRouter for text, image and
//! analysis, Groq for text. Both speak the OpenAI-compatible API. The base URLs come
//! from `OPENROUTER_BASE_URL` and `GROQ_BASE_URL`, the same settings the worker reads, so
//! tests point them at a fake server.

use platform::outbound::ObservedSend;
use std::time::Duration;

use serde_json::{Map, Value};

pub const OPENROUTER_BASE_URL: &str = "https://openrouter.ai/api/v1";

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

/// The OpenAI-compatible base URL for `openrouter` or `groq`.
pub fn base_url(provider_key: &str) -> String {
    if provider_key == "openrouter" {
        env_base("OPENROUTER_BASE_URL", OPENROUTER_BASE_URL)
    } else {
        env_base("GROQ_BASE_URL", crate::groq::DEFAULT_BASE_URL)
    }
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
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .collect();
    if selected
        .iter()
        .any(|model| !available.contains(model.as_str()))
    {
        return Err("AI_MODEL_UNAVAILABLE");
    }
    Ok(if provider_key == "openrouter" {
        "OpenRouter API key"
    } else {
        "Groq API key"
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
}
