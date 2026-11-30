//! `object-upload-finalize` and `profile-avatar-url`: the other half of the presigned
//! file flow in [`crate::core`].

use axum::http::StatusCode;
use axum::response::Response;
use chrono::{DateTime, Duration, Utc};
use platform::envelope::RequestId;
use platform::outbound::ObservedSend;
use platform::s3::Method;
use serde_json::{Map, Value, json};
use sqlx::Row;
use uuid::Uuid;

use crate::check::{self, Invalid};
use crate::core::{service_tx, truthy, unauthenticated};
use crate::kit::{self, access_context, auth_user, fail, iso, json_body, ok, post_only, rpc, text};
use crate::{FnRequest, FnState, Registry};

pub fn register(registry: &mut Registry) {
    registry.register(
        "object-upload-finalize",
        kit::handler(object_upload_finalize),
    );
    registry.register("profile-avatar-url", kit::handler(profile_avatar_url));
}

const SERVER: StatusCode = StatusCode::INTERNAL_SERVER_ERROR;

struct Intent {
    id: Uuid,
    organization_id: Uuid,
    branch_id: Option<Uuid>,
    resource_type: String,
    resource_id: Uuid,
    bucket: String,
    object_key: String,
    expected_mime_type: String,
    expected_size_bytes: i64,
    expected_checksum: String,
    requested_by: Uuid,
    expires_at: DateTime<Utc>,
    object_file_id: Option<Uuid>,
}

async fn load_intent(state: &FnState, id: Uuid) -> Result<Option<Intent>, sqlx::Error> {
    let mut tx = service_tx(state).await?;
    let row = sqlx::query(
        "select id, organization_id, branch_id, resource_type, resource_id, bucket, object_key, \
                expected_mime_type, expected_size_bytes, expected_checksum, requested_by, \
                expires_at, object_file_id \
         from public.object_upload_intents where id = $1",
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    row.map(|row| {
        Ok(Intent {
            id: row.try_get("id")?,
            organization_id: row.try_get("organization_id")?,
            branch_id: row.try_get("branch_id")?,
            resource_type: row.try_get("resource_type")?,
            resource_id: row.try_get("resource_id")?,
            bucket: row.try_get("bucket")?,
            object_key: row.try_get("object_key")?,
            expected_mime_type: row.try_get("expected_mime_type")?,
            expected_size_bytes: row.try_get("expected_size_bytes")?,
            expected_checksum: row.try_get("expected_checksum")?,
            requested_by: row.try_get("requested_by")?,
            expires_at: row.try_get("expires_at")?,
            object_file_id: row.try_get("object_file_id")?,
        })
    })
    .transpose()
}

/// What `HeadObjectCommand({ChecksumMode: 'ENABLED'})` returned.
pub(crate) struct Head {
    pub(crate) content_length: Option<i64>,
    pub(crate) content_type: Option<String>,
    pub(crate) checksum_sha256: Option<String>,
}

pub(crate) async fn head_object(state: &FnState, bucket: &str, key: &str) -> Result<Head, String> {
    let presigner = state
        .presigner
        .as_ref()
        .ok_or_else(|| "storage not configured".to_owned())?;
    let url = presigner.presign_with_headers(
        Method::Head,
        Some(bucket),
        key,
        60,
        &[("x-amz-checksum-mode", "ENABLED")],
    );
    let response = state
        .http
        .head(url)
        .header("x-amz-checksum-mode", "ENABLED")
        .timeout(std::time::Duration::from_secs(20))
        .send_observed("tigris")
        .await
        .map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        return Err(format!("HEAD returned {}", response.status()));
    }
    let header = |name: &str| {
        response
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned)
    };
    Ok(Head {
        content_length: header("content-length").and_then(|value| value.parse().ok()),
        content_type: header("content-type"),
        checksum_sha256: header("x-amz-checksum-sha256"),
    })
}

async fn object_upload_finalize(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(response) = post_only(&request, &request_id) {
        return response;
    }
    let failed = |request_id: &RequestId| {
        fail(
            "UPLOAD_FINALIZE_FAILED",
            "The uploaded file could not be finalized.",
            SERVER,
            request_id,
        )
    };
    let Some(body) = json_body(&request.body) else {
        return failed(&request_id);
    };
    let Ok(intent_id) = check::object(&body)
        .and_then(|object| check::uuid_field(object, "upload_intent_id"))
        .and_then(|id| Uuid::parse_str(&id).map_err(|_| Invalid))
    else {
        return fail(
            "INVALID_PAYLOAD",
            "The upload finalization request is invalid.",
            StatusCode::UNPROCESSABLE_ENTITY,
            &request_id,
        );
    };
    let Some(user_id) = kit::verified_user_id(&request) else {
        return unauthenticated(&request_id);
    };
    let intent = load_intent(&state, intent_id).await.ok().flatten();
    let Some(intent) = intent.filter(|intent| intent.requested_by == user_id) else {
        return fail(
            "UPLOAD_INTENT_NOT_FOUND",
            "The upload intent was not found.",
            StatusCode::NOT_FOUND,
            &request_id,
        );
    };
    if let Some(object_file_id) = intent.object_file_id {
        return ok(
            json!({ "object_file_id": object_file_id, "duplicate": true }),
            StatusCode::OK,
            &request_id,
        );
    }
    if intent.expires_at <= Utc::now() {
        return fail(
            "UPLOAD_INTENT_EXPIRED",
            "The upload request has expired.",
            StatusCode::GONE,
            &request_id,
        );
    }
    // The access context, authorization and storage metadata read are independent. The
    // object is only recorded after all of them succeed. authorize_profile_avatar_action
    // already applies the CRM-destination and organization check, so avatars skip it.
    let profile = intent.resource_type == "profile";
    let context = async {
        if profile {
            let mut context = Map::new();
            context.insert("destination".into(), json!("CRM"));
            context.insert(
                "organization_id".into(),
                json!(intent.organization_id.to_string()),
            );
            Some(context)
        } else {
            access_context(&state, &request).await
        }
    };
    let authorization = async {
        if profile {
            rpc(
                &state,
                &request,
                "authorize_profile_avatar_action",
                json!({
                    "target_organization_id": intent.organization_id,
                    "target_profile_id": intent.resource_id,
                    "target_action": "UPLOAD",
                }),
            )
            .await
        } else {
            rpc(
                &state,
                &request,
                "authorize_object_action",
                json!({
                    "target_organization_id": intent.organization_id,
                    "target_branch_id": intent.branch_id,
                    "target_resource_type": intent.resource_type,
                    "target_resource_id": intent.resource_id,
                    "target_action": "UPLOAD",
                }),
            )
            .await
        }
    };
    // Held until the permission answer, so a refusal still reads as 403.
    let head = head_object(&state, &intent.bucket, &intent.object_key);
    let (context, authorization, head) = tokio::join!(context, authorization, head);
    let organization = intent.organization_id.to_string();
    let ready = context.as_ref().is_some_and(|context| {
        text(context, "destination") == Some("CRM")
            && text(context, "organization_id") == Some(organization.as_str())
    });
    if !ready {
        return fail(
            "ACCESS_NOT_READY",
            "CRM access is not available.",
            StatusCode::FORBIDDEN,
            &request_id,
        );
    }
    if !authorization.as_ref().is_ok_and(truthy) {
        return fail(
            "PERMISSION_DENIED",
            "You cannot finalize this upload.",
            StatusCode::FORBIDDEN,
            &request_id,
        );
    }
    let head = match head {
        Ok(head) => head,
        Err(error) => {
            tracing::warn!(%error, "uploaded object could not be read");
            return failed(&request_id);
        }
    };
    let matches = head.content_length == Some(intent.expected_size_bytes)
        && head.content_type.as_deref().map(str::to_lowercase)
            == Some(intent.expected_mime_type.to_lowercase())
        && head.checksum_sha256.as_deref() == Some(intent.expected_checksum.as_str());
    if !matches {
        return fail(
            "UPLOADED_OBJECT_MISMATCH",
            "The uploaded object did not match the approved file.",
            StatusCode::CONFLICT,
            &request_id,
        );
    }
    let finalized = kit::service_rpc(
        &state,
        "finalize_object_upload",
        json!({
            "target_intent_id": intent.id,
            "actual_size_bytes": head.content_length,
            "actual_mime_type": head.content_type,
            "actual_checksum": head.checksum_sha256,
        }),
    )
    .await;
    match finalized {
        Ok(object_file_id) => ok(
            json!({ "object_file_id": object_file_id, "duplicate": false }),
            StatusCode::CREATED,
            &request_id,
        ),
        Err(error) => {
            tracing::warn!(code = %error.code, "finalize_object_upload failed");
            failed(&request_id)
        }
    }
}

const AVATAR_MIMES: &[&str] = &["image/jpeg", "image/png", "image/webp"];

async fn avatar_file(
    state: &FnState,
    user_id: Uuid,
    organization_id: &str,
) -> Result<Option<(String, String, String)>, sqlx::Error> {
    let mut tx = service_tx(state).await?;
    let profile = sqlx::query(
        "select organization_id::text as organization_id, avatar_object_file_id, active, \
                deleted_at is not null as deleted \
         from public.profiles where id = $1",
    )
    .bind(user_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(profile) = profile else {
        return Ok(None);
    };
    let active: Option<bool> = profile.try_get("active")?;
    let deleted: bool = profile.try_get("deleted")?;
    let profile_org: Option<String> = profile.try_get("organization_id")?;
    let avatar: Option<Uuid> = profile.try_get("avatar_object_file_id")?;
    let Some(avatar) = avatar.filter(|_| {
        active == Some(true) && !deleted && profile_org.as_deref() == Some(organization_id)
    }) else {
        return Ok(None);
    };
    let file = sqlx::query(
        "select bucket, object_key, mime_type, size_bytes from public.object_files \
         where id = $1 and organization_id = $2::uuid and branch_id is null \
           and resource_type = 'profile' and resource_id = $3 and uploaded_by = $3 \
           and deleted_at is null",
    )
    .bind(avatar)
    .bind(organization_id)
    .bind(user_id)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    let Some(file) = file else {
        return Ok(None);
    };
    let mime: String = file.try_get("mime_type")?;
    let size: i64 = file.try_get("size_bytes")?;
    if !AVATAR_MIMES.contains(&mime.as_str()) || !(1..=5 * 1024 * 1024).contains(&size) {
        return Ok(None);
    }
    Ok(Some((
        file.try_get("bucket")?,
        file.try_get("object_key")?,
        mime,
    )))
}

async fn profile_avatar_url(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(response) = post_only(&request, &request_id) {
        return response;
    }
    let failed = |request_id: &RequestId| {
        fail(
            "PROFILE_AVATAR_PRESIGN_FAILED",
            "The profile image could not be loaded.",
            SERVER,
            request_id,
        )
    };
    let Some(body) = json_body(&request.body) else {
        return failed(&request_id);
    };
    // `z.object({}).strict()`: an object with no keys at all.
    if !body.as_object().is_some_and(Map::is_empty) {
        return fail(
            "INVALID_PAYLOAD",
            "The profile image request is invalid.",
            StatusCode::UNPROCESSABLE_ENTITY,
            &request_id,
        );
    }
    let Some(user) = auth_user(&state, &request).await else {
        return unauthenticated(&request_id);
    };
    let context = access_context(&state, &request).await;
    let organization = context.as_ref().and_then(|context| {
        (text(context, "destination") == Some("CRM"))
            .then(|| context.get("organization_id"))
            .flatten()
            .filter(|value| truthy(value))
            .and_then(Value::as_str)
            .map(str::to_owned)
    });
    let Some(organization) = organization else {
        return fail(
            "ACCESS_NOT_READY",
            "CRM access is not available.",
            StatusCode::FORBIDDEN,
            &request_id,
        );
    };
    let file = avatar_file(&state, user.id, &organization)
        .await
        .ok()
        .flatten();
    let Some((bucket, key, mime)) = file else {
        return fail(
            "PROFILE_AVATAR_NOT_FOUND",
            "A profile image was not found.",
            StatusCode::NOT_FOUND,
            &request_id,
        );
    };
    let Some(presigner) = &state.presigner else {
        return failed(&request_id);
    };
    let expires_at = iso(Utc::now() + Duration::minutes(5));
    let avatar_url = presigner.presign(
        Method::Get,
        Some(&bucket),
        &key,
        5 * 60,
        &[
            ("response-content-disposition", "inline"),
            ("response-content-type", mime.as_str()),
        ],
    );
    ok(
        json!({ "avatar_url": avatar_url, "expires_at": expires_at }),
        StatusCode::OK,
        &request_id,
    )
}
