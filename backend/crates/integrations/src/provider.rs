//! The error every provider adapter returns: a stable code the CRM stores and shows,
//! never the provider's own text, plus whether trying again later can help.

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{code}")]
pub struct ProviderError {
    pub code: String,
    pub retryable: bool,
}

impl ProviderError {
    pub fn new(code: impl Into<String>, retryable: bool) -> Self {
        Self {
            code: code.into(),
            retryable,
        }
    }

    pub fn permanent(code: impl Into<String>) -> Self {
        Self::new(code, false)
    }

    pub fn retryable(code: impl Into<String>) -> Self {
        Self::new(code, true)
    }
}

/// Only upper-case codes are stored; anything else becomes `fallback`.
pub fn safe_code(code: &str, fallback: &str) -> String {
    let valid = (3..=100).contains(&code.len())
        && code
            .bytes()
            .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_');
    if valid {
        code.to_owned()
    } else {
        fallback.to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_only_stable_codes() {
        assert_eq!(safe_code("DRIP_SMS_REJECTED", "X_Y"), "DRIP_SMS_REJECTED");
        assert_eq!(
            safe_code("network down", "DRIP_SEND_RETRY"),
            "DRIP_SEND_RETRY"
        );
        assert_eq!(safe_code("AB", "DRIP_SEND_RETRY"), "DRIP_SEND_RETRY");
    }
}
