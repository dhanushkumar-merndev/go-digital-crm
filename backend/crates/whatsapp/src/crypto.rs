//! Request signing, key encryption and the capacity rule, ported from
//! `services/whatsapp-gateway/src/security.ts`.
//!
//! The key envelope is `v1.<iv>.<tag>.<ciphertext>` (standard base64), AES-256-GCM with the
//! associated data `<connection_id>:<key_id>`, so a value copied to another key or another
//! number does not decrypt.

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use ring::aead::{AES_256_GCM, Aad, LessSafeKey, NONCE_LEN, Nonce, Tag, UnboundKey};

/// HMAC-SHA256 hex over `method\npath\ntimestamp\nnonce\nbody`.
pub fn sign(
    secret: &str,
    method: &str,
    path: &str,
    timestamp: &str,
    nonce: &str,
    body: &str,
) -> String {
    platform::crypto::hmac_sha256_hex(
        secret.as_bytes(),
        [method, path, timestamp, nonce, body].join("\n").as_bytes(),
    )
}

fn is_uuid_like(value: &str) -> bool {
    value.len() == 36 && value.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}

/// `validSignature`: a 13-digit millisecond timestamp within a minute, a UUID-shaped
/// nonce and a 64-hex signature that matches in constant time.
#[allow(clippy::too_many_arguments)]
pub fn valid_signature(
    secret: &str,
    method: &str,
    path: &str,
    timestamp: &str,
    nonce: &str,
    body: &str,
    signature: &str,
    now_ms: i64,
) -> bool {
    if timestamp.len() != 13 || !timestamp.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    let Ok(sent) = timestamp.parse::<i64>() else {
        return false;
    };
    if (now_ms - sent).abs() > 60_000
        || !is_uuid_like(nonce)
        || signature.len() != 64
        || !signature
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return false;
    }
    let expected = sign(secret, method, path, timestamp, nonce, body);
    platform::crypto::constant_time_eq(expected.as_bytes(), signature.as_bytes())
}

#[derive(Clone)]
pub struct KeyCipher {
    key: [u8; 32],
}

impl std::fmt::Debug for KeyCipher {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("KeyCipher(..)")
    }
}

impl KeyCipher {
    /// `PERSONAL_WHATSAPP_ENCRYPTION_KEY`: 32 bytes, standard base64.
    pub fn from_base64(value: &str) -> anyhow::Result<Self> {
        let bytes = STANDARD
            .decode(value.trim())
            .map_err(|_| anyhow::anyhow!("SESSION_ENCRYPTION_KEY_INVALID"))?;
        let key: [u8; 32] = bytes
            .try_into()
            .map_err(|_| anyhow::anyhow!("SESSION_ENCRYPTION_KEY_INVALID"))?;
        Ok(Self { key })
    }

    pub fn from_bytes(key: [u8; 32]) -> Self {
        Self { key }
    }

    fn sealing_key(&self) -> LessSafeKey {
        // AES_256_GCM accepts any 32-byte key, so this cannot fail.
        LessSafeKey::new(
            UnboundKey::new(&AES_256_GCM, &self.key).unwrap_or_else(|_| unreachable!()),
        )
    }

    pub fn encrypt(&self, context: &str, plaintext: &[u8]) -> String {
        let iv_bytes = platform::crypto::random_bytes(NONCE_LEN);
        let mut iv = [0u8; NONCE_LEN];
        iv.copy_from_slice(&iv_bytes);
        let mut buffer = plaintext.to_vec();
        let tag = self
            .sealing_key()
            .seal_in_place_separate_tag(
                Nonce::assume_unique_for_key(iv),
                Aad::from(context.as_bytes()),
                &mut buffer,
            )
            .unwrap_or_else(|_| unreachable!());
        format!(
            "v1.{}.{}.{}",
            STANDARD.encode(iv),
            STANDARD.encode(tag.as_ref()),
            STANDARD.encode(&buffer)
        )
    }

    pub fn decrypt(&self, context: &str, value: &str) -> Result<Vec<u8>, &'static str> {
        const INVALID: &str = "SESSION_CIPHERTEXT_INVALID";
        let mut parts = value.split('.');
        let (Some("v1"), Some(iv), Some(tag), Some(ciphertext), None) = (
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
        ) else {
            return Err(INVALID);
        };
        let iv: [u8; NONCE_LEN] = STANDARD
            .decode(iv)
            .ok()
            .and_then(|v| v.try_into().ok())
            .ok_or(INVALID)?;
        let tag: [u8; 16] = STANDARD
            .decode(tag)
            .ok()
            .and_then(|v| v.try_into().ok())
            .ok_or(INVALID)?;
        let mut buffer = STANDARD.decode(ciphertext).map_err(|_| INVALID)?;
        let plain = self
            .sealing_key()
            .open_in_place_separate_tag(
                Nonce::assume_unique_for_key(iv),
                Aad::from(context.as_bytes()),
                Tag::from(tag),
                &mut buffer,
                0..,
            )
            .map_err(|_| INVALID)?;
        Ok(plain.to_vec())
    }

    /// HMAC of the linked number, stored instead of the number itself.
    pub fn account_hash(&self, number: &str) -> String {
        platform::crypto::hmac_sha256_hex(&self.key, number.as_bytes())
    }
}

/// `hasCapacity`: memory is the real limit; `limit` is an operator safety bound.
pub fn has_capacity(count: usize, limit: usize, rss: u64, memory_mb: u64) -> bool {
    count < limit && (rss as f64) < (memory_mb * 1024 * 1024) as f64 * 0.7
}

/// Resident memory of this process, from `/proc/self/statm` (0 where unavailable).
pub fn rss_bytes() -> u64 {
    std::fs::read_to_string("/proc/self/statm")
        .ok()
        .and_then(|text| text.split_whitespace().nth(1)?.parse::<u64>().ok())
        .map_or(0, |pages| pages * 4096)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signature_round_trip_and_rejections() {
        let secret = "s".repeat(32);
        let now = 1_763_000_000_000_i64;
        let ts = now.to_string();
        let nonce = "0b4a3e6c-1111-4222-8333-944445555666";
        let sig = sign(&secret, "POST", "/v1/messages", &ts, nonce, "{}");
        assert!(valid_signature(
            &secret,
            "POST",
            "/v1/messages",
            &ts,
            nonce,
            "{}",
            &sig,
            now
        ));
        // Body, path, stale time, bad nonce and upper-case hex are all refused.
        assert!(!valid_signature(
            &secret,
            "POST",
            "/v1/messages",
            &ts,
            nonce,
            "{ }",
            &sig,
            now
        ));
        assert!(!valid_signature(
            &secret,
            "POST",
            "/v1/history",
            &ts,
            nonce,
            "{}",
            &sig,
            now
        ));
        assert!(!valid_signature(
            &secret,
            "POST",
            "/v1/messages",
            &ts,
            nonce,
            "{}",
            &sig,
            now + 60_001
        ));
        assert!(!valid_signature(
            &secret,
            "POST",
            "/v1/messages",
            &ts,
            "nonce",
            "{}",
            &sig,
            now
        ));
        assert!(!valid_signature(
            &secret,
            "POST",
            "/v1/messages",
            &ts,
            nonce,
            "{}",
            &sig.to_uppercase(),
            now
        ));
    }

    #[test]
    fn envelope_binds_to_its_context() {
        let cipher = KeyCipher::from_bytes([7; 32]);
        let sealed = cipher.encrypt("conn:ses:1@s.whatsapp.net", b"secret");
        assert!(sealed.starts_with("v1."));
        assert_eq!(
            cipher
                .decrypt("conn:ses:1@s.whatsapp.net", &sealed)
                .as_deref(),
            Ok(&b"secret"[..])
        );
        assert!(
            cipher
                .decrypt("conn:ses:2@s.whatsapp.net", &sealed)
                .is_err()
        );
        assert!(
            KeyCipher::from_bytes([8; 32])
                .decrypt("conn:ses:1@s.whatsapp.net", &sealed)
                .is_err()
        );
        assert!(cipher.decrypt("ctx", "v2.a.b.c").is_err());
    }

    #[test]
    fn capacity_follows_count_and_memory() {
        assert!(has_capacity(1, 200, 100 * 1024 * 1024, 512));
        assert!(!has_capacity(200, 200, 0, 512));
        assert!(!has_capacity(1, 200, 400 * 1024 * 1024, 512));
    }
}
