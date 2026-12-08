import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { readRpc } from '@/lib/supabase/read-rpc';

// Future stock: cars ordered from the OEM / supplier (AGENTS.md §54.7 §10).

export const orderStatuses = [
  'OPEN',
  'LATE',
  'ORDERED',
  'DISPATCHED',
  'ARRIVED',
  'CANCELLED',
  'ALL',
] as const;
export type OrderStatusFilter = (typeof orderStatuses)[number];

const count = z.coerce.number().int().nonnegative();
const text = z.string().nullable();

const orderRowSchema = z.object({
  id: z.uuid(),
  order_number: z.string(),
  version: z.coerce.number().int().positive(),
  status: z.enum(['ORDERED', 'DISPATCHED', 'ARRIVED', 'CANCELLED']),
  is_late: z.boolean(),
  branch_id: z.uuid(),
  branch_name: text,
  variant_id: z.uuid(),
  vehicle: z.string(),
  color: text,
  quantity: count,
  received_quantity: count,
  expected_at: z.string(),
  supplier: text,
  po_number: text,
  invoice_number: text,
  transporter: text,
  lr_number: text,
  notes: text,
  created_at: z.string(),
  dispatched_at: text,
  arrived_at: text,
  cancel_reason: text,
  ordered_by_name: text,
  booking: z
    .object({
      id: z.uuid(),
      booking_number: z.string(),
      customer_name: text,
      status: z.string(),
      expected_delivery_date: text,
    })
    .nullable(),
  received_vins: z.array(z.string()),
});
export type StockOrderRow = z.infer<typeof orderRowSchema>;

const orderPageSchema = z.object({
  total: count,
  kpis: z.object({
    open_orders: count,
    units_on_the_way: count,
    dispatched: count,
    due_this_week: count,
    late: count,
    for_bookings: count,
    arrived_this_month: count,
  }),
  can_order: z.boolean(),
  is_lead: z.boolean(),
  rows: z.array(orderRowSchema),
});
export type StockOrderPage = z.infer<typeof orderPageSchema>;

export type StockOrderQuery = {
  status: OrderStatusFilter;
  branchId: string;
  search: string;
  /** Expected arrival between these dates (YYYY-MM-DD); empty means no limit. */
  from: string;
  to: string;
  page: number;
  pageSize: 25 | 50 | 100;
};

export async function fetchStockOrders(query: StockOrderQuery, signal?: AbortSignal) {
  const request = createClient().rpc('get_stock_order_page', {
    target_status: query.status,
    target_branch_id: query.branchId || null,
    target_search: query.search.trim() || null,
    page_number: query.page,
    page_size: query.pageSize,
    target_from: query.from || null,
    target_to: query.to || null,
  });
  return orderPageSchema.parse(await readRpc(request, signal));
}

export async function createStockOrder(input: {
  branchId: string;
  variantId: string;
  color: string;
  quantity: number;
  expectedAt: string;
  supplier: string;
  poNumber: string;
  bookingId: string | null;
  notes: string;
}) {
  const { data, error } = await createClient().rpc('create_stock_order', {
    target_branch_id: input.branchId,
    target_variant_id: input.variantId,
    target_color: input.color.trim() || null,
    target_quantity: input.quantity,
    target_expected_at: input.expectedAt,
    target_supplier: input.supplier.trim() || null,
    target_po_number: input.poNumber.trim() || null,
    target_booking_id: input.bookingId,
    target_notes: input.notes.trim() || null,
  });
  if (error) throw error;
  return z.object({ id: z.uuid(), order_number: z.string() }).parse(data);
}

export async function updateStockOrder(input: {
  orderId: string;
  version: number;
  action: 'DISPATCH' | 'RESCHEDULE' | 'CANCEL';
  expectedAt?: string;
  transporter?: string;
  lrNumber?: string;
  invoiceNumber?: string;
  reason?: string;
}) {
  const { data, error } = await createClient().rpc('update_stock_order', {
    target_order_id: input.orderId,
    expected_version: input.version,
    target_action: input.action,
    target_expected_at: input.expectedAt || null,
    target_transporter: input.transporter?.trim() || null,
    target_lr_number: input.lrNumber?.trim() || null,
    target_invoice_number: input.invoiceNumber?.trim() || null,
    target_reason: input.reason?.trim() || null,
  });
  if (error) throw error;
  return z.object({ id: z.uuid(), status: z.string() }).parse(data);
}

export type ReceivedUnitInput = {
  vin: string;
  chassis_number: string;
  engine_number: string;
  color: string;
};

export async function receiveStockOrder(input: {
  orderId: string;
  version: number;
  units: ReceivedUnitInput[];
}) {
  const { data, error } = await createClient().rpc('receive_stock_order', {
    target_order_id: input.orderId,
    expected_version: input.version,
    target_units: input.units.map((unit) => ({
      vin: unit.vin.trim().toUpperCase(),
      chassis_number: unit.chassis_number.trim().toUpperCase(),
      engine_number: unit.engine_number.trim().toUpperCase(),
      color: unit.color.trim(),
    })),
    target_received_at: null,
  });
  if (error) throw error;
  return z
    .object({
      status: z.string(),
      received_quantity: count,
      allocated_vin: z.string().nullable(),
    })
    .parse(data);
}

const orderErrors: Record<string, string> = {
  ORDER_VARIANT_INVALID: 'Pick a variant from the catalogue.',
  ORDER_EXPECTED_DATE_INVALID: 'Pick an arrival date within the next year.',
  ORDER_BOOKING_NOT_WAITING: 'That booking no longer needs a car.',
  ORDER_BOOKING_BRANCH_MISMATCH: 'Order the car for the booking’s own branch.',
  ORDER_ALREADY_PLACED_FOR_BOOKING: 'A car is already on order for this booking.',
  ORDER_BOOKING_QUANTITY_ONE: 'An order for a booking is for one car.',
  ORDER_QUANTITY_INVALID: 'Order between 1 and 50 cars.',
  STOCK_ORDER_VERSION_CONFLICT: 'This order changed a moment ago. The list was refreshed.',
  STOCK_ORDER_CLOSED: 'This order is already closed.',
  INVENTORY_LEAD_REQUIRED: 'Only the Inventory Manager can cancel an order.',
  ORDER_CANCEL_REASON_REQUIRED: 'Give a reason of at least 5 characters.',
  ORDER_UNITS_COUNT_INVALID: 'More cars than are still due on this order.',
  INVALID_VIN: 'A VIN must be 17 letters and digits (no I, O or Q).',
  INVALID_CHASSIS_NUMBER: 'A chassis number must be 6 to 32 letters and digits.',
  INVALID_ENGINE_NUMBER: 'An engine number must be 4 to 32 letters and digits.',
  BRANCH_ACCESS_REQUIRED: 'You cannot order for that branch.',
  INVENTORY_PERMISSION_REQUIRED: 'You do not have permission to order stock.',
};

export function stockOrderErrorText(error: unknown) {
  const raw = error as { message?: string; code?: string } | null;
  const message = raw?.message ?? '';
  if (raw?.code === '23505') return 'One of these VINs or chassis numbers is already in stock.';
  return orderErrors[message] ?? 'That did not work. Refresh and try again.';
}
