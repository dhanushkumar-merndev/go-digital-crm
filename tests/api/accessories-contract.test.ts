import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { roleNavigation } from '../../src/config/navigation';
import { legacyTabbedPageHref } from '../../src/config/navigation/legacy-redirects';
import { notificationDetailHref, pushOpenHref } from '../../src/lib/navigation/record-links';
import {
  accessoriesExecutiveReportKinds,
  accessoriesReportKinds,
} from '../../src/features/reports/report-export-query';

// Accessories desk (Accessories Manager + Accessories Executive), built 2026-12-20 from the owner
// plan of 2026-12-17. The live flows run as the real demo users in tests/sql/accessories-flows.sql
// (npm run test:accessories:sql) and on screen in tests/e2e/accessories-flow.spec.mjs
// (npm run test:e2e:accessories); these checks keep the owner decisions and the wiring in place.

const root = process.cwd();
const migrationsDir = join(root, 'backend/db/migrations');
const accessoriesMigrations = readdirSync(migrationsDir)
  .filter((name) => name.startsWith('20261220') && name.includes('accessories'))
  .sort();
function migration(prefix: string) {
  const file = accessoriesMigrations.find((name) => name.startsWith(prefix));
  if (!file) throw new Error(`migration ${prefix} missing`);
  return readFileSync(join(migrationsDir, file), 'utf8');
}
function source(path: string) {
  return readFileSync(join(root, path), 'utf8');
}

describe('Accessories migrations', () => {
  it('all six are present', () => {
    expect(accessoriesMigrations).toHaveLength(6);
  });
  it('never raise 40001 (conflicts are PT409)', () => {
    for (const name of accessoriesMigrations) {
      expect(readFileSync(join(migrationsDir, name), 'utf8'), name).not.toContain("'40001'");
    }
    expect(migration('202612200004_')).toContain(
      "errcode = 'PT409', message = 'ACCESSORY_JOB_VERSION_CONFLICT'",
    );
  });
  it('the new tables are reached only through RPCs', () => {
    expect(migration('202612200001_')).toContain(
      "execute format('revoke all on table public.%I from anon, authenticated', table_name);",
    );
  });
});

describe('Owner decisions (2026-12-17)', () => {
  it('Sales picks items or a pack on the quotation; booking hands them to the desk', () => {
    const sync = migration('202612200002_');
    expect(sync).toContain('create trigger bookings_sync_accessory_job');
    expect(sync).toContain("message = 'QUOTATION_ACCESSORY_NOT_FOUND'");
    expect(migration('202612200006_')).toContain("'accessory_pack_id', item_row.accessory_pack_id");
  });
  it('an Executive discount above the limit waits for the Manager', () => {
    expect(migration('202612200004_')).toContain(
      "approval := case when discount_pct > coalesce(limit_pct, 10) and not lead then 'PENDING' else 'NOT_NEEDED' end;",
    );
  });
  it('items added after booking raise what the customer owes', () => {
    expect(migration('202612200002_')).toContain(
      'app_private.booking_accessory_addons(target_booking.id)',
    );
  });
  it("Delivery's Accessories line reads the fitting job", () => {
    expect(migration('202612200002_')).toContain('app_private.accessory_delivery_gate');
  });
  it('the old booking-accessory paths send people to the desk', () => {
    expect(migration('202612200005_')).toContain("message = 'USE_ACCESSORIES_DESK'");
  });
  it('the catalogue, orders and approvals are the Manager’s', () => {
    expect(migration('202612200005_')).toContain("message = 'ACCESSORIES_LEAD_REQUIRED'");
    expect(migration('202612200005_')).toContain(
      'app_private.accessories_user_is_lead(organization, auth.uid())',
    );
  });
  it('the reorder alert runs only in the morning', () => {
    expect(migration('202612200005_')).toContain(
      "extract(hour from now() at time zone 'Asia/Kolkata') between 9 and 11",
    );
    expect(source('backend/crates/crm-worker/src/tasks/minute.rs')).toContain(
      'accessories_reorder',
    );
  });
  it('the team report is the Manager’s only', () => {
    expect(accessoriesReportKinds).toContain('ACCESSORY_TEAM');
    expect(accessoriesExecutiveReportKinds).not.toContain('ACCESSORY_TEAM');
  });
});

describe('Web wiring', () => {
  it('both roles get the same seven pages', () => {
    const pages = [
      'dashboard',
      'fitting-jobs',
      'counter-sales',
      'stock',
      'catalogue',
      'reports',
      'my-performance',
    ];
    for (const role of ['accessories-manager', 'accessories-executive'] as const) {
      expect(roleNavigation[role].items.map((item) => item.slug)).toEqual(pages);
    }
  });
  it('the route sends both roles to the Accessories desk', () => {
    const route = source('src/app/[role]/[[...slug]]/page.tsx');
    expect(route).toContain('accessoriesDeskSlugs');
    expect(route).toContain('accessoriesExecutiveReportKinds');
  });
  it('the old Stock Check link opens Stock & Orders', () => {
    expect(legacyTabbedPageHref('accessories-executive', 'stock-check')).toBe(
      '/accessories-executive/stock?tab=stock',
    );
    expect(legacyTabbedPageHref('accessories-manager', 'fitting-jobs')).toBeNull();
  });
  it('a notification or a push opens the record on the desk', () => {
    const id = '00000000-0000-4000-8000-000000000001';
    expect(notificationDetailHref('accessories-manager', 'accessory_job', id)).toBe(
      `/accessories-manager/fitting-jobs?view=ALL&job=${id}`,
    );
    expect(pushOpenHref('accessories-executive', `accessory_order:${id}`)).toBe(
      `/accessories-executive/stock?tab=orders&order=${id}`,
    );
    expect(source('backend/crates/crm-worker/src/tasks/push.rs')).toContain('"accessory_job"');
  });
  it('Sales picks on the quotation and sees the card on the booking and Customer 360', () => {
    expect(source('src/features/sales/quotation-create-view.tsx')).toContain(
      '<AccessoryPickerDialog',
    );
    expect(source('src/features/sales/booking-payments-sheet.tsx')).toContain(
      '<AccessoriesStatusCard',
    );
    expect(source('src/features/customers/customer-operational-cases.tsx')).toContain(
      '<AccessoriesStatusCard',
    );
    expect(source('src/features/delivery/delivery-case-work.tsx')).toContain(
      '<AccessoriesStatusCard',
    );
  });
  it('Inventory only reads accessories now', () => {
    const page = source('src/features/inventory/accessories-workspace.tsx');
    expect(page).not.toContain('upsertAccessory');
    expect(page).not.toContain('<AccessoryFitmentPanel');
    expect(source('src/features/accessories/accessories-stock-orders.tsx')).toContain(
      '<AccessoryBranchStockPanel canAdjust={isLead}',
    );
  });
});

// Free accessories per showroom (owner decision 2026-12-18). The live rules run as demo users in
// tests/sql/accessory-free-flows.sql (npm run test:accessories-free:sql).
describe('Free accessories per showroom', () => {
  const free = readFileSync(join(migrationsDir, '202612220001_accessory_free_offers.sql'), 'utf8');
  it('only the Accessories Manager sets it, and all showrooms needs organisation-wide scope', () => {
    expect(free).toContain("accessories_actor_org('accessories.manage')");
    expect(free).toContain("message = 'ACCESSORIES_LEAD_REQUIRED'");
    expect(free).toContain('has_organization_wide_scope(organization)');
    expect(free).toContain('app_private.can_access_branch(organization, branch)');
  });
  it("a showroom's own setting wins over head office, and an expired date stops counting", () => {
    expect(free).toContain('order by (live.branch_id is null) limit 1');
    expect(free).toContain('setting_row.free_until >= day_value.day');
  });
  it('the server prices a free line at nothing and keeps it out of the discount to approve', () => {
    expect(free).toContain('item_adjustment := -(item_quantity * item_unit_price);');
    expect(free).toContain('if not item_free then');
    expect(free).toContain('free_line');
  });
  it('booking and desk additions carry the free mark; changes are audited, never hard-deleted', () => {
    expect(free).toContain('item_row.free_offer');
    expect(free).toContain('unit_value := case when item_free then 0 else target_unit_price end;');
    expect(free).toContain("'accessory.free_set'");
    expect(free).toContain('set deleted_at = now()');
    expect(free).not.toContain("'40001'");
  });
  it('the catalogue offers Free / paid; Sales sees it and totals skip it', () => {
    expect(source('src/features/accessories/accessories-catalogue.tsx')).toContain('Free / paid');
    expect(source('src/features/accessories/accessory-picker.tsx')).toContain(
      '(line.free ? 0 : line.quantity * line.unitPrice)',
    );
    expect(source('src/features/sales/sales-document-api.ts')).toContain('free_offer');
  });
});
