import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// 2026-12-09: weekly / monthly report emails, accessory categories a dealership can grow, and
// an easier Stock Transfer request. The live behaviour runs in tests/sql/report-emails.sql;
// these keep the wiring.

const root = process.cwd();
const migrationsDir = join(root, 'backend/db/migrations');
function migration(prefix: string) {
  const file = readdirSync(migrationsDir).find((name) => name.startsWith(prefix));
  if (!file) throw new Error(`migration ${prefix} missing`);
  return readFileSync(join(migrationsDir, file), 'utf8');
}
function source(path: string) {
  return readFileSync(join(root, path), 'utf8');
}

describe('Report emails', () => {
  const sql = migration('202612090046');
  it('a scheduled period goes out once per recipient', () => {
    expect(sql).toContain('create unique index if not exists report_email_runs_scheduled_once');
    expect(sql).toContain("where trigger_kind = 'SCHEDULED'");
  });
  it('the worker functions are for the service role only', () => {
    expect(sql).toMatch(
      /grant execute on function public\.queue_due_report_emails\(timestamptz\), public\.claim_report_emails\(integer, text\),\s+public\.complete_report_email\(uuid, text, text, boolean\), public\.recover_report_emails\(\) to service_role/,
    );
  });
  it('only a Client Admin changes or sends; Business Owner and System Admin read', () => {
    expect(sql).toContain("role_row.role_key = 'client_admin') then");
    expect(sql).toContain("role_key in ('client_admin', 'business_owner', 'system_administrator')");
  });
  it('undeliverable demo addresses never get mail', () => {
    expect(sql).toContain("profile_row.email not like '%.invalid'");
  });
  it('a conflicting save is PT409, never 40001', () => {
    expect(sql).toContain("errcode = 'PT409', message = 'REPORT_EMAIL_SETTINGS_CHANGED'");
    expect(sql).not.toContain('40001');
  });
  it('settings, tests and sends are audited', () => {
    for (const action of ['settings_changed', 'test_sent', 'sent_now'])
      expect(sql).toContain(`'report_email.${action}'`);
  });
  it('every report value in the email is HTML-escaped', () => {
    expect(sql).toContain("app_private.html_escape(cell #>> '{}')");
    expect(sql).toContain("app_private.html_escape(payload ->> 'organization')");
  });
  it('the worker sends from the platform account and only retries temporary failures', () => {
    const worker = source('backend/crates/crm-worker/src/tasks/report_email.rs');
    expect(worker).toContain('brevo::send_html');
    expect(worker).toContain('SendFailure::Network => ("BREVO_UNREACHABLE", true)');
    expect(worker).toContain('SendFailure::Rejected => ("BREVO_REJECTED", false)');
    expect(source('backend/crates/crm-worker/src/tasks/minute.rs')).toContain(
      'super::report_email::run(ctx, deps)',
    );
  });
  it('the card sits on the Client Admin and Business Owner Reports pages', () => {
    expect(source('src/app/[role]/[[...slug]]/page.tsx')).toMatch(
      /role === 'client-admin' \|\| role === 'business-owner' \? \(\s*<ReportEmailSettingsCard \/>/,
    );
    expect(source('src/features/reports/report-email-settings-card.tsx')).toContain('sandbox=""');
  });
});

describe('Accessory categories', () => {
  const sql = migration('202612090045');
  it('the fixed category check becomes a per-dealership list', () => {
    expect(sql).toContain('drop constraint if exists accessories_category_check');
    expect(sql).toContain("message = 'ACCESSORY_CATEGORY_UNKNOWN'");
  });
  it('accessories.manage can add a category and save an accessory', () => {
    expect(sql).toContain("has_permission(organization, 'accessories.manage')");
    expect(sql).toContain(
      "app_private.has_permission(current_organization_id, 'accessories.manage')",
    );
  });
  it('anyone else asks through a CATEGORY request', () => {
    expect(sql).toContain("'COLOUR', 'MODEL', 'VARIANT', 'ACCESSORY', 'VEHICLE', 'CATEGORY'");
    expect(source('src/features/master-data-requests/master-data-requests-api.ts')).toContain(
      "CATEGORY: 'Accessory category'",
    );
  });
  it('the accessory form and filters read the list, not a fixed set', () => {
    const page = source('src/features/accessories/accessories-catalogue.tsx');
    expect(page).toContain('<AccessoryCategorySelect');
    expect(page).not.toContain('<SelectItem value="SAFETY_UTILITY">');
  });
});

describe('Stock Transfer request', () => {
  it('shows free cars per showroom and per model, with photos', () => {
    const sql = migration('202612090047');
    expect(sql).toContain('create or replace function public.get_transfer_request_options(');
    expect(sql).toContain("'free_cars', cars");
    expect(sql).toContain("'photo_object_file_id', car.photo_object_file_id");
    const dialog = source('src/features/inventory/transfer-request-dialog.tsx');
    expect(dialog).toContain('Showrooms with free cars');
    expect(dialog).toContain('CatalogThumbnail');
  });
  it('each transfer opens a timeline', () => {
    const page = source('src/features/inventory/inventory-transfers-workspace.tsx');
    expect(page).toContain("setDialog({ type: 'detail', row })");
    expect(source('src/features/inventory/transfer-detail-sheet.tsx')).toContain('Timeline');
  });
});

describe('Stock order notifications', () => {
  const sql = migration('202612090048');
  it('the Sales Consultant hears about their customer car, and opens the lead', () => {
    expect(sql).toContain('after insert or update of status, expected_at on public.stock_orders');
    expect(sql).toContain("then 'lead' end, booking_row.lead_id");
  });
  it('the person who ordered is asked on the date and two days late, once each', () => {
    expect(sql).toContain('order_row.expected_at = today or order_row.expected_at = today - 2');
    expect(sql).toContain(
      "'stock_order_reminder:' || due.id || ':' || due.expected_at || ':' || due.stage",
    );
    expect(source('backend/crates/crm-worker/src/tasks/minute.rs')).toContain(
      'tasks::stock_order_reminders(ctx)',
    );
  });
  it('allocation rows say Ordered or Dispatched instead of In process', () => {
    const page = source('src/features/inventory/inventory-requests-workspace.tsx');
    expect(page).toContain("label: 'Ordered'");
    expect(page).toContain("label: 'Dispatched'");
    expect(source('src/lib/navigation/record-links.ts')).toContain('vehicle-inventory?view=orders');
  });
});

describe('Personal AI calling reaches fresh leads', () => {
  it('only leads from the last 48 hours, newest first', () => {
    const sql = migration('202612090049');
    expect(sql).toContain("and candidate.created_at > now() - interval ''48 hours''");
    expect(sql).toContain('order by candidate.created_at desc, candidate.id');
  });
});
