import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Inventory requests, test-drive fleet, replace / release, lost bookings (AGENTS.md §54.7 §8-15).
const root = join(__dirname, '..', '..');
const source = (path: string) => readFileSync(join(root, path), 'utf8');
const migrationDir = join(root, 'backend', 'db', 'migrations');
const migration = (prefix: string) => {
  const name = readdirSync(migrationDir).find((file) => file.startsWith(prefix));
  if (!name) throw new Error(`missing migration ${prefix}`);
  return source(join('backend', 'db', 'migrations', name));
};

describe('Foundation: stock classes, fleet, requests', () => {
  const sql = migration('202612080010_');
  it('splits sales stock from the test-drive fleet', () => {
    expect(sql).toContain("check (stock_class in ('SALE', 'TEST_DRIVE'))");
    expect(sql).toContain('create table if not exists public.test_drive_fleet_vehicles');
    expect(sql).toContain("set stock_class = 'TEST_DRIVE'");
  });
  it('requests carry kind, status, claim and version, read through RLS only', () => {
    expect(sql).toContain(
      "kind in ('BOOKING_CAR', 'TEST_DRIVE_CAR', 'REPLACE_CAR', 'RELEASE_CAR')",
    );
    expect(sql).toContain("status in ('PENDING', 'IN_PROCESS', 'DONE', 'CANCELLED', 'FAILED')");
    expect(sql).toContain('alter table public.inventory_requests enable row level security');
    expect(sql).toContain(
      'revoke all on table public.inventory_requests, public.inventory_request_events from anon, authenticated',
    );
    expect(sql).toContain('inventory_requests_open_booking_idx');
  });
  it('a booking opens a request and allocation closes it', () => {
    expect(sql).toContain('after insert on public.bookings');
    expect(sql).toContain('after insert or update of status on public.stock_allocations');
  });
  it('executives may allocate and move, and the preset patch is guarded', () => {
    expect(sql).toContain("permission_key in ('inventory.allocate', 'inventory.move')");
    expect(sql).toContain('apply_default_inventory_role_permissions anchor not found');
  });
  it('the dashboard and car picker offer sales stock only', () => {
    expect(sql).toContain('get_inventory_dashboard_insights anchor not found');
    expect(sql).toContain('get_booking_allocation_candidates anchor not found');
    expect(sql).toContain("and unit_row.stock_class = 'SALE'");
  });
});

describe('Request flow', () => {
  const sql = migration('202612080011_inventory_requests_flow');
  it('actions are permission checked, version checked with PT409 and audited', () => {
    expect(sql).toContain("app_private.inventory_actor_org('inventory.allocate')");
    expect(sql).toContain("errcode = 'PT409', message = 'INVENTORY_REQUEST_VERSION_CONFLICT'");
    expect(sql).not.toContain("'40001'");
    expect(sql).toContain("'inventory_request.' || event_name");
  });
  it('only an inventory lead reassigns', () => {
    expect(sql).toContain("message = 'INVENTORY_LEAD_REQUIRED'");
  });
  it('replacing keeps the booking allocated and can put a damaged car on hold', () => {
    expect(sql).toContain("set_config('app.inventory_replacing', 'on', true)");
    expect(sql).toContain("case when damaged then 'HOLD' else 'AVAILABLE' end");
    expect(sql).toContain("'inventory.allocation_replaced'");
  });
  it('cancelling a booking with a car asks Inventory to release instead of refusing', () => {
    expect(sql).toContain('transition_booking_status anchor not found');
    expect(sql).toContain("'RELEASE_CAR'");
    expect(sql).toContain("'cancel_pending', true");
    expect(sql).toContain('booking cancelled as requested');
  });
  it('a lost lead cancels its bookings or asks for the car back', () => {
    expect(sql).toContain('after update of lifecycle_status on public.leads');
    expect(sql).toContain("'Lead marked lost'");
  });
  it('the queue resolves branches once', () => {
    expect(migration('202612080012_')).toContain('with accessible as materialized');
  });
});

describe('Request queue page', () => {
  const page = source('src/features/inventory/inventory-requests-workspace.tsx');
  const api = source('src/features/inventory/inventory-requests-api.ts');
  it('is server paginated with a debounced page-local search', () => {
    expect(page).toContain('useDebouncedValue(searchText, 300)');
    expect(api).toContain('page_size: query.pageSize');
  });
  it('done bookings that hold a car can still be replaced or released', () => {
    expect(page).toContain("row.status === 'DONE' && row.kind !== 'RELEASE_CAR'");
    expect(page).toContain('releaseStockAllocation({');
  });
  it('the car picker replaces through the atomic RPC', () => {
    expect(source('src/features/inventory/allocate-for-booking-dialog.tsx')).toContain(
      'replaceStockAllocation({',
    );
  });
});

describe('Future stock orders', () => {
  const sql = migration('202612080013_');
  it('orders are read through RLS and written only by RPCs', () => {
    expect(sql).toContain('alter table public.stock_orders enable row level security');
    expect(sql).toContain('revoke all on table public.stock_orders from anon, authenticated');
    expect(sql).toContain("app_private.inventory_actor_org('inventory.create')");
  });
  it('an order for a booking is one car and moves its request to In process', () => {
    expect(sql).toContain('check (booking_id is null or quantity = 1)');
    expect(sql).toContain('stock_orders_open_booking_idx');
    expect(sql).toContain("'Car ordered (' || next_number");
  });
  it('receiving uses the normal intake and allocates a booking order straight away', () => {
    expect(sql).toContain('created := public.create_stock_unit(');
    expect(sql).toContain('perform public.allocate_stock_unit(unit_ids[1]');
    expect(sql).toContain("message = 'ORDER_UNITS_COUNT_INVALID'");
  });
  it('only the manager cancels an order, with a reason; conflicts are PT409', () => {
    expect(sql).toContain("message = 'INVENTORY_LEAD_REQUIRED'");
    expect(sql).toContain("message = 'ORDER_CANCEL_REASON_REQUIRED'");
    expect(sql).toContain("errcode = 'PT409', message = 'STOCK_ORDER_VERSION_CONFLICT'");
  });
  it('Vehicle Inventory lists sales stock only and returns the hold reason', () => {
    expect(sql).toContain('get_stock_unit_page anchor not found');
    expect(sql).toContain("and stock_row.stock_class = 'SALE'");
    expect(sql).toContain("'hold_reason', page_row.hold_reason");
  });
  it('the request queue shows the open order', () => {
    expect(sql).toContain('get_inventory_request_page anchor not found');
  });
  it('arrived this month counts cars, not completed orders', () => {
    expect(migration('202612080014_')).toContain(
      'join scoped on scoped.id = unit_row.stock_order_id',
    );
  });
  it('the request queue can order a car for a booking', () => {
    const page = source('src/features/inventory/inventory-requests-workspace.tsx');
    expect(page).toContain('Order a car for this booking');
    expect(page).toContain('<NewStockOrderDialog');
  });
});

describe('Inventory dashboard work panel', () => {
  const sql = migration('202612080015_');
  it('one call returns requests, own work, team load, orders and fleet health', () => {
    expect(sql).toContain('create or replace function public.get_inventory_dashboard_work');
    expect(sql).toContain("app_private.inventory_actor_org('inventory.view')");
    for (const key of ["'my_requests'", "'team_load'", "'orders'", "'fleet'", "'papers_missing'"])
      expect(sql).toContain(key);
  });
  it('team load lists every inventory person in scope, manager only', () => {
    expect(migration('202612080016_')).toContain(
      'left join requests request_row on request_row.claimed_by = profile_row.id',
    );
    expect(sql).toContain("'team_load', case when lead then");
  });
  it('the dashboard renders the panel and the workspace keeps its wiring', () => {
    const dashboard = source('src/features/inventory/inventory-dashboard.tsx');
    for (const piece of [
      '<NeedsActionNow',
      '<RequestsTab',
      '<FleetTab',
      '<OrdersCard',
      '<UnderlineTabs',
    ])
      expect(dashboard).toContain(piece);
    const workspace = source('src/features/inventory/inventory-workspace.tsx');
    expect(workspace).toContain('<StockOrdersWorkspace');
    expect(workspace).toContain('branches={branchOptions}');
    expect(workspace).toContain('row.original.hold_reason');
    expect(workspace).toContain("{ value: 'in-stock', label: 'In stock' }");
    expect(migration('202612080018_')).toContain("normalized_status = 'IN_STOCK'");
  });
});
