//! Database errors in the shape and with the HTTP statuses PostgREST used, so the web
//! and mobile error handling (`transient-error.ts`, `version-conflict.ts`, the `PT409`
//! conflict path) sees exactly what it saw before.

use axum::http::StatusCode;
use serde::Serialize;

use crate::DbRole;

/// `{ "code", "details", "hint", "message" }`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct PgErrorBody {
    pub code: String,
    pub details: Option<String>,
    pub hint: Option<String>,
    pub message: String,
}

impl PgErrorBody {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_owned(),
            details: None,
            hint: None,
            message: message.into(),
        }
    }
}

/// PostgREST's SQLSTATE to HTTP status table.
pub fn status_for_sqlstate(code: &str, role: DbRole) -> StatusCode {
    // PTnnn: the function chose the HTTP status itself (used for PT409 conflicts).
    if let Some(digits) = code.strip_prefix("PT")
        && let Ok(value) = digits.parse::<u16>()
        && let Ok(status) = StatusCode::from_u16(value)
    {
        return status;
    }
    let class = code.get(..2).unwrap_or("");
    match code {
        "23503" | "23505" => return StatusCode::CONFLICT,
        "25006" => return StatusCode::METHOD_NOT_ALLOWED,
        "P0001" => return StatusCode::BAD_REQUEST,
        // no_data_found: functions raise it for a record that is missing or outside the
        // caller's scope (LEAD_NOT_FOUND and ~200 more). PostgREST let it fall into the P0
        // class as a 500, which the web client retries as transient and monitoring counts
        // as a server fault. It is an answer, not a failure.
        "P0002" => return StatusCode::NOT_FOUND,
        "42883" | "42P01" => return StatusCode::NOT_FOUND,
        "42P17" => return StatusCode::INTERNAL_SERVER_ERROR,
        "53400" => return StatusCode::INTERNAL_SERVER_ERROR,
        "42501" => {
            return if role == DbRole::Anon {
                StatusCode::UNAUTHORIZED
            } else {
                StatusCode::FORBIDDEN
            };
        }
        _ => {}
    }
    match class {
        "08" | "53" => StatusCode::SERVICE_UNAVAILABLE,
        "09" | "25" | "2D" | "38" | "39" | "3B" | "40" | "54" | "55" | "57" | "58" | "F0"
        | "HV" | "P0" | "XX" => StatusCode::INTERNAL_SERVER_ERROR,
        "0L" | "0P" | "28" => StatusCode::FORBIDDEN,
        "22" | "23" | "42" => StatusCode::BAD_REQUEST,
        _ => StatusCode::BAD_REQUEST,
    }
}

/// Converts a sqlx error into the PostgREST status and body. Pool and network failures
/// become the transient codes the web client retries once.
pub fn map_sqlx_error(error: &sqlx::Error, role: DbRole) -> (StatusCode, PgErrorBody) {
    match error {
        sqlx::Error::Database(db_error) => {
            let code = db_error
                .code()
                .map(|code| code.into_owned())
                .unwrap_or_else(|| "XX000".into());
            let pg = db_error.try_downcast_ref::<sqlx::postgres::PgDatabaseError>();
            let body = PgErrorBody {
                code: code.clone(),
                details: pg.and_then(|pg| pg.detail()).map(str::to_owned),
                hint: pg.and_then(|pg| pg.hint()).map(str::to_owned),
                message: db_error.message().to_owned(),
            };
            (status_for_sqlstate(&code, role), body)
        }
        sqlx::Error::PoolTimedOut => (
            StatusCode::SERVICE_UNAVAILABLE,
            PgErrorBody::new(
                "PGRST003",
                "Timed out acquiring connection from connection pool.",
            ),
        ),
        sqlx::Error::Io(_) | sqlx::Error::PoolClosed | sqlx::Error::WorkerCrashed => {
            tracing::warn!(%error, "database connection error");
            (
                StatusCode::SERVICE_UNAVAILABLE,
                PgErrorBody::new(
                    "PGRST000",
                    "Database connection error. Retrying the connection.",
                ),
            )
        }
        other => {
            tracing::error!(error = %other, "unexpected database error");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                PgErrorBody::new("XX000", "Internal database error."),
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_statuses_the_web_client_depends_on() {
        assert_eq!(
            status_for_sqlstate("PT409", DbRole::Authenticated),
            StatusCode::CONFLICT
        );
        assert_eq!(
            status_for_sqlstate("P0001", DbRole::Authenticated),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            status_for_sqlstate("P0002", DbRole::Authenticated),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            status_for_sqlstate("P0003", DbRole::Authenticated),
            StatusCode::INTERNAL_SERVER_ERROR
        );
        assert_eq!(
            status_for_sqlstate("42501", DbRole::Anon),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            status_for_sqlstate("42501", DbRole::Authenticated),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            status_for_sqlstate("23505", DbRole::Authenticated),
            StatusCode::CONFLICT
        );
        assert_eq!(
            status_for_sqlstate("57014", DbRole::Authenticated),
            StatusCode::INTERNAL_SERVER_ERROR
        );
        assert_eq!(
            status_for_sqlstate("08006", DbRole::Authenticated),
            StatusCode::SERVICE_UNAVAILABLE
        );
        assert_eq!(
            status_for_sqlstate("22023", DbRole::Authenticated),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            status_for_sqlstate("42883", DbRole::Authenticated),
            StatusCode::NOT_FOUND
        );
    }
}
