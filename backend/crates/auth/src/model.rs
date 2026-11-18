//! Rows of the `auth` schema and the JSON shapes GoTrue returned for them.

use chrono::{DateTime, Utc};
use serde_json::{Map, Value, json};
use sqlx::FromRow;
use uuid::Uuid;

pub const USER_COLUMNS: &str = "id, email, encrypted_password, email_confirmed_at, invited_at, \
    confirmation_sent_at, recovery_sent_at, last_sign_in_at, raw_app_meta_data, \
    raw_user_meta_data, created_at, updated_at, phone, confirmed_at, banned_until, deleted_at, \
    is_anonymous";

#[derive(Debug, Clone, FromRow)]
pub struct UserRow {
    pub id: Uuid,
    pub email: Option<String>,
    pub encrypted_password: Option<String>,
    pub email_confirmed_at: Option<DateTime<Utc>>,
    pub invited_at: Option<DateTime<Utc>>,
    pub confirmation_sent_at: Option<DateTime<Utc>>,
    pub recovery_sent_at: Option<DateTime<Utc>>,
    pub last_sign_in_at: Option<DateTime<Utc>>,
    pub raw_app_meta_data: Option<Value>,
    pub raw_user_meta_data: Option<Value>,
    pub created_at: Option<DateTime<Utc>>,
    pub updated_at: Option<DateTime<Utc>>,
    pub phone: Option<String>,
    pub confirmed_at: Option<DateTime<Utc>>,
    pub banned_until: Option<DateTime<Utc>>,
    pub deleted_at: Option<DateTime<Utc>>,
    pub is_anonymous: bool,
}

impl UserRow {
    pub fn is_banned(&self, now: DateTime<Utc>) -> bool {
        self.banned_until.is_some_and(|until| until > now)
    }

    pub fn app_metadata(&self) -> Value {
        self.raw_app_meta_data
            .clone()
            .unwrap_or_else(|| json!({"provider": "email", "providers": ["email"]}))
    }

    pub fn user_metadata(&self) -> Value {
        self.raw_user_meta_data.clone().unwrap_or_else(|| json!({}))
    }
}

#[derive(Debug, Clone, FromRow)]
pub struct IdentityRow {
    pub id: Uuid,
    pub provider_id: String,
    pub user_id: Uuid,
    pub identity_data: Value,
    pub provider: String,
    pub last_sign_in_at: Option<DateTime<Utc>>,
    pub created_at: Option<DateTime<Utc>>,
    pub updated_at: Option<DateTime<Utc>>,
    pub email: Option<String>,
}

#[derive(Debug, Clone, FromRow)]
pub struct FactorRow {
    pub id: Uuid,
    pub user_id: Uuid,
    pub friendly_name: Option<String>,
    pub factor_type: String,
    pub status: String,
    pub secret: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub last_challenged_at: Option<DateTime<Utc>>,
}

pub const FACTOR_COLUMNS: &str = "id, user_id, friendly_name, factor_type::text as factor_type, \
    status::text as status, secret, created_at, updated_at, last_challenged_at";

fn time(value: Option<DateTime<Utc>>) -> Value {
    value.map_or(Value::Null, |at| {
        Value::String(at.to_rfc3339_opts(chrono::SecondsFormat::Micros, true))
    })
}

pub fn factor_json(factor: &FactorRow) -> Value {
    json!({
        "id": factor.id,
        "friendly_name": factor.friendly_name,
        "factor_type": factor.factor_type,
        "status": factor.status,
        "created_at": time(Some(factor.created_at)),
        "updated_at": time(Some(factor.updated_at)),
        "last_challenged_at": time(factor.last_challenged_at),
    })
}

pub fn identity_json(identity: &IdentityRow) -> Value {
    json!({
        "identity_id": identity.id,
        "id": identity.provider_id,
        "user_id": identity.user_id,
        "identity_data": identity.identity_data,
        "provider": identity.provider,
        "last_sign_in_at": time(identity.last_sign_in_at),
        "created_at": time(identity.created_at),
        "updated_at": time(identity.updated_at),
        "email": identity.email,
    })
}

/// GoTrue's user object. `factors` is omitted when the user has none, as GoTrue did.
pub fn user_json(user: &UserRow, identities: &[IdentityRow], factors: &[FactorRow]) -> Value {
    let mut object = Map::new();
    object.insert("id".into(), json!(user.id));
    object.insert("aud".into(), json!("authenticated"));
    object.insert("role".into(), json!("authenticated"));
    object.insert(
        "email".into(),
        json!(user.email.clone().unwrap_or_default()),
    );
    object.insert("email_confirmed_at".into(), time(user.email_confirmed_at));
    object.insert(
        "phone".into(),
        json!(user.phone.clone().unwrap_or_default()),
    );
    object.insert("confirmed_at".into(), time(user.confirmed_at));
    if user.invited_at.is_some() {
        object.insert("invited_at".into(), time(user.invited_at));
    }
    if user.confirmation_sent_at.is_some() {
        object.insert(
            "confirmation_sent_at".into(),
            time(user.confirmation_sent_at),
        );
    }
    if user.recovery_sent_at.is_some() {
        object.insert("recovery_sent_at".into(), time(user.recovery_sent_at));
    }
    object.insert("last_sign_in_at".into(), time(user.last_sign_in_at));
    object.insert("app_metadata".into(), user.app_metadata());
    object.insert("user_metadata".into(), user.user_metadata());
    object.insert(
        "identities".into(),
        Value::Array(identities.iter().map(identity_json).collect()),
    );
    object.insert("created_at".into(), time(user.created_at));
    object.insert("updated_at".into(), time(user.updated_at));
    object.insert("is_anonymous".into(), json!(user.is_anonymous));
    if !factors.is_empty() {
        object.insert(
            "factors".into(),
            Value::Array(factors.iter().map(factor_json).collect()),
        );
    }
    if user.banned_until.is_some() {
        object.insert("banned_until".into(), time(user.banned_until));
    }
    Value::Object(object)
}

/// The access token payload, as GoTrue issued it.
#[allow(clippy::too_many_arguments)]
pub fn access_claims(
    issuer: &str,
    user: &UserRow,
    session_id: Uuid,
    aal: &str,
    amr: Value,
    issued_at: i64,
    expires_at: i64,
) -> Value {
    json!({
        "iss": issuer,
        "sub": user.id,
        "aud": "authenticated",
        "exp": expires_at,
        "iat": issued_at,
        "email": user.email.clone().unwrap_or_default(),
        "phone": user.phone.clone().unwrap_or_default(),
        "app_metadata": user.app_metadata(),
        "user_metadata": user.user_metadata(),
        "role": "authenticated",
        "aal": aal,
        "amr": amr,
        "session_id": session_id,
        "is_anonymous": user.is_anonymous,
    })
}
