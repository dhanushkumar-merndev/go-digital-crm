import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Inventory round 2 (2026-12-08): one page layout, form dialogs, fixes offered with refusals,
// By model, reports for every role, request-and-approve, prices, yard, arrival checks and stock
// counts. The live behaviour runs in tests/sql/inventory-flows.sql; these keep the wiring.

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
const inventoryDir = join(root, 'src/features/inventory');
const inventoryFiles = readdirSync(inventoryDir)
  .filter((name) => name.endsWith('.tsx'))
  .map((name) => ({ name, text: readFileSync(join(inventoryDir, name), 'utf8') }));

describe('One layout and standard dialogs', () => {
  it('no Inventory screen builds a raw Dialog; forms use FormDialog', () => {
    for (const file of inventoryFiles) {
      if (file.name === 'allocate-for-booking-dialog.tsx') continue; // standard layout, image header
      expect(file.text, file.name).not.toContain('<DialogContent');
    }
    expect(source('src/features/imports/record-import-dialog.tsx')).toContain('<FormDialog');
  });
  it('Stock Transfer and Stock Allocation have one tab row owned by the page', () => {
    const page = source('src/features/inventory/inventory-workspace.tsx');
    expect(page).toContain("{ value: 'LOG', label: 'Movement log' }");
    expect(page).toContain("{ value: 'HISTORY', label: 'Allocation history' }");
    expect(source('src/features/inventory/inventory-transfers-workspace.tsx')).not.toContain(
      'UnderlineTabs',
    );
    expect(source('src/features/inventory/inventory-requests-workspace.tsx')).not.toContain(
      'UnderlineTabs',
    );
  });
  it('Fleet and Stock Ageing put their tabs above the KPIs', () => {
    for (const path of [
      'src/features/inventory/inventory-fleet-workspace.tsx',
      'src/features/inventory/inventory-ageing-summary.tsx',
    ]) {
      const text = source(path);
      expect(text.indexOf('<UnderlineTabs'), path).toBeLessThan(text.indexOf('<KpiGrid'));
    }
  });
  it('the CRM ignores the computer dark mode', () => {
    expect(source('src/app/globals.css')).toContain(
      '@custom-variant dark (&:where(.dark, .dark *));',
    );
  });
});

describe('Refusals come with the fix', () => {
  it('a fleet car with drives can hand them back and retire', () => {
    const sql = migration('202612080036_');
    expect(sql).toContain('create or replace function public.release_fleet_car_drives(');
    expect(sql).toContain("'TEST_DRIVE_CAR', null, drive_row.id");
    expect(sql).toContain("message = 'FLEET_DRIVE_ON_ROAD'");
    const dialog = source('src/features/inventory/inventory-fleet-workspace.tsx');
    expect(dialog).toContain('<ErrorWithFix');
    expect(dialog).toContain('Move to another car');
    expect(dialog).toContain('Send back to wait');
  });
  it('photo failures are plain words and do not lose the form', () => {
    expect(source('src/lib/media-urls.ts')).toContain('export function imageUploadMessage');
    // The catalogue editor moved to the Accessories desk on 2026-12-17.
    expect(source('src/features/accessories/accessories-catalogue.tsx')).toContain(
      'saved without the photo',
    );
  });
});

describe('By model, reports and performance', () => {
  it('every model has its counts, including zero', () => {
    const sql = migration('202612080037_');
    for (const key of ['in_stock', 'available', 'on_order', 'demo_fleet', 'bookings_waiting'])
      expect(sql).toContain(`'${key}'`);
    expect(source('src/features/inventory/inventory-workspace.tsx')).toContain(
      "{ value: 'models', label: 'By model' }",
    );
  });
  it('reports take a period and branch-scoped people get Inventory reports', () => {
    const sql = migration('202612080038_');
    expect(sql).toContain("normalized_key not like 'INVENTORY\\_%'");
    expect(sql).toContain('target_from date DEFAULT NULL::date, target_to date DEFAULT NULL::date');
    expect(source('src/features/reports/report-export-workspace.tsx')).toContain('<DateRangeField');
  });
  it('My Performance lists the closed requests', () => {
    expect(migration('202612080039_')).toContain(
      'create or replace function public.get_inventory_work_log(',
    );
    expect(source('src/features/inventory/inventory-performance.tsx')).toContain(
      "rpc('get_inventory_work_log'",
    );
  });
});

describe('Request-and-approve for missing items', () => {
  const sql = migration('202612080040_');
  it('only the right people approve, and approval creates the item', () => {
    expect(sql).toContain(
      "then app_private.has_permission(target_organization, 'accessories.manage')",
    );
    expect(sql).toContain('insert into public.vehicle_colours (organization_id, name, active)');
    expect(sql).toContain("message = 'MASTER_DATA_ALREADY_EXISTS'");
  });
  it('the colour picker offers Request it', () => {
    expect(source('src/components/domain/vehicle-colour-input.tsx')).toContain('Request it');
  });
});

describe('Prices, yard, arrival checks and stock counts', () => {
  it('cost is shown only to people who update inventory', () => {
    const sql = migration('202612080041_');
    expect(sql).toContain(
      "select app_private.has_permission(target_organization, 'inventory.update');",
    );
    expect(sql).toContain(
      'case when app_private.can_see_stock_cost(stock_row.organization_id) then stock_row.purchase_cost end',
    );
  });
  it('a damaged arrival puts the car on hold', () => {
    const sql = migration('202612080042_');
    expect(sql).toContain(
      "when outcome = 'DAMAGED' and unit_row.status in ('AVAILABLE', 'INCOMING') then 'HOLD'",
    );
  });
  it('closing a count turns unticked cars into missing', () => {
    expect(migration('202612080043_')).toContain(
      "note = coalesce(note, 'Not ticked when the count was closed')",
    );
  });
  it('delivery moves the car and its booking', () => {
    const sql = migration('202612080034_');
    expect(sql).toContain("message = 'DELIVERY_CAR_NOT_ALLOCATED'");
    expect(sql).toContain('after update of status on public.delivery_cases');
  });
});
