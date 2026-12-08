import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { readRpc } from '@/lib/supabase/read-rpc';

// Accessory stock per branch, the fitment ("to fit") queue and the movement log.

const count = z.coerce.number().int().nonnegative();
const money = z.coerce.number();
const text = z.string().nullable();

const stockRowSchema = z.object({
  accessory_id: z.uuid(),
  name: z.string(),
  part_number: z.string(),
  category: z.string(),
  price: money,
  oem: z.boolean(),
  image_object_file_id: z.string().nullable(),
  branch_id: z.uuid(),
  branch_name: z.string(),
  quantity: count,
  reorder_level: count,
  reserved: count,
  on_order_for_bookings: count,
  available: count,
  is_low: z.boolean(),
});
export type AccessoryStockRow = z.infer<typeof stockRowSchema>;

export async function fetchAccessoryStock(
  query: { branchId: string; search: string; lowOnly: boolean; page: number; pageSize: number },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_accessory_stock_page', {
    target_branch_id: query.branchId || null,
    target_search: query.search.trim() || null,
    target_low_only: query.lowOnly,
    page_number: query.page,
    page_size: query.pageSize,
  });
  return z
    .object({
      total: count,
      can_manage: z.boolean(),
      kpis: z.object({
        items: count,
        units: count,
        stock_value: money,
        low: count,
        out: count,
        reserved: count,
      }),
      rows: z.array(stockRowSchema),
    })
    .parse(await readRpc(request, signal));
}

export async function adjustAccessoryStock(input: {
  accessoryId: string;
  branchId: string;
  kind: 'RECEIVE' | 'ADJUST';
  quantity: number;
  reason: string;
}) {
  const { data, error } = await createClient().rpc('adjust_accessory_stock', {
    target_accessory_id: input.accessoryId,
    target_branch_id: input.branchId,
    target_kind: input.kind,
    target_quantity: input.quantity,
    target_reason: input.reason.trim() || null,
  });
  if (error) throw error;
  return data;
}

export async function setAccessoryReorderLevel(
  accessoryId: string,
  branchId: string,
  level: number,
) {
  const { error } = await createClient().rpc('set_accessory_reorder_level', {
    target_accessory_id: accessoryId,
    target_branch_id: branchId,
    target_level: level,
  });
  if (error) throw error;
}

export const fitmentViews = [
  'TO_FIT',
  'ORDERED',
  'ALLOCATED',
  'FITTED',
  'CANCELLED',
  'ALL',
] as const;
export type FitmentView = (typeof fitmentViews)[number];

const fitmentRowSchema = z.object({
  id: z.uuid(),
  version: z.coerce.number().int().positive(),
  status: z.enum(['ORDERED', 'ALLOCATED', 'FITTED', 'CANCELLED']),
  quantity: count,
  unit_price: money,
  fitted_at: text,
  cancelled_at: text,
  accessory_name: z.string(),
  part_number: z.string(),
  image_object_file_id: z.string().nullable(),
  booking_number: z.string(),
  expected_delivery_date: text,
  booking_status: z.string(),
  branch_name: z.string(),
  customer_name: text,
  fitted_by_name: text,
  vin: text,
  branch_quantity: count,
});
export type FitmentRow = z.infer<typeof fitmentRowSchema>;

export async function fetchFitments(
  query: { view: FitmentView; branchId: string; search: string; page: number; pageSize: number },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_accessory_fitment_page', {
    target_view: query.view,
    target_branch_id: query.branchId || null,
    target_search: query.search.trim() || null,
    page_number: query.page,
    page_size: query.pageSize,
  });
  return z
    .object({
      total: count,
      can_manage: z.boolean(),
      counts: z.record(z.enum(fitmentViews), count),
      kpis: z.object({ fitted_30d: count, due_7d: count, overdue: count, revenue_30d: money }),
      rows: z.array(fitmentRowSchema),
    })
    .parse(await readRpc(request, signal));
}

export async function updateFitment(
  id: string,
  version: number,
  action: 'ALLOCATE' | 'FIT' | 'CANCEL',
  reason = '',
) {
  const { data, error } = await createClient().rpc('update_booking_accessory_fitment', {
    target_booking_accessory_id: id,
    expected_version: version,
    target_action: action,
    target_reason: reason.trim() || null,
  });
  if (error) throw error;
  return data;
}

const movementRowSchema = z.object({
  id: z.uuid(),
  movement_type: z.enum(['RECEIVED', 'FITTED', 'RETURNED', 'ADJUSTED']),
  quantity_change: z.coerce.number().int(),
  quantity_after: count,
  reason: text,
  created_at: z.string(),
  accessory_name: z.string(),
  part_number: z.string(),
  branch_name: z.string(),
  actor_name: text,
});
export type AccessoryMovementRow = z.infer<typeof movementRowSchema>;

export async function fetchAccessoryMovements(
  query: {
    branchId: string;
    search: string;
    from: string;
    to: string;
    page: number;
    pageSize: number;
  },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_accessory_movement_page', {
    target_branch_id: query.branchId || null,
    target_search: query.search.trim() || null,
    target_from: query.from || null,
    target_to: query.to || null,
    page_number: query.page,
    page_size: query.pageSize,
  });
  return z
    .object({ total: count, rows: z.array(movementRowSchema) })
    .parse(await readRpc(request, signal));
}

const accessoryErrors: Record<string, string> = {
  ACCESSORY_QUANTITY_INVALID: 'Enter a quantity (receiving must be more than zero).',
  ACCESSORY_REASON_REQUIRED: 'Give a reason of at least 5 characters.',
  ACCESSORY_STOCK_WOULD_GO_NEGATIVE: 'That would take stock below zero.',
  ACCESSORY_NOT_ENOUGH_STOCK: 'Not enough free stock in this branch. Receive stock first.',
  ACCESSORY_NOT_ORDERED: 'This accessory is already allocated or fitted.',
  ACCESSORY_NOT_OPEN: 'This accessory is already fitted or cancelled.',
  ACCESSORY_ALREADY_CANCELLED: 'This accessory is already cancelled.',
  BOOKING_ACCESSORY_VERSION_CONFLICT: 'This item changed a moment ago. The list was refreshed.',
  BRANCH_ACCESS_REQUIRED: 'You cannot change stock for that branch.',
  ACCESSORIES_PERMISSION_REQUIRED: 'You do not have permission to manage accessories.',
};

export function accessoryErrorText(error: unknown) {
  const message = (error as { message?: string } | null)?.message ?? '';
  return accessoryErrors[message] ?? 'That did not work. Refresh and try again.';
}
