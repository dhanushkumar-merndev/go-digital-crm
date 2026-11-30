//! Photos for the global vehicle catalog (`vehicle_catalog_entries`).
//!
//! `catalog-image-presign` hands out a short-lived upload URL after
//! `authorize_catalog_image_upload` says the caller may edit the entry,
//! `catalog-image-finalize` checks the stored object against what was declared and records
//! it, and `catalog-image-urls` presigns view links for images the caller may see
//! (`get_vehicle_catalog_image_keys` applies the same visibility as the catalog itself).
//! Objects live in the private bucket under `vehicle-catalog/<entry>/`.

use axum::http::StatusCode;
use axum::response::Response;
use chrono::{Duration, Utc};
use platform::envelope::RequestId;
use platform::s3::Method;
use serde_json::{Value, json};
use sqlx::Row;
use uuid::Uuid;

use crate::check::{self, Invalid};
use crate::core::{safe_object_file_name, service_tx, truncate_ms, truthy, unauthenticated};
use crate::files::head_object;
use crate::kit::{self, fail, iso, json_body, ok, post_only, rpc};
use crate::{FnRequest, FnState, Registry};

pub fn register(registry: &mut Registry) {
    registry.register("catalog-image-presign", kit::handler(presign));
    registry.register("catalog-image-finalize", kit::handler(finalize));
    registry.register("catalog-image-urls", kit::handler(urls));
}

const SERVER: StatusCode = StatusCode::INTERNAL_SERVER_ERROR;
const UNPROCESSABLE: StatusCode = StatusCode::UNPROCESSABLE_ENTITY;
const MAX_BYTES: i64 = 10 * 1024 * 1024;
const MIMES: &[&str] = &["image/jpeg", "image/png", "image/webp"];

fn invalid(request_id: &RequestId) -> Response {
    fail(
        "INVALID_PAYLOAD",
        "The vehicle photo request is invalid.",
        UNPROCESSABLE,
        request_id,
    )
}

struct PresignInput {
    entry_id: String,
    file_name: String,
    mime_type: String,
    size_bytes: i64,
    checksum_sha256: String,
}

fn presign_input(body: &Value) -> Result<PresignInput, Invalid> {
    let object = check::object(body)?;
    let entry_id = check::uuid_field(object, "entry_id")?;
    let file_name = check::string_field(object, "file_name", true, 1, 200)?;
    let mime_type = check::string_field(object, "mime_type", true, 1, 100)?;
    let size_bytes = check::int_field(object, "size_bytes")?;
    let checksum_sha256 = check::string_field(object, "checksum_sha256", false, 44, 44)?;
    let valid_checksum = checksum_sha256.ends_with('=')
        && checksum_sha256[..43]
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/');
    if !MIMES.contains(&mime_type.as_str())
        || !(1..=MAX_BYTES).contains(&size_bytes)
        || !valid_checksum
    {
        return Err(Invalid);
    }
    Ok(PresignInput {
        entry_id,
        file_name,
        mime_type,
        size_bytes,
        checksum_sha256,
    })
}

async fn presign(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(response) = post_only(&request, &request_id) {
        return response;
    }
    let failed = |request_id: &RequestId| {
        fail(
            "UPLOAD_PRESIGN_FAILED",
            "A secure upload URL could not be created.",
            SERVER,
            request_id,
        )
    };
    let Some(input) = json_body(&request.body).and_then(|body| presign_input(&body).ok()) else {
        return invalid(&request_id);
    };
    let Some(user_id) = kit::verified_user_id(&request) else {
        return unauthenticated(&request_id);
    };
    let allowed = rpc(
        &state,
        &request,
        "authorize_catalog_image_upload",
        json!({ "target_entry_id": input.entry_id }),
    )
    .await;
    if !allowed.as_ref().is_ok_and(truthy) {
        return fail(
            "PERMISSION_DENIED",
            "You cannot add photos to this vehicle.",
            StatusCode::FORBIDDEN,
            &request_id,
        );
    }
    let Some(presigner) = &state.presigner else {
        return failed(&request_id);
    };
    let upload_id = Uuid::new_v4();
    let object_key = format!(
        "vehicle-catalog/{}/{upload_id}-{}",
        input.entry_id,
        safe_object_file_name(&input.file_name)
    );
    let bucket = presigner.bucket().to_owned();
    let expires_at = truncate_ms(Utc::now() + Duration::minutes(10));
    let inserted = async {
        let mut tx = service_tx(&state).await?;
        sqlx::query(
            "insert into public.vehicle_catalog_image_uploads \
             (id, entry_id, bucket, object_key, mime_type, size_bytes, expected_checksum, \
              requested_by, expires_at) \
             values ($1, $2::uuid, $3, $4, $5, $6, $7, $8, $9)",
        )
        .bind(upload_id)
        .bind(&input.entry_id)
        .bind(&bucket)
        .bind(&object_key)
        .bind(&input.mime_type)
        .bind(input.size_bytes)
        .bind(&input.checksum_sha256)
        .bind(user_id)
        .bind(expires_at)
        .execute(&mut *tx)
        .await?;
        tx.commit().await
    }
    .await;
    if inserted.is_err() {
        return failed(&request_id);
    }
    let upload_url = presigner.presign_with_headers(
        Method::Put,
        Some(&bucket),
        &object_key,
        10 * 60,
        &[
            ("content-type", input.mime_type.as_str()),
            ("x-amz-checksum-sha256", input.checksum_sha256.as_str()),
        ],
    );
    ok(
        json!({
            "upload_id": upload_id,
            "upload_url": upload_url,
            "method": "PUT",
            "required_headers": {
                "content-type": input.mime_type,
                "x-amz-checksum-sha256": input.checksum_sha256,
            },
            "expires_at": iso(expires_at),
        }),
        StatusCode::CREATED,
        &request_id,
    )
}

struct Ticket {
    entry_id: Uuid,
    bucket: String,
    object_key: String,
    mime_type: String,
    size_bytes: i64,
    expected_checksum: String,
    requested_by: Uuid,
    expired: bool,
    used: bool,
}

async fn load_ticket(state: &FnState, id: Uuid) -> Result<Option<Ticket>, sqlx::Error> {
    let mut tx = service_tx(state).await?;
    let row = sqlx::query(
        "select entry_id, bucket, object_key, mime_type, size_bytes, expected_checksum, \
                requested_by, expires_at <= now() as expired, used_at is not null as used \
         from public.vehicle_catalog_image_uploads where id = $1",
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    row.map(|row| {
        Ok(Ticket {
            entry_id: row.try_get("entry_id")?,
            bucket: row.try_get("bucket")?,
            object_key: row.try_get("object_key")?,
            mime_type: row.try_get("mime_type")?,
            size_bytes: row.try_get("size_bytes")?,
            expected_checksum: row.try_get("expected_checksum")?,
            requested_by: row.try_get("requested_by")?,
            expired: row.try_get("expired")?,
            used: row.try_get("used")?,
        })
    })
    .transpose()
}

async fn finalize(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(response) = post_only(&request, &request_id) {
        return response;
    }
    let failed = |request_id: &RequestId| {
        fail(
            "UPLOAD_FINALIZE_FAILED",
            "The uploaded photo could not be saved.",
            SERVER,
            request_id,
        )
    };
    let Some(upload_id) = json_body(&request.body).and_then(|body| {
        check::object(&body)
            .and_then(|object| check::uuid_field(object, "upload_id"))
            .ok()
            .and_then(|id| Uuid::parse_str(&id).ok())
    }) else {
        return invalid(&request_id);
    };
    let Some(user_id) = kit::verified_user_id(&request) else {
        return unauthenticated(&request_id);
    };
    let ticket = load_ticket(&state, upload_id).await.ok().flatten();
    let Some(ticket) = ticket.filter(|ticket| ticket.requested_by == user_id) else {
        return fail(
            "UPLOAD_INTENT_NOT_FOUND",
            "The upload request was not found.",
            StatusCode::NOT_FOUND,
            &request_id,
        );
    };
    if ticket.used {
        return ok(json!({ "duplicate": true }), StatusCode::OK, &request_id);
    }
    if ticket.expired {
        return fail(
            "UPLOAD_INTENT_EXPIRED",
            "The upload request has expired.",
            StatusCode::GONE,
            &request_id,
        );
    }
    let (allowed, head) = tokio::join!(
        rpc(
            &state,
            &request,
            "authorize_catalog_image_upload",
            json!({ "target_entry_id": ticket.entry_id }),
        ),
        head_object(&state, &ticket.bucket, &ticket.object_key),
    );
    if !allowed.as_ref().is_ok_and(truthy) {
        return fail(
            "PERMISSION_DENIED",
            "You cannot add photos to this vehicle.",
            StatusCode::FORBIDDEN,
            &request_id,
        );
    }
    let head = match head {
        Ok(head) => head,
        Err(error) => {
            tracing::warn!(%error, "uploaded catalog photo could not be read");
            return failed(&request_id);
        }
    };
    let matches = head.content_length == Some(ticket.size_bytes)
        && head.content_type.as_deref().map(str::to_lowercase)
            == Some(ticket.mime_type.to_lowercase())
        && head.checksum_sha256.as_deref() == Some(ticket.expected_checksum.as_str());
    if !matches {
        return fail(
            "UPLOADED_OBJECT_MISMATCH",
            "The uploaded photo did not match the selected file.",
            StatusCode::CONFLICT,
            &request_id,
        );
    }
    let saved = async {
        let mut tx = service_tx(&state).await?;
        // The ticket row is locked so two finalize calls for one upload record it once.
        let claimed = sqlx::query(
            "update public.vehicle_catalog_image_uploads set used_at = now() \
             where id = $1 and used_at is null returning id",
        )
        .bind(upload_id)
        .fetch_optional(&mut *tx)
        .await?;
        if claimed.is_none() {
            tx.commit().await?;
            return Ok::<Option<Uuid>, sqlx::Error>(None);
        }
        let image_id: Uuid = sqlx::query_scalar(
            "insert into public.vehicle_catalog_images \
             (entry_id, bucket, object_key, mime_type, size_bytes, sort_order, uploaded_by) \
             values ($1, $2, $3, $4, $5, \
               (select coalesce(max(sort_order), 0) + 1 from public.vehicle_catalog_images \
                where entry_id = $1 and deleted_at is null), $6) \
             returning id",
        )
        .bind(ticket.entry_id)
        .bind(&ticket.bucket)
        .bind(&ticket.object_key)
        .bind(&ticket.mime_type)
        .bind(ticket.size_bytes)
        .bind(user_id)
        .fetch_one(&mut *tx)
        .await?;
        sqlx::query(
            "update public.vehicle_catalog_entries set version = version + 1, updated_at = now() \
             where id = $1",
        )
        .bind(ticket.entry_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(Some(image_id))
    }
    .await;
    match saved {
        Ok(Some(image_id)) => ok(
            json!({ "image_id": image_id, "duplicate": false }),
            StatusCode::CREATED,
            &request_id,
        ),
        Ok(None) => ok(json!({ "duplicate": true }), StatusCode::OK, &request_id),
        Err(error) => {
            tracing::warn!(%error, "catalog photo could not be recorded");
            failed(&request_id)
        }
    }
}

async fn urls(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(response) = post_only(&request, &request_id) {
        return response;
    }
    let ids = json_body(&request.body).and_then(|body| {
        let list = body.get("image_ids")?.as_array()?.clone();
        if list.is_empty() || list.len() > 50 {
            return None;
        }
        list.iter()
            .map(|value| check::uuid(value).ok())
            .collect::<Option<Vec<_>>>()
    });
    let Some(ids) = ids else {
        return invalid(&request_id);
    };
    if kit::verified_user_id(&request).is_none() {
        return unauthenticated(&request_id);
    }
    let keys = rpc(
        &state,
        &request,
        "get_vehicle_catalog_image_keys",
        json!({ "target_image_ids": ids }),
    )
    .await;
    let (Ok(keys), Some(presigner)) = (keys, &state.presigner) else {
        return fail(
            "IMAGE_URLS_FAILED",
            "Vehicle photos could not be loaded.",
            SERVER,
            &request_id,
        );
    };
    let expires_at = iso(Utc::now() + Duration::minutes(10));
    let urls: serde_json::Map<String, Value> = keys
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|key| {
            let id = key.get("id")?.as_str()?;
            let bucket = key.get("bucket")?.as_str()?;
            let object_key = key.get("object_key")?.as_str()?;
            let url = presigner.presign(
                Method::Get,
                Some(bucket),
                object_key,
                10 * 60,
                &[("response-content-disposition", "inline")],
            );
            Some((id.to_owned(), Value::String(url)))
        })
        .collect();
    ok(
        json!({ "urls": urls, "expires_at": expires_at }),
        StatusCode::OK,
        &request_id,
    )
}
