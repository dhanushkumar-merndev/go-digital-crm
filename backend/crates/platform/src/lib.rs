//! Shared building blocks for every Rust service: configuration, the JSON response
//! envelope the Edge Functions used, the connector-secret cipher, and logging setup.

pub mod config;
pub mod crypto;
pub mod email;
pub mod envelope;
pub mod net;
pub mod outbound;
pub mod s3;
pub mod telemetry;

pub use envelope::{ApiError, ApiResult, RequestId};
