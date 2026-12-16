import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { roleNavigation } from '../../src/config/navigation';
import { notificationDetailHref } from '../../src/lib/navigation/record-links';
import {
  rtoExecutiveReportKinds,
  rtoReportKinds,
} from '../../src/features/reports/report-export-query';

// RTO desk (RTO Manager + RTO Executive), built 2026-12-16. The live flows run as the real demo users
// in tests/sql/rto-flows.sql (npm run test:rto:sql) and on screen in tests/e2e/rto-flow.spec.mjs
// (npm run test:e2e:rto); these checks keep the owner decisions and the wiring in place.

const root = process.cwd();
const migrationsDir = join(root, 'backend/db/migrations');
const rtoMigrations = readdirSync(migrationsDir)
  .filter((name) => name.startsWith('20261216') && name.includes('rto'))
  .sort();
function migration(prefix: string) {
  const file = rtoMigrations.find((name) => name.startsWith(prefix));
  if (!file) throw new Error(`migration ${prefix} missing`);
  return readFileSync(join(migrationsDir, file), 'utf8');
}
function source(path: string) {
  return readFileSync(join(root, path), 'utf8');
}

describe('RTO migrations', () => {
  it('all five are present', () => {
    expect(rtoMigrations).toHaveLength(5);
  });
  it('never raise 40001 (conflicts are PT409)', () => {
    for (const name of rtoMigrations) {
      expect(readFileSync(join(migrationsDir, name), 'utf8'), name).not.toContain("'40001'");
    }
    expect(migration('202612160004_')).toContain('RTO_CASE_VERSION_CONFLICT');
    expect(migration('202612160004_')).toContain("'PT409'");
  });
  it('the new tables are reached only through RPCs', () => {
    expect(migration('202612160001_')).toContain(
      "execute format('revoke all on table public.%I from anon, authenticated', table_name);",
    );
  });
});

describe('Owner decisions (2026-12-16)', () => {
  it('every booking opens a case', () => {
    expect(migration('202612160002_')).toContain('bookings_sync_rto_case');
  });
  it('Delivery waits for a number or a valid temporary registration', () => {
    expect(migration('202612160001_')).toContain('function app_private.booking_rto_cleared');
    expect(migration('202612160005_')).toContain("message = 'DELIVERY_NEEDS_REGISTRATION'");
  });
  it('the old operations desk no longer works RTO cases', () => {
    expect(migration('202612160005_')).toContain('USE_RTO_DESK');
  });
  it('collected vs paid is for the RTO Manager only', () => {
    expect(rtoReportKinds).toContain('RTO_COLLECTED_VS_PAID');
    expect(rtoExecutiveReportKinds).not.toContain('RTO_COLLECTED_VS_PAID');
    expect(migration('202612160003_')).toContain("'quoted', case when include_money");
  });
});

describe('Web wiring', () => {
  it('both roles get the same six pages', () => {
    const pages = [
      'dashboard',
      'rto-cases',
      'plates-rc',
      'rto-offices',
      'reports',
      'my-performance',
    ];
    for (const role of ['rto', 'rto-executive'] as const) {
      expect(roleNavigation[role].items.map((item) => item.slug)).toEqual(pages);
    }
  });
  it('the route sends both roles to the RTO desk', () => {
    const route = source('src/app/[role]/[[...slug]]/page.tsx');
    expect(route).toContain('rtoDeskSlugs');
    expect(route).toContain('rtoExecutiveReportKinds');
  });
  it('a notification opens the case on the desk', () => {
    const id = '00000000-0000-4000-8000-000000000001';
    expect(notificationDetailHref('rto', 'rto_case', id)).toBe(
      `/rto/rto-cases?view=ALL&case=${id}`,
    );
    expect(source('backend/crates/crm-worker/src/tasks/push.rs')).toContain('"rto_case"');
  });
  it('Sales and Customer 360 show the RTO card', () => {
    expect(source('src/features/sales/booking-payments-sheet.tsx')).toContain('<RtoStatusCard');
    expect(source('src/features/customers/customer-operational-cases.tsx')).toContain(
      '<RtoStatusCard',
    );
  });
});
