import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(__dirname, '..', '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');

// A requested report is built at once (seconds), not on the worker's next minute pass, and the
// page checks again every few seconds while one is building, so the Download button appears
// without a manual refresh.
describe('report export is built at once', () => {
  it('request_report_export queues the report-export-now job', () => {
    const sql = read('backend/db/migrations/202612150001_report_export_now.sql');
    expect(sql).toContain("jobs.enqueue(''report-export-now''");
    expect(sql).toContain('pg_get_functiondef');
  });

  it('the worker knows the job', () => {
    expect(read('backend/crates/jobs/src/spec.rs')).toContain('..spec("report-export-now")');
    expect(read('backend/crates/crm-worker/src/tasks/mod.rs')).toContain(
      'registry.register("report-export-now"',
    );
  });

  it('the reports page polls quickly while a report is building', () => {
    const page = read('src/features/reports/report-export-workspace.tsx');
    expect(page).toContain("['QUEUED', 'PROCESSING', 'RETRY'].includes(row.status)");
    expect(page).toMatch(/\? 3_000\s*\n\s*: false/);
  });
});
