//! Provider connections that hold a stored OAuth credential: `integration-webhook-config`
//! (replace the Google Ads lead-form webhook key), `integration-assets-list` (pages, ad
//! accounts and locations to map to branches) and `provider-webhook-generic` (the
//! public Google Ads lead-form webhook), `integration-assets-map` (save the branch
//! mappings and subscribe Meta pages) and `integration-test`. Credentials are the AES-256-GCM envelope of
//! `_shared/crypto.ts`, decrypted only here and never returned.

use axum::http::StatusCode;
use axum::response::Response;
use chrono::Utc;
use integrations::lead_forms;
use integrations::oauth::{Credential, OAuthClient, Provider};
use platform::crypto::{constant_time_eq, sha256_base64url};
use platform::outbound::ObservedSend;
use serde_json::{Map, Value, json};
use sqlx::{Postgres, Row, Transaction};

use crate::check::{self, Invalid};
use crate::common::{Broken, audit, declared_too_large, parse_text_body, query_param};
use crate::core::{service_tx, truthy};
use crate::kit::{self, auth_user, fail, json_body, ok, post_only};
use crate::{FnRequest, FnState, Registry};

pub fn register(registry: &mut Registry) {
    registry.register(
        "integration-webhook-config",
        kit::handler(integration_webhook_config),
    );
    registry.register(
        "integration-assets-list",
        kit::handler(integration_assets_list),
    );
    registry.register(
        "provider-webhook-generic",
        kit::handler(provider_webhook_generic),
    );
    registry.register(
        "integration-assets-map",
        kit::handler(integration_assets_map),
    );
    registry.register("integration-test", kit::handler(integration_test));
}

const GENERIC_WEBHOOK_MAX_BODY: usize = 256_000;

/// The stored envelope and its version, for one connection of one organization.
pub(crate) async fn stored_credential(
    tx: &mut Transaction<'static, Postgres>,
    organization_id: &str,
    connection_id: &str,
) -> Result<Option<(Vec<u8>, i32)>, sqlx::Error> {
    let row = sqlx::query(
        "select encrypted_payload, key_version from public.integration_credentials \
         where connected_account_id = $1::uuid and organization_id = $2::uuid",
    )
    .bind(connection_id)
    .bind(organization_id)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row.map(|row| (row.get(0), row.get(1))))
}

/// `decryptJson`; a missing key or a bad envelope is the function's generic failure.
pub(crate) fn decrypt(state: &FnState, payload: &[u8]) -> Result<Credential, Broken> {
    state
        .cipher
        .as_ref()
        .ok_or(Broken)?
        .decrypt_json(payload)
        .map_err(|_| Broken)
}

/// `encryptJson`, as the bytes stored in the `bytea` column.
pub(crate) fn encrypt(state: &FnState, credential: &Credential) -> Result<Vec<u8>, Broken> {
    state
        .cipher
        .as_ref()
        .ok_or(Broken)?
        .encrypt_json_bytes(credential)
        .map_err(|_| Broken)
}

pub(crate) async fn may_manage_connection(
    state: &FnState,
    request: &FnRequest,
    organization_id: &str,
    connection_id: &str,
) -> bool {
    kit::rpc(
        state,
        request,
        "authorize_integration_connection_action",
        json!({
            "target_organization_id": organization_id,
            "target_connection_id": connection_id,
            "target_permission": "integration.manage",
        }),
    )
    .await
    .is_ok_and(|value| truthy(&value))
}

pub(crate) fn unauthenticated(request_id: &platform::envelope::RequestId) -> Response {
    fail(
        "UNAUTHENTICATED",
        "Authentication is required.",
        StatusCode::UNAUTHORIZED,
        request_id,
    )
}

// ------------------------------------------------------------------ integration-webhook-config

struct WebhookInput {
    organization_id: String,
    connection_id: String,
    webhook_key: String,
}

fn webhook_input(body: &Value) -> Result<WebhookInput, Invalid> {
    let object = check::object(body)?;
    Ok(WebhookInput {
        organization_id: check::uuid_field(object, "organization_id")?,
        connection_id: check::uuid_field(object, "connection_id")?,
        webhook_key: check::string_field(object, "webhook_key", false, 24, 128)?,
    })
}

/// Stores the key Google Ads sends with each lead-form webhook, inside the connection's
/// encrypted credential, and returns the webhook URL to paste into Google Ads.
async fn integration_webhook_config(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(refused) = post_only(&request, &request_id) {
        return refused;
    }
    match webhook_config_run(&state, &request).await {
        Ok(response) => response,
        Err(Broken) => fail(
            "WEBHOOK_CONFIGURATION_FAILED",
            "The webhook credential could not be replaced.",
            StatusCode::INTERNAL_SERVER_ERROR,
            &request_id,
        ),
    }
}

async fn webhook_config_run(state: &FnState, request: &FnRequest) -> Result<Response, Broken> {
    let request_id = &request.request_id;
    let body = json_body(&request.body).ok_or(Broken)?;
    let Ok(input) = webhook_input(&body) else {
        return Ok(fail(
            "INVALID_PAYLOAD",
            "Webhook configuration is invalid.",
            StatusCode::UNPROCESSABLE_ENTITY,
            request_id,
        ));
    };
    // `.replace(/\/$/, '')` drops one trailing slash; unset or empty is a deployment error.
    let function_base = std::env::var("PUBLIC_EDGE_FUNCTION_BASE_URL").unwrap_or_default();
    let function_base = function_base
        .strip_suffix('/')
        .unwrap_or(&function_base)
        .to_owned();
    if function_base.is_empty() || reqwest::Url::parse(&function_base).is_err() {
        return Err(Broken);
    }
    let Some(user) = auth_user(state, request).await else {
        return Ok(unauthenticated(request_id));
    };
    if !may_manage_connection(state, request, &input.organization_id, &input.connection_id).await {
        return Ok(fail(
            "PERMISSION_DENIED",
            "You cannot replace this webhook credential.",
            StatusCode::FORBIDDEN,
            request_id,
        ));
    }

    let mut tx = service_tx(state).await?;
    // The TS read `data` and ignored the error, so a failed lookup is "not found".
    let connection: Option<String> = sqlx::query_scalar(
        "select id::text from public.connected_accounts \
         where id = $1::uuid and organization_id = $2::uuid and provider_key = 'google_ads' \
           and deleted_at is null",
    )
    .bind(&input.connection_id)
    .bind(&input.organization_id)
    .fetch_optional(&mut *tx)
    .await
    .ok()
    .flatten();
    let Some(connection_id) = connection else {
        return Ok(fail(
            "CONNECTION_NOT_FOUND",
            "The Google Ads connection was not found.",
            StatusCode::NOT_FOUND,
            request_id,
        ));
    };
    let stored = stored_credential(&mut tx, &input.organization_id, &connection_id)
        .await
        .ok()
        .flatten();
    let Some((payload, key_version)) = stored else {
        return Ok(fail(
            "CREDENTIAL_NOT_CONFIGURED",
            "Connect Google Ads with OAuth first.",
            StatusCode::CONFLICT,
            request_id,
        ));
    };
    let mut credential = decrypt(state, &payload)?;
    credential.insert(
        "google_webhook_key".into(),
        Value::String(input.webhook_key),
    );
    let now = kit::iso(Utc::now());
    sqlx::query(
        "update public.integration_credentials \
         set encrypted_payload = $1, key_version = $2, replaced_by = $3, \
             updated_at = $4::timestamptz \
         where connected_account_id = $5::uuid",
    )
    .bind(encrypt(state, &credential)?)
    .bind(key_version.saturating_add(1))
    .bind(user.id)
    .bind(&now)
    .bind(&connection_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    audit(
        state,
        &input.organization_id,
        user.id,
        "integration.credential_replaced",
        ("connected_account", &connection_id),
        request_id,
        json!({ "credential_type": "google_lead_webhook_key" }),
    )
    .await;
    Ok(ok(
        json!({
            "connection_id": connection_id,
            "webhook_url": format!(
                "{function_base}/provider-webhook-generic?connection_id={connection_id}"
            ),
            "credential_status": "CONFIGURED",
            "replaced_at": now,
        }),
        StatusCode::OK,
        request_id,
    ))
}

// ------------------------------------------------------------------ integration-assets-list

struct AssetsInput {
    organization_id: String,
    connection_id: String,
    parent_asset_id: Option<String>,
}

fn assets_input(body: &Value) -> Result<AssetsInput, Invalid> {
    let object = check::object(body)?;
    Ok(AssetsInput {
        organization_id: check::uuid_field(object, "organization_id")?,
        connection_id: check::uuid_field(object, "connection_id")?,
        parent_asset_id: check::optional_string(object, "parent_asset_id", true, 1, 255)?,
    })
}

/// Lists what an OAuth connection can map to branches, refreshing an expiring Google
/// token first and saving the refreshed credential.
async fn integration_assets_list(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(refused) = post_only(&request, &request_id) {
        return refused;
    }
    match assets_list_run(&state, &request).await {
        Ok(response) => response,
        Err(Broken) => fail(
            "ASSET_DISCOVERY_FAILED",
            "Provider assets could not be loaded. Reconnect or retry later.",
            StatusCode::BAD_GATEWAY,
            &request_id,
        ),
    }
}

async fn assets_list_run(state: &FnState, request: &FnRequest) -> Result<Response, Broken> {
    let request_id = &request.request_id;
    let body = json_body(&request.body).ok_or(Broken)?;
    let Ok(input) = assets_input(&body) else {
        return Ok(fail(
            "INVALID_PAYLOAD",
            "The asset request is invalid.",
            StatusCode::UNPROCESSABLE_ENTITY,
            request_id,
        ));
    };
    let Some(user) = auth_user(state, request).await else {
        return Ok(unauthenticated(request_id));
    };
    if !may_manage_connection(state, request, &input.organization_id, &input.connection_id).await {
        return Ok(fail(
            "PERMISSION_DENIED",
            "You cannot inspect provider assets.",
            StatusCode::FORBIDDEN,
            request_id,
        ));
    }

    let mut tx = service_tx(state).await?;
    let connection = sqlx::query(
        "select id::text as id, provider_key from public.connected_accounts \
         where id = $1::uuid and organization_id = $2::uuid and status = 'CONNECTED' \
           and deleted_at is null",
    )
    .bind(&input.connection_id)
    .bind(&input.organization_id)
    .fetch_optional(&mut *tx)
    .await
    .ok()
    .flatten()
    .and_then(|row| {
        let provider = Provider::from_key(row.get::<String, _>("provider_key").as_str())?;
        Some((row.get::<String, _>("id"), provider))
    });
    let Some((connection_id, provider)) = connection else {
        return Ok(fail(
            "CONNECTION_NOT_FOUND",
            "The OAuth connection was not found.",
            StatusCode::NOT_FOUND,
            request_id,
        ));
    };
    let stored = stored_credential(&mut tx, &input.organization_id, &connection_id)
        .await
        .ok()
        .flatten();
    let Some((payload, _)) = stored else {
        return Ok(fail(
            "CREDENTIAL_NOT_CONFIGURED",
            "Reconnect this provider.",
            StatusCode::CONFLICT,
            request_id,
        ));
    };
    let client = OAuthClient::new(&state.http);
    let current = decrypt(state, &payload)?;
    let (credential, refreshed) = client
        .refresh_credential(provider, current)
        .await
        .map_err(|_| Broken)?;
    if refreshed {
        let expires_at = credential
            .get("expires_at")
            .and_then(Value::as_str)
            .map(str::to_owned);
        sqlx::query(
            "update public.integration_credentials \
             set encrypted_payload = $1, expires_at = $2::timestamptz, updated_at = now() \
             where connected_account_id = $3::uuid and organization_id = $4::uuid",
        )
        .bind(encrypt(state, &credential)?)
        .bind(expires_at)
        .bind(&connection_id)
        .bind(&input.organization_id)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    let (assets, _) = client
        .discover_assets(provider, &credential, input.parent_asset_id.as_deref())
        .await
        .map_err(|_| Broken)?;

    let selected = selected_mappings(state, &input.organization_id, &connection_id)
        .await
        .unwrap_or_default();
    audit(
        state,
        &input.organization_id,
        user.id,
        "integration.assets_listed",
        ("connected_account", &connection_id),
        request_id,
        json!({ "provider_key": provider.key(), "asset_count": assets.len() }),
    )
    .await;
    Ok(ok(
        json!({
            "connection_id": connection_id,
            "provider_key": provider.key(),
            "assets": assets,
            "selected_mappings": selected,
        }),
        StatusCode::OK,
        request_id,
    ))
}

/// The connection's live asset mappings (not its branch scope rows).
async fn selected_mappings(
    state: &FnState,
    organization_id: &str,
    connection_id: &str,
) -> Result<Vec<Value>, Broken> {
    let mut tx = service_tx(state).await?;
    let rows: Vec<Value> = sqlx::query_scalar(
        "select jsonb_build_object( \
           'branch_id', branch_id, 'team_id', team_id, \
           'external_resource_type', external_resource_type, \
           'external_resource_id', external_resource_id, \
           'external_resource_label', external_resource_label, \
           'mapping_metadata', mapping_metadata) \
         from public.integration_branch_mappings \
         where organization_id = $1::uuid and connected_account_id = $2::uuid \
           and external_resource_type <> 'CONNECTION_SCOPE' and deleted_at is null",
    )
    .bind(organization_id)
    .bind(connection_id)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(rows)
}

// ------------------------------------------------------------------ provider-webhook-generic

/// Google Ads lead-form webhook. Google sends the key configured above in each payload;
/// the lead is queued as a provider event and normalized by the worker.
async fn provider_webhook_generic(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(refused) = post_only(&request, &request_id) {
        return refused;
    }
    if declared_too_large(&request.headers, GENERIC_WEBHOOK_MAX_BODY) {
        return too_large(&request_id);
    }
    let connection_id =
        query_param(request.query.as_deref(), "connection_id").filter(|id| check::is_uuid(id));
    let Some(connection_id) = connection_id else {
        return fail(
            "INVALID_CONNECTION",
            "A valid provider connection is required.",
            StatusCode::BAD_REQUEST,
            &request_id,
        );
    };
    match generic_webhook_run(&state, &request, &connection_id).await {
        Ok(response) => response,
        Err(Broken) => fail(
            "GOOGLE_LEAD_WEBHOOK_FAILED",
            "The Google Ads lead webhook could not be accepted.",
            StatusCode::INTERNAL_SERVER_ERROR,
            &request_id,
        ),
    }
}

fn too_large(request_id: &platform::envelope::RequestId) -> Response {
    fail(
        "PAYLOAD_TOO_LARGE",
        "The webhook payload is too large.",
        StatusCode::PAYLOAD_TOO_LARGE,
        request_id,
    )
}

async fn generic_webhook_run(
    state: &FnState,
    request: &FnRequest,
    connection_id: &str,
) -> Result<Response, Broken> {
    let request_id = &request.request_id;
    let envelope = match parse_text_body(&request.body, GENERIC_WEBHOOK_MAX_BODY) {
        Err(true) => return Ok(too_large(request_id)),
        Err(false) => None,
        Ok(json) => lead_forms::parse_google_envelope(&json).ok(),
    };
    let Some(envelope) = envelope else {
        return Ok(fail(
            "INVALID_PAYLOAD",
            "The Google lead payload is invalid.",
            StatusCode::BAD_REQUEST,
            request_id,
        ));
    };
    if envelope
        .raw
        .get("user_column_data")
        .and_then(Value::as_array)
        .is_some_and(|columns| columns.len() > 100)
    {
        return Ok(fail(
            "TOO_MANY_FIELDS",
            "The Google lead payload has too many fields.",
            StatusCode::PAYLOAD_TOO_LARGE,
            request_id,
        ));
    }

    let mut tx = service_tx(state).await?;
    let organization_id: Option<String> = sqlx::query_scalar(
        "select organization_id::text from public.connected_accounts \
         where id = $1::uuid and provider_key = 'google_ads' and status = 'CONNECTED' \
           and deleted_at is null",
    )
    .bind(connection_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(organization_id) = organization_id else {
        return Ok(fail(
            "CONNECTION_NOT_FOUND",
            "The Google Ads connection was not found.",
            StatusCode::NOT_FOUND,
            request_id,
        ));
    };
    let Some((payload, _)) = stored_credential(&mut tx, &organization_id, connection_id).await?
    else {
        return Ok(fail(
            "CREDENTIAL_NOT_CONFIGURED",
            "The webhook key is not configured.",
            StatusCode::CONFLICT,
            request_id,
        ));
    };
    let credential = decrypt(state, &payload)?;
    let stored_key = credential
        .get("google_webhook_key")
        .and_then(Value::as_str)
        .filter(|key| !key.is_empty());
    if !stored_key
        .is_some_and(|key| constant_time_eq(envelope.google_key.as_bytes(), key.as_bytes()))
    {
        return Ok(fail(
            "INVALID_WEBHOOK_KEY",
            "The webhook key is invalid.",
            StatusCode::FORBIDDEN,
            request_id,
        ));
    }

    let mut safe_payload: Map<String, Value> = envelope.raw.clone();
    safe_payload.remove("google_key");
    // The hash is of the decoded text, as `sha256Base64Url(await request.text())`.
    let text = String::from_utf8_lossy(&request.body);
    let text = text.strip_prefix('\u{FEFF}').unwrap_or(&text);
    let inserted = sqlx::query(
        "insert into public.provider_events \
           (organization_id, connected_account_id, provider_event_id, event_type, payload_hash, \
            payload, status, processed_at) \
         values ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, \
                 case when $8 then now() end)",
    )
    .bind(&organization_id)
    .bind(connection_id)
    .bind(format!("google-lead:{}", envelope.lead_id))
    .bind(if envelope.is_test {
        "GOOGLE_LEAD_FORM_TEST"
    } else {
        "GOOGLE_LEAD_FORM"
    })
    .bind(sha256_base64url(text))
    .bind(Value::Object(safe_payload))
    .bind(if envelope.is_test {
        "TEST_VALIDATED"
    } else {
        "RECEIVED"
    })
    .bind(envelope.is_test)
    .execute(&mut *tx)
    .await;
    match inserted {
        Err(sqlx::Error::Database(error)) if error.code().as_deref() == Some("23505") => Ok(ok(
            json!({ "accepted": true, "duplicate": true, "test": envelope.is_test }),
            StatusCode::OK,
            request_id,
        )),
        Err(error) => Err(error.into()),
        Ok(_) => {
            tx.commit().await?;
            Ok(ok(
                json!({
                    "accepted": true,
                    "duplicate": false,
                    "test": envelope.is_test,
                    "queued": if envelope.is_test { 0 } else { 1 },
                }),
                StatusCode::OK,
                request_id,
            ))
        }
    }
}

// ------------------------------------------------------------------ integration-assets-map

const ASSET_TYPES: &[&str] = &[
    "META_PAGE",
    "INSTAGRAM_ACCOUNT",
    "GOOGLE_ADS_CUSTOMER",
    "GOOGLE_ADS_CAMPAIGN",
    "GOOGLE_ADS_LEAD_FORM",
    "GBP_LOCATION",
];

struct AssetMapping {
    asset_type: String,
    asset_id: String,
    branch_id: String,
    team_id: Option<String>,
}

struct MapInput {
    organization_id: String,
    connection_id: String,
    parent_asset_id: Option<String>,
    mappings: Vec<AssetMapping>,
}

fn map_input(body: &Value) -> Result<MapInput, Invalid> {
    let object = check::object(body)?;
    let organization_id = check::uuid_field(object, "organization_id")?;
    let connection_id = check::uuid_field(object, "connection_id")?;
    let parent_asset_id = check::optional_string(object, "parent_asset_id", true, 1, 255)?;
    let items = check::required(object, "mappings")?
        .as_array()
        .ok_or(Invalid)?;
    if items.len() > 200 {
        return Err(Invalid);
    }
    let mut mappings = Vec::with_capacity(items.len());
    for item in items {
        let mapping = check::object(item)?;
        mappings.push(AssetMapping {
            asset_type: check::one_of(mapping, "asset_type", ASSET_TYPES)?,
            asset_id: check::string_field(mapping, "asset_id", true, 1, 255)?,
            branch_id: check::uuid_field(mapping, "branch_id")?,
            team_id: check::nullish_uuid_field(mapping, "team_id")?,
        });
    }
    let mut keys = std::collections::HashSet::new();
    for mapping in &mappings {
        let key = format!(
            "{}:{}:{}",
            mapping.asset_type, mapping.asset_id, mapping.branch_id
        );
        if !keys.insert(key) {
            return Err(Invalid);
        }
    }
    Ok(MapInput {
        organization_id,
        connection_id,
        parent_asset_id,
        mappings,
    })
}

/// Saves which discovered assets feed which branch, keeps only the selected assets'
/// access tokens in the credential, and subscribes each selected Meta page to `leadgen`.
async fn integration_assets_map(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(refused) = post_only(&request, &request_id) {
        return refused;
    }
    match assets_map_run(&state, &request).await {
        Ok(response) => response,
        Err(Broken) => fail(
            "ASSET_MAPPING_FAILED",
            "Provider assets could not be mapped. Refresh the asset list and retry.",
            StatusCode::CONFLICT,
            &request_id,
        ),
    }
}

fn unique<'a>(values: impl Iterator<Item = &'a str>) -> Vec<&'a str> {
    let mut seen = Vec::new();
    for value in values {
        if !seen.contains(&value) {
            seen.push(value);
        }
    }
    seen
}

async fn assets_map_run(state: &FnState, request: &FnRequest) -> Result<Response, Broken> {
    let request_id = &request.request_id;
    let body = json_body(&request.body).ok_or(Broken)?;
    let Ok(input) = map_input(&body) else {
        return Ok(fail(
            "INVALID_PAYLOAD",
            "The asset mappings are invalid.",
            StatusCode::UNPROCESSABLE_ENTITY,
            request_id,
        ));
    };
    let Some(user) = auth_user(state, request).await else {
        return Ok(unauthenticated(request_id));
    };
    if !may_manage_connection(state, request, &input.organization_id, &input.connection_id).await {
        return Ok(fail(
            "PERMISSION_DENIED",
            "You cannot map provider assets.",
            StatusCode::FORBIDDEN,
            request_id,
        ));
    }
    for branch_id in unique(input.mappings.iter().map(|m| m.branch_id.as_str())) {
        let permitted = kit::rpc(
            state,
            request,
            "authorize_action",
            json!({
                "target_organization_id": input.organization_id,
                "target_permission": "integration.manage",
                "target_branch_id": branch_id,
            }),
        )
        .await
        .is_ok_and(|value| truthy(&value));
        if !permitted {
            return Ok(fail(
                "BRANCH_SCOPE_DENIED",
                "One or more mappings are outside your branch scope.",
                StatusCode::FORBIDDEN,
                request_id,
            ));
        }
    }

    let mut tx = service_tx(state).await?;
    let connection = sqlx::query(
        "select id::text as id, provider_key, connection_config \
         from public.connected_accounts \
         where id = $1::uuid and organization_id = $2::uuid and status = 'CONNECTED' \
           and deleted_at is null",
    )
    .bind(&input.connection_id)
    .bind(&input.organization_id)
    .fetch_optional(&mut *tx)
    .await
    .ok()
    .flatten()
    .and_then(|row| {
        let provider = Provider::from_key(row.get::<String, _>("provider_key").as_str())?;
        let config: Value = row.get("connection_config");
        Some((row.get::<String, _>("id"), provider, config))
    });
    let Some((connection_id, provider, connection_config)) = connection else {
        return Ok(fail(
            "CONNECTION_NOT_FOUND",
            "The OAuth connection was not found.",
            StatusCode::NOT_FOUND,
            request_id,
        ));
    };
    let stored = stored_credential(&mut tx, &input.organization_id, &connection_id)
        .await
        .ok()
        .flatten();
    let Some((payload, _)) = stored else {
        return Ok(fail(
            "CREDENTIAL_NOT_CONFIGURED",
            "Reconnect this provider.",
            StatusCode::CONFLICT,
            request_id,
        ));
    };
    // Nothing is held open across the provider calls below.
    tx.commit().await?;

    let client = OAuthClient::new(&state.http);
    let current = decrypt(state, &payload)?;
    let (credential, _) = client
        .refresh_credential(provider, current)
        .await
        .map_err(|_| Broken)?;
    let (assets, tokens) = client
        .discover_assets(provider, &credential, input.parent_asset_id.as_deref())
        .await
        .map_err(|_| Broken)?;
    let available: std::collections::HashMap<String, &Value> = assets
        .iter()
        .map(|asset| {
            let kind = asset.get("type").and_then(Value::as_str).unwrap_or("");
            let id = asset.get("id").and_then(Value::as_str).unwrap_or("");
            (format!("{kind}:{id}"), asset)
        })
        .collect();
    let mut resolved = Vec::with_capacity(input.mappings.len());
    for mapping in &input.mappings {
        let asset = available
            .get(&format!("{}:{}", mapping.asset_type, mapping.asset_id))
            .ok_or(Broken)?;
        let mut metadata = Map::new();
        if let Some(parent) = asset.get("parent_id").filter(|parent| truthy(parent)) {
            metadata.insert("parent_id".into(), parent.clone());
        }
        if let Some(extra) = asset.get("metadata").and_then(Value::as_object) {
            metadata.extend(extra.clone());
        }
        resolved.push(json!({
            "branch_id": mapping.branch_id,
            "team_id": mapping.team_id,
            "external_resource_type": asset.get("type"),
            "external_resource_id": asset.get("id"),
            "external_resource_label": asset.get("label"),
            "mapping_metadata": metadata,
        }));
    }
    let selected_ids: std::collections::HashSet<&str> = input
        .mappings
        .iter()
        .map(|mapping| mapping.asset_id.as_str())
        .collect();
    let selected_tokens: Map<String, Value> = tokens
        .into_iter()
        .filter(|(asset_id, _)| selected_ids.contains(asset_id.as_str()))
        .collect();
    if provider == Provider::Meta {
        let version =
            integrations::oauth::meta_graph_api_version(Some(&credential)).map_err(|_| Broken)?;
        let pages = unique(
            input
                .mappings
                .iter()
                .filter(|mapping| mapping.asset_type == "META_PAGE")
                .map(|mapping| mapping.asset_id.as_str()),
        );
        for page_id in pages {
            let token = selected_tokens
                .get(page_id)
                .filter(|token| truthy(token))
                .and_then(Value::as_str)
                .ok_or(Broken)?;
            client
                .subscribe_meta_page(&version, page_id, token)
                .await
                .map_err(|_| Broken)?;
        }
    }
    let mut to_store = credential;
    to_store.insert("asset_access_tokens".into(), Value::Object(selected_tokens));
    let expires_at = to_store
        .get("expires_at")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let mut config = connection_config.as_object().cloned().unwrap_or_default();
    config.insert(
        "selected_assets".into(),
        Value::Array(
            resolved
                .iter()
                .map(|mapping| {
                    json!({
                        "type": mapping["external_resource_type"],
                        "id": mapping["external_resource_id"],
                        "branch_id": mapping["branch_id"],
                        "team_id": mapping["team_id"],
                    })
                })
                .collect(),
        ),
    );
    // The TS wrote the credential and then the mappings as two requests; one transaction
    // keeps a failed mapping from leaving a credential that no longer matches them.
    let mut tx = service_tx(state).await?;
    sqlx::query(
        "update public.integration_credentials \
         set encrypted_payload = $1, expires_at = $2::timestamptz, replaced_by = $3, \
             updated_at = now() \
         where organization_id = $4::uuid and connected_account_id = $5::uuid",
    )
    .bind(encrypt(state, &to_store)?)
    .bind(expires_at)
    .bind(user.id)
    .bind(&input.organization_id)
    .bind(&connection_id)
    .execute(&mut *tx)
    .await?;
    let count: Option<i32> = sqlx::query_scalar(
        "select public.replace_integration_asset_mappings( \
           $1::uuid, $2::uuid, $3, $4::jsonb, $5::jsonb, $6::uuid)",
    )
    .bind(&input.organization_id)
    .bind(&connection_id)
    .bind(user.id)
    .bind(Value::Array(resolved.clone()))
    .bind(Value::Object(config))
    .bind(&request_id.0)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(ok(
        json!({
            "connection_id": connection_id,
            "mapped_assets": count.map_or(resolved.len() as i64, i64::from),
        }),
        StatusCode::OK,
        request_id,
    ))
}

// ------------------------------------------------------------------ integration-test

const PORTAL_PROVIDERS: &[&str] = &["indiamart", "carwale", "cardekho", "justdial"];

/// A template literal's `${value}`.
fn js_template(value: Option<&Value>) -> String {
    match value {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Number(number)) => integrations::js::number_string(number),
        Some(Value::Bool(flag)) => flag.to_string(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                other => js_template(Some(other)),
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
    }
}

/// Probes a connection with its stored credential and marks it Connected. TeleCMI is
/// not part of the Rust backend (calls go through the own voice server), so a TeleCMI
/// connection is answered as unsupported here.
async fn integration_test(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(refused) = post_only(&request, &request_id) {
        return refused;
    }
    match integration_test_run(&state, &request).await {
        Ok(response) => response,
        Err(Broken) => test_failed(&request_id),
    }
}

fn test_failed(request_id: &platform::envelope::RequestId) -> Response {
    fail(
        "CONNECTION_TEST_FAILED",
        "The provider connection test failed. Reconnect or replace the credential.",
        StatusCode::BAD_GATEWAY,
        request_id,
    )
}

async fn mark_connected(
    state: &FnState,
    connection_id: &str,
    tested_at: &str,
) -> Result<(), Broken> {
    let mut tx = service_tx(state).await?;
    sqlx::query(
        "update public.connected_accounts \
         set status = 'CONNECTED', last_tested_at = $1::timestamptz, last_error_code = null \
         where id = $2::uuid",
    )
    .bind(tested_at)
    .bind(connection_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// IndiaMART's listing endpoint answers a wrong key with `CODE` 401/403 or a "Key does
/// not match" message; anything else (including a timeout) is not proof of a bad key.
async fn indiamart_rejects(state: &FnState, mobile: &str, key: &str) -> bool {
    let base = std::env::var("INDIAMART_API_BASE_URL")
        .unwrap_or_else(|_| "https://mapi.indiamart.com".into());
    let Ok(mut url) = reqwest::Url::parse(&base) else {
        return false;
    };
    if let Ok(mut segments) = url.path_segments_mut() {
        segments.pop_if_empty().extend([
            "wservce",
            "enquiry",
            "listing",
            "GLUSR_MOBILE",
            mobile,
            "GLUSR_MOBILE_KEY",
            key,
            "",
        ]);
    }
    let Ok(response) = state
        .http
        .get(url)
        .timeout(std::time::Duration::from_secs(6))
        .send_observed("indiamart")
        .await
    else {
        return false;
    };
    let Ok(body) = response.json::<Value>().await else {
        return false;
    };
    let code = body.get("CODE").and_then(Value::as_f64);
    code == Some(401.0)
        || code == Some(403.0)
        || body
            .get("MESSAGE")
            .and_then(Value::as_str)
            .is_some_and(|message| message.contains("Key does not match"))
}

async fn integration_test_run(state: &FnState, request: &FnRequest) -> Result<Response, Broken> {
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
            "Connection test request is invalid.",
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
        "select id::text as id, provider_key, connection_config from public.connected_accounts \
         where id = $1::uuid and organization_id = $2::uuid and deleted_at is null",
    )
    .bind(&connection_id)
    .bind(&organization_id)
    .fetch_optional(&mut *tx)
    .await
    .ok()
    .flatten()
    .map(|row| {
        (
            row.get::<String, _>("id"),
            row.get::<String, _>("provider_key"),
            row.get::<Value, _>("connection_config"),
        )
    });
    let Some((connection_id, provider_key, connection_config)) = connection else {
        return Ok(fail(
            "CONNECTION_NOT_FOUND",
            "The provider connection was not found.",
            StatusCode::NOT_FOUND,
            request_id,
        ));
    };
    let succeeded = |tested_at: String, label: Value| {
        let connection_id = connection_id.clone();
        let provider_key = provider_key.clone();
        let organization_id = organization_id.clone();
        async move {
            mark_connected(state, &connection_id, &tested_at).await?;
            audit(
                state,
                &organization_id,
                user.id,
                "integration.test_succeeded",
                ("connected_account", &connection_id),
                request_id,
                json!({ "provider_key": provider_key }),
            )
            .await;
            Ok::<_, Broken>(ok(
                json!({
                    "connection_id": connection_id,
                    "account_label": label,
                    "tested_at": tested_at,
                }),
                StatusCode::OK,
                request_id,
            ))
        }
    };

    if provider_key == "voice_ai" {
        tx.commit().await?;
        let Some(config) = integrations::voice::VoiceConfig::from_env() else {
            return Ok(fail(
                "CREDENTIAL_NOT_CONFIGURED",
                "The voice server has not been set up by Go Digital Marketing.",
                StatusCode::CONFLICT,
                request_id,
            ));
        };
        if integrations::voice::ping(&state.http, &config)
            .await
            .is_err()
        {
            return Ok(fail(
                "CONNECTION_TEST_FAILED",
                "The AI voice server did not respond. Contact Go Digital Marketing support.",
                StatusCode::BAD_GATEWAY,
                request_id,
            ));
        }
        return succeeded(kit::iso(Utc::now()), Value::from("AI voice server")).await;
    }
    if provider_key == integrations::digitaladd::PROVIDER_KEY {
        let stored = stored_credential(&mut tx, &organization_id, &connection_id)
            .await
            .ok()
            .flatten();
        tx.commit().await?;
        let Some((payload, _)) = stored else {
            return Ok(fail(
                "CREDENTIAL_NOT_CONFIGURED",
                "This provider credential has not been configured.",
                StatusCode::CONFLICT,
                request_id,
            ));
        };
        let credential: integrations::digitaladd::DigitalAddCredential =
            serde_json::from_value(Value::Object(decrypt(state, &payload)?)).map_err(|_| Broken)?;
        let base = integrations::digitaladd::base_url_from_env();
        return match integrations::digitaladd::balance(&state.http, &base, &credential).await {
            Ok(credits) => {
                succeeded(
                    kit::iso(Utc::now()),
                    Value::from(format!("DigitalAdd SMS ({credits:.0} credits)")),
                )
                .await
            }
            Err(error) => Ok(fail(
                "CONNECTION_TEST_FAILED",
                match error.code.as_str() {
                    "DRIP_SMS_IP_NOT_ALLOWED" => {
                        "DigitalAdd refused this server's IP address. Check the panel's API IP whitelist."
                    }
                    "DRIP_SMS_AUTH_FAILED" => {
                        "DigitalAdd rejected the stored API key or client ID."
                    }
                    "DRIP_SMS_ACCOUNT_INACTIVE" => {
                        "The DigitalAdd account is locked, inactive or expired."
                    }
                    _ => "DigitalAdd could not be reached. Try again shortly.",
                },
                StatusCode::BAD_GATEWAY,
                request_id,
            )),
        };
    }
    let oauth_provider = Provider::from_key(&provider_key);
    let portal = PORTAL_PROVIDERS.contains(&provider_key.as_str());
    if oauth_provider.is_none() && !portal {
        return Ok(fail(
            "UNSUPPORTED_PROVIDER",
            "This provider does not use this connection test.",
            StatusCode::UNPROCESSABLE_ENTITY,
            request_id,
        ));
    }
    if portal && connection_config.get("ingest_mode").and_then(Value::as_str) == Some("EMAIL_INBOX")
    {
        // Opening the mailbox over IMAP is worker work; the run marks the connection
        // Connected or records the IMAP error on it.
        sqlx::query(
            "update public.connected_accounts set status = 'AUTHORIZING' where id = $1::uuid",
        )
        .bind(&connection_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        let task = jobs::spec::find("portal-inbox-sync").ok_or(Broken)?;
        jobs::Queue::new(state.db.clone())
            .enqueue(
                task,
                &json!({
                    "connectionId": connection_id,
                    "organizationId": organization_id,
                    "mode": "test",
                }),
                Some(&format!(
                    "portal-inbox-test:{connection_id}:{}",
                    request_id.0
                )),
                None,
            )
            .await?;
        audit(
            state,
            &organization_id,
            user.id,
            "integration.test_requested",
            ("connected_account", &connection_id),
            request_id,
            json!({ "provider_key": provider_key, "ingest_mode": "EMAIL_INBOX" }),
        )
        .await;
        return Ok(ok(
            json!({
                "connection_id": connection_id,
                "account_label": "Mailbox check started",
                "tested_at": kit::iso(Utc::now()),
            }),
            StatusCode::ACCEPTED,
            request_id,
        ));
    }
    let stored = stored_credential(&mut tx, &organization_id, &connection_id)
        .await
        .ok()
        .flatten();
    tx.commit().await?;
    let Some((payload, _)) = stored else {
        return Ok(fail(
            "CREDENTIAL_NOT_CONFIGURED",
            "This provider credential has not been configured.",
            StatusCode::CONFLICT,
            request_id,
        ));
    };
    let credential = decrypt(state, &payload)?;
    let field = |key: &str| credential.get(key);
    let present = |key: &str| field(key).is_some_and(truthy);
    let label = match (provider_key.as_str(), oauth_provider) {
        ("indiamart", _) => {
            let mobile = js_template(field("mobile"));
            if indiamart_rejects(state, &mobile, &js_template(field("crm_key"))).await {
                return Err(Broken);
            }
            Value::from(format!("IndiaMART (+91 {mobile})"))
        }
        ("carwale" | "cardekho", _) => {
            if !present("dealer_id") || !present("api_key") {
                return Err(Broken);
            }
            let name = if provider_key == "carwale" {
                "CarWale"
            } else {
                "CarDekho"
            };
            Value::from(format!(
                "{name} Dealer ({})",
                js_template(field("dealer_id"))
            ))
        }
        ("justdial", _) => {
            if !present("vendor_mobile") || !present("api_key") {
                return Err(Broken);
            }
            Value::from(format!(
                "Justdial (+91 {})",
                js_template(field("vendor_mobile"))
            ))
        }
        (_, Some(provider)) => {
            let (_, account_label) = OAuthClient::new(&state.http)
                .test_credential(provider, &credential)
                .await
                .map_err(|_| Broken)?;
            // `accountLabel` is returned as the adapter produced it, null included.
            account_label
        }
        _ => return Err(Broken),
    };
    succeeded(kit::iso(Utc::now()), label).await
}
