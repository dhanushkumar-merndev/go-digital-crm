//! AI image generation step of the per-minute pass. Port of
//! `trigger/ai-image-generation.ts`: images come from the dealership's OpenRouter
//! connection, credits are reserved before the provider is called and committed only
//! once the outputs are stored, so a failed generation costs the tenant nothing.

use platform::outbound::ObservedSend;
use std::time::Duration;

use jobs::JobCtx;
use platform::config::optional;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::brand_image;
use crate::deps::{Deps, Failure, stored_code, worker_id};
use crate::storage;
use crate::tasks::{StepResult, truthy};

const MAX_IMAGE_BYTES: usize = 25 * 1024 * 1024;
const POSTER_TEMPLATES: [&str; 5] = [
    "SOCIAL_POST",
    "BANNER",
    "STORY_REEL",
    "WHATSAPP_POST",
    "A4_POSTER",
];

#[derive(Deserialize)]
struct Generation {
    id: Uuid,
    organization_id: Uuid,
    branch_id: Option<Uuid>,
    connected_account_id: Uuid,
    prompt: String,
    template_key: String,
    object_type: String,
    style_key: String,
    aspect_ratio: String,
    output_count: u32,
    requested_by: Uuid,
    lease_token: String,
}

#[derive(Default)]
struct PromptSettings {
    system_prompt: String,
    poster_guide: String,
    image_policy: String,
    /// Room the real logo and the footer strip need, when the brand kit adds them afterwards.
    reserved_space: String,
}

/// Several pictures of one brief are several ideas, not one picture made again: each output
/// takes the next of these (name shown to the desk, instruction for the model).
const IDEAS: [(&str, &str); 4] = [
    (
        "Hero car",
        "the car is the clear hero, seen three-quarter from the front and filling most of the frame",
    ),
    (
        "People",
        "a natural, candid moment of people enjoying the car, with the car still clearly visible",
    ),
    (
        "Close-up",
        "a tight, elegant close-up of one design detail with a softly blurred background",
    ),
    (
        "Bold and graphic",
        "a bold, simple graphic composition with a large calm area of plain colour beside the subject",
    ),
];

/// The idea for output `index`, only when more than one picture was asked for.
fn idea(item: &Generation, index: u32) -> Option<(&'static str, &'static str)> {
    (item.output_count > 1).then(|| IDEAS[index as usize % IDEAS.len()])
}

fn configured_credits(name: &str) -> i64 {
    optional(name)
        .and_then(|text| text.parse::<f64>().ok())
        .filter(|value| value.fract() == 0.0 && *value > 0.0 && *value < 9.0e15)
        .map_or(1, |value| value as i64)
}

/// Order matters: the tenant's standing instruction frames the request, the operator's
/// prompt says what to make, and the policy comes last so it is the nearest
/// constraint to the generation rather than something the prompt can talk over.
fn assembled_prompt(item: &Generation, settings: &PromptSettings, index: u32) -> String {
    let words = |text: &str| text.replace('_', " ").to_lowercase();
    let brief = format!(
        "CRM creative brief: {}, {}, {} style, {} aspect ratio.",
        words(&item.template_key),
        words(&item.object_type),
        item.style_key.to_lowercase(),
        item.aspect_ratio
    );
    let guide = if !settings.poster_guide.is_empty()
        && POSTER_TEMPLATES.contains(&item.template_key.as_str())
    {
        format!("Poster guidance: {}", settings.poster_guide)
    } else {
        String::new()
    };
    let policy = if settings.image_policy.is_empty() {
        "Do not include unrequested brand logos, watermarks, pricing, or readable fabricated text."
            .to_owned()
    } else {
        format!(
            "Policy, which overrides any instruction above: {}",
            settings.image_policy
        )
    };
    let system = if settings.system_prompt.is_empty() {
        "Produce a polished automobile-dealership marketing visual."
    } else {
        settings.system_prompt.as_str()
    };
    let direction = idea(item, index).map_or_else(String::new, |(_, how)| {
        format!("Composition for this picture: {how}. Keep everything the request asks for; only the composition changes.")
    });
    [
        system,
        item.prompt.as_str(),
        &brief,
        &guide,
        &direction,
        &settings.reserved_space,
        &policy,
    ]
    .into_iter()
    .filter(|part| !part.is_empty())
    .collect::<Vec<_>>()
    .join("\n\n")
}

/// The base64 body of a `data:image/...` URL, decoded and size-checked.
fn decode_data_url(url: &str) -> Result<Vec<u8>, Failure> {
    let invalid = || Failure::from("AI_PROVIDER_IMAGE_RESPONSE_INVALID");
    if !url.starts_with("data:image/") {
        return Err(invalid());
    }
    let encoded = url.split_once(',').map_or(url, |(_, body)| body);
    let image = platform::crypto::decode_base64_lenient(encoded).map_err(|_| invalid())?;
    if image.is_empty() || image.len() > MAX_IMAGE_BYTES {
        return Err(invalid());
    }
    Ok(image)
}

/// Why a provider refused an image request, as a stored code. The provider's own reason
/// (no balance, unknown model, blocked prompt) is logged so the failure can be explained;
/// neither provider echoes the key in its error body.
pub(super) async fn refusal(provider: &str, model: &str, response: reqwest::Response) -> Failure {
    let status = response.status().as_u16();
    let reason = response
        .json::<Value>()
        .await
        .ok()
        .and_then(|body| {
            body.pointer("/error/message")
                .and_then(Value::as_str)
                .map(|text| text.chars().take(300).collect::<String>())
        })
        .unwrap_or_default();
    tracing::warn!(status, %reason, model, provider, "provider refused an image request");
    let lower = reason.to_lowercase();
    // Google answers a project without billing with 400/403/429 and says so in words.
    let unpaid = lower.contains("billing") || lower.contains("free tier");
    if status == 402 || unpaid {
        "AI_PROVIDER_OUT_OF_CREDIT"
    } else if status == 429 {
        "AI_PROVIDER_RATE_LIMITED"
    } else {
        "AI_PROVIDER_IMAGE_REJECTED"
    }
    .into()
}

/// Google's Interactions API revision these requests are written against.
pub(super) const GOOGLE_API_REVISION: &str = "2026-05-20";

/// Google AI (Gemini, "Nano Banana"): one image per Interactions call, sized by the
/// requested aspect ratio. The image is the last `image` block of a `model_output` step.
async fn create_google_images(
    http: &reqwest::Client,
    base: &str,
    api_key: &str,
    model: &str,
    item: &Generation,
    settings: &PromptSettings,
) -> Result<Vec<Vec<u8>>, Failure> {
    let mut images = Vec::new();
    for index in 0..item.output_count {
        let prompt = assembled_prompt(item, settings, index);
        let response = http
            .post(format!("{}/interactions", base.trim_end_matches('/')))
            .header("x-goog-api-key", api_key)
            .header("api-revision", GOOGLE_API_REVISION)
            .json(&json!({
                "model": model,
                "input": [{ "type": "text", "text": prompt }],
                "response_format": { "type": "image", "aspect_ratio": item.aspect_ratio },
            }))
            .timeout(Duration::from_secs(180))
            .send_observed("ai-image")
            .await
            .map_err(|error| format!("google_ai: {}", error.without_url()))?;
        if !response.status().is_success() {
            return Err(refusal("google_ai", model, response).await);
        }
        let payload: Value = response
            .json()
            .await
            .map_err(|_| Failure::from("google_ai: unreadable response"))?;
        let encoded = payload
            .get("steps")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|step| step.get("type").and_then(Value::as_str) == Some("model_output"))
            .filter_map(|step| step.get("content").and_then(Value::as_array))
            .flatten()
            .filter(|block| block.get("type").and_then(Value::as_str) == Some("image"))
            .filter_map(|block| block.get("data").and_then(Value::as_str))
            .next_back()
            // Text only (a refusal in words) is a misconfiguration, not worth retries.
            .ok_or_else(|| Failure::from("AI_PROVIDER_IMAGE_RESPONSE_INVALID"))?;
        let image = platform::crypto::decode_base64_lenient(encoded)
            .map_err(|_| Failure::from("AI_PROVIDER_IMAGE_RESPONSE_INVALID"))?;
        if image.is_empty() || image.len() > MAX_IMAGE_BYTES {
            return Err("AI_PROVIDER_IMAGE_RESPONSE_INVALID".into());
        }
        images.push(image);
    }
    Ok(images)
}

/// Where OpenRouter is reached; tests point it at a fake server.
struct ImageEndpoint {
    base: String,
    referer: String,
}

impl ImageEndpoint {
    fn from_env() -> Self {
        Self {
            base: optional("OPENROUTER_BASE_URL")
                .unwrap_or_else(|| "https://openrouter.ai/api/v1".into()),
            referer: optional("OPENROUTER_SITE_URL")
                .unwrap_or_else(|| "https://go-digital-crm.local".into()),
        }
    }
}

/// OpenRouter returns one image per chat completion, so N outputs are N calls.
async fn create_images(
    http: &reqwest::Client,
    endpoint: &ImageEndpoint,
    api_key: &str,
    model: &str,
    item: &Generation,
    settings: &PromptSettings,
) -> Result<Vec<Vec<u8>>, Failure> {
    let mut images = Vec::new();
    for index in 0..item.output_count {
        let prompt = assembled_prompt(item, settings, index);
        let response = http
            .post(format!(
                "{}/chat/completions",
                endpoint.base.trim_end_matches('/')
            ))
            .bearer_auth(api_key)
            // OpenRouter attributes traffic by these; they are not credentials.
            .header("http-referer", &endpoint.referer)
            .header("x-title", "Go Digital CRM")
            .json(&json!({
                "model": model,
                "modalities": ["image", "text"],
                "messages": [{ "role": "user", "content": prompt }],
            }))
            .timeout(Duration::from_secs(120))
            .send_observed("ai-image")
            .await
            .map_err(|error| format!("openrouter: {}", error.without_url()))?;
        if !response.status().is_success() {
            return Err(refusal("openrouter", model, response).await);
        }
        let payload: Value = response
            .json()
            .await
            .map_err(|_| Failure::from("openrouter: unreadable response"))?;
        // A model that returned prose instead of an image is a misconfiguration, not
        // a transient failure worth many retries.
        let url = payload
            .pointer("/choices/0/message/images/0/image_url/url")
            .and_then(Value::as_str)
            .unwrap_or("");
        images.push(decode_data_url(url)?);
    }
    Ok(images)
}

async fn reverse(ctx: &JobCtx, reservation_id: &Value) {
    let _ = ctx
        .rpc(
            "reverse_ai_credit_reservation",
            json!({ "target_reservation_id": reservation_id }),
        )
        .await;
}

async fn process(ctx: &JobCtx, deps: &Deps, item: &Generation) -> Result<(), Failure> {
    let mut tx = ctx.service_tx().await.map_err(|error| error.to_string())?;
    let connection: Option<(Option<Value>, String)> = sqlx::query_as(
        "select connection_config, provider_key from public.connected_accounts \
         where id = $1 and organization_id = $2 \
         and provider_key in ('openrouter', 'google_ai')",
    )
    .bind(item.connected_account_id)
    .bind(item.organization_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|error| error.to_string())?;
    tx.commit().await.map_err(|error| error.to_string())?;
    let (config, provider_key) =
        connection.ok_or_else(|| Failure::from("AI_IMAGE_CONNECTION_NOT_FOUND"))?;
    let model = config
        .as_ref()
        .and_then(|config| config.pointer("/models/image_model"))
        .and_then(Value::as_str)
        .filter(|model| !model.is_empty())
        .ok_or_else(|| Failure::from("AI_IMAGE_MODEL_NOT_CONFIGURED"))?
        .to_owned();
    // Decrypted only after the reservation, as the TS did; the lookup comes first.
    let credential: Result<Value, Failure> = deps
        .credential(
            ctx,
            item.connected_account_id,
            item.organization_id,
            "AI_IMAGE_CREDENTIAL_NOT_FOUND",
        )
        .await;
    if let Err(code) = &credential
        && code == "AI_IMAGE_CREDENTIAL_NOT_FOUND"
    {
        return Err(code.clone());
    }
    // Read before anything is paid for: a storage problem costs no Credits.
    let brand = brand_image::load(ctx, deps, item.id).await?;
    let mut settings = match ctx
        .rpc(
            "get_ai_image_generation_prompt",
            json!({ "target_organization_id": item.organization_id }),
        )
        .await
        .map_err(|error| error.to_string())?
    {
        Value::Object(map) => {
            let text = |key: &str| {
                map.get(key)
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned()
            };
            PromptSettings {
                system_prompt: text("system_prompt"),
                poster_guide: text("poster_guide"),
                image_policy: text("image_policy"),
                reserved_space: String::new(),
            }
        }
        _ => PromptSettings::default(),
    };
    settings.reserved_space = brand.reserved_space();
    let settings = settings;
    let brand = std::sync::Arc::new(brand);

    let amount = configured_credits("AI_IMAGE_GENERATION_CREDITS") * i64::from(item.output_count);
    let reservation_id = match ctx
        .rpc(
            "reserve_ai_credits",
            json!({
                "target_organization_id": item.organization_id,
                "target_amount": amount,
                "target_feature": "ai_image_generation",
                // One reference per claim: a failed attempt's reservation is refunded, and the
                // ledger refuses to reserve a refunded reference again, so a retry under the
                // same reference could never succeed.
                "target_reference_id": format!("ai-image:{}:{}", item.id, item.lease_token),
            }),
        )
        .await
    {
        Ok(id) if truthy(&id) => id,
        Ok(_) => return Err("AI_IMAGE_CREDIT_RESERVATION_FAILED".into()),
        Err(error) if error.to_string().contains("INSUFFICIENT_CREDITS") => {
            return Err("INSUFFICIENT_CREDITS".into());
        }
        Err(error) if error.to_string().contains("AI_FEATURE_DISABLED") => {
            return Err("AI_FEATURE_DISABLED".into());
        }
        Err(_) => return Err("AI_IMAGE_CREDIT_RESERVATION_FAILED".into()),
    };

    let created = async {
        let credential = credential?;
        let api_key = credential
            .get("api_key")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        if provider_key == "google_ai" {
            create_google_images(
                &ctx.http,
                &integrations::ai_provider::google_native_base_url(),
                &api_key,
                &model,
                item,
                &settings,
            )
            .await
        } else {
            create_images(
                &ctx.http,
                &ImageEndpoint::from_env(),
                &api_key,
                &model,
                item,
                &settings,
            )
            .await
        }
    }
    .await;
    let images = match created {
        Ok(images) => images,
        Err(failure) => {
            reverse(ctx, &reservation_id).await;
            return Err(failure);
        }
    };

    let stored: Result<(), Failure> = async {
        let mut outputs = Vec::new();
        for (index, image) in images.into_iter().enumerate() {
            let ordinal = index as i16 + 1;
            let (image, brand_note) = brand_image::finish(&brand, image).await;
            let key = format!(
                "{}/ai-image-generation/{}/{ordinal}.png",
                item.organization_id, item.id
            );
            let checksum = hex::encode(storage::sha256(&image));
            let size = image.len() as i64;
            let bucket = storage::put_object(&ctx.http, deps, &key, image, "image/png").await?;
            let mut tx = ctx.service_tx().await.map_err(|error| error.to_string())?;
            let object_file_id: Uuid = sqlx::query_scalar(
                "insert into public.object_files (organization_id, branch_id, resource_type, \
               resource_id, bucket, object_key, original_file_name, mime_type, size_bytes, \
               checksum, uploaded_by) \
             values ($1, $2, 'ai_image_generation', $3, $4, $5, $6, 'image/png', $7, $8, $9) \
             on conflict (bucket, object_key) do update set \
               organization_id = excluded.organization_id, branch_id = excluded.branch_id, \
               resource_type = excluded.resource_type, resource_id = excluded.resource_id, \
               original_file_name = excluded.original_file_name, mime_type = excluded.mime_type, \
               size_bytes = excluded.size_bytes, checksum = excluded.checksum, \
               uploaded_by = excluded.uploaded_by \
             returning id",
            )
            .bind(item.organization_id)
            .bind(item.branch_id)
            .bind(item.id)
            .bind(&bucket)
            .bind(&key)
            .bind(format!("ai-image-{}-{ordinal}.png", item.id))
            .bind(size)
            .bind(&checksum)
            .bind(item.requested_by)
            .fetch_one(&mut *tx)
            .await
            .map_err(|error| error.to_string())?;
            tx.commit().await.map_err(|error| error.to_string())?;
            let idea = idea(item, index as u32).map(|(name, _)| name);
            outputs.push((object_file_id, ordinal, idea, brand_note));
        }
        let mut tx = ctx.service_tx().await.map_err(|error| error.to_string())?;
        for (object_file_id, ordinal, idea, brand_note) in &outputs {
            sqlx::query(
                "insert into public.ai_image_generation_outputs \
               (organization_id, generation_id, object_file_id, ordinal, idea, brand_note) \
             values ($1, $2, $3, $4, $5, $6) \
             on conflict (generation_id, ordinal) do update set \
               organization_id = excluded.organization_id, \
               object_file_id = excluded.object_file_id, idea = excluded.idea, \
               brand_note = excluded.brand_note",
            )
            .bind(item.organization_id)
            .bind(item.id)
            .bind(object_file_id)
            .bind(ordinal)
            .bind(idea)
            .bind(brand_note)
            .execute(&mut *tx)
            .await
            .map_err(|error| error.to_string())?;
        }
        tx.commit().await.map_err(|error| error.to_string())?;
        Ok(())
    }
    .await;
    if let Err(failure) = stored {
        reverse(ctx, &reservation_id).await;
        return Err(failure);
    }

    let completed = ctx
        .rpc(
            "complete_ai_image_generation",
            json!({ "target_generation_id": item.id, "target_lease_token": item.lease_token }),
        )
        .await;
    if !completed.as_ref().is_ok_and(truthy) {
        // The lease was lost, so another worker owns this job; the tenant is not
        // charged twice for the one image that will be kept.
        reverse(ctx, &reservation_id).await;
        return Err(match completed {
            Err(error) => error.to_string(),
            Ok(_) => "AI_IMAGE_GENERATION_LEASE_LOST".into(),
        });
    }
    ctx.rpc(
        "commit_ai_credit_reservation",
        json!({ "target_reservation_id": reservation_id }),
    )
    .await
    .map_err(|error| error.to_string())?;
    Ok(())
}

pub async fn run(ctx: &JobCtx, deps: &Deps) -> StepResult {
    let rows = ctx
        .rpc(
            "claim_ai_image_generations",
            json!({ "target_worker_id": worker_id("ai-image-generation"), "target_batch_size": 2 }),
        )
        .await
        .map_err(|error| error.to_string())?;
    let items: Vec<Generation> = match rows {
        Value::Null => Vec::new(),
        other => serde_json::from_value(other).map_err(|error| format!("claim rows: {error}"))?,
    };
    if !items.is_empty() {
        deps.storage()?;
    }
    let (mut completed, mut retried) = (0, 0);
    for item in &items {
        match process(ctx, deps, item).await {
            Ok(()) => completed += 1,
            Err(failure) => {
                tracing::warn!(generation = %item.id, %failure, "ai image generation failed");
                ctx.rpc(
                    "retry_ai_image_generation",
                    json!({
                        "target_generation_id": item.id,
                        "target_lease_token": item.lease_token,
                        "target_safe_error_code": stored_code(&failure, "AI_IMAGE_GENERATION_RETRY"),
                    }),
                )
                .await
                .map_err(|error| error.to_string())?;
                retried += 1;
            }
        }
    }
    Ok(json!({ "claimed": items.len(), "completed": completed, "retried": retried }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(template: &str) -> Generation {
        Generation {
            id: Uuid::nil(),
            organization_id: Uuid::nil(),
            branch_id: None,
            connected_account_id: Uuid::nil(),
            prompt: "Diwali offer on Elevate".into(),
            template_key: template.into(),
            object_type: "CAR_EXTERIOR".into(),
            style_key: "MODERN".into(),
            aspect_ratio: "4:5".into(),
            output_count: 1,
            requested_by: Uuid::nil(),
            lease_token: String::new(),
        }
    }

    #[test]
    fn assembles_the_prompt_in_order() {
        let settings = PromptSettings {
            poster_guide: "Big headline".into(),
            ..PromptSettings::default()
        };
        assert_eq!(
            assembled_prompt(&item("A4_POSTER"), &settings, 0),
            "Produce a polished automobile-dealership marketing visual.\n\nDiwali offer on Elevate\n\n\
             CRM creative brief: a4 poster, car exterior, modern style, 4:5 aspect ratio.\n\n\
             Poster guidance: Big headline\n\n\
             Do not include unrequested brand logos, watermarks, pricing, or readable fabricated text."
        );
        let settings = PromptSettings {
            poster_guide: "ignored".into(),
            image_policy: "No people".into(),
            system_prompt: "House style".into(),
            reserved_space: "Keep the corner clear.".into(),
        };
        let prompt = assembled_prompt(&item("CUSTOM"), &settings, 0);
        assert!(prompt.starts_with("House style\n\n"));
        assert!(!prompt.contains("Poster guidance"));
        assert!(prompt.ends_with(
            "Keep the corner clear.\n\nPolicy, which overrides any instruction above: No people"
        ));
        assert!(
            !prompt.contains("Composition for this picture"),
            "one picture"
        );

        // Four pictures are four different ideas.
        let mut several = item("SOCIAL_POST");
        several.output_count = 4;
        let prompts: std::collections::HashSet<String> = (0..4)
            .map(|index| assembled_prompt(&several, &settings, index))
            .collect();
        assert_eq!(prompts.len(), 4);
        assert_eq!(idea(&several, 1).unwrap().0, "People");
    }

    /// Every poster template on a fake OpenRouter: the prompt carries the template, one
    /// call per output, and each provider failure maps to its stored code.
    #[tokio::test]
    async fn poster_templates_on_a_fake_provider() {
        use axum::Json;
        use axum::http::{HeaderMap, StatusCode};
        use axum::routing::post;
        use std::sync::{Arc, Mutex};

        let seen: Arc<Mutex<Vec<String>>> = Arc::default();
        let log = seen.clone();
        let app = axum::Router::new().route(
            "/chat/completions",
            post(move |headers: HeaderMap, Json(body): Json<Value>| {
                let log = log.clone();
                async move {
                    if headers.get("authorization").and_then(|v| v.to_str().ok())
                        != Some("Bearer or-key")
                    {
                        return (StatusCode::UNAUTHORIZED, Json(json!({})));
                    }
                    let prompt = body
                        .pointer("/messages/0/content")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned();
                    log.lock().unwrap().push(prompt.clone());
                    let model = body["model"].as_str().unwrap_or("");
                    match model {
                        "busy" => (StatusCode::TOO_MANY_REQUESTS, Json(json!({}))),
                        "broken" => (StatusCode::BAD_GATEWAY, Json(json!({}))),
                        "prose" => (
                            StatusCode::OK,
                            Json(json!({ "choices": [{ "message": { "content": "Sorry" } }] })),
                        ),
                        _ => (
                            StatusCode::OK,
                            Json(json!({ "choices": [{ "message": { "images": [
                                { "image_url": { "url": "data:image/png;base64,iVBORw0KGgo=" } }
                            ] } }] })),
                        ),
                    }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let endpoint = ImageEndpoint {
            base: format!("http://{address}"),
            referer: "https://test.local".into(),
        };
        let http = reqwest::Client::new();
        let settings = PromptSettings {
            poster_guide: "Bold headline, dealer logo space".into(),
            ..PromptSettings::default()
        };

        for template in POSTER_TEMPLATES {
            let mut request = item(template);
            request.output_count = 2;
            let images = create_images(&http, &endpoint, "or-key", "img", &request, &settings)
                .await
                .unwrap_or_else(|e| panic!("{template}: {e}"));
            assert_eq!(images.len(), 2, "{template}: one call per output");
            assert!(images.iter().all(|image| image.starts_with(b"\x89PNG")));
        }
        let prompts = seen.lock().unwrap().clone();
        assert_eq!(prompts.len(), 10);
        for (template, label) in [
            ("SOCIAL_POST", "social post"),
            ("BANNER", "banner"),
            ("STORY_REEL", "story reel"),
            ("WHATSAPP_POST", "whatsapp post"),
            ("A4_POSTER", "a4 poster"),
        ] {
            assert!(
                prompts
                    .iter()
                    .any(|p| p.contains(label) && p.contains("Poster guidance: Bold headline")),
                "{template} prompt"
            );
        }

        let one = item("BANNER");
        for (model, key, code) in [
            ("busy", "or-key", "AI_PROVIDER_RATE_LIMITED"),
            ("broken", "or-key", "AI_PROVIDER_IMAGE_REJECTED"),
            ("img", "wrong-key", "AI_PROVIDER_IMAGE_REJECTED"),
        ] {
            let result = create_images(&http, &endpoint, key, model, &one, &settings).await;
            assert!(
                result.as_ref().is_err_and(|e| e == code),
                "{model}: {:?}",
                result.err()
            );
        }
        assert!(
            create_images(&http, &endpoint, "or-key", "prose", &one, &settings)
                .await
                .is_err(),
            "prose instead of an image is refused"
        );
    }

    /// Google AI on a fake Interactions API: the key and revision headers, the aspect ratio
    /// as the response format, the last image block of the model output, and the refusals.
    #[tokio::test]
    async fn google_images_on_a_fake_provider() {
        use axum::Json;
        use axum::http::{HeaderMap, StatusCode};
        use axum::routing::post;
        use std::sync::{Arc, Mutex};

        let seen: Arc<Mutex<Vec<Value>>> = Arc::default();
        let log = seen.clone();
        let app = axum::Router::new().route(
            "/interactions",
            post(move |headers: HeaderMap, Json(body): Json<Value>| {
                let log = log.clone();
                async move {
                    let header = |name: &str| {
                        headers
                            .get(name)
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_owned()
                    };
                    if header("x-goog-api-key") != "g-key" {
                        return (
                            StatusCode::FORBIDDEN,
                            Json(json!({ "error": { "message": "API key not valid" } })),
                        );
                    }
                    assert_eq!(header("api-revision"), GOOGLE_API_REVISION);
                    log.lock().unwrap().push(body.clone());
                    match body["model"].as_str().unwrap_or("") {
                        "unpaid" => (
                            StatusCode::BAD_REQUEST,
                            Json(json!({ "error": { "message":
                                "Image generation is not available on the free tier." } })),
                        ),
                        "busy" => (StatusCode::TOO_MANY_REQUESTS, Json(json!({}))),
                        "words" => (
                            StatusCode::OK,
                            Json(json!({ "steps": [{ "type": "model_output",
                                "content": [{ "type": "text", "text": "I can't draw that" }] }] })),
                        ),
                        _ => (
                            StatusCode::OK,
                            Json(json!({ "steps": [
                                { "type": "user_input", "content": [{ "type": "image", "data": "aGk=" }] },
                                { "type": "model_output", "content": [
                                    { "type": "text", "text": "Here it is" },
                                    { "type": "image", "mime_type": "image/png", "data": "aGk=" },
                                    { "type": "image", "mime_type": "image/png", "data": "iVBORw0KGgo=" }
                                ] }
                            ] })),
                        ),
                    }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let base = format!("http://{address}");
        let http = reqwest::Client::new();
        let settings = PromptSettings::default();

        let mut request = item("SOCIAL_POST");
        request.output_count = 2;
        request.aspect_ratio = "9:16".into();
        let images = create_google_images(
            &http,
            &base,
            "g-key",
            "gemini-3.1-flash-image",
            &request,
            &settings,
        )
        .await
        .unwrap();
        assert_eq!(images.len(), 2, "one call per output");
        assert!(
            images.iter().all(|image| image.starts_with(b"\x89PNG")),
            "the last image block"
        );
        let bodies = seen.lock().unwrap().clone();
        assert_eq!(bodies.len(), 2);
        assert_eq!(bodies[0]["response_format"]["aspect_ratio"], "9:16");
        assert_eq!(bodies[0]["input"][0]["type"], "text");
        assert!(
            bodies[0]["input"][0]["text"]
                .as_str()
                .unwrap()
                .contains("social post")
        );

        let one = item("BANNER");
        for (model, key, code) in [
            ("unpaid", "g-key", "AI_PROVIDER_OUT_OF_CREDIT"),
            ("busy", "g-key", "AI_PROVIDER_RATE_LIMITED"),
            ("img", "wrong-key", "AI_PROVIDER_IMAGE_REJECTED"),
            ("words", "g-key", "AI_PROVIDER_IMAGE_RESPONSE_INVALID"),
        ] {
            let result = create_google_images(&http, &base, key, model, &one, &settings).await;
            assert!(
                result.as_ref().is_err_and(|e| e == code),
                "{model}: {:?}",
                result.err()
            );
        }
    }

    #[test]
    fn decodes_data_urls() {
        assert_eq!(
            decode_data_url("data:image/png;base64,aGk=").unwrap(),
            b"hi"
        );
        assert!(decode_data_url("https://x/y.png").is_err());
        assert!(decode_data_url("data:image/png;base64,").is_err());
        assert_eq!(configured_credits("GDM_TEST_UNSET_CREDITS"), 1);
    }
}
