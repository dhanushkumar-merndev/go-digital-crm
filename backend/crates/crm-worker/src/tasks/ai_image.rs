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
fn assembled_prompt(item: &Generation, settings: &PromptSettings) -> String {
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
    [system, item.prompt.as_str(), &brief, &guide, &policy]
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
    let prompt = assembled_prompt(item, settings);
    let mut images = Vec::new();
    for _ in 0..item.output_count {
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
            return Err(if response.status().as_u16() == 429 {
                "AI_PROVIDER_RATE_LIMITED"
            } else {
                "AI_PROVIDER_IMAGE_REJECTED"
            }
            .into());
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
    let config: Option<Option<Value>> = sqlx::query_scalar(
        "select connection_config from public.connected_accounts \
         where id = $1 and organization_id = $2 and provider_key = 'openrouter'",
    )
    .bind(item.connected_account_id)
    .bind(item.organization_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|error| error.to_string())?;
    tx.commit().await.map_err(|error| error.to_string())?;
    let config = config.ok_or_else(|| Failure::from("AI_IMAGE_CONNECTION_NOT_FOUND"))?;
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
    let settings = match ctx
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
            }
        }
        _ => PromptSettings::default(),
    };

    let amount = configured_credits("AI_IMAGE_GENERATION_CREDITS") * i64::from(item.output_count);
    let reservation_id = match ctx
        .rpc(
            "reserve_ai_credits",
            json!({
                "target_organization_id": item.organization_id,
                "target_amount": amount,
                "target_feature": "ai_image_generation",
                "target_reference_id": format!("ai-image:{}", item.id),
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
    .await;
    let images = match created {
        Ok(images) => images,
        Err(failure) => {
            reverse(ctx, &reservation_id).await;
            return Err(failure);
        }
    };

    let mut outputs = Vec::new();
    for (index, image) in images.into_iter().enumerate() {
        let ordinal = index as i16 + 1;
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
        outputs.push((object_file_id, ordinal));
    }
    let mut tx = ctx.service_tx().await.map_err(|error| error.to_string())?;
    for (object_file_id, ordinal) in &outputs {
        sqlx::query(
            "insert into public.ai_image_generation_outputs \
               (organization_id, generation_id, object_file_id, ordinal) \
             values ($1, $2, $3, $4) \
             on conflict (generation_id, ordinal) do update set \
               organization_id = excluded.organization_id, \
               object_file_id = excluded.object_file_id",
        )
        .bind(item.organization_id)
        .bind(item.id)
        .bind(object_file_id)
        .bind(ordinal)
        .execute(&mut *tx)
        .await
        .map_err(|error| error.to_string())?;
    }
    tx.commit().await.map_err(|error| error.to_string())?;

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
            assembled_prompt(&item("A4_POSTER"), &settings),
            "Produce a polished automobile-dealership marketing visual.\n\nDiwali offer on Elevate\n\n\
             CRM creative brief: a4 poster, car exterior, modern style, 4:5 aspect ratio.\n\n\
             Poster guidance: Big headline\n\n\
             Do not include unrequested brand logos, watermarks, pricing, or readable fabricated text."
        );
        let settings = PromptSettings {
            poster_guide: "ignored".into(),
            image_policy: "No people".into(),
            system_prompt: "House style".into(),
        };
        let prompt = assembled_prompt(&item("CUSTOM"), &settings);
        assert!(prompt.starts_with("House style\n\n"));
        assert!(!prompt.contains("Poster guidance"));
        assert!(prompt.ends_with("Policy, which overrides any instruction above: No people"));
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
