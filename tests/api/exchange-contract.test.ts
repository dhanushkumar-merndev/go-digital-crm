import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { roleNavigation } from '../../src/config/navigation';
import { legacyTabbedPageHref } from '../../src/config/navigation/legacy-redirects';
import { notificationDetailHref, pushOpenHref } from '../../src/lib/navigation/record-links';
import {
  exchangeExecutiveReportKinds,
  exchangeReportKinds,
} from '../../src/features/reports/report-export-query';

// Exchange desk (Exchange Manager + Exchange Executive), built 2026-12-18. The live flows run as the
// real demo users in tests/sql/exchange-flows.sql (npm run test:exchange:sql) and on screen in
// tests/e2e/exchange-flow.spec.mjs (npm run test:e2e:exchange); these checks keep the owner
// decisions and the wiring in place.

const root = process.cwd();
const migrationsDir = join(root, 'backend/db/migrations');
const exchangeMigrations = readdirSync(migrationsDir)
  .filter((name) => name.startsWith('20261218') && name.includes('exchange'))
  .sort();
function migration(prefix: string) {
  const file = exchangeMigrations.find((name) => name.startsWith(prefix));
  if (!file) throw new Error(`migration ${prefix} missing`);
  return readFileSync(join(migrationsDir, file), 'utf8');
}
function source(path: string) {
  return readFileSync(join(root, path), 'utf8');
}

describe('Exchange migrations', () => {
  it('all five are present', () => {
    expect(exchangeMigrations).toHaveLength(5);
  });
  it('never raise 40001 (conflicts are PT409)', () => {
    for (const name of exchangeMigrations) {
      expect(readFileSync(join(migrationsDir, name), 'utf8'), name).not.toContain("'40001'");
    }
    expect(migration('202612180004_')).toContain('EXCHANGE_CASE_VERSION_CONFLICT');
    expect(migration('202612180004_')).toContain("'PT409'");
  });
  it('the new tables are reached only through RPCs', () => {
    expect(migration('202612180001_')).toContain(
      "execute format('revoke all on table public.%I from anon, authenticated', table_name);",
    );
  });
});

describe('Owner decisions (2026-12-16)', () => {
  it('Sales can ask from the lead; the booking takes the case over or opens one', () => {
    const sync = migration('202612180002_');
    expect(sync).toContain('create trigger bookings_sync_exchange_case');
    expect(sync).toContain('create trigger leads_sync_exchange_case');
    expect(migration('202612180004_')).toContain("message = 'EXCHANGE_LEAD_NEEDS_CUSTOMER'");
  });
  it('a price above the limit needs the Exchange Manager', () => {
    const work = migration('202612180004_');
    expect(work).toMatch(
      /when target_proposed_value > coalesce\(approval_limit, 300000\) then 'PENDING'/,
    );
    expect(work).toContain("message = 'EXCHANGE_OFFER_NEEDS_APPROVAL'");
    expect(work).toContain("message = 'EXCHANGE_OFFER_EXPIRED'");
  });
  it('the agreed price is credited to the booking only when the car is taken in', () => {
    expect(migration('202612180001_')).toContain("'EXCHANGE', 'OTHER'");
    expect(migration('202612180001_')).toContain("message = 'EXCHANGE_CREDIT_FROM_EXCHANGE_DESK'");
    expect(migration('202612180004_')).toMatch(
      /insert into public\.booking_payments[\s\S]*?credit, 'EXCHANGE', case_row\.case_number/,
    );
    expect(migration('202612180004_')).toContain("message = 'EXCHANGE_PAPERS_MISSING'");
  });
  it('Delivery counts the expected exchange and waits for the old car', () => {
    const links = migration('202612180005_');
    expect(links).toContain("'exchange_pending', exchange_pending");
    expect(links).toContain("message = 'DELIVERY_NEEDS_EXCHANGE_CAR'");
  });
  it('the old operations desk no longer works Exchange cases', () => {
    expect(migration('202612180005_')).toContain("message = 'USE_EXCHANGE_DESK'");
  });
  it('approvals are reported to the Exchange Manager only', () => {
    expect(exchangeReportKinds).toContain('EXCHANGE_APPROVALS');
    expect(exchangeExecutiveReportKinds).not.toContain('EXCHANGE_APPROVALS');
  });
});

describe('Web wiring', () => {
  it('both roles get the same six pages', () => {
    const pages = [
      'dashboard',
      'exchange-requests',
      'evaluations',
      'accepted-exchanges',
      'reports',
      'my-performance',
    ];
    for (const role of ['exchange', 'exchange-executive'] as const) {
      expect(roleNavigation[role].items.map((item) => item.slug)).toEqual(pages);
    }
  });
  it('the route sends both roles to the Exchange desk', () => {
    const route = source('src/app/[role]/[[...slug]]/page.tsx');
    expect(route).toContain('exchangeDeskSlugs');
    expect(route).toContain('exchangeExecutiveReportKinds');
  });
  it('Evaluations and Accepted Exchanges are pages again, not tabs', () => {
    expect(legacyTabbedPageHref('exchange', 'evaluations')).toBeNull();
    expect(legacyTabbedPageHref('exchange-executive', 'accepted-exchanges')).toBeNull();
  });
  it('a notification or a push opens the case on the desk', () => {
    const id = '00000000-0000-4000-8000-000000000001';
    expect(notificationDetailHref('exchange', 'exchange_case', id)).toBe(
      `/exchange/exchange-requests?view=ALL&case=${id}`,
    );
    expect(pushOpenHref('exchange-executive', `exchange_case:${id}`)).toBe(
      `/exchange-executive/exchange-requests?view=ALL&case=${id}`,
    );
    expect(source('backend/crates/crm-worker/src/tasks/push.rs')).toContain('"exchange_case"');
  });
  it('Sales asks from the lead, sees the card and gets the value on the quotation', () => {
    expect(source('src/features/leads/lead-workspace.tsx')).toContain('<ExchangeRequestDialog');
    expect(source('src/features/customers/customer-360-workspace.tsx')).toContain(
      '<ExchangeRequestDialog',
    );
    expect(source('src/features/sales/booking-payments-sheet.tsx')).toContain(
      '<ExchangeStatusCard',
    );
    expect(source('src/features/customers/customer-operational-cases.tsx')).toContain(
      '<ExchangeStatusCard',
    );
    expect(source('src/features/sales/quotation-create-view.tsx')).toContain(
      'fetchLeadExchangeValue',
    );
  });
  it('an exchange credit cannot be voided from the booking', () => {
    expect(source('src/features/sales/booking-payments-sheet.tsx')).toContain(
      "payment_mode !== 'EXCHANGE'",
    );
  });
  it('the old Sales exchange screen is gone', () => {
    expect(() => source('src/features/operations/sales-exchange-workspace.tsx')).toThrow();
  });
});
