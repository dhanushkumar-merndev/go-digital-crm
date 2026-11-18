//! ES256 access tokens and the JWKS document.
//!
//! supabase-js `getClaims()` verifies an ES256 token locally against
//! `/auth/v1/.well-known/jwks.json` (matching the header `kid`), so the web proxy and
//! server components check a session without a network round trip. HS256 would make
//! every check fall back to `GET /auth/v1/user`.
//!
//! Rotation: `JWT_SIGNING_KEY` signs; `JWT_PREVIOUS_PUBLIC_KEYS` (comma-separated
//! base64url uncompressed P-256 points) keep verifying tokens issued before a rotation
//! until they expire.

use platform::crypto::{base64url, decode_base64url, sha256_base64url};
use ring::rand::SystemRandom;
use ring::signature::{
    ECDSA_P256_SHA256_FIXED, ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair,
    UnparsedPublicKey,
};
use serde_json::{Value, json};

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum TokenError {
    #[error("invalid signing key")]
    InvalidKey,
    #[error("malformed token")]
    Malformed,
    #[error("unsupported token algorithm")]
    Algorithm,
    #[error("unknown signing key")]
    UnknownKey,
    #[error("invalid signature")]
    Signature,
    #[error("token has expired")]
    Expired,
    #[error("signing failed")]
    Signing,
}

struct VerifyKey {
    kid: String,
    point: Vec<u8>,
}

pub struct TokenKeys {
    pair: EcdsaKeyPair,
    kid: String,
    verify: Vec<VerifyKey>,
    jwks: Value,
}

impl std::fmt::Debug for TokenKeys {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TokenKeys")
            .field("kid", &self.kid)
            .finish_non_exhaustive()
    }
}

fn kid_for(point: &[u8]) -> String {
    let digest = sha256_base64url(&base64url(point));
    digest.chars().take(16).collect()
}

fn jwk(kid: &str, point: &[u8]) -> Value {
    // Uncompressed point: 0x04 || X (32 bytes) || Y (32 bytes).
    let x = point.get(1..33).unwrap_or_default();
    let y = point.get(33..65).unwrap_or_default();
    json!({
        "kty": "EC", "crv": "P-256", "alg": "ES256", "use": "sig",
        "key_ops": ["verify"], "kid": kid, "x": base64url(x), "y": base64url(y)
    })
}

impl TokenKeys {
    /// Generates a new PKCS#8 private key, returned as base64url for `JWT_SIGNING_KEY`.
    pub fn generate_pkcs8() -> Result<String, TokenError> {
        let document =
            EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &SystemRandom::new())
                .map_err(|_| TokenError::InvalidKey)?;
        Ok(base64url(document.as_ref()))
    }

    pub fn from_pkcs8_base64url(
        encoded: &str,
        previous_points: &[String],
    ) -> Result<Self, TokenError> {
        let der = decode_base64url(encoded).map_err(|_| TokenError::InvalidKey)?;
        let pair =
            EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &der, &SystemRandom::new())
                .map_err(|_| TokenError::InvalidKey)?;
        let point = pair.public_key().as_ref().to_vec();
        let kid = kid_for(&point);
        let mut verify = vec![VerifyKey {
            kid: kid.clone(),
            point,
        }];
        for encoded_point in previous_points
            .iter()
            .filter(|value| !value.trim().is_empty())
        {
            let point = decode_base64url(encoded_point).map_err(|_| TokenError::InvalidKey)?;
            if point.len() != 65 || point.first() != Some(&4) {
                return Err(TokenError::InvalidKey);
            }
            verify.push(VerifyKey {
                kid: kid_for(&point),
                point,
            });
        }
        let keys: Vec<Value> = verify.iter().map(|key| jwk(&key.kid, &key.point)).collect();
        Ok(Self {
            pair,
            kid,
            verify,
            jwks: json!({ "keys": keys }),
        })
    }

    pub fn kid(&self) -> &str {
        &self.kid
    }

    /// Public point of the signing key, base64url, for `JWT_PREVIOUS_PUBLIC_KEYS`.
    pub fn public_point(&self) -> String {
        base64url(self.pair.public_key().as_ref())
    }

    pub fn jwks(&self) -> &Value {
        &self.jwks
    }

    pub fn sign(&self, claims: &Value) -> Result<String, TokenError> {
        let header = json!({ "alg": "ES256", "kid": self.kid, "typ": "JWT" });
        let signing_input = format!(
            "{}.{}",
            base64url(header.to_string().as_bytes()),
            base64url(claims.to_string().as_bytes())
        );
        let signature = self
            .pair
            .sign(&SystemRandom::new(), signing_input.as_bytes())
            .map_err(|_| TokenError::Signing)?;
        Ok(format!("{signing_input}.{}", base64url(signature.as_ref())))
    }

    /// Verifies signature and expiry and returns the payload.
    pub fn verify(&self, token: &str, now_unix: i64) -> Result<Value, TokenError> {
        let mut parts = token.split('.');
        let (Some(header_part), Some(payload_part), Some(signature_part), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return Err(TokenError::Malformed);
        };
        let header: Value = decode_json(header_part)?;
        if header.get("alg").and_then(Value::as_str) != Some("ES256") {
            return Err(TokenError::Algorithm);
        }
        let kid = header
            .get("kid")
            .and_then(Value::as_str)
            .ok_or(TokenError::UnknownKey)?;
        let key = self
            .verify
            .iter()
            .find(|key| key.kid == kid)
            .ok_or(TokenError::UnknownKey)?;
        let signature = decode_base64url(signature_part).map_err(|_| TokenError::Malformed)?;
        let signing_input = &token[..header_part.len() + 1 + payload_part.len()];
        UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, &key.point)
            .verify(signing_input.as_bytes(), &signature)
            .map_err(|_| TokenError::Signature)?;
        let payload: Value = decode_json(payload_part)?;
        match payload.get("exp").and_then(Value::as_i64) {
            Some(exp) if exp > now_unix => Ok(payload),
            Some(_) => Err(TokenError::Expired),
            None => Err(TokenError::Malformed),
        }
    }
}

fn decode_json(part: &str) -> Result<Value, TokenError> {
    let bytes = decode_base64url(part).map_err(|_| TokenError::Malformed)?;
    serde_json::from_slice(&bytes).map_err(|_| TokenError::Malformed)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn keys() -> TokenKeys {
        TokenKeys::from_pkcs8_base64url(&TokenKeys::generate_pkcs8().unwrap(), &[]).unwrap()
    }

    #[test]
    fn signs_and_verifies() {
        let keys = keys();
        let token = keys.sign(&json!({"sub": "u1", "exp": 2_000})).unwrap();
        assert_eq!(keys.verify(&token, 1_000).unwrap()["sub"], "u1");
        assert_eq!(keys.verify(&token, 2_000).unwrap_err(), TokenError::Expired);
    }

    #[test]
    fn rejects_other_keys_tampering_and_alg_none() {
        let keys = keys();
        let other = self::keys();
        let token = other.sign(&json!({"exp": 2_000})).unwrap();
        assert_eq!(keys.verify(&token, 1).unwrap_err(), TokenError::UnknownKey);

        let token = keys
            .sign(&json!({"role": "authenticated", "exp": 2_000}))
            .unwrap();
        let mut parts: Vec<&str> = token.split('.').collect();
        let forged = base64url(br#"{"role":"service_role","exp":2000}"#);
        parts[1] = &forged;
        assert_eq!(
            keys.verify(&parts.join("."), 1).unwrap_err(),
            TokenError::Signature
        );

        let none_header = base64url(br#"{"alg":"none","kid":"x"}"#);
        let unsigned = format!("{none_header}.{forged}.");
        assert_eq!(
            keys.verify(&unsigned, 1).unwrap_err(),
            TokenError::Algorithm
        );
    }

    #[test]
    fn previous_keys_still_verify_after_rotation() {
        let old = keys();
        let token = old.sign(&json!({"exp": 2_000})).unwrap();
        let rotated = TokenKeys::from_pkcs8_base64url(
            &TokenKeys::generate_pkcs8().unwrap(),
            &[old.public_point()],
        )
        .unwrap();
        assert!(rotated.verify(&token, 1).is_ok());
        assert_eq!(rotated.jwks()["keys"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn jwks_has_32_byte_coordinates() {
        let keys = keys();
        let key = &keys.jwks()["keys"][0];
        assert_eq!(
            decode_base64url(key["x"].as_str().unwrap()).unwrap().len(),
            32
        );
        assert_eq!(
            decode_base64url(key["y"].as_str().unwrap()).unwrap().len(),
            32
        );
        assert_eq!(key["kid"], keys.kid());
    }
}
