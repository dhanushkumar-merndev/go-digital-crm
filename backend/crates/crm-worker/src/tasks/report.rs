//! Report export step of the per-minute pass. Port of `trigger/report-export.ts`:
//! claim up to two requested exports, render the aggregate CSV, upload it, record the
//! object and complete the export.

use jobs::JobCtx;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::deps::{Deps, Failure, worker_id};
use crate::storage;
use crate::tasks::StepResult;

const SIZE_LIMIT: usize = 5 * 1024 * 1024;

#[derive(Deserialize)]
struct ReportExport {
    id: Uuid,
    organization_id: Uuid,
    branch_id: Option<Uuid>,
    report_key: String,
    requested_by: Uuid,
    lease_token: String,
}

fn escape_csv(value: &Value) -> String {
    let text = match value {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        other => other.to_string(),
    };
    if text.contains(['"', ',', '\r', '\n']) {
        format!("\"{}\"", text.replace('"', "\"\""))
    } else {
        text
    }
}

/// Same layout as the TS: three metadata lines, a blank line, then the rows with the
/// union of their keys as columns in first-seen order.
pub fn render_csv(payload: &Value) -> String {
    let rows: Vec<&Map<String, Value>> = payload
        .get("rows")
        .and_then(Value::as_array)
        .map(|rows| rows.iter().filter_map(Value::as_object).collect())
        .unwrap_or_default();
    let mut columns: Vec<&str> = Vec::new();
    for row in &rows {
        for key in row.keys() {
            if !columns.contains(&key.as_str()) {
                columns.push(key);
            }
        }
    }
    let text = |key: &str| payload.get(key).cloned().unwrap_or(Value::Null);
    let branch = match text("branch_id") {
        Value::Null => json!("All authorized branches"),
        other => other,
    };
    let mut lines = vec![
        format!("Report,{}", escape_csv(&text("report_key"))),
        format!("Branch ID,{}", escape_csv(&branch)),
        format!("Generated at,{}", escape_csv(&text("generated_at"))),
        String::new(),
    ];
    if columns.is_empty() {
        return format!("{}\r\nNo aggregate rows\r\n", lines.join("\r\n"));
    }
    lines.push(
        columns
            .iter()
            .map(|column| escape_csv(&json!(column)))
            .collect::<Vec<_>>()
            .join(","),
    );
    for row in rows {
        lines.push(
            columns
                .iter()
                .map(|column| escape_csv(row.get(*column).unwrap_or(&Value::Null)))
                .collect::<Vec<_>>()
                .join(","),
        );
    }
    format!("{}\r\n", lines.join("\r\n"))
}

async fn process(ctx: &JobCtx, deps: &Deps, item: &ReportExport) -> Result<(), Failure> {
    let payload = ctx
        .rpc(
            "get_report_export_payload",
            json!({ "target_export_id": item.id }),
        )
        .await
        .map_err(|error| error.to_string())?;
    let body = render_csv(&payload).into_bytes();
    if body.len() > SIZE_LIMIT {
        return Err("REPORT_EXPORT_SIZE_LIMIT".into());
    }
    let checksum = hex::encode(storage::sha256(&body));
    let report = item.report_key.to_lowercase();
    let key = format!(
        "{}/report_export/{}/{report}-aggregate.csv",
        item.organization_id, item.id
    );
    let size = body.len() as i64;
    let bucket =
        storage::put_object(&ctx.http, deps, &key, body, "text/csv; charset=utf-8").await?;

    let mut tx = ctx.service_tx().await.map_err(|error| error.to_string())?;
    let object_file_id: Uuid = sqlx::query_scalar(
        "insert into public.object_files (organization_id, branch_id, resource_type, resource_id, \
           bucket, object_key, original_file_name, mime_type, size_bytes, checksum, uploaded_by) \
         values ($1, $2, 'report_export', $3, $4, $5, $6, 'text/csv', $7, $8, $9) \
         on conflict (bucket, object_key) do update set \
           organization_id = excluded.organization_id, branch_id = excluded.branch_id, \
           resource_type = excluded.resource_type, resource_id = excluded.resource_id, \
           original_file_name = excluded.original_file_name, mime_type = excluded.mime_type, \
           size_bytes = excluded.size_bytes, checksum = excluded.checksum, \
           uploaded_by = excluded.uploaded_by \
         returning id",
    )
    .bind(item.organization_id)
    .bind(item.branch_id)
    .bind(item.id)
    .bind(&bucket)
    .bind(&key)
    .bind(format!("{report}-aggregate-report.csv"))
    .bind(size)
    .bind(&checksum)
    .bind(item.requested_by)
    .fetch_one(&mut *tx)
    .await
    .map_err(|error| error.to_string())?;
    tx.commit().await.map_err(|error| error.to_string())?;

    let completed = ctx
        .rpc(
            "complete_report_export",
            json!({
                "target_export_id": item.id,
                "target_lease_token": item.lease_token,
                "target_object_file_id": object_file_id,
            }),
        )
        .await
        .map_err(|error| error.to_string())?;
    if !crate::tasks::truthy(&completed) {
        return Err("REPORT_EXPORT_LEASE_LOST".into());
    }
    Ok(())
}

pub async fn run(ctx: &JobCtx, deps: &Deps) -> StepResult {
    let claimed: Vec<ReportExport> = serde_json::from_value(
        match ctx
            .rpc(
                "claim_report_exports",
                json!({ "target_worker_id": worker_id("report-export"), "target_batch_size": 2 }),
            )
            .await
            .map_err(|error| error.to_string())?
        {
            Value::Null => json!([]),
            other => other,
        },
    )
    .map_err(|error| format!("claim rows: {error}"))?;
    if claimed.is_empty() {
        return Ok(json!({ "claimed": 0, "completed": 0, "retried": 0 }));
    }
    let (mut completed, mut retried) = (0, 0);
    for item in &claimed {
        match process(ctx, deps, item).await {
            Ok(()) => completed += 1,
            Err(failure) => {
                tracing::warn!(export = %item.id, %failure, "report export failed");
                let code = if failure == "REPORT_EXPORT_SIZE_LIMIT" {
                    "REPORT_EXPORT_SIZE_LIMIT"
                } else {
                    "REPORT_EXPORT_RETRY"
                };
                ctx.rpc(
                    "retry_report_export",
                    json!({
                        "target_export_id": item.id,
                        "target_lease_token": item.lease_token,
                        "target_safe_error_code": code,
                    }),
                )
                .await
                .map_err(|error| error.to_string())?;
                retried += 1;
            }
        }
    }
    Ok(json!({ "claimed": claimed.len(), "completed": completed, "retried": retried }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_like_the_ts() {
        let csv = render_csv(&json!({
            "report_key": "LEAD_FUNNEL", "branch_id": null, "generated_at": "2026-11-13T00:00:00Z",
            "rows": [{ "stage": "New", "count": 4 }, { "stage": "Say \"hi\", ok", "extra": null }]
        }));
        assert_eq!(
            csv,
            "Report,LEAD_FUNNEL\r\nBranch ID,All authorized branches\r\nGenerated at,2026-11-13T00:00:00Z\r\n\r\n\
             stage,count,extra\r\nNew,4,\r\n\"Say \"\"hi\"\", ok\",,\r\n"
        );
        assert!(
            render_csv(&json!({ "report_key": "X", "rows": [] }))
                .ends_with("\r\nNo aggregate rows\r\n")
        );
    }
}
