import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Inventory dashboard and the booking -> car flow (AGENTS.md §54.7 §9-12, §54.2 §33).
const root = join(__dirname, '..', '..');
const source = (path: string) => readFileSync(join(root, path), 'utf8');
const migrationDir = join(root, 'backend', 'db', 'migrations');
const migration = (prefix: string) => {
  const name = readdirSync(migrationDir).find((file) => file.startsWith(prefix));
  if (!name) throw new Error(`missing migration ${prefix}`);
  return source(join('backend', 'db', 'migrations', name));
};

describe('Bookings record the car bought', () => {
  const sql = migration('202612080001_');
  it('adds variant and colour to bookings', () => {
    expect(sql).toMatch(
      /add column if not exists variant_id uuid references public\.vehicle_variants/,
    );
    expect(sql).toMatch(/add column if not exists color text/);
  });
  it('create_booking_from_quotation takes them, optional, and checks the variant', () => {
    expect(sql).toContain(
      'target_variant_id uuid DEFAULT NULL::uuid, target_color text DEFAULT NULL::text',
    );
    expect(sql).toContain('BOOKING_VARIANT_INVALID');
    expect(sql).toContain(
      'drop function public.create_booking_from_quotation(uuid, bigint, numeric, boolean, boolean, date, uuid)',
    );
    expect(sql).toMatch(
      /grant execute on function public\.create_booking_from_quotation\(uuid, bigint, numeric, boolean, boolean, date, uuid, uuid, text\) to authenticated/,
    );
  });
  it('quick_book_lead passes them through', () => {
    const quick = migration('202612080008_');
    expect(quick).toContain('target_variant_id, target_color');
    expect(quick).toMatch(
      /grant execute on function public\.quick_book_lead\(uuid, uuid, bigint, jsonb, numeric, boolean, boolean, date, uuid, uuid, text\)/,
    );
  });
  it('the web sends them on both booking paths', () => {
    const api = source('src/features/sales/sales-document-api.ts');
    expect(api.match(/target_variant_id: input\.variantId \?\? null/g)?.length).toBe(2);
    expect(api.match(/target_color: input\.color\?\.trim\(\) \|\| null/g)?.length).toBe(2);
  });
});

describe('Booking status follows its car', () => {
  const sql = migration('202612080005_');
  it('allocating moves the booking to ALLOCATED and releasing moves it back', () => {
    expect(sql).toContain('after insert or update of status on public.stock_allocations');
    expect(sql).toContain("set status = 'ALLOCATED'");
    expect(sql).toContain("set status = 'AWAITING_ALLOCATION'");
    expect(sql).toContain('insert into public.booking_status_history');
  });
  it('a reserved car counts as having a car', () => {
    expect(sql).toContain(
      "allocation_row.status in ('RESERVED', 'ALLOCATED', 'READY_FOR_DELIVERY', 'DELIVERED')",
    );
  });
});

describe('Inventory dashboard insights', () => {
  const sql = migration('202612080003_');
  it('is scoped: inventory.view, branch access, never anonymous', () => {
    expect(sql).toContain("app_private.has_permission(current_organization_id, 'inventory.view')");
    expect(sql).toContain('BRANCH_ACCESS_REQUIRED');
    expect(sql).toMatch(
      /revoke all on function public\.get_inventory_dashboard_insights\(uuid\) from public, anon/,
    );
  });
  it('returns what the inventory desk acts on', () => {
    for (const key of ['waiting_summary', 'shortages', 'surplus', 'ageing', 'pipeline', 'today'])
      expect(sql).toContain(`'${key}'`);
  });
  it('fixes the always-zero allocation_pending count', () => {
    expect(sql).toContain('Bookings still waiting for a car');
    expect(sql).not.toMatch(/new_text[\s\S]*'ACTIVE', 'PENDING', 'SUGGESTED'[\s\S]*\$n\$/);
  });
  it('test-drive cars are never counted free', () => {
    expect(migration('202612080006_')).toContain(
      "then 'TEST_DRIVE' else unit_row.status end as status",
    );
  });
  it('flags duplicate catalog variants', () => {
    expect(migration('202612080004_')).toContain("'duplicate_variants'");
  });
});

describe('Pick a car for a booking', () => {
  const sql = migration('202612080007_');
  it('offers only free, non-test-drive cars of the booked variant in reach', () => {
    expect(sql).toContain("unit_row.status = 'AVAILABLE'");
    expect(sql).toContain('unit_row.variant_id = booking_record.variant_id');
    expect(sql).toContain("appointment_row.status in ('SCHEDULED', 'ACTIVE')");
    expect(sql).toContain(
      'app_private.can_access_branch(current_organization_id, unit_row.branch_id)',
    );
  });
  it('allocates through the existing guarded RPC, ALLOCATED, with a request id', () => {
    const dialog = source('src/features/inventory/allocate-for-booking-dialog.tsx');
    expect(dialog).toContain('allocateStockUnit({');
    expect(dialog).toContain("allocationStatus: 'ALLOCATED'");
    expect(dialog).toContain('requestId');
  });
});
