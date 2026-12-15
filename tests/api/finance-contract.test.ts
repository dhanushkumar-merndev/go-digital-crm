import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { legacyTabbedPageHref } from '../../src/config/navigation/legacy-redirects';
import { roleNavigation } from '../../src/config/navigation';
import { notificationDetailHref } from '../../src/lib/navigation/record-links';

// Finance desk (Finance Manager + Finance Executive), built 2026-12-14. The live flows run as the
// real demo users in tests/sql/finance-flows.sql (npm run test:finance:sql); these checks keep the
// owner decisions, the database contracts and the UI wiring in place.

const root = process.cwd();
const migrationsDir = join(root, 'backend/db/migrations');
const financeMigrations = readdirSync(migrationsDir)
  .filter((name) => name.startsWith('20261214') && name.includes('finance'))
  .sort();
function migration(prefix: string) {
  const file = financeMigrations.find((name) => name.startsWith(prefix));
  if (!file) throw new Error(`migration ${prefix} missing`);
  return readFileSync(join(migrationsDir, file), 'utf8');
}
function source(path: string) {
  return readFileSync(join(root, path), 'utf8');
}

describe('Finance migrations', () => {
  it('all nine are present', () => {
    expect(financeMigrations).toHaveLength(9);
  });
  it('never raise 40001 (conflicts are PT409)', () => {
    for (const name of financeMigrations) {
      const sql = readFileSync(join(migrationsDir, name), 'utf8');
      expect(sql, name).not.toContain("'40001'");
    }
    expect(migration('202612140004_')).toContain(
      "errcode = 'PT409', message = 'FINANCE_CASE_VERSION_CONFLICT'",
    );
  });
  it('adds Query raised and DO received to the case statuses', () => {
    const sql = migration('202612140001_');
    expect(sql).toContain("'QUERY_RAISED'");
    expect(sql).toContain("'DO_RECEIVED'");
  });
});

describe('Owner decisions (2026-12-14)', () => {
  it('finance is cleared for delivery once the DO is in', () => {
    expect(migration('202612140001_')).toContain("case_row.status in ('DO_RECEIVED', 'DISBURSED')");
  });
  it('only a Finance Manager-level person assigns', () => {
    expect(migration('202612140004_')).toContain("message = 'FINANCE_LEAD_REQUIRED'");
  });
  it('an executive works only their own cases', () => {
    expect(migration('202612140004_')).toContain("message = 'FINANCE_CASE_NOT_YOURS'");
  });
  it('payout figures reach only the Finance Manager', () => {
    const sql = migration('202612140003_');
    expect(sql).toContain("'payout', case when include_payout then");
    expect(sql).toContain('lead boolean := app_private.is_finance_lead(organization);');
  });
  it("the booking's Sales Consultant may upload documents but not work the case", () => {
    const sql = migration('202612140004_');
    expect(sql).toContain('create or replace function app_private.can_attach_finance_document');
    expect(sql).toContain("app_private.has_permission(case_row.organization_id, 'booking.view')");
    expect(sql).toContain("message = 'FINANCE_DOCUMENT_UPLOAD_DENIED'");
  });
});

describe('Booking link', () => {
  it('a booking marked finance required opens or cancels its case', () => {
    const sql = migration('202612140002_');
    expect(sql).toContain(
      'after insert or update of finance_required, status, deleted_at on public.bookings',
    );
  });
  it('disbursement posts a Finance payment to the booking', () => {
    const sql = migration('202612140004_');
    expect(sql).toContain('insert into public.booking_payments');
    expect(sql).toContain("'payment_mode', 'FINANCE_DISBURSEMENT'");
  });
  it('the old operations desk cannot change a Finance case', () => {
    expect(migration('202612140005_')).toContain('USE_FINANCE_DESK');
  });
  it('an application is never half-chosen (the flag is false, not null)', () => {
    expect(migration('202612140009_')).toContain('and case_row.chosen_application_id is not null');
  });
  it('the booking card carries its branch for uploads', () => {
    expect(migration('202612140008_')).toContain("''branch_id'', case_row.branch_id");
  });
});

describe('Navigation', () => {
  it('the Finance Manager has the full desk', () => {
    expect(roleNavigation.finance.items.map((item) => item.slug)).toEqual([
      'dashboard',
      'finance-cases',
      'lenders',
      'reports',
      'my-performance',
      'activity-log',
    ]);
  });
  it('the Finance Executive has no activity log', () => {
    expect(roleNavigation['finance-executive'].items.map((item) => item.slug)).toEqual([
      'dashboard',
      'finance-cases',
      'lenders',
      'reports',
      'my-performance',
    ]);
  });
  it('old Finance pages land on their tab', () => {
    expect(legacyTabbedPageHref('finance', 'pending-documents')).toBe(
      '/finance/finance-cases?view=DOCUMENTS',
    );
    expect(legacyTabbedPageHref('finance-executive', 'disbursement')).toBe(
      '/finance-executive/finance-cases?view=APPROVED',
    );
  });
  it('a Finance notification opens the case for finance roles only', () => {
    const id = '11111111-2222-4333-8444-555555555555';
    expect(notificationDetailHref('finance', 'finance_case', id)).toBe(
      `/finance/finance-cases?view=ALL&case=${id}`,
    );
    expect(notificationDetailHref('sales-consultant', 'finance_case', id)).toBeNull();
  });
  it('a browser push can open a Finance case', () => {
    expect(source('backend/crates/crm-worker/src/tasks/push.rs')).toContain('"finance_case"');
  });
});

describe('Web wiring', () => {
  it('the desk router is a server-safe module', () => {
    expect(source('src/features/finance/finance-desk.tsx')).not.toContain("'use client'");
  });
  it('the route sends finance roles to the new desk', () => {
    expect(source('src/app/[role]/[[...slug]]/page.tsx')).toContain('FinanceDesk');
  });
  it('Sales sees the Finance card on the booking and in Customer 360', () => {
    expect(source('src/features/sales/booking-payments-sheet.tsx')).toContain(
      '<FinanceStatusCard bookingId={bookingId} />',
    );
    expect(source('src/features/customers/customer-operational-cases.tsx')).toContain(
      'FinanceStatusCard',
    );
  });
  it('charts use ECharts and the funnel uses PipelineFunnel', () => {
    const dashboard = source('src/features/finance/finance-dashboard.tsx');
    expect(dashboard).toContain('PipelineFunnel');
    expect(dashboard).not.toMatch(/recharts|chart\.js|apexcharts/i);
  });
});
