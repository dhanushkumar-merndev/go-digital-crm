//! `integration-connect-meta-ads`: connect a Meta ad account so its campaign KPIs and funds sync
//! into the CRM. The account and an insights read are checked with Meta before the connection is
//! saved, so a token without ads_read on that account is refused up front. Stored secrets are
//! never returned; a blank token or app secret on an existing connection keeps the stored one.

use axum::http::StatusCode;
use axum::response::Response;
use chrono::Utc;
use integrations::meta_ads::{self, Graph, MetaAdsCredential};
use serde_json::{Map, Value, json};

use crate::check::{self, Invalid};
use crate::common::Broken;
use crate::connect::{
    encrypt, existing_credential, optional_secret, resolve_secret, scope_denied, scope_shaped,
    stored_text,
};
use crate::connections::{may_manage_connection, unauthenticated};
use crate::kit::{self, auth_user, fail, json_body, ok, post_only};
use crate::{FnRequest, FnState, Registry};

pub fn register(registry: &mut Registry) {
    registry.register(
        "integration-connect-meta-ads",
        kit::handler(integration_connect_meta_ads),
    );
}

const SCOPE_MODES: [&str; 3] = ["ONE_BRANCH", "SELECTED_BRANCHES", "ALL_BRANCHES"];
const UNPROCESSABLE: StatusCode = StatusCode::UNPROCESSABLE_ENTITY;

struct Input {
    organization_id: String,
    connection_id: Option<String>,
    display_name: String,
    scope_mode: String,
    branch_ids: Vec<String>,
    ad_account_id: String,
    access_token: Option<String>,
    app_secret: Option<String>,
    /// Use the system user token already saved in the dealership's WhatsApp Business
    /// connection; it never reaches the browser.
    reuse_whatsapp_token: bool,
}

fn input(body: &Value) -> Result<Input, Invalid> {
    let object: &Map<String, Value> = check::object(body)?;
    let display_name = match object.get("display_name") {
        None => "Meta Ads".to_owned(),
        Some(value) => check::string(value, true, 2, 120)?,
    };
    let ad_account_id = object
        .get("ad_account_id")
        .and_then(Value::as_str)
        .and_then(meta_ads::normalize_ad_account_id)
        .ok_or(Invalid)?;
    let input = Input {
        organization_id: check::uuid_field(object, "organization_id")?,
        connection_id: object.get("connection_id").map(check::uuid).transpose()?,
        display_name,
        scope_mode: check::one_of(object, "scope_mode", &SCOPE_MODES)?,
        branch_ids: check::uuid_list(object, "branch_ids", 100)?,
        ad_account_id,
        access_token: optional_secret(object, "access_token", 20, 4000)?,
        app_secret: optional_secret(object, "app_secret", 16, 200)?,
        reuse_whatsapp_token: match object.get("reuse_whatsapp_token") {
            None | Some(Value::Null) => false,
            Some(Value::Bool(flag)) => *flag,
            Some(_) => return Err(Invalid),
        },
    };
    let complete =
        input.connection_id.is_some() || input.access_token.is_some() || input.reuse_whatsapp_token;
    (complete && scope_shaped(&input.scope_mode, &input.branch_ids))
        .then_some(input)
        .ok_or(Invalid)
}

fn graph() -> Result<Graph, &'static str> {
    let version = std::env::var("META_GRAPH_API_VERSION")
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .ok_or("META_GRAPH_VERSION_NOT_CONFIGURED")?;
    Ok(Graph {
        base: integrations::oauth::Endpoints::from_env().graph,
        version,
    })
}

async fn integration_connect_meta_ads(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(refused) = post_only(&request, &request_id) {
        return refused;
    }
    match run(&state, &request).await {
        Ok(response) => response,
        Err(Broken) => fail(
            "META_ADS_CONNECT_FAILED",
            "The Meta ad account could not be saved.",
            StatusCode::INTERNAL_SERVER_ERROR,
            &request_id,
        ),
    }
}

async fn run(state: &FnState, request: &FnRequest) -> Result<Response, Broken> {
    let request_id = &request.request_id;
    let body = json_body(&request.body).ok_or(Broken)?;
    let Ok(input) = input(&body) else {
        return Ok(fail(
            "INVALID_PAYLOAD",
            "Check the ad account ID, access token and branch scope.",
            UNPROCESSABLE,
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
    let mut stored = None;
    if let Some(connection_id) = &input.connection_id {
        if !may_manage_connection(state, request, &input.organization_id, connection_id).await {
            return Ok(fail(
                "CONNECTION_SCOPE_DENIED",
                "You cannot replace this connection.",
                StatusCode::FORBIDDEN,
                request_id,
            ));
        }
        match existing_credential(state, &input.organization_id, connection_id, "meta_ads").await? {
            None => {
                return Ok(fail(
                    "META_ADS_CONNECTION_NOT_FOUND",
                    "The Meta ad account connection no longer exists.",
                    StatusCode::NOT_FOUND,
                    request_id,
                ));
            }
            Some(credential) => stored = credential,
        }
    }
    let graph = match graph() {
        Ok(graph) => graph,
        Err(code) => {
            return Ok(fail(
                code,
                "Meta is not configured on this server.",
                StatusCode::SERVICE_UNAVAILABLE,
                request_id,
            ));
        }
    };
    // Tokens to try, in order. Reusing WhatsApp offers each connected WhatsApp Business
    // connection's token, so a stale test connection cannot shadow the working one.
    let mut candidates: Vec<(String, Option<String>)> = Vec::new();
    if input.reuse_whatsapp_token && input.access_token.is_none() {
        for credential in whatsapp_credentials(state, &input.organization_id).await? {
            if let Some(token) = stored_text(Some(&credential), "access_token") {
                candidates.push((
                    token.to_owned(),
                    resolve_secret(
                        input.app_secret.as_deref(),
                        stored_text(Some(&credential), "app_secret"),
                    ),
                ));
            }
        }
        if candidates.is_empty() {
            return Ok(fail(
                "META_ADS_NO_WHATSAPP_TOKEN",
                "No connected WhatsApp Business connection with a saved token was found. \
                 Paste a system user token instead.",
                UNPROCESSABLE,
                request_id,
            ));
        }
    } else {
        let Some(access_token) = resolve_secret(
            input.access_token.as_deref(),
            stored_text(stored.as_ref(), "access_token"),
        ) else {
            return Ok(fail(
                "META_ADS_TOKEN_REQUIRED",
                "Enter a system user access token with ads_read.",
                UNPROCESSABLE,
                request_id,
            ));
        };
        let app_secret = resolve_secret(
            input.app_secret.as_deref(),
            stored_text(stored.as_ref(), "app_secret"),
        );
        candidates.push((access_token, app_secret));
    }
    let today = Utc::now().date_naive();
    let yesterday = (today - chrono::Duration::days(1)).to_string();
    let mut found = None;
    let mut last_error = None;
    for (access_token, app_secret) in candidates {
        let credential = MetaAdsCredential {
            ad_account_id: input.ad_account_id.clone(),
            access_token: access_token.clone(),
            app_secret: app_secret.clone(),
        };
        // The account read proves access to it; the insights read proves ads_read on its reports.
        let checked = match meta_ads::account(&state.http, &graph, &credential).await {
            Ok(account) => {
                meta_ads::account_reach(&state.http, &graph, &credential, &yesterday, &yesterday)
                    .await
                    .map(|_| account)
            }
            Err(error) => Err(error),
        };
        match checked {
            Ok(account) => {
                found = Some((account, access_token, app_secret));
                break;
            }
            Err(error) => last_error = Some(error),
        }
    }
    let Some((account, access_token, app_secret)) = found else {
        let error = last_error.unwrap_or(meta_ads::MetaAdsError {
            http_status: 0,
            code: None,
            subcode: None,
        });
        return Ok(fail(
            error.safe_code(),
            error.message(),
            UNPROCESSABLE,
            request_id,
        ));
    };
    let mut secret = json!({
        "ad_account_id": input.ad_account_id,
        "access_token": access_token,
    });
    if let Some(app_secret) = app_secret {
        secret["app_secret"] = json!(app_secret);
    }
    let saved = kit::service_rpc(
        state,
        "save_meta_ads_integration_connection",
        json!({
            "target_organization_id": input.organization_id,
            "target_actor_id": user.id,
            "target_connection_id": input.connection_id,
            "target_display_name": input.display_name,
            "target_scope_mode": input.scope_mode,
            "target_branch_ids": input.branch_ids,
            "target_encrypted_payload": encrypt(state, &secret)?,
            "target_tested_at": kit::iso(Utc::now()),
            "target_ad_account_id": input.ad_account_id,
            "target_account_name": account.name,
            "target_currency": account.currency,
            "target_timezone": account.timezone,
            "target_request_id": request_id.0,
        }),
    )
    .await;
    let saved = match saved {
        Ok(saved) => saved,
        Err(_) => {
            return Ok(fail(
                "META_ADS_SAVE_FAILED",
                "The ad account could not be saved. It may already be connected.",
                StatusCode::CONFLICT,
                request_id,
            ));
        }
    };
    let status = if input.connection_id.is_some() {
        StatusCode::OK
    } else {
        StatusCode::CREATED
    };
    Ok(ok(
        json!({
            "connection_id": saved.get("connection_id"),
            "account_name": account.name,
            "currency": account.currency,
            "account_status": account.account_status,
        }),
        status,
        request_id,
    ))
}

/// Credentials of the organization's connected WhatsApp Business connections that hold a
/// token, most recently updated first.
async fn whatsapp_credentials(
    state: &FnState,
    organization_id: &str,
) -> Result<Vec<Map<String, Value>>, Broken> {
    let mut tx = crate::core::service_tx(state).await?;
    let ids: Vec<String> = sqlx::query_scalar(
        "select id::text from public.connected_accounts where organization_id = $1::uuid \
         and provider_key = 'whatsapp_cloud' and status = 'CONNECTED' and deleted_at is null \
         order by updated_at desc limit 5",
    )
    .bind(organization_id)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let mut found = Vec::new();
    for id in ids {
        // A credential that cannot be read (an old test connection saved under another key)
        // is skipped, so it cannot stop the working connection from being tried.
        if let Ok(Some(Some(credential))) =
            existing_credential(state, organization_id, &id, "whatsapp_cloud").await
            && stored_text(Some(&credential), "access_token").is_some()
        {
            found.push(credential);
        }
    }
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn input_follows_the_schema() {
        let org = "11111111-1111-4111-8111-111111111111";
        let ok = input(&json!({
            "organization_id": org, "scope_mode": "ALL_BRANCHES", "branch_ids": [],
            "ad_account_id": "act_1234567890", "access_token": "EAAG-token-long-enough"
        }))
        .ok()
        .unwrap();
        assert_eq!(ok.ad_account_id, "1234567890");
        assert_eq!(ok.display_name, "Meta Ads");
        // Reusing the WhatsApp token stands in for a pasted one.
        assert!(
            input(&json!({
                "organization_id": org, "scope_mode": "ALL_BRANCHES", "branch_ids": [],
                "ad_account_id": "act_1234567890", "reuse_whatsapp_token": true
            }))
            .is_ok()
        );
        // A new connection needs a token; a bad account ID is refused.
        assert!(
            input(&json!({
                "organization_id": org, "scope_mode": "ALL_BRANCHES", "branch_ids": [],
                "ad_account_id": "1234567890"
            }))
            .is_err()
        );
        assert!(
            input(&json!({
                "organization_id": org, "scope_mode": "ALL_BRANCHES", "branch_ids": [],
                "ad_account_id": "act_12x", "access_token": "EAAG-token-long-enough"
            }))
            .is_err()
        );
    }
}
