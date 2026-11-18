//! Short-lived read URLs for two images:
//! - `public-feedback-logo`: the branch logo on the customer feedback page. The page has
//!   no session; the 64-hex feedback token is the only credential and resolves to the
//!   logo only while it is live and unspent (`resolve_public_feedback_logo`).
//! - `ai-image-download`: one generated marketing image, for a user who may manage
//!   social content in that branch.
//!
//! Difference from the TS, fixing a defect: `ai-image-download` refuses an image whose
//! object file was soft-deleted. The TS joined `object_files` without that check, so a
//! removed image stayed downloadable.

use axum::http::StatusCode;
use axum::response::Response;
use chrono::{Duration, Utc};
use platform::envelope::RequestId;
use platform::s3::Method;
use serde_json::{Value, json};
use sqlx::Row;

use crate::core::{service_tx, truthy};
use crate::kit::{self, fail, iso, json_body, ok, post_only};
use crate::website_leads::{client_ip, consume_rate_limits};
use crate::{FnRequest, FnState, Registry};

pub fn register(registry: &mut Registry) {
    registry.register("public-feedback-logo", kit::handler(feedback_logo));
    registry.register("ai-image-download", kit::handler(image_download));
}

const LOGO_TTL_SECONDS: u64 = 10 * 60;
const IMAGE_TTL_SECONDS: u64 = 5 * 60;

fn presigned(state: &FnState, bucket: &str, key: &str, mime: &str, ttl: u64) -> Option<String> {
    let presigner = state.presigner.as_ref()?;
    Some(presigner.presign(
        Method::Get,
        Some(bucket),
        key,
        ttl,
        &[
            ("response-content-type", mime),
            ("response-content-disposition", "inline"),
        ],
    ))
}

// ------------------------------------------------------------------ public-feedback-logo

fn feedback_token(input: &Value) -> Option<&str> {
    let object = input.as_object()?;
    // `.strict()`: the token and nothing else.
    if object.len() != 1 {
        return None;
    }
    object.get("token").and_then(Value::as_str).filter(|token| {
        token.len() == 64
            && token
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

fn logo_failed(request_id: &RequestId) -> Response {
    fail(
        "FEEDBACK_LOGO_FAILED",
        "The logo could not be loaded.",
        StatusCode::INTERNAL_SERVER_ERROR,
        request_id,
    )
}

async fn feedback_logo(state: FnState, request: FnRequest) -> Response {
    let request_id = &request.request_id;
    if let Some(response) = post_only(&request, request_id) {
        return response;
    }
    // A body that is not JSON threw inside the TS `try`.
    let Some(input) = json_body(&request.body) else {
        return logo_failed(request_id);
    };
    let Some(token) = feedback_token(&input) else {
        return fail(
            "INVALID_PAYLOAD",
            "The logo request is invalid.",
            StatusCode::UNPROCESSABLE_ENTITY,
            request_id,
        );
    };
    let ip = client_ip(&request.headers).unwrap_or_else(|| "unknown".into());
    match consume_rate_limits(&state, &[(format!("feedback-logo:ip:{ip}"), 30, 600)]).await {
        Ok(limited) if !limited.allowed => {
            return fail(
                "RATE_LIMITED",
                "Too many requests. Please try again later.",
                StatusCode::TOO_MANY_REQUESTS,
                request_id,
            );
        }
        Ok(_) => {}
        Err(_) => return logo_failed(request_id),
    }
    let Ok(data) = kit::service_rpc(
        &state,
        "resolve_public_feedback_logo",
        json!({ "target_token": token }),
    )
    .await
    else {
        return logo_failed(request_id);
    };
    let field = |key: &str| {
        data.get(key)
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
    };
    let mime = field("mime_type")
        .filter(|mime| matches!(*mime, "image/png" | "image/jpeg" | "image/webp"));
    let (Some(bucket), Some(key), Some(mime)) = (field("bucket"), field("object_key"), mime) else {
        return fail(
            "FEEDBACK_LOGO_NOT_FOUND",
            "No logo is available.",
            StatusCode::NOT_FOUND,
            request_id,
        );
    };
    let Some(logo_url) = presigned(&state, bucket, key, mime, LOGO_TTL_SECONDS) else {
        return logo_failed(request_id);
    };
    ok(
        json!({
            "logo_url": logo_url,
            "expires_at": iso(Utc::now() + Duration::seconds(LOGO_TTL_SECONDS as i64)),
        }),
        StatusCode::OK,
        request_id,
    )
}

// ------------------------------------------------------------------ ai-image-download

fn image_failed(request_id: &RequestId) -> Response {
    fail(
        "IMAGE_OUTPUT_PRESIGN_FAILED",
        "A secure image URL could not be created.",
        StatusCode::INTERNAL_SERVER_ERROR,
        request_id,
    )
}

struct Output {
    organization_id: String,
    branch_id: Option<String>,
    bucket: String,
    object_key: String,
    mime_type: String,
}

async fn image_output(
    state: &FnState,
    object_file_id: &str,
) -> Result<Option<Output>, sqlx::Error> {
    let mut tx = service_tx(state).await?;
    let row = sqlx::query(
        "select g.organization_id::text, g.branch_id::text, f.bucket, f.object_key, f.mime_type \
         from public.ai_image_generation_outputs o \
         join public.ai_image_generations g on g.id = o.generation_id \
         join public.object_files f on f.id = o.object_file_id \
         where o.object_file_id = $1::uuid and f.deleted_at is null",
    )
    .bind(object_file_id)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(row.map(|row| Output {
        organization_id: row.get(0),
        branch_id: row.get(1),
        bucket: row.get(2),
        object_key: row.get(3),
        mime_type: row.get::<Option<String>, _>(4).unwrap_or_default(),
    }))
}

async fn image_download(state: FnState, request: FnRequest) -> Response {
    let request_id = &request.request_id;
    if let Some(response) = post_only(&request, request_id) {
        return response;
    }
    let Some(input) = json_body(&request.body) else {
        return image_failed(request_id);
    };
    let Some(object_file_id) = input
        .as_object()
        .and_then(|object| object.get("object_file_id"))
        .and_then(Value::as_str)
        .filter(|id| crate::check::is_uuid(id))
    else {
        return fail(
            "INVALID_PAYLOAD",
            "The image output request is invalid.",
            StatusCode::UNPROCESSABLE_ENTITY,
            request_id,
        );
    };
    if kit::auth_user(&state, &request).await.is_none() {
        return fail(
            "UNAUTHENTICATED",
            "Authentication is required.",
            StatusCode::UNAUTHORIZED,
            request_id,
        );
    }
    // The TS ignored a query error and read it as "not found".
    let Ok(Some(output)) = image_output(&state, object_file_id).await else {
        return fail(
            "IMAGE_OUTPUT_NOT_FOUND",
            "The generated image was not found.",
            StatusCode::NOT_FOUND,
            request_id,
        );
    };
    let permitted = kit::rpc(
        &state,
        &request,
        "authorize_action",
        json!({
            "target_organization_id": output.organization_id,
            "target_permission": "marketing.social.manage",
            "target_branch_id": output.branch_id,
        }),
    )
    .await;
    if !permitted.as_ref().is_ok_and(truthy) {
        return fail(
            "PERMISSION_DENIED",
            "You cannot access this generated image.",
            StatusCode::FORBIDDEN,
            request_id,
        );
    }
    let expires_at = iso(Utc::now() + Duration::seconds(IMAGE_TTL_SECONDS as i64));
    let Some(download_url) = presigned(
        &state,
        &output.bucket,
        &output.object_key,
        &output.mime_type,
        IMAGE_TTL_SECONDS,
    ) else {
        return image_failed(request_id);
    };
    ok(
        json!({ "download_url": download_url, "expires_at": expires_at }),
        StatusCode::OK,
        request_id,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn feedback_token_is_strict() {
        let token = "a".repeat(64);
        assert_eq!(
            feedback_token(&json!({ "token": token })),
            Some(token.as_str())
        );
        assert_eq!(feedback_token(&json!({ "token": token, "x": 1 })), None);
        assert_eq!(feedback_token(&json!({ "token": "A".repeat(64) })), None);
        assert_eq!(feedback_token(&json!({ "token": "a".repeat(63) })), None);
        assert_eq!(feedback_token(&json!([token])), None);
    }
}
