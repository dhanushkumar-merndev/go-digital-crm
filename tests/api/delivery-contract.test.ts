import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { roleNavigation } from '../../src/config/navigation';
import { legacyTabbedPageHref } from '../../src/config/navigation/legacy-redirects';
import { notificationDetailHref, pushOpenHref } from '../../src/lib/navigation/record-links';
import {
  deliveryExecutiveReportKinds,
  deliveryReportKinds,
} from '../../src/features/reports/report-export-query';

// Delivery desk (Delivery Manager + Delivery Executive), built 2026-12-17. The live flows run as the
// real demo users in tests/sql/delivery-flows.sql (npm run test:delivery:sql) and on screen in
// tests/e2e/delivery-flow.spec.mjs (npm run test:e2e:delivery); these checks keep the owner
// decisions and the wiring in place.

const root = process.cwd();
const migrationsDir = join(root, 'backend/db/migrations');
const deliveryMigrations = readdirSync(migrationsDir)
  .filter((name) => name.startsWith('20261217') && name.includes('delivery'))
  .sort();
function migration(prefix: string) {
  const file = deliveryMigrations.find((name) => name.startsWith(prefix));
  if (!file) throw new Error(`migration ${prefix} missing`);
  return readFileSync(join(migrationsDir, file), 'utf8');
}
function source(path: string) {
  return readFileSync(join(root, path), 'utf8');
}

describe('Delivery migrations', () => {
  it('all six are present', () => {
    expect(deliveryMigrations).toHaveLength(6);
  });
  it('never raise 40001 (conflicts are PT409)', () => {
    for (const name of deliveryMigrations) {
      expect(readFileSync(join(migrationsDir, name), 'utf8'), name).not.toContain("'40001'");
    }
    expect(migration('202612170004_')).toContain('DELIVERY_CASE_VERSION_CONFLICT');
    expect(migration('202612170004_')).toContain("'PT409'");
  });
  it('the new tables are reached only through RPCs', () => {
    expect(migration('202612170001_')).toContain(
      "execute format('revoke all on table public.%I from anon, authenticated', table_name);",
    );
  });
  it('the old checklist and PDI functions are retired', () => {
    const work = migration('202612170004_');
    for (const name of [
      'save_delivery_checklist',
      'set_delivery_checklist_item',
      'save_pdi_inspection',
    ]) {
      expect(work).toContain(`revoke execute on function public.${name}`);
    }
  });
});

describe('Owner decisions (2026-12-16)', () => {
  it('every booking opens a case', () => {
    expect(migration('202612170002_')).toContain('create trigger bookings_sync_delivery_case');
  });
  it('payment is a hard gate the Delivery Manager alone can override, with a reason', () => {
    const work = migration('202612170004_');
    expect(work).toContain("when 'PAYMENT' then 'DELIVERY_NEEDS_PAYMENT'");
    expect(work).toContain('function public.override_delivery_payment');
    expect(work).toMatch(
      /override_delivery_payment[\s\S]*?is_delivery_lead[\s\S]*?DELIVERY_LEAD_REQUIRED/,
    );
    expect(work).toContain("message = 'DELIVERY_REASON_REQUIRED'");
  });
  it('the Delivery desk records the PDI and names the technician', () => {
    expect(migration('202612170004_')).toContain("message = 'PDI_TECHNICIAN_REQUIRED'");
    expect(migration('202612170004_')).toContain("message = 'PDI_UNRESOLVED_DEFECTS_REMAIN'");
  });
  it('bays and slots: one car per bay at a time', () => {
    expect(migration('202612170001_')).toContain('delivery_slots_no_overlap exclude using gist');
    expect(migration('202612170004_')).toContain("message = 'DELIVERY_SLOT_TAKEN'");
  });
  it('only the Delivery desk makes a car Ready or Delivered', () => {
    expect(migration('202612170006_')).toContain("message = 'USE_DELIVERY_DESK'");
    expect(source('src/features/inventory/inventory-dialogs.tsx')).not.toContain(
      "ALLOCATED: ['READY_FOR_DELIVERY']",
    );
    expect(source('src/features/sales/sales-document-workspace.tsx')).not.toContain(
      "? ['READY_FOR_DELIVERY']",
    );
  });
  it('the old operations desk no longer works Delivery cases', () => {
    expect(migration('202612170005_')).toContain('USE_DELIVERY_DESK');
  });
  it('payment overrides are reported to the Delivery Manager only', () => {
    expect(deliveryReportKinds).toContain('DELIVERY_OVERRIDES');
    expect(deliveryExecutiveReportKinds).not.toContain('DELIVERY_OVERRIDES');
  });
});

describe('Web wiring', () => {
  it('both roles get the same six pages', () => {
    const pages = [
      'dashboard',
      'upcoming-deliveries',
      'delivery-planner',
      'feedback',
      'reports',
      'my-performance',
    ];
    for (const role of ['delivery', 'delivery-executive'] as const) {
      expect(roleNavigation[role].items.map((item) => item.slug)).toEqual(pages);
    }
  });
  it('the route sends both roles to the Delivery desk', () => {
    const route = source('src/app/[role]/[[...slug]]/page.tsx');
    expect(route).toContain('deliveryDeskSlugs');
    expect(route).toContain('deliveryExecutiveReportKinds');
  });
  it('old delivery pages open their Deliveries tab', () => {
    expect(legacyTabbedPageHref('delivery', 'ready-for-delivery')).toBe(
      '/delivery/upcoming-deliveries?view=READY',
    );
    expect(legacyTabbedPageHref('delivery-executive', 'delivery-photos')).toBe(
      '/delivery-executive/upcoming-deliveries?view=DELIVERED',
    );
    expect(legacyTabbedPageHref('delivery', 'delivery-planner')).toBeNull();
  });
  it('a notification or a push opens the case on the desk', () => {
    const id = '00000000-0000-4000-8000-000000000001';
    expect(notificationDetailHref('delivery', 'delivery_case', id)).toBe(
      `/delivery/upcoming-deliveries?view=ALL&case=${id}`,
    );
    expect(pushOpenHref('delivery-executive', `delivery_case:${id}`)).toBe(
      `/delivery-executive/upcoming-deliveries?view=ALL&case=${id}`,
    );
    expect(source('backend/crates/crm-worker/src/tasks/push.rs')).toContain('"delivery_case"');
  });
  it('Sales and Customer 360 show the Delivery card', () => {
    expect(source('src/features/sales/booking-payments-sheet.tsx')).toContain(
      '<DeliveryStatusCard',
    );
    expect(source('src/features/customers/customer-operational-cases.tsx')).toContain(
      '<DeliveryStatusCard',
    );
  });
  it('the old checklist and PDI screens are gone from the operations desk', () => {
    expect(source('src/features/operations/operational-case-dialogs.tsx')).not.toContain(
      'PdiInspectionDialog',
    );
    expect(source('src/features/operations/operational-case-api.ts')).not.toContain(
      'save_delivery_checklist',
    );
  });
});
