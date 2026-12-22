//! `voice`: the CRM's door to the built-in voice server (`backend/voice`).
//!
//! `/functions/v1/voice/<path>` is forwarded to the voice server's `/v1/<path>` as the
//! signed-in CRM person. There is no second password: on first use the person (and their
//! organisation) is created in the voice server through `voice.crm_link_session`, which
//! stores the hash of a session token minted here, exactly like the server's own sign-in.
//! The token stays on this server; the browser only ever holds its CRM token.
//!
//! What a CRM role may do in the voice server:
//!
//! | CRM role | Voice role | Here |
//! | --- | --- | --- |
//! | Super Admin | super_admin | everything; `X-Org-Id` picks the dealership |
//! | Client Admin, System Administrator | org_admin | numbers, IVR, teams, agents, knowledge, keys |
//! | Telecaller, Sales Consultant | staff | go online, take and make calls, read calls |
//! | Team Manager, Sales Manager, GM, Business Owner | staff | read only (GET) |
//! | anyone else | none | 403 |
//!
//! The voice server enforces its own role on every request as well; the read-only rule
//! is the CRM's extra fence for managers. Its responses (`{"error":{"code","message"}}`
//! on failure) are passed through unchanged.

use platform::outbound::ObservedSend;
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::http::{HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use chrono::Utc;
use futures::TryStreamExt;
use platform::crypto::random_base64url;
use platform::envelope::RequestId;
use ring::digest::{SHA256, digest};
use serde_json::Value;
use sqlx::Row;
use uuid::Uuid;

use crate::core::{service_tx, unauthenticated};
use crate::kit::{self, access_context, auth_user, fail, text};
use crate::{FnRequest, FnState, Registry};

pub fn register(registry: &mut Registry) {
    registry.register("voice", kit::handler(voice));
}

/// Voice server sessions last 12 h; ours is dropped an hour earlier so a cached token is
/// never used after it expired.
const SESSION_TTL: chrono::Duration = chrono::Duration::hours(12);
const CACHE_TTL: Duration = Duration::from_secs(11 * 3600);
const UPSTREAM_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Access {
    Platform,
    Manage,
    Call,
    Read,
}

impl Access {
    fn of(role_key: &str) -> Option<Self> {
        match role_key.replace('-', "_").as_str() {
            "super_admin" => Some(Self::Platform),
            "client_admin" | "system_administrator" => Some(Self::Manage),
            "telecaller_bdc" | "telecaller" | "sales_consultant" => Some(Self::Call),
            "team_manager" | "showroom_manager" | "gm_sales" | "business_owner" => Some(Self::Read),
            _ => None,
        }
    }

    fn voice_role(self) -> &'static str {
        match self {
            Self::Platform => "super_admin",
            Self::Manage => "org_admin",
            Self::Call | Self::Read => "staff",
        }
    }
}

/// How much of a call's money a role may read. Money is stripped here, not in the browser:
/// the voice server gives every signed-in person the charge.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Money {
    /// Telecaller, Sales Consultant, Team Manager: nothing.
    Hidden,
    /// Managers and administrators: what the dealership was charged, never what it cost us.
    Charged,
    /// Super Admin: the provider cost, the charge and so the margin.
    Full,
}

/// What a charge line says about our own cost: the price is cost plus fee, so either part
/// gives the other away.
const COST_KEYS: [&str; 12] = [
    "cost",
    "cost_paise",
    "cost_inr",
    "cost_excl_gst",
    "cost_incl_gst",
    "cost_breakdown",
    "fee",
    "fee_paise",
    "rate_per_min",
    "usage",
    "error_detail",
    "telephony_pending",
];
const CHARGE_KEYS: [&str; 5] = [
    "charge",
    "charge_pending",
    "charges",
    "charged",
    "calls_charged_inr",
];

impl Money {
    fn of(role_key: &str) -> Self {
        match role_key.replace('-', "_").as_str() {
            "super_admin" => Self::Full,
            "showroom_manager"
            | "gm_sales"
            | "business_owner"
            | "client_admin"
            | "system_administrator" => Self::Charged,
            _ => Self::Hidden,
        }
    }

    /// Answers that carry a call's money: the call list, one call, the statistics and the
    /// agents' totals.
    fn fences(self, path: &str) -> bool {
        let part = path.split('/').next().unwrap_or_default();
        match self {
            Self::Hidden => matches!(part, "calls" | "stats" | "agents"),
            Self::Charged => part == "calls",
            Self::Full => false,
        }
    }

    fn redact(self, value: &mut Value) {
        if self == Self::Full {
            return;
        }
        match value {
            Value::Object(object) => {
                object.retain(|key, _| {
                    !COST_KEYS.contains(&key.as_str())
                        && (self == Self::Charged || !CHARGE_KEYS.contains(&key.as_str()))
                });
                for child in object.values_mut() {
                    self.redact(child);
                }
            }
            Value::Array(items) => {
                for item in items {
                    self.redact(item);
                }
            }
            _ => {}
        }
    }
}

#[derive(Clone)]
struct Linked {
    token: String,
    access: Access,
    organization: Option<Uuid>,
    until: Instant,
}

static SESSIONS: LazyLock<Mutex<HashMap<Uuid, Linked>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn cached(user: Uuid, access: Access, organization: Option<Uuid>) -> Option<String> {
    let sessions = SESSIONS.lock().ok()?;
    sessions
        .get(&user)
        .filter(|linked| {
            linked.access == access
                && linked.organization == organization
                && linked.until > Instant::now()
        })
        .map(|linked| linked.token.clone())
}

fn forget(user: Uuid) {
    if let Ok(mut sessions) = SESSIONS.lock() {
        sessions.remove(&user);
    }
}

/// Paths the bridge never forwards: password sign-in and its changes belong to people
/// with a voice-server password, which linked CRM people do not have, and a logout would
/// revoke the token every tab of this person shares.
fn blocked(path: &str) -> bool {
    path == "auth" || path.starts_with("auth/") || path == "me/password"
}

/// A safe `/v1` path: non-empty segments, no traversal, no encoded separators.
fn clean_path(rest: &str) -> Option<String> {
    let rest = rest.trim_matches('/');
    if rest.is_empty() {
        return None;
    }
    let ok = rest.split('/').all(|segment| {
        !segment.is_empty()
            && segment != "."
            && segment != ".."
            && segment.len() <= 200
            && segment
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    });
    ok.then(|| rest.to_owned())
}

/// The profile phone as E.164, the number the voice server rings for staff calls.
/// Ten digits are an Indian mobile.
fn e164(phone: Option<&str>) -> Option<String> {
    let phone = phone?.trim();
    let digits: String = phone.chars().filter(char::is_ascii_digit).collect();
    if phone.starts_with('+') && (8..=15).contains(&digits.len()) {
        return Some(format!("+{digits}"));
    }
    match digits.len() {
        10 => Some(format!("+91{digits}")),
        12 if digits.starts_with("91") => Some(format!("+{digits}")),
        _ => None,
    }
}

fn sha256_hex(text: &str) -> String {
    digest(&SHA256, text.as_bytes())
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

async fn link(
    state: &FnState,
    user: Uuid,
    access: Access,
    organization: Option<Uuid>,
) -> Result<String, sqlx::Error> {
    let mut tx = service_tx(state).await?;
    let row = sqlx::query(
        "select p.full_name, p.email, p.phone, o.name \
         from public.profiles p left join public.organizations o on o.id = $2 \
         where p.id = $1",
    )
    .bind(user)
    .bind(organization)
    .fetch_optional(&mut *tx)
    .await?;
    let (name, phone, tenant_name) = match &row {
        Some(row) => {
            let full: Option<String> = row.get(0);
            let email: Option<String> = row.get(1);
            (
                full.filter(|name| !name.trim().is_empty()).or(email),
                e164(row.get::<Option<String>, _>(2).as_deref()),
                row.get::<Option<String>, _>(3),
            )
        }
        None => (None, None, None),
    };
    let token = format!("vs_{}", random_base64url(32));
    sqlx::query("select voice.crm_link_session($1, $2, $3, $4, $5, $6, $7, $8)")
        .bind(if access == Access::Platform {
            None
        } else {
            organization
        })
        .bind(tenant_name)
        .bind(user)
        .bind(name)
        .bind(access.voice_role())
        .bind(phone)
        .bind(sha256_hex(&token))
        .bind(Utc::now() + SESSION_TTL)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    if let Ok(mut sessions) = SESSIONS.lock() {
        sessions.insert(
            user,
            Linked {
                token: token.clone(),
                access,
                organization,
                until: Instant::now() + CACHE_TTL,
            },
        );
    }
    Ok(token)
}

/// The dealership's active Telecallers and Sales Consultants, made known to the voice
/// server so an admin can put them in a call team before they have opened calling.
async fn sync_staff(state: &FnState, organization: Uuid) -> Result<(), sqlx::Error> {
    let mut tx = service_tx(state).await?;
    let rows = sqlx::query(
        "select distinct p.id, coalesce(nullif(btrim(p.full_name), ''), p.email) as name, p.phone \
         from public.user_role_assignments a \
         join public.roles r on r.id = a.role_id \
         join public.profiles p on p.id = a.user_id \
         where a.organization_id = $1 and a.active and p.active \
           and r.role_key in ('telecaller_bdc', 'sales_consultant')",
    )
    .bind(organization)
    .fetch_all(&mut *tx)
    .await?;
    let people: Vec<serde_json::Value> = rows
        .iter()
        .map(|row| {
            serde_json::json!({
                "id": row.get::<Uuid, _>(0),
                "name": row.get::<Option<String>, _>(1),
                "phone": e164(row.get::<Option<String>, _>(2).as_deref()),
            })
        })
        .collect();
    sqlx::query(
        "select voice.crm_sync_staff($1, (select name from public.organizations where id = $1), $2)",
    )
    .bind(organization)
    .bind(serde_json::Value::Array(people))
    .execute(&mut *tx)
    .await?;
    tx.commit().await
}

/// Every active dealership, registered with the voice server for the Super Admin's list.
/// `rates` is the calling price chosen when the dealership was created (null = real cost);
/// the voice server takes it only when it first registers the dealership.
async fn sync_tenants(state: &FnState) -> Result<(), sqlx::Error> {
    let mut tx = service_tx(state).await?;
    sqlx::query(
        "select voice.crm_sync_tenants(coalesce((select jsonb_agg(jsonb_build_object('id', o.id, 'name', o.name, \
           'rates', nullif(jsonb_strip_nulls(jsonb_build_object( \
             'ai_per_min', p.ai_per_min::float8, 'staff_per_min', p.staff_per_min::float8, \
             'ivr_per_min', p.ivr_per_min::float8, \
             'number_rental_per_month', p.number_rental_per_month::float8)), '{}'::jsonb))) \
         from public.organizations o \
         left join public.organization_calling_prices p on p.organization_id = o.id \
         where o.status = 'ACTIVE'), '[]'::jsonb))",
    )
    .execute(&mut *tx)
    .await?;
    tx.commit().await
}

async fn voice(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    let Some(base) = std::env::var("VOICE_API_URL")
        .ok()
        .map(|url| url.trim().trim_end_matches('/').to_owned())
        .filter(|url| !url.is_empty())
    else {
        return fail(
            "VOICE_NOT_CONFIGURED",
            "Calling is not set up on this server.",
            StatusCode::SERVICE_UNAVAILABLE,
            &request_id,
        );
    };
    let Some(path) = clean_path(&request.path_rest).filter(|path| !blocked(path)) else {
        return fail(
            "VOICE_PATH_INVALID",
            "This calling action is not available.",
            StatusCode::NOT_FOUND,
            &request_id,
        );
    };
    let Some(user) = auth_user(&state, &request).await else {
        return unauthenticated(&request_id);
    };
    let context = access_context(&state, &request).await;
    let role_key = context
        .as_ref()
        .and_then(|context| text(context, "role_key"));
    let money = role_key.map_or(Money::Hidden, Money::of);
    let access = role_key.and_then(Access::of);
    let Some(access) = access else {
        return fail(
            "VOICE_ACCESS_DENIED",
            "Your role cannot use calling.",
            StatusCode::FORBIDDEN,
            &request_id,
        );
    };
    let organization = context
        .as_ref()
        .and_then(|context| text(context, "organization_id"))
        .and_then(|id| Uuid::parse_str(id).ok());
    if access != Access::Platform && organization.is_none() {
        return fail(
            "VOICE_ACCESS_DENIED",
            "Your role cannot use calling.",
            StatusCode::FORBIDDEN,
            &request_id,
        );
    }
    if access == Access::Read && !matches!(request.method, Method::GET | Method::HEAD) {
        return fail(
            "VOICE_READ_ONLY",
            "Your role can view calling but not change it.",
            StatusCode::FORBIDDEN,
            &request_id,
        );
    }
    // The people list feeds the call-team editor; refresh it from the CRM first.
    let sync_target = organization
        .filter(|_| access == Access::Manage && path == "users" && request.method == Method::GET);
    if let Some(organization) = sync_target
        && let Err(error) = sync_staff(&state, organization).await
    {
        tracing::warn!(%error, "voice staff sync failed");
    }
    if access == Access::Platform
        && path == "admin/orgs"
        && request.method == Method::GET
        && let Err(error) = sync_tenants(&state).await
    {
        tracing::warn!(%error, "voice tenant sync failed");
    }
    let mut url = format!("{base}/v1/{path}");
    if let Some(query) = &request.query {
        url.push('?');
        url.push_str(query);
    }
    for attempt in 0..2 {
        let token = match cached(user.id, access, organization) {
            Some(token) => token,
            None => match link(&state, user.id, access, organization).await {
                Ok(token) => token,
                Err(error) => {
                    tracing::warn!(%error, "voice session link failed");
                    return fail(
                        "VOICE_LINK_FAILED",
                        "Calling could not be opened. Try again.",
                        StatusCode::BAD_GATEWAY,
                        &request_id,
                    );
                }
            },
        };
        let mut outbound = state
            .http
            .request(request.method.clone(), &url)
            .bearer_auth(&token)
            .header("x-request-id", request_id.0.as_str())
            .timeout(UPSTREAM_TIMEOUT);
        let mut pass = vec!["content-type", "accept", "idempotency-key"];
        if access == Access::Platform {
            pass.push("x-org-id");
        }
        for name in pass {
            if let Some(value) = request.headers.get(name) {
                outbound = outbound.header(name, value);
            }
        }
        if let Some(address) = request
            .headers
            .get("x-forwarded-for")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.rsplit(',').next())
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            outbound = outbound.header("x-forwarded-for", address);
        }
        if !matches!(request.method, Method::GET | Method::HEAD) {
            outbound = outbound.body(request.body.clone());
        }
        let response = match outbound.send_observed("voice-server").await {
            Ok(response) => response,
            Err(error) => {
                tracing::warn!(%error, "voice server unreachable");
                let (code, message) = if error.is_timeout() {
                    (
                        "VOICE_TIMEOUT",
                        "The calling server took too long to answer.",
                    )
                } else {
                    ("VOICE_UNAVAILABLE", "The calling server is not reachable.")
                };
                return fail(code, message, StatusCode::BAD_GATEWAY, &request_id);
            }
        };
        // A token the server no longer knows (expired, revoked, server data reset):
        // link once more and repeat the request.
        if response.status() == StatusCode::UNAUTHORIZED && attempt == 0 {
            forget(user.id);
            continue;
        }
        if money.fences(&path) {
            return relay_redacted(response, money, &request_id).await;
        }
        return relay(response);
    }
    fail(
        "VOICE_LINK_FAILED",
        "Calling could not be opened. Try again.",
        StatusCode::BAD_GATEWAY,
        &request_id,
    )
}

/// A JSON answer with the money this role may not read taken out. Anything that is not JSON
/// (a recording) passes unchanged; JSON that cannot be read is refused rather than leaked.
async fn relay_redacted(
    response: reqwest::Response,
    money: Money,
    request_id: &RequestId,
) -> Response {
    let is_json = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.contains("json"));
    if !is_json {
        return relay(response);
    }
    let status = response.status();
    let Ok(mut body) = response.json::<Value>().await else {
        return fail(
            "VOICE_UNAVAILABLE",
            "The calling server gave an unreadable answer.",
            StatusCode::BAD_GATEWAY,
            request_id,
        );
    };
    money.redact(&mut body);
    (status, [("cache-control", "no-store")], axum::Json(body)).into_response()
}

fn relay(response: reqwest::Response) -> Response {
    let status = response.status();
    let mut builder = Response::builder().status(status);
    for name in [
        "content-type",
        "content-disposition",
        "content-range",
        "accept-ranges",
    ] {
        if let Some(value) = response.headers().get(name) {
            builder = builder.header(name, value);
        }
    }
    builder = builder.header("cache-control", HeaderValue::from_static("no-store"));
    if status == StatusCode::NO_CONTENT {
        return builder
            .body(Body::empty())
            .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response());
    }
    let stream = response.bytes_stream().map_err(std::io::Error::other);
    builder
        .body(Body::from_stream(stream))
        .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_crm_roles() {
        assert_eq!(Access::of("super-admin"), Some(Access::Platform));
        assert_eq!(Access::of("client_admin"), Some(Access::Manage));
        assert_eq!(Access::of("system-administrator"), Some(Access::Manage));
        assert_eq!(Access::of("sales-consultant"), Some(Access::Call));
        assert_eq!(Access::of("telecaller_bdc"), Some(Access::Call));
        assert_eq!(Access::of("team_manager"), Some(Access::Read));
        assert_eq!(Access::of("finance_manager"), None);
        assert_eq!(Access::Read.voice_role(), "staff");
    }

    #[test]
    fn call_money_follows_the_role() {
        let call = serde_json::json!({
            "call_id": "a", "summary": "Wants an Elevate",
            "usage": { "stt_seconds": 4 }, "cost": { "total_excl_gst": 3.42 }, "cost_inr": 3.42,
            "charge": { "total": 7.58, "gst": 1.16, "cost": 3.42, "fee": 3.0, "lines": [
                { "kind": "ai", "label": "AI agent", "secs": 178, "billed_secs": 180,
                  "amount": 6.42, "cost": 3.42, "fee": 3.0, "rate_per_min": 1.0 }] },
        });
        for role in ["telecaller", "sales-consultant", "team-manager", "unknown"] {
            let mut seen = call.clone();
            Money::of(role).redact(&mut seen);
            assert_eq!(
                seen,
                serde_json::json!({ "call_id": "a", "summary": "Wants an Elevate" }),
                "{role}"
            );
        }
        for role in [
            "showroom-manager",
            "gm-sales",
            "business-owner",
            "client-admin",
            "system-administrator",
        ] {
            let mut seen = call.clone();
            Money::of(role).redact(&mut seen);
            assert_eq!(
                seen["charge"],
                serde_json::json!({ "total": 7.58, "gst": 1.16, "lines": [
                    { "kind": "ai", "label": "AI agent", "secs": 178, "billed_secs": 180,
                      "amount": 6.42 }] }),
                "{role}"
            );
            assert!(seen.get("cost").is_none() && seen.get("cost_inr").is_none());
        }
        let mut seen = call.clone();
        Money::of("super-admin").redact(&mut seen);
        assert_eq!(seen, call);
        // List rows and agent totals.
        let mut rows = serde_json::json!({ "calls": [{ "call_id": "a", "charge": 7.58 }],
            "agents": [{ "id": "b", "calls_charged_inr": 9 }] });
        Money::Hidden.redact(&mut rows);
        assert_eq!(
            rows,
            serde_json::json!({ "calls": [{ "call_id": "a" }], "agents": [{ "id": "b" }] })
        );
        assert!(Money::Hidden.fences("calls/abc") && Money::Charged.fences("calls"));
        assert!(Money::Hidden.fences("stats") && !Money::Full.fences("calls"));
        assert!(!Money::Charged.fences("billing"));
    }

    #[test]
    fn cleans_paths() {
        assert_eq!(clean_path("calls/abc").as_deref(), Some("calls/abc"));
        assert_eq!(clean_path("/desk/ticket/").as_deref(), Some("desk/ticket"));
        for bad in ["", "/", "a//b", "../x", "a/../b", "a%2Fb", "a b", "a?b"] {
            assert!(clean_path(bad).is_none(), "{bad}");
        }
        assert!(blocked("auth/login"));
        assert!(blocked("me/password"));
        assert!(!blocked("me/phone"));
    }

    #[test]
    fn normalises_phones() {
        assert_eq!(e164(Some("98765 43210")).as_deref(), Some("+919876543210"));
        assert_eq!(
            e164(Some("+44 20 7946 0958")).as_deref(),
            Some("+442079460958")
        );
        assert_eq!(e164(Some("919876543210")).as_deref(), Some("+919876543210"));
        assert_eq!(e164(Some("12345")), None);
        assert_eq!(e164(None), None);
        assert_eq!(sha256_hex("abc").len(), 64);
    }
}
