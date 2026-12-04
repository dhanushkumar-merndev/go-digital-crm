//! RFC 6238 TOTP (SHA-1, 6 digits, 30 s), as GoTrue used. Secrets are stored in
//! `auth.mfa_factors.secret` as unpadded base32, so factors enrolled on the hosted stack
//! keep working without re-enrolment.

use ring::hmac;

pub const PERIOD_SECONDS: i64 = 30;
pub const DIGITS: u32 = 6;
/// Accept the previous and next step too (clock skew), like GoTrue's skew of 1.
pub const SKEW_STEPS: i64 = 1;

const ALPHABET: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

pub fn base32_encode(bytes: &[u8]) -> String {
    let mut output = String::with_capacity(bytes.len().div_ceil(5) * 8);
    let mut buffer: u32 = 0;
    let mut bits = 0;
    for &byte in bytes {
        buffer = (buffer << 8) | u32::from(byte);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            output.push(char::from(ALPHABET[((buffer >> bits) & 31) as usize]));
        }
    }
    if bits > 0 {
        output.push(char::from(ALPHABET[((buffer << (5 - bits)) & 31) as usize]));
    }
    output
}

pub fn base32_decode(input: &str) -> Option<Vec<u8>> {
    let mut output = Vec::with_capacity(input.len() * 5 / 8);
    let mut buffer: u32 = 0;
    let mut bits = 0;
    for character in input.chars().filter(|c| *c != '=' && !c.is_whitespace()) {
        let value = ALPHABET
            .iter()
            .position(|&a| char::from(a) == character.to_ascii_uppercase())?;
        buffer = (buffer << 5) | value as u32;
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            output.push(((buffer >> bits) & 0xff) as u8);
        }
    }
    Some(output)
}

/// 20 random bytes, base32: 32 characters, the same length GoTrue generated.
pub fn generate_secret() -> String {
    base32_encode(&platform::crypto::random_bytes(20))
}

pub fn code_at(secret: &[u8], step: i64) -> u32 {
    let key = hmac::Key::new(hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, secret);
    let digest = hmac::sign(&key, &step.to_be_bytes());
    let bytes = digest.as_ref();
    let offset = usize::from(bytes[bytes.len() - 1] & 0x0f);
    let value = (u32::from(bytes[offset] & 0x7f) << 24)
        | (u32::from(bytes[offset + 1]) << 16)
        | (u32::from(bytes[offset + 2]) << 8)
        | u32::from(bytes[offset + 3]);
    value % 10_u32.pow(DIGITS)
}

/// Checks a submitted code against the secret at `now_unix`, within the skew window.
pub fn verify(secret_base32: &str, code: &str, now_unix: i64) -> bool {
    matched_step(secret_base32, code, now_unix).is_some()
}

/// The time step the code belongs to, if it is valid within the skew window. Stored after a
/// successful verify, so the same code cannot be used twice.
pub fn matched_step(secret_base32: &str, code: &str, now_unix: i64) -> Option<i64> {
    let code = code.trim();
    if code.len() != DIGITS as usize || !code.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let submitted = code.parse::<u32>().ok()?;
    let secret = base32_decode(secret_base32)?;
    let step = now_unix.div_euclid(PERIOD_SECONDS);
    let mut matched = None;
    for offset in -SKEW_STEPS..=SKEW_STEPS {
        // Every step is computed, so timing does not reveal which one matched.
        if code_at(&secret, step + offset) == submitted {
            matched = Some(step + offset);
        }
    }
    matched
}

/// `otpauth://` URI for authenticator apps, in GoTrue's parameter order.
pub fn otpauth_uri(issuer: &str, account: &str, secret: &str) -> String {
    let label = format!("{issuer}:{account}");
    let mut uri = url::Url::parse("otpauth://totp/").unwrap_or_else(|_| unreachable!());
    uri.set_path(&label);
    uri.query_pairs_mut()
        .append_pair("algorithm", "SHA1")
        .append_pair("digits", &DIGITS.to_string())
        .append_pair("issuer", issuer)
        .append_pair("period", &PERIOD_SECONDS.to_string())
        .append_pair("secret", secret);
    uri.to_string()
}

/// QR code as bare SVG markup (auth-js prefixes the `data:` scheme itself).
/// The enrolment QR as a `data:` URL, the form GoTrue answers with: the web and mobile apps
/// put it straight into an image's `src`. Raw SVG markup there shows a broken image.
pub fn qr_svg(uri: &str) -> Option<String> {
    use base64::Engine as _;
    let code = qrcode::QrCode::new(uri.as_bytes()).ok()?;
    let svg = code
        .render::<qrcode::render::svg::Color<'_>>()
        .min_dimensions(200, 200)
        .quiet_zone(true)
        .build();
    Some(format!(
        "data:image/svg+xml;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(svg)
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    // RFC 6238 appendix B, SHA-1 secret "12345678901234567890", truncated to 6 digits.
    #[test]
    fn matches_rfc_6238_vectors() {
        let secret = b"12345678901234567890";
        assert_eq!(code_at(secret, 59 / 30), 287_082);
        assert_eq!(code_at(secret, 1_111_111_109 / 30), 81_804);
        assert_eq!(code_at(secret, 1_234_567_890 / 30), 5_924);
        assert_eq!(code_at(secret, 2_000_000_000 / 30), 279_037);
    }

    #[test]
    fn base32_round_trips_and_matches_known_value() {
        assert_eq!(
            base32_encode(b"12345678901234567890"),
            "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
        );
        let bytes = base32_decode("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ").unwrap();
        assert_eq!(bytes, b"12345678901234567890");
        assert_eq!(generate_secret().len(), 32);
    }

    #[test]
    fn verify_accepts_one_step_of_skew_only() {
        let secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
        let now = 1_234_567_890;
        assert!(verify(secret, "005924", now));
        assert!(verify(secret, "005924", now + 30));
        assert!(!verify(secret, "005924", now + 90));
        assert!(!verify(secret, "5924", now));
        assert!(!verify(secret, "00592a", now));
    }

    #[test]
    fn builds_uri_and_svg() {
        let uri = otpauth_uri("Go Digital CRM", "a@b.c", "ABC");
        assert!(uri.starts_with("otpauth://totp/Go%20Digital%20CRM:a@b.c?algorithm=SHA1"));
        use base64::Engine as _;
        let qr = qr_svg(&uri).unwrap();
        let svg = qr
            .strip_prefix("data:image/svg+xml;base64,")
            .expect("data url");
        let svg = base64::engine::general_purpose::STANDARD
            .decode(svg)
            .unwrap();
        assert!(String::from_utf8(svg).unwrap().contains("<svg"));
    }
}
