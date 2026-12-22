//! The OAuth connect flow for Meta, Google Ads and Google Business Profile:
//! `integration-oauth-start` (creates or reuses the connection, stores a hashed state and
//! the encrypted PKCE verifier, returns the consent URL) and `integration-oauth-callback`
//! (claims the state once, exchanges the code, stores the encrypted credential and sends
//! the browser back to the app). Port of the two Deno functions plus
//! `src/lib/providers/integration-oauth-authorization.ts` and `meta-oauth-reconnect.ts`.

use std::sync::LazyLock;

use axum::http::{HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use chrono::{Duration, Utc};
use fancy_regex::Regex;
use integrations::oauth::{Credential, OAuthClient, Provider};
use platform::crypto::{random_base64url, sha256_base64url};
use platform::envelope::RequestId;
use serde_json::{Map, Value, json};
use sqlx::Row;
use uuid::Uuid;

use crate::check::{self, Invalid};
use crate::common::{Broken, audit, query_param};
use crate::connections::{decrypt, encrypt, unauthenticated};
use crate::core::{service_tx, truthy};
use crate::kit::{self, auth_user, fail, json_body, ok, post_only};
use crate::{FnRequest, FnState, Registry};

pub fn register(registry: &mut Registry) {
    registry.register(
        "integration-oauth-start",
        kit::handler(integration_oauth_start),
    );
    registry.register(
        "integration-oauth-callback",
        kit::handler(integration_oauth_callback),
    );
}

const PROVIDERS: &[&str] = &[
    "meta",
    "google_ads",
    "google_business_profile",
    "linkedin",
    "youtube",
    "x",
];
const SCOPE_MODES: &[&str] = &["ONE_BRANCH", "SELECTED_BRANCHES", "ALL_BRANCHES"];
const DEFAULT_REDIRECT: &str = "/client-admin/settings/integrations";
const CIPHER_VERSION: &str = "AES-256-GCM-v1";

/// `INTEGRATION_OAUTH_CALLBACK_URL`, trimmed, required and a valid URL.
fn callback_url() -> Option<String> {
    let url = std::env::var("INTEGRATION_OAUTH_CALLBACK_URL").ok()?;
    let url = url.trim();
    (!url.is_empty() && reqwest::Url::parse(url).is_ok()).then(|| url.to_owned())
}

// ------------------------------------------------------------------ integration-oauth-start

struct StartInput {
    organization_id: String,
    connection_id: Option<String>,
    provider: Provider,
    display_name: String,
    scope_mode: String,
    branch_ids: Vec<String>,
    redirect_path: String,
}

fn start_input(body: &Value) -> Result<StartInput, Invalid> {
    static REDIRECT: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^/[a-zA-Z0-9/_-]*$").expect("static regex"));
    let object = check::object(body)?;
    let organization_id = check::uuid_field(object, "organization_id")?;
    let connection_id = object.get("connection_id").map(check::uuid).transpose()?;
    let provider_key = check::one_of(object, "provider_key", PROVIDERS)?;
    let display_name = check::string_field(object, "display_name", true, 2, 120)?;
    let scope_mode = check::one_of(object, "scope_mode", SCOPE_MODES)?;
    let branch_ids = check::uuid_list(object, "branch_ids", 100)?;
    let redirect_path = match object.get("redirect_path") {
        None => DEFAULT_REDIRECT.to_owned(),
        Some(value) => {
            let path = value.as_str().ok_or(Invalid)?;
            if !REDIRECT.is_match(path).unwrap_or(false) {
                return Err(Invalid);
            }
            path.to_owned()
        }
    };
    let mut unique = branch_ids.clone();
    unique.sort();
    unique.dedup();
    let count = branch_ids.len();
    let scope_ok = match scope_mode.as_str() {
        "ONE_BRANCH" => count == 1,
        "SELECTED_BRANCHES" => count >= 1,
        _ => count == 0,
    };
    if unique.len() != count || !scope_ok {
        return Err(Invalid);
    }
    Ok(StartInput {
        organization_id,
        connection_id,
        provider: Provider::from_key(&provider_key).ok_or(Invalid)?,
        display_name,
        scope_mode,
        branch_ids,
        redirect_path,
    })
}

/// `oauthStartAuthorization`: a reconnect is checked against the connection itself, a new
/// connection against the scope it asks for.
fn start_authorization(input: &StartInput) -> (&'static str, Value) {
    match &input.connection_id {
        Some(connection_id) => (
            "authorize_integration_connection_action",
            json!({
                "target_organization_id": input.organization_id,
                "target_connection_id": connection_id,
                "target_permission": "integration.manage",
            }),
        ),
        None => (
            "authorize_integration_scope",
            json!({
                "target_organization_id": input.organization_id,
                "target_permission": "integration.manage",
                "target_scope_mode": input.scope_mode,
                "target_branch_ids": input.branch_ids,
            }),
        ),
    }
}

async fn integration_oauth_start(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(refused) = post_only(&request, &request_id) {
        return refused;
    }
    let mut pending: Option<String> = None;
    match oauth_start_run(&state, &request, &mut pending).await {
        Ok(response) => response,
        Err(Broken) => {
            if let Some(connection_id) = pending {
                mark_start_failed(&state, &connection_id).await;
            }
            fail(
                "OAUTH_START_FAILED",
                "The provider authorization could not be started.",
                StatusCode::INTERNAL_SERVER_ERROR,
                &request_id,
            )
        }
    }
}

/// The TS ignored the result of this update; a failure is only logged.
async fn mark_start_failed(state: &FnState, connection_id: &str) {
    let write = async {
        let mut tx = service_tx(state).await?;
        sqlx::query(
            "update public.connected_accounts \
             set status = 'ERROR', last_error_code = 'OAUTH_START_FAILED' where id = $1::uuid",
        )
        .bind(connection_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await
    };
    if let Err(error) = write.await {
        tracing::warn!(%error, "could not mark the pending OAuth connection failed");
    }
}

async fn oauth_start_run(
    state: &FnState,
    request: &FnRequest,
    pending: &mut Option<String>,
) -> Result<Response, Broken> {
    let request_id = &request.request_id;
    let Some(user) = auth_user(state, request).await else {
        return Ok(unauthenticated(request_id));
    };
    let body = json_body(&request.body).ok_or(Broken)?;
    let Ok(input) = start_input(&body) else {
        return Ok(fail(
            "INVALID_PAYLOAD",
            "Connection settings are invalid.",
            StatusCode::UNPROCESSABLE_ENTITY,
            request_id,
        ));
    };
    let (rpc, arguments) = start_authorization(&input);
    let permitted = kit::rpc(state, request, rpc, arguments)
        .await
        .is_ok_and(|value| truthy(&value));
    if !permitted {
        return Ok(fail(
            "PERMISSION_DENIED",
            "You cannot manage integrations for this organization.",
            StatusCode::FORBIDDEN,
            request_id,
        ));
    }
    let callback = callback_url().ok_or(Broken)?;

    // Each write is its own statement, as in the TS, so a later failure leaves the new
    // connection behind marked ERROR rather than silently rolled back.
    let connection_id = if let Some(connection_id) = &input.connection_id {
        let mut tx = service_tx(state).await?;
        let existing = sqlx::query(
            "select id::text as id, provider_key from public.connected_accounts \
             where id = $1::uuid and organization_id = $2::uuid and deleted_at is null",
        )
        .bind(connection_id)
        .bind(&input.organization_id)
        .fetch_optional(&mut *tx)
        .await?;
        tx.commit().await?;
        let Some(existing) = existing else {
            return Ok(fail(
                "CONNECTION_NOT_FOUND",
                "The connection was not found.",
                StatusCode::NOT_FOUND,
                request_id,
            ));
        };
        if existing.get::<String, _>("provider_key") != input.provider.key() {
            return Ok(fail(
                "PROVIDER_CONNECTION_MISMATCH",
                "The selected provider does not match this connection.",
                StatusCode::CONFLICT,
                request_id,
            ));
        }
        existing.get::<String, _>("id")
    } else {
        let mut tx = service_tx(state).await?;
        // A sign-in left unfinished keeps its AUTHORIZING row, and they piled up in the
        // Integrations list. Starting a new one removes this person's own abandoned rows for the
        // provider: past every state's 10-minute life, never given a credential.
        sqlx::query(
            "update public.connected_accounts account \
             set deleted_at = now(), status = 'DISCONNECTED', updated_at = now() \
             where account.organization_id = $1::uuid and account.provider_key = $2 \
               and account.created_by = $3 and account.status = 'AUTHORIZING' \
               and account.deleted_at is null \
               and account.created_at < now() - interval '15 minutes' \
               and not exists (select 1 from public.integration_credentials credential \
                               where credential.connected_account_id = account.id) \
               and not exists (select 1 from public.integration_oauth_states oauth_state \
                               where oauth_state.connected_account_id = account.id \
                                 and oauth_state.used_at is null \
                                 and oauth_state.expires_at > now())",
        )
        .bind(&input.organization_id)
        .bind(input.provider.key())
        .bind(user.id)
        .execute(&mut *tx)
        .await?;
        let id: String = sqlx::query_scalar(
            "insert into public.connected_accounts \
               (organization_id, provider_key, display_name, scope_mode, status, auth_type, \
                created_by) \
             values ($1::uuid, $2, $3, $4::public.branch_scope_mode, 'AUTHORIZING', 'OAUTH2', $5) \
             returning id::text",
        )
        .bind(&input.organization_id)
        .bind(input.provider.key())
        .bind(&input.display_name)
        .bind(&input.scope_mode)
        .bind(user.id)
        .fetch_one(&mut *tx)
        .await?;
        tx.commit().await?;
        *pending = Some(id.clone());
        if !input.branch_ids.is_empty() {
            let mut tx = service_tx(state).await?;
            sqlx::query(
                "insert into public.integration_branch_mappings \
                   (organization_id, connected_account_id, branch_id, external_resource_type, \
                    external_resource_id) \
                 select $1::uuid, $2::uuid, branch, 'CONNECTION_SCOPE', branch::text \
                 from unnest($3::uuid[]) with ordinality as b(branch, n) order by n",
            )
            .bind(&input.organization_id)
            .bind(&id)
            .bind(&input.branch_ids)
            .execute(&mut *tx)
            .await?;
            tx.commit().await?;
        }
        id
    };

    let oauth_state = random_base64url(32);
    let verifier = random_base64url(64);
    let code_challenge = sha256_base64url(&verifier);
    let expires_at = kit::iso(Utc::now() + Duration::minutes(10));
    let mut verifier_envelope = Credential::new();
    verifier_envelope.insert("verifier".into(), Value::String(verifier));
    let mut tx = service_tx(state).await?;
    sqlx::query(
        "insert into public.integration_oauth_states \
           (organization_id, connected_account_id, requested_by, provider_key, state_hash, \
            code_verifier_encrypted, redirect_path, expires_at) \
         values ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8::timestamptz)",
    )
    .bind(&input.organization_id)
    .bind(&connection_id)
    .bind(user.id)
    .bind(input.provider.key())
    .bind(sha256_base64url(&oauth_state))
    .bind(encrypt(state, &verifier_envelope)?)
    .bind(&input.redirect_path)
    .bind(&expires_at)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;

    let reconnect = input.connection_id.is_some();
    audit(
        state,
        &input.organization_id,
        user.id,
        if reconnect {
            "integration.oauth_reconnect_started"
        } else {
            "integration.oauth_started"
        },
        ("connected_account", &connection_id),
        request_id,
        json!({
            "provider_key": input.provider.key(),
            "scope_mode": input.scope_mode,
            "reconnect": reconnect,
        }),
    )
    .await;
    let authorization_url = OAuthClient::new(&state.http)
        .authorization_url(input.provider, &oauth_state, &callback, &code_challenge)
        .map_err(|_| Broken)?;
    Ok(ok(
        json!({
            "connection_id": connection_id,
            "authorization_url": authorization_url,
            "expires_at": expires_at,
        }),
        StatusCode::CREATED,
        request_id,
    ))
}

// ------------------------------------------------------------------ integration-oauth-callback

struct ClaimedState {
    organization_id: String,
    connection_id: String,
    requested_by: Uuid,
    provider: Provider,
    code_verifier: Option<Vec<u8>>,
    redirect_path: String,
}

struct Snapshot {
    status: String,
    external_account_id: Option<String>,
    connection_config: Value,
}

/// `appRedirect`: a 302 to `path` on `APP_BASE_URL`'s origin, never to another origin.
fn app_redirect(path: &str, parameters: &[(&str, &str)]) -> Result<Response, Broken> {
    let base = std::env::var("APP_BASE_URL").unwrap_or_default();
    let base = reqwest::Url::parse(base.trim()).map_err(|_| Broken)?;
    let origin = base.origin();
    let mut target = reqwest::Url::parse(&origin.ascii_serialization())
        .and_then(|origin| origin.join(path))
        .map_err(|_| Broken)?;
    if target.origin() != origin {
        return Err(Broken);
    }
    for (name, value) in parameters {
        let kept: Vec<(String, String)> = target
            .query_pairs()
            .filter(|(key, _)| key != name)
            .map(|(key, value)| (key.into_owned(), value.into_owned()))
            .collect();
        target
            .query_pairs_mut()
            .clear()
            .extend_pairs(kept)
            .append_pair(name, value);
    }
    let location = HeaderValue::from_str(target.as_str()).map_err(|_| Broken)?;
    let mut response = StatusCode::FOUND.into_response();
    response.headers_mut().insert(header::LOCATION, location);
    Ok(response)
}

async fn integration_oauth_callback(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if request.method != Method::GET {
        return fail(
            "METHOD_NOT_ALLOWED",
            "Only GET is supported.",
            StatusCode::METHOD_NOT_ALLOWED,
            &request_id,
        );
    }
    let query = request.query.as_deref();
    let Some(state_token) = query_param(query, "state").filter(|token| !token.is_empty()) else {
        return fail(
            "INVALID_OAUTH_STATE",
            "The authorization state is missing.",
            StatusCode::BAD_REQUEST,
            &request_id,
        );
    };
    let claimed = match claim_state(&state, &state_token).await {
        Some(claimed) => claimed,
        None => {
            return fail(
                "OAUTH_STATE_EXPIRED_OR_USED",
                "This authorization request has expired or was already used.",
                StatusCode::CONFLICT,
                &request_id,
            );
        }
    };
    let mut previous: Option<Snapshot> = None;
    match callback_run(&state, query, &request_id, &claimed, &mut previous).await {
        Ok(response) => response,
        Err(Broken) => callback_failed(&state, &request_id, &claimed, previous.as_ref()).await,
    }
}

/// Marks the state used in the same statement that checks it, so a replayed callback
/// finds nothing to claim.
async fn claim_state(state: &FnState, token: &str) -> Option<ClaimedState> {
    let mut tx = service_tx(state).await.ok()?;
    let row = sqlx::query(
        "update public.integration_oauth_states set used_at = now() \
         where state_hash = $1 and used_at is null and expires_at > now() \
         returning organization_id::text as organization_id, \
           connected_account_id::text as connection_id, requested_by, provider_key, \
           code_verifier_encrypted, redirect_path",
    )
    .bind(sha256_base64url(token))
    .fetch_optional(&mut *tx)
    .await
    .ok()??;
    tx.commit().await.ok()?;
    Some(ClaimedState {
        organization_id: row.get("organization_id"),
        connection_id: row.get("connection_id"),
        requested_by: row.get("requested_by"),
        provider: Provider::from_key(row.get::<String, _>("provider_key").as_str())?,
        code_verifier: row.get("code_verifier_encrypted"),
        redirect_path: row.get("redirect_path"),
    })
}

/// `prepareMetaOAuthReconnect`: a direct Meta page connection reconnected through OAuth
/// keeps its page, and only that page's token is stored.
fn prepare_meta_reconnect(
    credential: Credential,
    connection: &Snapshot,
    graph_api_version: &str,
    assets: &[Value],
    tokens: &Map<String, Value>,
) -> Result<(Credential, Value), Broken> {
    let page_id = connection
        .external_account_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .ok_or(Broken)?;
    let page = assets
        .iter()
        .find(|asset| {
            asset.get("type").and_then(Value::as_str) == Some("META_PAGE")
                && asset.get("id").and_then(Value::as_str) == Some(page_id)
        })
        .ok_or(Broken)?;
    let token = tokens
        .get(page_id)
        .filter(|token| truthy(token))
        .ok_or(Broken)?;
    let subscription = if connection.connection_config.get("subscription_status")
        == Some(&Value::from("SUBSCRIBED"))
    {
        "SUBSCRIBED"
    } else {
        "PENDING"
    };
    let config = json!({
        "connection_type": "META_OAUTH",
        "page_id": page_id,
        "graph_api_version": graph_api_version,
        "capabilities": ["LEAD_INGEST"],
        "subscription_status": subscription,
    });
    let mut next = credential;
    next.insert("external_account_id".into(), Value::from(page_id));
    next.insert(
        "external_account_label".into(),
        page.get("label").cloned().unwrap_or(Value::Null),
    );
    next.insert("graph_api_version".into(), Value::from(graph_api_version));
    let mut page_tokens = Map::new();
    page_tokens.insert(page_id.to_owned(), token.clone());
    next.insert("asset_access_tokens".into(), Value::Object(page_tokens));
    Ok((next, config))
}

async fn callback_run(
    state: &FnState,
    query: Option<&str>,
    request_id: &RequestId,
    claimed: &ClaimedState,
    previous: &mut Option<Snapshot>,
) -> Result<Response, Broken> {
    let mut tx = service_tx(state).await?;
    let row = sqlx::query(
        "select provider_key, status, external_account_id, connection_config \
         from public.connected_accounts \
         where id = $1::uuid and organization_id = $2::uuid and deleted_at is null",
    )
    .bind(&claimed.connection_id)
    .bind(&claimed.organization_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(Broken)?;
    tx.commit().await?;
    if row.get::<String, _>("provider_key") != claimed.provider.key() {
        return Err(Broken);
    }
    let connection = previous.insert(Snapshot {
        status: row.get("status"),
        external_account_id: row.get("external_account_id"),
        connection_config: row.get("connection_config"),
    });

    let provider_error = query_param(query, "error").filter(|error| !error.is_empty());
    let code = query_param(query, "code").filter(|code| !code.is_empty());
    let (None, Some(code)) = (provider_error.clone(), code) else {
        // The provider's own short code (access_denied, invalid_scope, ...); never a token.
        let reason: String = provider_error
            .as_deref()
            .unwrap_or("missing_code")
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
            .take(60)
            .collect();
        tracing::warn!(
            provider = claimed.provider.key(),
            reason,
            "oauth callback: provider refused"
        );
        return Err(Broken);
    };
    let callback = callback_url().ok_or(Broken)?;
    let verifier = match &claimed.code_verifier {
        Some(envelope) => {
            let decrypted = decrypt(state, envelope)?;
            Some(
                decrypted
                    .get("verifier")
                    .and_then(Value::as_str)
                    .ok_or(Broken)?
                    .to_owned(),
            )
        }
        None => None,
    };
    let client = OAuthClient::new(&state.http);
    let exchanged = client
        .exchange_code(claimed.provider, &code, &callback, verifier.as_deref())
        .await
        .map_err(|code| {
            tracing::warn!(provider = claimed.provider.key(), code = %code, "oauth callback: code exchange failed");
            Broken
        })?;

    let connection_type = connection.connection_config.get("connection_type");
    let meta_reconnect = claimed.provider == Provider::Meta
        && matches!(
            connection_type.and_then(Value::as_str),
            Some("META_DIRECT" | "META_OAUTH")
        );
    let (credential, external_account_id, connection_config) = if meta_reconnect {
        let (assets, tokens) = client
            .discover_assets(Provider::Meta, &exchanged, None)
            .await
            .map_err(|_| Broken)?;
        let version =
            integrations::oauth::meta_graph_api_version(Some(&exchanged)).map_err(|_| Broken)?;
        let (credential, config) =
            prepare_meta_reconnect(exchanged, connection, &version, &assets, &tokens)?;
        let page_id = credential
            .get("external_account_id")
            .and_then(Value::as_str)
            .map(str::to_owned);
        (credential, page_id, config)
    } else {
        let external = exchanged
            .get("external_account_id")
            .and_then(Value::as_str)
            .map(str::to_owned);
        (exchanged, external, connection.connection_config.clone())
    };
    let expires_at = credential
        .get("expires_at")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let now = kit::iso(Utc::now());
    let mut tx = service_tx(state).await?;
    sqlx::query(
        "select public.complete_integration_oauth_connection( \
           $1::uuid, $2::uuid, $3, $4, $5::timestamptz, $6, $7, $8::jsonb, \
           $9::timestamptz, $10::timestamptz, $11::timestamptz)",
    )
    .bind(&claimed.organization_id)
    .bind(&claimed.connection_id)
    .bind(encrypt(state, &credential)?)
    .bind(CIPHER_VERSION)
    .bind(&expires_at)
    .bind(claimed.requested_by)
    .bind(&external_account_id)
    .bind(&connection_config)
    .bind(&expires_at)
    .bind(&now)
    .bind(&now)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;

    audit(
        state,
        &claimed.organization_id,
        claimed.requested_by,
        "integration.connected",
        ("connected_account", &claimed.connection_id),
        request_id,
        json!({
            "provider_key": claimed.provider.key(),
            "external_account_id": credential.get("external_account_id"),
        }),
    )
    .await;
    app_redirect(
        &claimed.redirect_path,
        &[
            ("integration", "connected"),
            ("connection", &claimed.connection_id),
        ],
    )
}

/// A connection that was already live stays CONNECTED; anything else becomes ERROR. The
/// browser goes back to the app with an error code, or gets JSON when the app URL is unset.
async fn callback_failed(
    state: &FnState,
    request_id: &RequestId,
    claimed: &ClaimedState,
    previous: Option<&Snapshot>,
) -> Response {
    let status = if previous.is_some_and(|snapshot| snapshot.status == "CONNECTED") {
        "CONNECTED"
    } else {
        "ERROR"
    };
    let write = async {
        let mut tx = service_tx(state).await?;
        sqlx::query(
            "update public.connected_accounts \
             set status = $1, last_error_code = 'OAUTH_CALLBACK_FAILED' where id = $2::uuid",
        )
        .bind(status)
        .bind(&claimed.connection_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await
    };
    if let Err(error) = write.await {
        tracing::warn!(%error, "could not record the failed OAuth callback");
    }
    audit(
        state,
        &claimed.organization_id,
        claimed.requested_by,
        "integration.connection_failed",
        ("connected_account", &claimed.connection_id),
        request_id,
        json!({ "safe_code": "OAUTH_CALLBACK_FAILED" }),
    )
    .await;
    app_redirect(
        &claimed.redirect_path,
        &[("integration", "error"), ("code", "OAUTH_CALLBACK_FAILED")],
    )
    .unwrap_or_else(|Broken| {
        fail(
            "OAUTH_CALLBACK_FAILED",
            "The provider authorization could not be completed.",
            StatusCode::BAD_REQUEST,
            request_id,
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base() -> Value {
        json!({
            "organization_id": "c55ef8d7-0000-4000-8000-000000000001",
            "provider_key": "google_ads",
            "display_name": "  Ads  ",
            "scope_mode": "ALL_BRANCHES",
        })
    }

    #[test]
    fn start_input_defaults_and_scope_rules() {
        let input = start_input(&base()).expect("valid");
        assert_eq!(input.redirect_path, DEFAULT_REDIRECT);
        assert_eq!(input.display_name, "Ads");
        let mut one = base();
        one["scope_mode"] = json!("ONE_BRANCH");
        assert!(start_input(&one).is_err());
        one["branch_ids"] = json!(["c55ef8d7-0000-4000-8000-000000000002"]);
        assert!(start_input(&one).is_ok());
        let mut bad = base();
        bad["redirect_path"] = json!("https://evil.example");
        assert!(start_input(&bad).is_err());
        let mut null_connection = base();
        null_connection["connection_id"] = Value::Null;
        assert!(start_input(&null_connection).is_err());
    }

    #[test]
    fn meta_reconnect_keeps_only_the_page_token() {
        let snapshot = Snapshot {
            status: "CONNECTED".into(),
            external_account_id: Some(" 123 ".into()),
            connection_config: json!({ "subscription_status": "SUBSCRIBED" }),
        };
        let assets = vec![json!({ "type": "META_PAGE", "id": "123", "label": "Showroom" })];
        let tokens: Map<String, Value> =
            serde_json::from_value(json!({ "123": "page-token", "999": "other" })).unwrap();
        let (credential, config) =
            prepare_meta_reconnect(Credential::new(), &snapshot, "v23.0", &assets, &tokens)
                .expect("page found");
        assert_eq!(credential["external_account_label"], "Showroom");
        assert_eq!(
            credential["asset_access_tokens"],
            json!({ "123": "page-token" })
        );
        assert_eq!(config["subscription_status"], "SUBSCRIBED");
        assert!(
            prepare_meta_reconnect(Credential::new(), &snapshot, "v23.0", &[], &tokens).is_err()
        );
    }
}
