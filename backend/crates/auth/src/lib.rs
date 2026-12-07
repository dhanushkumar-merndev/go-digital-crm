//! Supabase-compatible auth (`/auth/v1`) on the existing `auth` schema.

pub mod error;
pub mod keys;
pub mod mail;
pub mod model;
pub mod routes;
pub mod service;
pub mod totp;

pub use routes::{AuthState, Limiter, bearer, client_info, router};
pub use service::{AuthConfig, AuthService, PreparedInvite};
