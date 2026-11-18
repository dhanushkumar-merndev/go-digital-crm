//! Who is calling: the role and claims a request runs with in Postgres.
//!
//! supabase-js always sends `apikey` and `Authorization: Bearer <session or anon key>`.
//! The bearer wins; `apikey` alone is treated as the token (what Kong did). A project key
//! is either one of our long-lived ES256 tokens or an opaque key configured in env.

use std::sync::Arc;

use auth::keys::{TokenError, TokenKeys};
use axum::http::{HeaderMap, StatusCode};
use db::{DbRole, RequestContext};
use serde_json::Value;

use crate::error::GatewayError;

#[derive(Clone)]
pub struct ApiKeys {
    keys: Arc<TokenKeys>,
    /// Opaque keys (`sb_publishable_…`-style) and the role each one grants.
    opaque: Arc<Vec<(String, DbRole)>>,
}

impl ApiKeys {
    pub fn new(keys: Arc<TokenKeys>, opaque: Vec<(String, DbRole)>) -> Self {
        Self {
            keys,
            opaque: Arc::new(
                opaque
                    .into_iter()
                    .filter(|(key, _)| !key.is_empty())
                    .collect(),
            ),
        }
    }

    pub fn token_keys(&self) -> &Arc<TokenKeys> {
        &self.keys
    }

    /// Resolves a raw token. `None` when no token was sent at all.
    pub fn context_for(&self, token: &str, now_unix: i64) -> Result<RequestContext, GatewayError> {
        for (key, role) in self.opaque.iter() {
            if platform::crypto::constant_time_eq(key.as_bytes(), token.as_bytes()) {
                return Ok(RequestContext {
                    role: *role,
                    claims: serde_json::json!({ "role": role.as_str() }).to_string(),
                });
            }
        }
        let claims = self
            .keys
            .verify(token, now_unix)
            .map_err(|error| match error {
                TokenError::Expired => {
                    GatewayError::new(StatusCode::UNAUTHORIZED, "PGRST303", "JWT expired")
                }
                _ => GatewayError::new(
                    StatusCode::UNAUTHORIZED,
                    "PGRST301",
                    "No suitable key or wrong key type",
                ),
            })?;
        let role = claims
            .get("role")
            .and_then(Value::as_str)
            .and_then(DbRole::from_claim)
            .ok_or_else(|| {
                GatewayError::new(
                    StatusCode::UNAUTHORIZED,
                    "PGRST301",
                    "JWT role is not allowed",
                )
            })?;
        Ok(RequestContext {
            role,
            claims: claims.to_string(),
        })
    }

    pub fn resolve(&self, headers: &HeaderMap) -> Result<RequestContext, GatewayError> {
        let token = auth::bearer(headers).or_else(|| {
            headers
                .get("apikey")
                .and_then(|value| value.to_str().ok())
                .map(str::trim)
                .filter(|v| !v.is_empty())
        });
        match token {
            Some(token) => self.context_for(token, chrono_now()),
            None => Err(GatewayError::new(
                StatusCode::UNAUTHORIZED,
                "PGRST301",
                "No API key found in request",
            )),
        }
    }
}

fn chrono_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |duration| duration.as_secs() as i64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn api_keys() -> ApiKeys {
        let keys =
            TokenKeys::from_pkcs8_base64url(&TokenKeys::generate_pkcs8().unwrap(), &[]).unwrap();
        ApiKeys::new(
            Arc::new(keys),
            vec![("sb_publishable_x".into(), DbRole::Anon)],
        )
    }

    #[test]
    fn resolves_roles_from_tokens_and_opaque_keys() {
        let keys = api_keys();
        let token = keys
            .keys
            .sign(&json!({"role": "authenticated", "sub": "u", "exp": 2_000}))
            .unwrap();
        let ctx = keys.context_for(&token, 1_000).unwrap();
        assert_eq!(ctx.role, DbRole::Authenticated);
        assert!(ctx.claims.contains("\"sub\":\"u\""));
        assert_eq!(
            keys.context_for("sb_publishable_x", 1).unwrap().role,
            DbRole::Anon
        );
        assert_eq!(
            keys.context_for(&token, 3_000).unwrap_err().code,
            "PGRST303"
        );
        assert_eq!(keys.context_for("garbage", 1).unwrap_err().code, "PGRST301");
    }

    #[test]
    fn rejects_unknown_roles() {
        let keys = api_keys();
        let token = keys
            .keys
            .sign(&json!({"role": "postgres", "exp": 2_000}))
            .unwrap();
        assert!(keys.context_for(&token, 1).is_err());
    }
}
