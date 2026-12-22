//! Tenant AI provider connections and the image queue:
//! - `ai-provider-test`: re-check a stored OpenRouter or Groq key against its models.
//! - `ai-provider-connect`: save or replace a key, its models and its branch scope. The key
//!   is checked with the provider before anything is written.
//! - `ai-image-generate`: queue an image generation on an OpenRouter connection. The worker's
//!   `ai-image-generation` step picks it up.
//!
//! Difference from the TS, fixing a defect: `ai-provider-connect` and `ai-image-generate`
//! write the connection, credential, mappings and audit row in one transaction. The TS
//! made each write separately, so a failure part way left a connection with no key or
//! stale branch mappings.

use axum::http::StatusCode;
use axum::response::Response;
use chrono::Utc;
use integrations::ai_provider::{self, MODEL_SLOTS};
use serde_json::{Map, Value, json};
use sqlx::Row;

use crate::check::{self, Invalid};
use crate::common::{Broken, audit};
use crate::connect::{optional_secret, resolve_secret, scope_denied, scope_shaped};
use crate::connections::{may_manage_connection, unauthenticated};
use crate::core::{service_tx, truthy};
use crate::kit::{self, auth_user, fail, json_body, ok, post_only};
use crate::{FnRequest, FnState, Registry};

pub fn register(registry: &mut Registry) {
    registry.register("ai-provider-test", kit::handler(ai_provider_test));
    registry.register("ai-provider-connect", kit::handler(ai_provider_connect));
    registry.register("ai-image-generate", kit::handler(ai_image_generate));
}

const SCOPE_MODES: [&str; 3] = ["ONE_BRANCH", "SELECTED_BRANCHES", "ALL_BRANCHES"];
const PROVIDERS: [&str; 3] = ["openrouter", "google_ai", "groq"];

fn decrypt_api_key(state: &FnState, payload: &[u8]) -> Result<Option<String>, Broken> {
    let credential: Map<String, Value> = state
        .cipher
        .as_ref()
        .ok_or(Broken)?
        .decrypt_json(payload)
        .map_err(|_| Broken)?;
    Ok(credential
        .get("api_key")
        .and_then(Value::as_str)
        .map(str::to_owned))
}

// ------------------------------------------------------------------ ai-provider-test

fn test_failed(request_id: &platform::envelope::RequestId) -> Response {
    fail(
        "AI_PROVIDER_TEST_FAILED",
        "The AI provider test failed. Replace the key or choose models available to that key.",
        StatusCode::BAD_GATEWAY,
        request_id,
    )
}

async fn ai_provider_test(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(refused) = post_only(&request, &request_id) {
        return refused;
    }
    match test_run(&state, &request).await {
        Ok(response) => response,
        Err(Broken) => test_failed(&request_id),
    }
}

async fn test_run(state: &FnState, request: &FnRequest) -> Result<Response, Broken> {
    let request_id = &request.request_id;
    let body = json_body(&request.body).ok_or(Broken)?;
    let parsed = check::object(&body).and_then(|object| {
        Ok((
            check::uuid_field(object, "organization_id")?,
            check::uuid_field(object, "connection_id")?,
        ))
    });
    let Ok((organization_id, connection_id)) = parsed else {
        return Ok(fail(
            "INVALID_PAYLOAD",
            "AI provider test request is invalid.",
            StatusCode::UNPROCESSABLE_ENTITY,
            request_id,
        ));
    };
    let Some(user) = auth_user(state, request).await else {
        return Ok(unauthenticated(request_id));
    };
    if !may_manage_connection(state, request, &organization_id, &connection_id).await {
        return Ok(fail(
            "PERMISSION_DENIED",
            "You cannot test this provider connection.",
            StatusCode::FORBIDDEN,
            request_id,
        ));
    }
    let mut tx = service_tx(state).await?;
    let connection = sqlx::query(
        "select provider_key, connection_config from public.connected_accounts \
         where id = $1::uuid and organization_id = $2::uuid \
         and provider_key in ('openrouter', 'google_ai', 'groq') and deleted_at is null",
    )
    .bind(&connection_id)
    .bind(&organization_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(connection) = connection else {
        return Ok(fail(
            "CONNECTION_NOT_FOUND",
            "The AI provider connection was not found.",
            StatusCode::NOT_FOUND,
            request_id,
        ));
    };
    let provider_key: String = connection.get(0);
    let config: Option<Value> = connection.get(1);
    let payload: Option<Vec<u8>> = sqlx::query_scalar(
        "select encrypted_payload from public.integration_credentials \
         where connected_account_id = $1::uuid and organization_id = $2::uuid",
    )
    .bind(&connection_id)
    .bind(&organization_id)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    let Some(payload) = payload else {
        return Ok(fail(
            "CREDENTIAL_NOT_CONFIGURED",
            "This provider credential has not been configured.",
            StatusCode::CONFLICT,
            request_id,
        ));
    };
    let models = config
        .as_ref()
        .and_then(|config| config.get("models"))
        .filter(|models| truthy(models))
        .cloned();
    let Some(models) = models else {
        return Ok(fail(
            "AI_MODEL_CONFIG_MISSING",
            "No AI model is configured.",
            StatusCode::CONFLICT,
            request_id,
        ));
    };
    // A key that is missing from the envelope is sent nowhere; the TS sent "undefined"
    // and the provider refused it, which is the same failure.
    let api_key = decrypt_api_key(state, &payload)?.ok_or(Broken)?;
    let slots = models.as_object().cloned().unwrap_or_default();
    ai_provider::test_credential(&state.http, &provider_key, &api_key, &slots)
        .await
        .map_err(|_| Broken)?;
    let now = Utc::now();
    let mut tx = service_tx(state).await?;
    sqlx::query(
        "update public.connected_accounts set status = 'CONNECTED', last_tested_at = $2, \
         last_error_code = null where id = $1::uuid",
    )
    .bind(&connection_id)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    audit(
        state,
        &organization_id,
        user.id,
        "ai_provider.test_succeeded",
        ("connected_account", &connection_id),
        request_id,
        json!({ "provider_key": provider_key, "models": models }),
    )
    .await;
    Ok(ok(
        json!({ "connection_id": connection_id, "tested_at": kit::iso(now) }),
        StatusCode::OK,
        request_id,
    ))
}

// ------------------------------------------------------------------ ai-provider-connect

struct ConnectInput {
    organization_id: String,
    connection_id: Option<String>,
    provider_key: String,
    display_name: String,
    scope_mode: String,
    branch_ids: Vec<String>,
    models: Map<String, Value>,
    api_key: Option<String>,
}

/// `modelSchema`: trimmed, 2 to 120 characters of `[a-zA-Z0-9._/-]`.
fn model_name(value: &Value) -> Result<String, Invalid> {
    let model = check::string(value, true, 2, 120)?;
    model
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'/' | b'-'))
        .then_some(model)
        .ok_or(Invalid)
}

fn connect_input(body: &Value) -> Result<ConnectInput, Invalid> {
    let object = check::object(body)?;
    let branch_ids = check::uuid_list(object, "branch_ids", 100)?;
    let mut models = Map::new();
    for slot in MODEL_SLOTS {
        if let Some(value) = object.get(slot) {
            models.insert(slot.to_owned(), Value::String(model_name(value)?));
        }
    }
    let input = ConnectInput {
        organization_id: check::uuid_field(object, "organization_id")?,
        connection_id: object.get("connection_id").map(check::uuid).transpose()?,
        provider_key: check::one_of(object, "provider_key", &PROVIDERS)?,
        display_name: check::string_field(object, "display_name", true, 2, 120)?,
        scope_mode: check::one_of(object, "scope_mode", &SCOPE_MODES)?,
        branch_ids,
        models,
        api_key: optional_secret(object, "api_key", 10, 512)?,
    };
    let complete = input.connection_id.is_some() || input.api_key.is_some();
    (complete && !input.models.is_empty() && scope_shaped(&input.scope_mode, &input.branch_ids))
        .then_some(input)
        .ok_or(Invalid)
}

fn capabilities(models: &Map<String, Value>) -> Vec<&'static str> {
    [
        ("text_model", "TEXT_GENERATION"),
        ("image_model", "IMAGE_GENERATION"),
        ("transcription_model", "AUDIO_TRANSCRIPTION"),
        ("analysis_model", "AI_CALL_ANALYSIS"),
    ]
    .into_iter()
    .filter(|(slot, _)| models.contains_key(*slot))
    .map(|(_, capability)| capability)
    .collect()
}

async fn ai_provider_connect(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(refused) = post_only(&request, &request_id) {
        return refused;
    }
    match connect_run(&state, &request).await {
        Ok(response) => response,
        Err(Broken) => fail(
            "AI_PROVIDER_CONNECTION_FAILED",
            "The AI provider could not be verified or saved. Verify the key and selected model names.",
            StatusCode::BAD_GATEWAY,
            &request_id,
        ),
    }
}

async fn connect_run(state: &FnState, request: &FnRequest) -> Result<Response, Broken> {
    let request_id = &request.request_id;
    let body = json_body(&request.body).ok_or(Broken)?;
    let Ok(input) = connect_input(&body) else {
        return Ok(fail(
            "INVALID_PAYLOAD",
            "AI provider settings are invalid.",
            StatusCode::UNPROCESSABLE_ENTITY,
            request_id,
        ));
    };
    let Some(user) = auth_user(state, request).await else {
        return Ok(unauthenticated(request_id));
    };
    if let Some(denied) = scope_denied(
        state,
        request,
        &input.organization_id,
        &input.scope_mode,
        &input.branch_ids,
    )
    .await
    {
        return Ok(denied);
    }
    let mut stored_key = None;
    if let Some(connection_id) = &input.connection_id {
        if !may_manage_connection(state, request, &input.organization_id, connection_id).await {
            return Ok(fail(
                "CONNECTION_SCOPE_DENIED",
                "You cannot replace this connection.",
                StatusCode::FORBIDDEN,
                request_id,
            ));
        }
        let mut tx = service_tx(state).await?;
        let payload: Option<Option<Vec<u8>>> = sqlx::query_scalar(
            "select encrypted_payload from public.integration_credentials \
             where organization_id = $1::uuid and connected_account_id = $2::uuid",
        )
        .bind(&input.organization_id)
        .bind(connection_id)
        .fetch_optional(&mut *tx)
        .await?;
        tx.commit().await?;
        if let Some(payload) = payload.flatten() {
            stored_key = decrypt_api_key(state, &payload)?;
        }
    }
    let api_key = resolve_secret(input.api_key.as_deref(), stored_key.as_deref()).ok_or(Broken)?;
    let label = match ai_provider::test_credential(
        &state.http,
        &input.provider_key,
        &api_key,
        &input.models,
    )
    .await
    {
        Ok(label) => label,
        // Say which check failed, so the admin fixes the key or the model name, not both.
        Err("AI_MODEL_UNAVAILABLE") => {
            return Ok(fail(
                "AI_MODEL_UNAVAILABLE",
                "The key works, but a model name is not offered by this provider. Check the model names in the provider's model list.",
                StatusCode::UNPROCESSABLE_ENTITY,
                &request.request_id,
            ));
        }
        Err(_) => {
            return Ok(fail(
                "AI_PROVIDER_AUTH_FAILED",
                "The provider did not accept this API key. Copy the key again and paste it in full.",
                StatusCode::UNPROCESSABLE_ENTITY,
                &request.request_id,
            ));
        }
    };

    let now = Utc::now();
    let config = json!({
        "connection_type": "AI_PROVIDER",
        "capabilities": capabilities(&input.models),
        "models": input.models,
    });
    let mut tx = service_tx(state).await?;
    let connection_id: uuid::Uuid = match &input.connection_id {
        Some(id) => {
            let updated = sqlx::query_scalar(
                "update public.connected_accounts set display_name = $4, \
                 scope_mode = $5::public.branch_scope_mode, status = 'CONNECTED', \
                 auth_type = 'API_KEY', external_account_id = $6, connection_config = $7, \
                 connected_at = $8, last_tested_at = $8, last_error_code = null \
                 where id = $1::uuid and organization_id = $2::uuid and provider_key = $3 \
                 and deleted_at is null returning id",
            )
            .bind(id)
            .bind(&input.organization_id)
            .bind(&input.provider_key)
            .bind(&input.display_name)
            .bind(&input.scope_mode)
            .bind(label)
            .bind(&config)
            .bind(now)
            .fetch_optional(&mut *tx)
            .await?;
            let Some(updated) = updated else {
                return Ok(fail(
                    "CONNECTION_NOT_FOUND",
                    "The AI provider connection was not found.",
                    StatusCode::NOT_FOUND,
                    request_id,
                ));
            };
            updated
        }
        None => {
            sqlx::query_scalar(
                "insert into public.connected_accounts (organization_id, provider_key, \
                 display_name, scope_mode, status, auth_type, external_account_id, \
                 connection_config, connected_at, last_tested_at, created_by) \
                 values ($1::uuid, $2, $3, $4::public.branch_scope_mode, 'CONNECTED', \
                 'API_KEY', $5, $6, $7, $7, $8) returning id",
            )
            .bind(&input.organization_id)
            .bind(&input.provider_key)
            .bind(&input.display_name)
            .bind(&input.scope_mode)
            .bind(label)
            .bind(&config)
            .bind(now)
            .bind(user.id)
            .fetch_one(&mut *tx)
            .await?
        }
    };
    let key_version: i32 = sqlx::query_scalar::<_, i32>(
        "select key_version from public.integration_credentials where connected_account_id = $1",
    )
    .bind(connection_id)
    .fetch_optional(&mut *tx)
    .await?
    .unwrap_or(0)
        + 1;
    let encrypted = state
        .cipher
        .as_ref()
        .ok_or(Broken)?
        .encrypt_json_bytes(&json!({ "api_key": api_key }))
        .map_err(|_| Broken)?;
    sqlx::query(
        "insert into public.integration_credentials (organization_id, connected_account_id, \
         encrypted_payload, key_version, cipher_version, replaced_by, updated_at) \
         values ($1::uuid, $2, $3, $4, 'AES-256-GCM-v1', $5, $6) \
         on conflict (connected_account_id) do update set \
         organization_id = excluded.organization_id, encrypted_payload = excluded.encrypted_payload, \
         key_version = excluded.key_version, cipher_version = excluded.cipher_version, \
         replaced_by = excluded.replaced_by, updated_at = excluded.updated_at",
    )
    .bind(&input.organization_id)
    .bind(connection_id)
    .bind(&encrypted)
    .bind(key_version)
    .bind(user.id)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "update public.integration_branch_mappings set deleted_at = $2 \
         where connected_account_id = $1 and deleted_at is null",
    )
    .bind(connection_id)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    if input.scope_mode != "ALL_BRANCHES" {
        for branch_id in &input.branch_ids {
            sqlx::query(
                "insert into public.integration_branch_mappings (organization_id, \
                 connected_account_id, branch_id, external_resource_type, external_resource_id) \
                 values ($1::uuid, $2, $3::uuid, 'CONNECTION_SCOPE', $3) \
                 on conflict (connected_account_id, branch_id, external_resource_type, \
                 external_resource_id) do update set deleted_at = null",
            )
            .bind(&input.organization_id)
            .bind(connection_id)
            .bind(branch_id)
            .execute(&mut *tx)
            .await?;
        }
    }
    sqlx::query(
        "insert into public.audit_logs (organization_id, actor_id, action, resource_type, \
         resource_id, request_id, metadata) values ($1::uuid, $2, $3, 'connected_account', \
         $4, $5::uuid, $6)",
    )
    .bind(&input.organization_id)
    .bind(user.id)
    .bind(if input.connection_id.is_some() {
        "ai_provider.credential_replaced"
    } else {
        "ai_provider.connected"
    })
    .bind(connection_id.to_string())
    .bind(&request_id.0)
    .bind(json!({
        "provider_key": input.provider_key,
        "models": input.models,
        "credential_version": key_version,
    }))
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    let status = if input.connection_id.is_some() {
        StatusCode::OK
    } else {
        StatusCode::CREATED
    };
    Ok(ok(
        json!({
            "connection_id": connection_id,
            "provider_key": input.provider_key,
            "models": input.models,
            "tested_at": kit::iso(now),
        }),
        status,
        request_id,
    ))
}

// ------------------------------------------------------------------ ai-image-generate

struct ImageInput {
    organization_id: String,
    branch_id: Option<String>,
    connection_id: String,
    prompt: String,
    template_key: String,
    object_type: String,
    style_key: String,
    aspect_ratio: String,
    output_count: i64,
    /// Place the brand kit's logo and footer strip on the pictures (left out: yes, when set up).
    add_logo: bool,
    add_footer: bool,
}

/// An optional switch that is on unless the request turns it off.
fn on_unless_off(object: &Map<String, Value>, key: &str) -> Result<bool, Invalid> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(true),
        Some(Value::Bool(value)) => Ok(*value),
        Some(_) => Err(Invalid),
    }
}

fn image_input(body: &Value) -> Result<ImageInput, Invalid> {
    let object = check::object(body)?;
    let output_count = check::int_field(object, "output_count")?;
    if !(1..=4).contains(&output_count) {
        return Err(Invalid);
    }
    Ok(ImageInput {
        organization_id: check::uuid_field(object, "organization_id")?,
        branch_id: check::nullish_uuid_field(object, "branch_id")?,
        connection_id: check::uuid_field(object, "connection_id")?,
        prompt: check::string_field(object, "prompt", true, 4, 3000)?,
        template_key: check::one_of(
            object,
            "template_key",
            &[
                "SOCIAL_POST",
                "BANNER",
                "STORY_REEL",
                "WHATSAPP_POST",
                "A4_POSTER",
                "CUSTOM",
            ],
        )?,
        object_type: check::one_of(
            object,
            "object_type",
            &[
                "CAR_EXTERIOR",
                "CAR_INTERIOR",
                "ACCESSORIES",
                "PEOPLE",
                "BACKGROUND",
                "CUSTOM_OBJECT",
            ],
        )?,
        style_key: check::one_of(
            object,
            "style_key",
            &["REALISTIC", "CINEMATIC", "PREMIUM", "MINIMAL", "SPORTY"],
        )?,
        aspect_ratio: check::one_of(object, "aspect_ratio", &["1:1", "16:9", "9:16", "4:5"])?,
        output_count,
        add_logo: on_unless_off(object, "add_logo")?,
        add_footer: on_unless_off(object, "add_footer")?,
    })
}

/// The connection can generate images: it lists the capability and names a model.
fn image_ready(config: Option<&Value>) -> bool {
    let Some(config) = config else {
        return false;
    };
    let listed = config
        .get("capabilities")
        .and_then(Value::as_array)
        .is_some_and(|list| list.iter().any(|item| item == "IMAGE_GENERATION"));
    let model = config
        .get("models")
        .and_then(|models| models.get("image_model"))
        .is_some_and(truthy);
    listed && model
}

async fn ai_image_generate(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(refused) = post_only(&request, &request_id) {
        return refused;
    }
    match image_run(&state, &request).await {
        Ok(response) => response,
        Err(Broken) => fail(
            "AI_IMAGE_QUEUE_FAILED",
            "The image request could not be queued safely.",
            StatusCode::INTERNAL_SERVER_ERROR,
            &request_id,
        ),
    }
}

async fn image_run(state: &FnState, request: &FnRequest) -> Result<Response, Broken> {
    let request_id = &request.request_id;
    let body = json_body(&request.body).ok_or(Broken)?;
    let Ok(input) = image_input(&body) else {
        return Ok(fail(
            "INVALID_PAYLOAD",
            "The image generation request is invalid.",
            StatusCode::UNPROCESSABLE_ENTITY,
            request_id,
        ));
    };
    let Some(user) = auth_user(state, request).await else {
        return Ok(unauthenticated(request_id));
    };
    let permitted = kit::rpc(
        state,
        request,
        "authorize_action",
        json!({
            "target_organization_id": input.organization_id,
            "target_permission": "marketing.social.manage",
            "target_branch_id": input.branch_id,
        }),
    )
    .await
    .is_ok_and(|value| truthy(&value));
    if !permitted {
        return Ok(fail(
            "PERMISSION_DENIED",
            "You cannot create AI images in this scope.",
            StatusCode::FORBIDDEN,
            request_id,
        ));
    }
    let mut tx = service_tx(state).await?;
    let connection = sqlx::query(
        "select scope_mode::text, connection_config from public.connected_accounts \
         where id = $1::uuid and organization_id = $2::uuid \
         and provider_key in ('openrouter', 'google_ai') \
         and status = 'CONNECTED' and deleted_at is null",
    )
    .bind(&input.connection_id)
    .bind(&input.organization_id)
    .fetch_optional(&mut *tx)
    .await?;
    let ready = connection
        .as_ref()
        .filter(|row| image_ready(row.get::<Option<Value>, _>(1).as_ref()));
    let Some(connection) = ready else {
        return Ok(fail(
            "IMAGE_PROVIDER_NOT_CONFIGURED",
            "Choose an active image provider connection (OpenRouter or Google AI).",
            StatusCode::CONFLICT,
            request_id,
        ));
    };
    let all_branches = connection.get::<String, _>(0) == "ALL_BRANCHES";
    match (&input.branch_id, all_branches) {
        (Some(branch_id), false) => {
            let mapped = sqlx::query(
                "select 1 from public.integration_branch_mappings \
                 where connected_account_id = $1::uuid and branch_id = $2::uuid \
                 and deleted_at is null limit 1",
            )
            .bind(&input.connection_id)
            .bind(branch_id)
            .fetch_optional(&mut *tx)
            .await?
            .is_some();
            if !mapped {
                return Ok(fail(
                    "CONNECTION_SCOPE_DENIED",
                    "That provider connection is not mapped to this branch.",
                    StatusCode::FORBIDDEN,
                    request_id,
                ));
            }
        }
        (None, false) => {
            return Ok(fail(
                "BRANCH_REQUIRED",
                "Choose a branch for this provider connection.",
                StatusCode::UNPROCESSABLE_ENTITY,
                request_id,
            ));
        }
        _ => {}
    }
    let generation = sqlx::query(
        "insert into public.ai_image_generations (organization_id, branch_id, \
         connected_account_id, prompt, template_key, object_type, style_key, aspect_ratio, \
         output_count, requested_by, add_logo, add_footer) values ($1::uuid, $2::uuid, $3::uuid, \
         $4, $5, $6, $7, $8, $9, $10, $11, $12) returning id::text, status, to_jsonb(created_at)",
    )
    .bind(&input.organization_id)
    .bind(&input.branch_id)
    .bind(&input.connection_id)
    .bind(&input.prompt)
    .bind(&input.template_key)
    .bind(&input.object_type)
    .bind(&input.style_key)
    .bind(&input.aspect_ratio)
    .bind(input.output_count as i16)
    .bind(user.id)
    .bind(input.add_logo)
    .bind(input.add_footer)
    .fetch_one(&mut *tx)
    .await?;
    let generation_id: String = generation.get(0);
    sqlx::query(
        "insert into public.audit_logs (organization_id, actor_id, action, resource_type, \
         resource_id, branch_id, request_id, metadata) values ($1::uuid, $2, \
         'ai_image_generation.queued', 'ai_image_generation', $3, $4::uuid, $5::uuid, $6)",
    )
    .bind(&input.organization_id)
    .bind(user.id)
    .bind(&generation_id)
    .bind(&input.branch_id)
    .bind(&request_id.0)
    .bind(json!({
        "connection_id": input.connection_id,
        "template_key": input.template_key,
        "output_count": input.output_count,
    }))
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(ok(
        json!({
            "generation_id": generation_id,
            "status": generation.get::<String, _>(1),
            "created_at": generation.get::<Value, _>(2),
        }),
        StatusCode::ACCEPTED,
        request_id,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_the_connect_schema() {
        let base = json!({
            "organization_id": "c55ef8d7-eda8-434d-911b-7927d38ce6e3",
            "provider_key": "groq",
            "display_name": "  Groq  ",
            "scope_mode": "ALL_BRANCHES",
            "text_model": " llama-3.3-70b ",
            "api_key": "gsk_0123456789",
        });
        let input = connect_input(&base).unwrap();
        assert_eq!(input.display_name, "Groq");
        assert_eq!(input.models["text_model"], "llama-3.3-70b");
        let mut no_model = base.clone();
        no_model.as_object_mut().unwrap().remove("text_model");
        assert!(connect_input(&no_model).is_err());
        let mut no_key = base.clone();
        no_key["api_key"] = json!("   ");
        assert!(connect_input(&no_key).is_err());
        let mut bad_model = base.clone();
        bad_model["text_model"] = json!("bad model!");
        assert!(connect_input(&bad_model).is_err());
        let mut one_branch = base;
        one_branch["scope_mode"] = json!("ONE_BRANCH");
        assert!(connect_input(&one_branch).is_err());
    }

    #[test]
    fn image_needs_capability_and_model() {
        assert!(image_ready(Some(&json!({
            "capabilities": ["IMAGE_GENERATION"], "models": { "image_model": "m" }
        }))));
        assert!(!image_ready(Some(
            &json!({ "capabilities": ["IMAGE_GENERATION"] })
        )));
        assert!(!image_ready(Some(
            &json!({ "models": { "image_model": "m" } })
        )));
        assert!(!image_ready(None));
    }

    #[test]
    fn lists_capabilities() {
        let models = json!({ "image_model": "a", "analysis_model": "b" });
        assert_eq!(
            capabilities(models.as_object().unwrap()),
            vec!["IMAGE_GENERATION", "AI_CALL_ANALYSIS"]
        );
    }
}
