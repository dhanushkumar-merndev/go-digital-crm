//! Report export step of the per-minute pass. Port of `trigger/report-export.ts`:
//! claim up to two requested exports, render the aggregate CSV, upload it, record the
//! object and complete the export.

use jobs::JobCtx;
use std::time::{Duration, Instant};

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

/// The report as text: metadata lines, the column names and the cell text of each row.
struct ReportTable {
    meta: Vec<(String, String)>,
    columns: Vec<String>,
    rows: Vec<Vec<String>>,
}

fn cell_text(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        other => other.to_string(),
    }
}

fn report_table(payload: &Value) -> ReportTable {
    let rows: Vec<&Map<String, Value>> = payload
        .get("rows")
        .and_then(Value::as_array)
        .map(|rows| rows.iter().filter_map(Value::as_object).collect())
        .unwrap_or_default();
    let mut columns: Vec<String> = Vec::new();
    for row in &rows {
        for key in row.keys() {
            if !columns.contains(key) {
                columns.push(key.clone());
            }
        }
    }
    let text = |key: &str| cell_text(payload.get(key).unwrap_or(&Value::Null));
    let branch = match payload.get("branch_id") {
        None | Some(Value::Null) => "All authorized branches".to_owned(),
        Some(other) => cell_text(other),
    };
    ReportTable {
        meta: vec![
            ("Report".into(), text("report_key")),
            ("Branch ID".into(), branch),
            ("Generated at".into(), text("generated_at")),
        ],
        rows: rows
            .iter()
            .map(|row| {
                columns
                    .iter()
                    .map(|column| cell_text(row.get(column).unwrap_or(&Value::Null)))
                    .collect()
            })
            .collect(),
        columns,
    }
}

/// Excel workbook: the metadata on top, a bold header row, numbers kept as numbers.
pub fn render_xlsx(payload: &Value) -> Result<Vec<u8>, String> {
    use rust_xlsxwriter::{Format, Workbook};
    let table = report_table(payload);
    let mut workbook = Workbook::new();
    let sheet = workbook.add_worksheet();
    let bold = Format::new().set_bold();
    let err = |error: rust_xlsxwriter::XlsxError| error.to_string();
    let _ = sheet.set_name("Report");
    let mut row: u32 = 0;
    for (label, value) in &table.meta {
        sheet
            .write_string_with_format(row, 0, label, &bold)
            .map_err(err)?;
        sheet.write_string(row, 1, value).map_err(err)?;
        row += 1;
    }
    row += 1;
    if table.columns.is_empty() {
        sheet
            .write_string(row, 0, "No aggregate rows")
            .map_err(err)?;
    } else {
        for (index, column) in table.columns.iter().enumerate() {
            sheet
                .write_string_with_format(row, index as u16, column.replace('_', " "), &bold)
                .map_err(err)?;
        }
        for cells in &table.rows {
            row += 1;
            for (index, cell) in cells.iter().enumerate() {
                match cell.parse::<f64>() {
                    Ok(number) if !cell.is_empty() => {
                        sheet.write_number(row, index as u16, number).map_err(err)?
                    }
                    _ => sheet.write_string(row, index as u16, cell).map_err(err)?,
                };
            }
        }
        sheet.autofit();
    }
    workbook.save_to_buffer().map_err(err)
}

/// PDF text for a string in the built-in Courier font: brackets and backslashes escaped,
/// anything outside printable ASCII replaced (the base fonts carry no other glyphs).
fn pdf_text(text: &str) -> String {
    text.chars()
        .map(|c| match c {
            '(' | ')' | '\\' => format!("\\{c}"),
            ' '..='~' => c.to_string(),
            _ => "?".to_owned(),
        })
        .collect()
}

/// A plain A4-landscape PDF: title, metadata and a fixed-width table, paginated. Written
/// by hand with the PDF base font, so no font file or PDF library is needed.
pub fn render_pdf(payload: &Value) -> Vec<u8> {
    const LINES_PER_PAGE: usize = 46;
    const MAX_WIDTH: usize = 24;
    let table = report_table(payload);
    let widths: Vec<usize> = table
        .columns
        .iter()
        .enumerate()
        .map(|(index, column)| {
            table
                .rows
                .iter()
                .map(|row| row[index].chars().count())
                .chain([column.chars().count()])
                .max()
                .unwrap_or(0)
                .min(MAX_WIDTH)
        })
        .collect();
    let line = |cells: &[String]| -> String {
        cells
            .iter()
            .zip(&widths)
            .map(|(cell, width)| {
                let clipped: String = cell.chars().take(*width).collect();
                format!("{clipped:<width$}")
            })
            .collect::<Vec<_>>()
            .join("  ")
    };
    let mut body: Vec<String> = table
        .meta
        .iter()
        .map(|(label, value)| format!("{label}: {value}"))
        .collect();
    body.push(String::new());
    if table.columns.is_empty() {
        body.push("No aggregate rows".into());
    } else {
        let header: Vec<String> = table.columns.iter().map(|c| c.replace('_', " ")).collect();
        body.push(line(&header));
        body.push("-".repeat(line(&header).chars().count()));
        body.extend(table.rows.iter().map(|row| line(row)));
    }
    let pages: Vec<&[String]> = body.chunks(LINES_PER_PAGE).collect();

    // Objects: 1 catalog, 2 pages, 3 font, then a page and a content stream per page.
    let mut objects: Vec<String> = vec![
        "<< /Type /Catalog /Pages 2 0 R >>".into(),
        String::new(),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>".into(),
    ];
    let mut kids = Vec::new();
    for (number, lines) in pages.iter().enumerate() {
        let page_id = objects.len() + 1;
        let content_id = page_id + 1;
        kids.push(format!("{page_id} 0 R"));
        let mut stream = String::from("BT /F1 13 Tf 40 555 Td (");
        stream.push_str(&pdf_text(&format!(
            "Go Digital Marketing CRM - report, page {} of {}",
            number + 1,
            pages.len()
        )));
        stream.push_str(") Tj /F1 9 Tf 0 -22 Td 11 TL");
        for text in lines.iter() {
            stream.push_str(&format!(" ({}) '", pdf_text(text)));
        }
        stream.push_str(" ET");
        objects.push(format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 842 595] \
             /Resources << /Font << /F1 3 0 R >> >> /Contents {content_id} 0 R >>"
        ));
        objects.push(format!(
            "<< /Length {} >>\nstream\n{stream}\nendstream",
            stream.len()
        ));
    }
    objects[1] = format!(
        "<< /Type /Pages /Kids [{}] /Count {} >>",
        kids.join(" "),
        kids.len()
    );

    let mut out = String::from("%PDF-1.4\n");
    let mut offsets = Vec::with_capacity(objects.len());
    for (index, object) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.push_str(&format!("{} 0 obj\n{object}\nendobj\n", index + 1));
    }
    let xref = out.len();
    out.push_str(&format!(
        "xref\n0 {}\n0000000000 65535 f \n",
        objects.len() + 1
    ));
    for offset in offsets {
        out.push_str(&format!("{offset:010} 00000 n \n"));
    }
    out.push_str(&format!(
        "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
        objects.len() + 1
    ));
    out.into_bytes()
}

/// The rendered file: bytes, file extension and MIME type for the requested format.
fn render(payload: &Value) -> Result<(Vec<u8>, &'static str, &'static str), Failure> {
    match payload
        .get("file_format")
        .and_then(Value::as_str)
        .unwrap_or("CSV")
    {
        "XLSX" => Ok((
            render_xlsx(payload).map_err(|error| format!("render xlsx: {error}"))?,
            "xlsx",
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        )),
        "PDF" => Ok((render_pdf(payload), "pdf", "application/pdf")),
        _ => Ok((render_csv(payload).into_bytes(), "csv", "text/csv")),
    }
}

async fn process(ctx: &JobCtx, deps: &Deps, item: &ReportExport) -> Result<(), Failure> {
    let payload = ctx
        .rpc(
            "get_report_export_payload",
            json!({ "target_export_id": item.id }),
        )
        .await
        .map_err(|error| error.to_string())?;
    let (body, extension, mime) = render(&payload)?;
    if body.len() > SIZE_LIMIT {
        return Err("REPORT_EXPORT_SIZE_LIMIT".into());
    }
    let checksum = hex::encode(storage::sha256(&body));
    let report = item.report_key.to_lowercase();
    let key = format!(
        "{}/report_export/{}/{report}-aggregate.{extension}",
        item.organization_id, item.id
    );
    let size = body.len() as i64;
    let content_type = if extension == "csv" {
        "text/csv; charset=utf-8"
    } else {
        mime
    };
    let bucket = storage::put_object(&ctx.http, deps, &key, body, content_type).await?;

    let mut tx = ctx.service_tx().await.map_err(|error| error.to_string())?;
    let object_file_id: Uuid = sqlx::query_scalar(
        "insert into public.object_files (organization_id, branch_id, resource_type, resource_id, \
           bucket, object_key, original_file_name, mime_type, size_bytes, checksum, uploaded_by) \
         values ($1, $2, 'report_export', $3, $4, $5, $6, $10, $7, $8, $9) \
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
    .bind(format!("{report}-aggregate-report.{extension}"))
    .bind(size)
    .bind(&checksum)
    .bind(item.requested_by)
    .bind(mime)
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

/// How long one run keeps taking the next waiting reports before it leaves the rest to the next run.
const DRAIN_FOR: Duration = Duration::from_secs(40);

/// Makes the waiting reports, two at a time, until none is left: with one pair per minute pass a
/// busy morning's queue took half an hour. Stops after a failure, so a report that cannot be made
/// right now does not use up all its attempts at once.
pub async fn run(ctx: &JobCtx, deps: &Deps) -> StepResult {
    let started = Instant::now();
    let (mut claimed, mut completed, mut retried) = (0, 0, 0);
    loop {
        let batch = run_batch(ctx, deps).await?;
        claimed += batch.claimed;
        completed += batch.completed;
        retried += batch.retried;
        if batch.claimed == 0 || batch.retried > 0 || started.elapsed() >= DRAIN_FOR {
            return Ok(json!({ "claimed": claimed, "completed": completed, "retried": retried }));
        }
    }
}

struct Batch {
    claimed: usize,
    completed: usize,
    retried: usize,
}

async fn run_batch(ctx: &JobCtx, deps: &Deps) -> Result<Batch, Failure> {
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
    Ok(Batch {
        claimed: claimed.len(),
        completed,
        retried,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Value {
        json!({
            "report_key": "LEADS", "file_format": "PDF", "branch_id": null,
            "generated_at": "2026-11-22T00:00:00Z",
            "rows": [{ "source": "Walk-in (₹)", "lead_count": 4 }, { "source": "Web", "lead_count": 12 }]
        })
    }

    #[test]
    fn renders_a_valid_pdf() {
        let pdf = String::from_utf8(render_pdf(&sample())).unwrap_or_default();
        assert!(pdf.starts_with("%PDF-1.4\n") && pdf.ends_with("%%EOF\n"));
        assert!(pdf.contains("/Count 1"));
        assert!(pdf.contains("Walk-in \\(?\\)"));
        // Every xref offset points at the start of its object.
        let xref = pdf.rfind("xref\n").unwrap_or_default();
        for (index, line) in pdf[xref..]
            .lines()
            .skip(3)
            .take_while(|l| l.ends_with(" n "))
            .enumerate()
        {
            let offset: usize = line[..10].parse().unwrap_or_default();
            assert!(pdf[offset..].starts_with(&format!("{} 0 obj", index + 1)));
        }
        let many = json!({ "report_key": "X", "rows": (0..120).map(|i| json!({ "n": i })).collect::<Vec<_>>() });
        assert!(
            String::from_utf8(render_pdf(&many))
                .unwrap_or_default()
                .contains("/Count 3")
        );
    }

    #[test]
    fn renders_an_xlsx_workbook() {
        let bytes = render_xlsx(&sample()).unwrap_or_default();
        assert!(bytes.starts_with(b"PK"), "xlsx is a zip file");
        let (_, extension, mime) = render(&sample()).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!((extension, mime), ("pdf", "application/pdf"));
    }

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
