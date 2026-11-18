//! Port of `supabase/functions/_shared/crypto.ts`.
//!
//! Connector secrets are stored as a Postgres `bytea` literal (`\x…`) of a JSON envelope:
//! `{"version":"AES-256-GCM-v1","iv":"<b64url>","ciphertext":"<b64url ciphertext+tag>"}`.
//! The key is `INTEGRATION_ENCRYPTION_KEY`, 32 bytes in base64url. Values written by the
//! Deno functions decrypt here unchanged, and the other way round (see the test vector).

use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE, URL_SAFE_NO_PAD};
use ring::aead::{AES_256_GCM, Aad, LessSafeKey, NONCE_LEN, Nonce, UnboundKey};
use ring::rand::{SecureRandom, SystemRandom};
use ring::{digest, hmac};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

pub const CIPHER_VERSION: &str = "AES-256-GCM-v1";

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum CryptoError {
    #[error("INTEGRATION_ENCRYPTION_KEY_MUST_BE_32_BYTES")]
    KeyLength,
    #[error("INVALID_ENCRYPTED_PAYLOAD")]
    InvalidPayload,
    #[error("UNSUPPORTED_CIPHER_VERSION")]
    UnsupportedVersion,
    #[error("DECRYPTION_FAILED")]
    DecryptionFailed,
    #[error("ENCRYPTION_FAILED")]
    EncryptionFailed,
}

#[derive(Serialize, Deserialize)]
struct CipherEnvelope {
    version: String,
    iv: String,
    ciphertext: String,
}

/// The integration secret key, parsed once at start-up.
#[derive(Clone)]
pub struct SecretCipher {
    key: std::sync::Arc<LessSafeKey>,
}

impl std::fmt::Debug for SecretCipher {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SecretCipher(..)")
    }
}

impl SecretCipher {
    pub fn from_base64url(encoded: &str) -> Result<Self, CryptoError> {
        let raw = decode_base64url(encoded).map_err(|_| CryptoError::KeyLength)?;
        if raw.len() != 32 {
            return Err(CryptoError::KeyLength);
        }
        let unbound = UnboundKey::new(&AES_256_GCM, &raw).map_err(|_| CryptoError::KeyLength)?;
        Ok(Self {
            key: std::sync::Arc::new(LessSafeKey::new(unbound)),
        })
    }

    /// Encrypts a JSON value and returns the `\x…` bytea literal stored in Postgres.
    pub fn encrypt_json<T: Serialize>(&self, value: &T) -> Result<String, CryptoError> {
        Ok(format!(
            "\\x{}",
            hex::encode(self.encrypt_json_bytes(value)?)
        ))
    }

    /// The envelope bytes themselves, for binding to a `bytea` column.
    pub fn encrypt_json_bytes<T: Serialize>(&self, value: &T) -> Result<Vec<u8>, CryptoError> {
        let mut iv = [0_u8; NONCE_LEN];
        SystemRandom::new()
            .fill(&mut iv)
            .map_err(|_| CryptoError::EncryptionFailed)?;
        self.envelope_with_iv(value, iv)
    }

    #[cfg(test)]
    fn encrypt_json_with_iv<T: Serialize>(
        &self,
        value: &T,
        iv: [u8; NONCE_LEN],
    ) -> Result<String, CryptoError> {
        Ok(format!(
            "\\x{}",
            hex::encode(self.envelope_with_iv(value, iv)?)
        ))
    }

    fn envelope_with_iv<T: Serialize>(
        &self,
        value: &T,
        iv: [u8; NONCE_LEN],
    ) -> Result<Vec<u8>, CryptoError> {
        let mut buffer = serde_json::to_vec(value).map_err(|_| CryptoError::EncryptionFailed)?;
        self.key
            .seal_in_place_append_tag(Nonce::assume_unique_for_key(iv), Aad::empty(), &mut buffer)
            .map_err(|_| CryptoError::EncryptionFailed)?;
        let envelope = CipherEnvelope {
            version: CIPHER_VERSION.to_owned(),
            iv: base64url(&iv),
            ciphertext: base64url(&buffer),
        };
        serde_json::to_vec(&envelope).map_err(|_| CryptoError::EncryptionFailed)
    }

    /// Accepts the `\x…` text form, raw envelope bytes, or base64url, like the Deno code.
    pub fn decrypt_json<T: DeserializeOwned>(&self, input: &[u8]) -> Result<T, CryptoError> {
        let bytes = parse_bytea(input)?;
        let envelope: CipherEnvelope =
            serde_json::from_slice(&bytes).map_err(|_| CryptoError::InvalidPayload)?;
        if envelope.version != CIPHER_VERSION {
            return Err(CryptoError::UnsupportedVersion);
        }
        let iv = decode_base64url(&envelope.iv).map_err(|_| CryptoError::InvalidPayload)?;
        let nonce =
            Nonce::try_assume_unique_for_key(&iv).map_err(|_| CryptoError::InvalidPayload)?;
        let mut buffer =
            decode_base64url(&envelope.ciphertext).map_err(|_| CryptoError::InvalidPayload)?;
        let plaintext = self
            .key
            .open_in_place(nonce, Aad::empty(), &mut buffer)
            .map_err(|_| CryptoError::DecryptionFailed)?;
        serde_json::from_slice(plaintext).map_err(|_| CryptoError::InvalidPayload)
    }
}

fn parse_bytea(input: &[u8]) -> Result<Vec<u8>, CryptoError> {
    if let Some(hex_part) = input.strip_prefix(b"\\x") {
        return hex::decode(hex_part).map_err(|_| CryptoError::InvalidPayload);
    }
    if input.first() == Some(&b'{') {
        return Ok(input.to_vec());
    }
    let text = std::str::from_utf8(input).map_err(|_| CryptoError::InvalidPayload)?;
    decode_base64url(text).map_err(|_| CryptoError::InvalidPayload)
}

/// Standard base64 with padding (S3 checksum headers, Basic auth).
pub fn base64_standard(bytes: &[u8]) -> String {
    STANDARD.encode(bytes)
}

/// `Buffer.from(text, 'base64')`: standard or url-safe alphabet, padding optional,
/// characters outside the alphabet skipped.
pub fn decode_base64_lenient(value: &str) -> Result<Vec<u8>, base64::DecodeError> {
    let cleaned: String = value
        .chars()
        .filter_map(|c| match c {
            '-' => Some('+'),
            '_' => Some('/'),
            c if c.is_ascii_alphanumeric() || c == '+' || c == '/' => Some(c),
            _ => None,
        })
        .collect();
    base64::engine::general_purpose::STANDARD_NO_PAD.decode(cleaned)
}

pub fn base64url(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Decodes base64url with or without padding (the Deno helper pads before decoding).
pub fn decode_base64url(value: &str) -> Result<Vec<u8>, base64::DecodeError> {
    let trimmed = value.trim();
    if trimmed.ends_with('=') {
        URL_SAFE.decode(trimmed)
    } else {
        URL_SAFE_NO_PAD.decode(trimmed)
    }
}

pub fn random_bytes(size: usize) -> Vec<u8> {
    let mut bytes = vec![0_u8; size];
    // SystemRandom only fails when the OS RNG is unavailable, which is unrecoverable.
    #[allow(clippy::expect_used)]
    SystemRandom::new()
        .fill(&mut bytes)
        .expect("operating system random source");
    bytes
}

pub fn random_base64url(size: usize) -> String {
    base64url(&random_bytes(size))
}

pub fn sha256_base64url(value: &str) -> String {
    base64url(digest::digest(&digest::SHA256, value.as_bytes()).as_ref())
}

pub fn sha256_hex(value: &[u8]) -> String {
    hex::encode(digest::digest(&digest::SHA256, value).as_ref())
}

pub fn hmac_sha256_hex(secret: &[u8], value: &[u8]) -> String {
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret);
    hex::encode(hmac::sign(&key, value).as_ref())
}

/// Length-hiding comparison, same contract as `constantTimeEqual` in crypto.ts.
pub fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    let mut mismatch = left.len() ^ right.len();
    for index in 0..left.len().max(right.len()) {
        let a = left.get(index).copied().unwrap_or(0);
        let b = right.get(index).copied().unwrap_or(0);
        mismatch |= usize::from(a ^ b);
    }
    mismatch == 0
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    // Produced by WebCrypto (the API Deno uses) with key bytes 1..=32 and IV bytes 200..=211.
    const KEY: &str = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA";
    const DENO_BYTEA: &str = "\\x7b2276657273696f6e223a224145532d3235362d47434d2d7631222c226976223a22794d6e4b79387a4e7a735f5130644c54222c2263697068657274657874223a22345f5f33764d58695f75754c5678423844736465474d316945436b744b4864422d374f376b684e6532694d547033704c5778412d32525875464f3667513166714c41317031757352564a484f364f6359317234314645476c59347830616c6d384d37513968426b773361384476587359666637394c62777766566850576d61464867227d";

    fn expected() -> Value {
        json!({"access_token": "tok-123", "nested": {"n": 1, "ok": true}, "unicode": "நன்றி"})
    }

    #[test]
    fn decrypts_a_value_written_by_the_deno_functions() {
        let cipher = SecretCipher::from_base64url(KEY).unwrap();
        let value: Value = cipher.decrypt_json(DENO_BYTEA.as_bytes()).unwrap();
        assert_eq!(value, expected());
    }

    #[test]
    fn encrypts_byte_for_byte_like_deno_with_the_same_iv() {
        let cipher = SecretCipher::from_base64url(KEY).unwrap();
        let iv: [u8; 12] = std::array::from_fn(|index| 200 + index as u8);
        // serde_json::Map sorts keys; the vector's keys were written in that order.
        let written = cipher.encrypt_json_with_iv(&expected(), iv).unwrap();
        assert_eq!(written, DENO_BYTEA);
    }

    #[test]
    fn round_trips_with_a_random_iv() {
        let cipher = SecretCipher::from_base64url(KEY).unwrap();
        let written = cipher.encrypt_json(&json!({"a": "b"})).unwrap();
        let value: Value = cipher.decrypt_json(written.as_bytes()).unwrap();
        assert_eq!(value, json!({"a": "b"}));
    }

    #[test]
    fn rejects_a_short_key_and_a_tampered_ciphertext() {
        assert_eq!(
            SecretCipher::from_base64url("AQID").unwrap_err(),
            CryptoError::KeyLength
        );
        let cipher = SecretCipher::from_base64url(KEY).unwrap();
        let mut tampered = DENO_BYTEA.to_owned();
        tampered.replace_range(tampered.len() - 10..tampered.len() - 8, "41");
        assert!(cipher.decrypt_json::<Value>(tampered.as_bytes()).is_err());
    }

    #[test]
    fn hashes_match_webcrypto() {
        assert_eq!(
            hmac_sha256_hex(b"secret", b"payload"),
            "b82fcb791acec57859b989b430a826488ce2e479fdf92326bd0a2e8375a42ba4"
        );
        assert_eq!(
            sha256_base64url("hello"),
            "LPJNul-wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ"
        );
    }

    #[test]
    fn constant_time_eq_handles_length_differences() {
        assert!(constant_time_eq(b"abc", b"abc"));
        assert!(!constant_time_eq(b"abc", b"abd"));
        assert!(!constant_time_eq(b"abc", b"abcd"));
        assert!(!constant_time_eq(b"", b"a"));
    }
}
