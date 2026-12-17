import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Inventory pages finished on 2026-12-08: test-drive fleet, transfers, accessory stock, ageing,
// performance, reports and the activity log. The live flows run in tests/sql/inventory-flows.sql
// (npm run test:inventory:sql); these checks keep the contracts and UI wiring in place.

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

describe('Test-drive fleet', () => {
  const sql = migration('202612080022_');
  it('a drive can be booked without a car and cannot start without one', () => {
    expect(sql).toContain(
      "'((stock_unit_id IS NOT NULL) OR (status = ANY (ARRAY[''SCHEDULED''::text, ''CANCELLED''::text])))'",
    );
    expect(sql).toContain("message = 'TEST_DRIVE_WAITING_FOR_CAR'");
    expect(sql).toContain("'TEST_DRIVE_CAR', null, appointment_row.id");
  });
  it('assigning a fleet car checks condition, papers and the schedule', () => {
    for (const code of [
      'FLEET_CAR_NOT_READY',
      'FLEET_CAR_PAPERS_EXPIRED',
      'FLEET_CAR_REGISTRATION_MISSING',
      'TEST_DRIVE_VEHICLE_SCHEDULE_CONFLICT',
    ])
      expect(sql).toContain(code);
  });
  it('only the manager adds or retires fleet cars', () => {
    expect(sql.match(/message = 'INVENTORY_LEAD_REQUIRED'/g)?.length).toBeGreaterThanOrEqual(2);
  });
  it('service due is never null', () => {
    expect(migration('202612080032_')).toContain(
      'coalesce(fleet_row.next_service_date < current_date + 14',
    );
  });
  it('the page, the queue action and the Sales form are wired', () => {
    expect(source('src/features/inventory/inventory-fleet-workspace.tsx')).toContain(
      '<UnderlineTabs',
    );
    expect(source('src/features/inventory/inventory-requests-workspace.tsx')).toContain(
      'Assign fleet car',
    );
    expect(source('src/features/test-drives/test-drive-create-view.tsx')).toContain(
      'Inventory will assign the car',
    );
    expect(source('src/features/test-drives/test-drive-workspace.tsx')).toContain(
      'Waiting for a car',
    );
    expect(source('mobile/src/features/test-drives/test-drive-screen.tsx')).toContain(
      'Waiting for a car',
    );
  });
});

describe('Stock transfers with acceptance', () => {
  const sql = migration('202612080023_');
  it('request, dispatch, receive, reject and cancel each check the right branch', () => {
    for (const code of [
      'TRANSFER_SENDING_BRANCH_ONLY',
      'TRANSFER_RECEIVING_BRANCH_ONLY',
      'TRANSFER_CANCEL_NOT_ALLOWED',
      'TRANSFER_REASON_REQUIRED',
    ])
      expect(sql).toContain(code);
    expect(sql).toContain('stock_transfers_open_unit_idx');
    expect(sql).toContain("set status = 'IN_TRANSIT'");
    expect(sql).toContain("'BRANCH_TRANSFER', transfer_row.transfer_number");
    expect(sql).toContain("errcode = 'PT409', message = 'STOCK_TRANSFER_VERSION_CONFLICT'");
  });
  it('the car detail no longer moves a car instantly', () => {
    const dialogs = source('src/features/inventory/inventory-dialogs.tsx');
    expect(dialogs).not.toContain('moveMutation');
    expect(dialogs).toContain('Open Stock Transfer');
    expect(source('src/features/inventory/inventory-workspace.tsx')).toContain(
      '<StockTransfersWorkspace',
    );
  });
});

describe('Accessory branch stock and fitment', () => {
  const sql = migration('202612080024_');
  it('stock is per branch, totals follow it, and fitting uses it', () => {
    expect(sql).toContain('create table if not exists public.accessory_branch_stock');
    expect(sql).toContain('accessory_branch_stock_sync_total');
    expect(sql).toContain("message = 'ACCESSORY_NOT_ENOUGH_STOCK'");
    expect(sql).toContain("message = 'ACCESSORY_STOCK_WOULD_GO_NEGATIVE'");
    expect(sql).toContain('bookings_cancel_accessories');
  });
  it('the catalogue edit no longer overwrites stock', () => {
    expect(sql).toContain('stock_quantity = stock_quantity,');
  });
  it('Inventory reads accessory stock, the catalogue and movements; fitting moved to the desk', () => {
    const page = source('src/features/inventory/accessories-workspace.tsx');
    for (const piece of [
      '<AccessoryBranchStockPanel',
      '<AccessoryCatalogueItems',
      '<AccessoryMovementPanel',
    ])
      expect(page).toContain(piece);
    // 2026-12-17: the "To fit" queue is the Accessories desk's Fitting Jobs now.
    expect(page).not.toContain('<AccessoryFitmentPanel');
  });
});

describe('Stock ageing, performance, reports and activity log', () => {
  it('ageing shows unsold cars with a suggested action', () => {
    const sql = migration('202612080025_');
    expect(sql).toContain("normalized_status = 'UNSOLD'");
    for (const action of ["'ALLOCATE'", "'TRANSFER'", "'DISCOUNT'", "'PUSH_SALES'"])
      expect(sql).toContain(action);
    expect(source('src/features/inventory/inventory-query.ts')).toContain(
      "view === 'ageing' ? 'unsold'",
    );
  });
  it('performance is own-only for executives, everyone for the manager', () => {
    const sql = migration('202612080026_');
    expect(sql).toContain('target_user_id <> auth.uid() and not lead');
    expect(source('src/features/inventory/inventory-performance.tsx')).toContain('Each person');
  });
  it('inventory reports are scoped to the requester’s branches and come before the admin branch', () => {
    const sql = migration('202612080027_');
    expect(sql).toContain('app_private.report_branch_ids');
    expect(sql).toContain("permission_row.permission_key = 'report.export'");
    expect(migration('202612080028_')).toContain("like 'INVENTORY\\_%' then");
    expect(source('src/features/reports/report-export-query.ts')).toContain(
      'INVENTORY_STOCK_REGISTER',
    );
  });
  it('the activity log is manager-only and on the manager’s menu', () => {
    expect(migration('202612080029_')).toContain("message = 'INVENTORY_LEAD_REQUIRED'");
    const nav = source('src/config/navigation/index.ts');
    expect(nav).toContain("['Activity Log', 'activity-log', 'ScrollText']");
    expect(nav).toContain("['Test-Drive Fleet', 'test-drive-fleet', 'Route']");
  });
  it('every Inventory list has a date picker', () => {
    for (const file of [
      'src/features/inventory/inventory-workspace.tsx',
      'src/features/inventory/inventory-requests-workspace.tsx',
      'src/features/inventory/inventory-orders-workspace.tsx',
      'src/features/inventory/inventory-transfers-workspace.tsx',
      'src/features/inventory/accessory-stock-panels.tsx',
      'src/features/inventory/inventory-activity-log.tsx',
    ])
      expect(source(file)).toMatch(/<DateRangeField|<DatePickerInput/);
  });
});
