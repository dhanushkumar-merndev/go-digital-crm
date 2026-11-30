//! Lead intake from inside the CRM and the auto-call dialer: `lead-ingest` (one manual
//! lead), `lead-bulk-import` (a CSV of up to 250 rows, imported by the `lead-bulk-import`
//! job) and `auto-call-dispatch` (dials the next queued lead for every idle telecaller
//! with Auto call on). AI agent calls go to our own voice server; keypad IVR calls ran on
//! PIOPIY, which the Rust backend does not carry, so such a job is failed and the dialer
//! paused with `PIOPIY_NOT_CONNECTED`, exactly as the TS did with no PIOPIY connection.

use axum::http::StatusCode;
use axum::response::Response;
use db::DbRole;
use fancy_regex::Regex;
use integrations::voice::{self, StartCall, VoiceConfig, VoiceError};
use serde_json::{Map, Value, json};
use std::sync::LazyLock;

use crate::check::{self, Checked, Invalid};
use crate::kit::{self, auth_user, fail, json_body, ok, post_only, raw_request_id, service_rpc};
use crate::{FnRequest, FnState, Registry};

pub fn register(registry: &mut Registry) {
    registry.register("lead-ingest", kit::handler(lead_ingest));
    registry.register("lead-bulk-import", kit::handler(lead_bulk_import));
    registry.register("auto-call-dispatch", kit::handler(auto_call_dispatch));
}

pub(crate) const LEAD_SOURCES: &[&str] = &[
    "Facebook",
    "Instagram",
    "Google Ads",
    "Website",
    "WhatsApp Business",
    "CarWale",
    "CarDekho",
    "Justdial",
    "IndiaMART",
    "Manual",
    "Walk-in",
    "Tele-in",
    "Other",
];

// ------------------------------------------------------------------ lead-ingest

struct IngestInput {
    organization_id: String,
    branch_id: String,
    team_id: Option<String>,
    source: String,
    source_detail: Option<String>,
    campaign: Option<String>,
    customer_name: String,
    phone: String,
    email: Option<String>,
    interested_model: Option<String>,
}

/// `z.email().optional()`: no trim, so surrounding spaces fail.
fn optional_email(object: &Map<String, Value>, key: &str) -> Checked<Option<String>> {
    match object.get(key) {
        None => Ok(None),
        Some(value) => {
            let email = value.as_str().ok_or(Invalid)?;
            check::is_email(email)
                .then(|| Some(email.to_owned()))
                .ok_or(Invalid)
        }
    }
}

/// `z.uuid().optional()`: present must be a uuid; null fails.
fn optional_uuid(object: &Map<String, Value>, key: &str) -> Checked<Option<String>> {
    object.get(key).map(check::uuid).transpose()
}

fn ingest_input(body: &Value) -> Checked<IngestInput> {
    let object = check::object(body)?;
    Ok(IngestInput {
        organization_id: check::uuid_field(object, "organization_id")?,
        branch_id: check::uuid_field(object, "branch_id")?,
        team_id: optional_uuid(object, "team_id")?,
        source: check::one_of(object, "source", LEAD_SOURCES)?,
        source_detail: check::optional_string(object, "source_detail", true, 0, 200)?,
        campaign: check::optional_string(object, "campaign", true, 0, 200)?,
        customer_name: check::string_field(object, "customer_name", true, 2, 160)?,
        phone: check::string_field(object, "phone", true, 7, 24)?,
        email: optional_email(object, "email")?,
        interested_model: check::optional_string(object, "interested_model", true, 0, 160)?,
    })
}

async fn lead_ingest(state: FnState, request: FnRequest) -> Response {
    let request_id = raw_request_id(&request.headers);
    if let Some(response) = post_only(&request, &request_id) {
        return response;
    }
    let failed = || {
        fail(
            "LEAD_INGEST_FAILED",
            "The lead could not be ingested. Use the reference ID when contacting support.",
            StatusCode::INTERNAL_SERVER_ERROR,
            &request_id,
        )
    };
    if auth_user(&state, &request).await.is_none() {
        return fail(
            "UNAUTHENTICATED",
            "Authentication is required.",
            StatusCode::UNAUTHORIZED,
            &request_id,
        );
    }
    let Some(body) = json_body(&request.body) else {
        return failed();
    };
    let Ok(input) = ingest_input(&body) else {
        return fail(
            "INVALID_PAYLOAD",
            "Lead data is incomplete or invalid.",
            StatusCode::UNPROCESSABLE_ENTITY,
            &request_id,
        );
    };
    let created = kit::rpc(
        &state,
        &request,
        "create_lead",
        json!({
            "target_organization_id": input.organization_id,
            "target_branch_id": input.branch_id,
            "target_team_id": input.team_id,
            "lead_source": input.source,
            "lead_customer_name": input.customer_name,
            "lead_phone": input.phone,
            "lead_email": input.email,
            "lead_source_detail": input.source_detail,
            "lead_campaign": input.campaign,
            "lead_interested_model": input.interested_model,
        }),
    )
    .await;
    match created {
        Ok(lead_id) => ok(
            json!({ "lead_id": lead_id }),
            StatusCode::CREATED,
            &request_id,
        ),
        Err(error) if error.message.contains("PERMISSION_DENIED") => fail(
            "PERMISSION_DENIED",
            "You cannot create leads in this organization.",
            StatusCode::FORBIDDEN,
            &request_id,
        ),
        Err(_) => failed(),
    }
}

// ------------------------------------------------------------------ lead-bulk-import

/// `.strict()`: every key must be one the schema names.
fn strict(object: &Map<String, Value>, keys: &[&str]) -> Checked<()> {
    object
        .keys()
        .all(|key| keys.contains(&key.as_str()))
        .then_some(())
        .ok_or(Invalid)
}

const ROW_KEYS: &[&str] = &[
    "customer_name",
    "phone",
    "email",
    "source",
    "source_detail",
    "campaign",
    "interested_model",
];

/// One parsed row, trimmed, as zod hands it to the RPC.
fn bulk_row(value: &Value) -> Checked<Value> {
    let row = check::object(value)?;
    strict(row, ROW_KEYS)?;
    let email = check::required(row, "email")?.as_str().ok_or(Invalid)?;
    if !email.is_empty() && !(check::is_email(email) && check::js_len(email) <= 320) {
        return Err(Invalid);
    }
    Ok(json!({
        "customer_name": check::string_field(row, "customer_name", true, 2, 160)?,
        "phone": check::string_field(row, "phone", true, 7, 24)?,
        "email": email,
        "source": check::one_of(row, "source", LEAD_SOURCES)?,
        "source_detail": check::string_field(row, "source_detail", true, 0, 200)?,
        "campaign": check::string_field(row, "campaign", true, 0, 200)?,
        "interested_model": check::string_field(row, "interested_model", true, 0, 160)?,
    }))
}

struct BulkInput {
    organization_id: String,
    branch_id: String,
    file_name: String,
    request_id: String,
    rows: Vec<Value>,
}

fn bulk_input(body: &Value) -> Checked<BulkInput> {
    let object = check::object(body)?;
    strict(
        object,
        &[
            "organization_id",
            "branch_id",
            "file_name",
            "request_id",
            "rows",
        ],
    )?;
    let organization_id = check::uuid_field(object, "organization_id")?;
    let branch_id = check::uuid_field(object, "branch_id")?;
    let file_name = check::string_field(object, "file_name", true, 1, 255)?;
    let request_id = check::uuid_field(object, "request_id")?;
    let rows = check::required(object, "rows")?.as_array().ok_or(Invalid)?;
    if rows.is_empty() || rows.len() > 250 {
        return Err(Invalid);
    }
    Ok(BulkInput {
        organization_id,
        branch_id,
        file_name,
        request_id,
        rows: rows.iter().map(bulk_row).collect::<Checked<_>>()?,
    })
}

/// `safeDatabaseCode`: only a code the database raised on purpose reaches the caller.
fn safe_database_code(message: &str) -> String {
    static CODE: LazyLock<Regex> = LazyLock::new(|| {
        check::pattern("(BULK_IMPORT_[A-Z0-9_]+|TELECALLER_BULK_IMPORT_REQUIRED)")
    });
    CODE.captures(message)
        .ok()
        .flatten()
        .and_then(|captures| captures.get(1))
        .map_or_else(
            || "BULK_IMPORT_REQUEST_FAILED".to_owned(),
            |code| code.as_str().to_owned(),
        )
}

async fn lead_bulk_import(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(response) = post_only(&request, &request_id) {
        return response;
    }
    // The TS caught every throw (a body that is not JSON included) as a queue failure.
    let not_queued = || {
        fail(
            "BULK_IMPORT_ENQUEUE_FAILED",
            "The import could not be queued. Retry with the same file.",
            StatusCode::SERVICE_UNAVAILABLE,
            &request_id,
        )
    };
    if auth_user(&state, &request).await.is_none() {
        return fail(
            "UNAUTHENTICATED",
            "Authentication is required.",
            StatusCode::UNAUTHORIZED,
            &request_id,
        );
    }
    let Some(body) = json_body(&request.body) else {
        return not_queued();
    };
    let Ok(input) = bulk_input(&body) else {
        return fail(
            "INVALID_BULK_IMPORT",
            "The CSV rows or import destination are invalid.",
            StatusCode::UNPROCESSABLE_ENTITY,
            &request_id,
        );
    };
    let requested = kit::rpc(
        &state,
        &request,
        "request_lead_bulk_import",
        json!({
            "target_organization_id": input.organization_id,
            "target_branch_id": input.branch_id,
            "target_file_name": input.file_name,
            "target_rows": input.rows,
            "target_request_id": input.request_id,
        }),
    )
    .await;
    let record = match requested {
        Ok(record) => record,
        Err(error) => {
            let code = safe_database_code(&error.message);
            let message = if code == "TELECALLER_BULK_IMPORT_REQUIRED" {
                "Only a Telecaller can import leads into My Leads."
            } else {
                "The import failed server validation."
            };
            let status = if code.contains("DENIED") || code.contains("REQUIRED") {
                StatusCode::FORBIDDEN
            } else {
                StatusCode::UNPROCESSABLE_ENTITY
            };
            return fail(&code, message, status, &request_id);
        }
    };
    let (Some(import_id), Some(status)) = (
        record.get("id").and_then(Value::as_str),
        record.get("status"),
    ) else {
        // `importRecord.status` on a null record threw.
        return not_queued();
    };
    let finished = matches!(status.as_str(), Some("COMPLETED" | "COMPLETED_WITH_ERRORS"));
    if !finished {
        let queued = match jobs::spec::find("lead-bulk-import") {
            Some(task) => jobs::Queue::new(state.db.clone())
                .enqueue(
                    task,
                    &json!({ "importId": import_id }),
                    Some(&format!("lead-bulk-import:{import_id}")),
                    None,
                )
                .await
                .ok(),
            None => None,
        };
        let Some(job_id) = queued else {
            let _ = kit::rpc(
                &state,
                &request,
                "mark_lead_bulk_import_enqueue_failed",
                json!({
                    "target_import_id": import_id,
                    "target_safe_error_code": "BULK_IMPORT_ENQUEUE_FAILED",
                }),
            )
            .await;
            return not_queued();
        };
        let _ = kit::rpc(
            &state,
            &request,
            "set_lead_bulk_import_trigger_run",
            json!({
                "target_import_id": import_id,
                "target_trigger_run_id": job_id.to_string(),
            }),
        )
        .await;
    }
    ok(record, StatusCode::ACCEPTED, &request_id)
}

// ------------------------------------------------------------------ auto calls

/// `dialNextAutoCalls`: claims the next lead for every idle telecaller with Auto call on
/// and dials it. Runs from the per-minute pass and again whenever a call ends, so the
/// queue moves on without waiting for the next minute.
pub(crate) async fn dial_next_auto_calls(
    state: &FnState,
    worker_id: &str,
    batch_size: i64,
) -> Result<Value, gateway::GatewayError> {
    let claimed = service_rpc(
        state,
        "claim_auto_call_jobs",
        json!({ "target_worker_id": worker_id, "target_batch_size": batch_size }),
    )
    .await?;
    let jobs = match claimed {
        Value::Array(jobs) => jobs,
        _ => Vec::new(),
    };
    let config = VoiceConfig::from_env();
    let mut results = Vec::with_capacity(jobs.len());
    for job in &jobs {
        let empty = Map::new();
        let job = job.as_object().unwrap_or(&empty);
        let job_id = job.get("job_id").cloned().unwrap_or(Value::Null);
        let outcome = dial_one(state, config.as_ref(), job).await;
        let dispatched = match outcome {
            Ok(provider_call_id) => service_rpc(
                state,
                "mark_auto_call_dispatched",
                json!({
                    "target_job_id": job_id,
                    "target_lease_token": job.get("lease_token"),
                    "target_provider_call_id": provider_call_id,
                }),
            )
            .await
            .map_err(|_| VoiceError {
                code: "AUTO_CALL_DISPATCH_FAILED",
                pause_dialer: false,
            }),
            Err(error) => Err(error),
        };
        match dispatched {
            Ok(_) => results.push(json!({ "job_id": job_id, "ok": true })),
            Err(error) => {
                let _ = service_rpc(
                    state,
                    "fail_auto_call_dispatch",
                    json!({
                        "target_job_id": job_id,
                        "target_lease_token": job.get("lease_token"),
                        "target_error_code": error.code,
                        "target_pause_dialer": error.pause_dialer,
                    }),
                )
                .await;
                results.push(json!({ "job_id": job_id, "ok": false, "code": error.code }));
            }
        }
    }
    Ok(json!({ "claimed": jobs.len(), "results": results }))
}

/// One claimed job to a provider call id.
async fn dial_one(
    state: &FnState,
    config: Option<&VoiceConfig>,
    job: &Map<String, Value>,
) -> Result<String, VoiceError> {
    let text = |key: &str| job.get(key).and_then(Value::as_str);
    if text("mode") != Some("AI_AGENT") {
        return Err(VoiceError {
            code: "PIOPIY_NOT_CONNECTED",
            pause_dialer: true,
        });
    }
    let config = config.ok_or(VoiceError {
        code: "VOICE_AI_NOT_CONFIGURED",
        pause_dialer: true,
    })?;
    let context_failed = VoiceError {
        code: "VOICE_AI_CONTEXT_FAILED",
        pause_dialer: false,
    };
    let context = service_rpc(
        state,
        "get_auto_ai_call_dispatch_context",
        json!({ "target_job_id": job.get("job_id"), "target_lease_token": job.get("lease_token") }),
    )
    .await
    .map_err(|_| context_failed.clone())?;
    let Value::Object(context) = context else {
        return Err(context_failed);
    };
    let int = |key: &str| job.get(key).and_then(Value::as_i64).unwrap_or_default();
    voice::start_call(
        &state.http,
        config,
        StartCall {
            job_id: text("job_id").unwrap_or_default(),
            call_id: text("call_id").unwrap_or_default(),
            context_token: text("context_token").unwrap_or_default(),
            to_number: text("to_number").unwrap_or_default(),
            caller_id: context.get("caller_id").and_then(Value::as_str),
            ring_timeout_sec: int("ring_timeout_sec"),
            max_duration_sec: int("max_duration_sec"),
            brief: voice::call_brief(&context, text("customer_name")),
        },
    )
    .await
}

async fn auto_call_dispatch(state: FnState, request: FnRequest) -> Response {
    let request_id = request.request_id.clone();
    if let Some(response) = post_only(&request, &request_id) {
        return response;
    }
    let service = request
        .ctx
        .as_ref()
        .is_some_and(|ctx| ctx.role == DbRole::ServiceRole);
    if !service {
        return fail(
            "SERVICE_ROLE_REQUIRED",
            "Only the dispatcher may call this.",
            StatusCode::FORBIDDEN,
            &request_id,
        );
    }
    match dial_next_auto_calls(&state, &format!("edge:{}", request_id.0), 5).await {
        Ok(result) => ok(result, StatusCode::OK, &request_id),
        Err(_) => fail(
            "AUTO_CALL_DISPATCH_FAILED",
            "Auto calls could not be dispatched.",
            StatusCode::INTERNAL_SERVER_ERROR,
            &request_id,
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bulk_rows_are_strict_and_trimmed() {
        let row = json!({
            "customer_name": " Ravi ", "phone": " 9876543210 ", "email": "",
            "source": "Website", "source_detail": "", "campaign": " Aug ", "interested_model": "City",
        });
        let parsed = bulk_row(&row).unwrap();
        assert_eq!(parsed["customer_name"], "Ravi");
        assert_eq!(parsed["campaign"], "Aug");
        let mut extra = row.clone();
        extra["notes"] = json!("x");
        assert!(bulk_row(&extra).is_err());
        let mut missing = row.clone();
        missing.as_object_mut().unwrap().remove("campaign");
        assert!(bulk_row(&missing).is_err());
        let mut email = row;
        email["email"] = json!("not-an-email");
        assert!(bulk_row(&email).is_err());
    }

    #[test]
    fn database_codes_are_filtered() {
        assert_eq!(
            safe_database_code("ERROR: BULK_IMPORT_ROW_LIMIT exceeded"),
            "BULK_IMPORT_ROW_LIMIT"
        );
        assert_eq!(
            safe_database_code("relation missing"),
            "BULK_IMPORT_REQUEST_FAILED"
        );
    }

    #[test]
    fn ingest_rejects_null_team_and_spaced_email() {
        let base = json!({
            "organization_id": "c55ef8d7-eda8-434d-911b-7927d38ce6e3",
            "branch_id": "c55ef8d7-eda8-434d-911b-7927d38ce6e3",
            "source": "Manual", "customer_name": "Ravi", "phone": "9876543210",
        });
        assert!(ingest_input(&base).is_ok());
        let mut team = base.clone();
        team["team_id"] = Value::Null;
        assert!(ingest_input(&team).is_err());
        let mut email = base;
        email["email"] = json!(" a@b.co");
        assert!(ingest_input(&email).is_err());
    }
}
