import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { readRpc } from '@/lib/supabase/read-rpc';

// The Inventory request queue (AGENTS.md §54.7 §12): get_inventory_request_page and friends.

export const requestKinds = ['BOOKING_CAR', 'TEST_DRIVE_CAR', 'CHANGES'] as const;
export type RequestKindTab = (typeof requestKinds)[number];
export const requestStatuses = [
  'OPEN',
  'PENDING',
  'IN_PROCESS',
  'DONE',
  'CANCELLED',
  'FAILED',
  'ALL',
] as const;
export type RequestStatusFilter = (typeof requestStatuses)[number];
export type RequestMine = 'ALL' | 'MINE' | 'UNCLAIMED';

const count = z.coerce.number().int().nonnegative();
const nullableString = z.string().nullable();

const requestRowSchema = z.object({
  id: z.uuid(),
  kind: z.enum(['BOOKING_CAR', 'TEST_DRIVE_CAR', 'REPLACE_CAR', 'RELEASE_CAR']),
  status: z.enum(['PENDING', 'IN_PROCESS', 'DONE', 'CANCELLED', 'FAILED']),
  version: z.coerce.number().int().positive(),
  branch_id: z.uuid(),
  branch_name: nullableString,
  created_at: z.string(),
  due_at: nullableString,
  reason: nullableString,
  outcome_note: nullableString,
  closed_at: nullableString,
  claimed_by: z.uuid().nullable(),
  claimed_at: nullableString,
  claimed_by_name: nullableString,
  closed_by_name: nullableString,
  stock_order: z
    .object({
      id: z.uuid(),
      order_number: z.string(),
      status: z.string(),
      expected_at: z.string(),
    })
    .nullable()
    .optional(),
  booking: z
    .object({
      id: z.uuid(),
      booking_number: z.string(),
      status: z.string(),
      expected_delivery_date: nullableString,
      customer_name: nullableString,
      consultant_name: nullableString,
      variant_id: z.uuid().nullable(),
      vehicle: nullableString,
      color: nullableString,
      cancel_requested: z.boolean(),
      cancel_reason: nullableString,
    })
    .nullable(),
  allocation: z
    .object({
      id: z.uuid(),
      version: z.coerce.number().int().positive(),
      status: z.string(),
      unit_id: z.uuid(),
      unit_version: z.coerce.number().int().positive(),
      vin: z.string(),
      color: nullableString,
      vehicle: z.string(),
    })
    .nullable(),
  test_drive: z
    .object({
      id: z.uuid(),
      scheduled_at: z.string(),
      status: z.string(),
      customer_name: nullableString,
      consultant_name: nullableString,
      requested_vehicle: nullableString.optional(),
    })
    .nullable(),
});
export type InventoryRequestRow = z.infer<typeof requestRowSchema>;

const requestPageSchema = z.object({
  total: count,
  status_counts: z.object({
    PENDING: count,
    IN_PROCESS: count,
    DONE: count,
    CANCELLED: count,
    FAILED: count,
  }),
  kind_counts: z.object({ BOOKING_CAR: count, TEST_DRIVE_CAR: count, CHANGES: count }),
  mine_open: count,
  unclaimed_open: count,
  is_lead: z.boolean(),
  can_act: z.boolean(),
  viewer_id: z.uuid(),
  rows: z.array(requestRowSchema),
});
export type InventoryRequestPage = z.infer<typeof requestPageSchema>;

export type InventoryRequestQuery = {
  kind: RequestKindTab;
  status: RequestStatusFilter;
  mine: RequestMine;
  search: string;
  /** Raised between these IST dates (YYYY-MM-DD); empty means no limit. */
  from: string;
  to: string;
  page: number;
  pageSize: 25 | 50 | 100;
};

export async function fetchInventoryRequests(query: InventoryRequestQuery, signal?: AbortSignal) {
  const request = createClient().rpc('get_inventory_request_page', {
    target_kind: query.kind,
    target_status: query.status,
    target_mine: query.mine,
    target_branch_id: null,
    target_search: query.search.trim() || null,
    page_number: query.page,
    page_size: query.pageSize,
    target_from: query.from || null,
    target_to: query.to || null,
  });
  return requestPageSchema.parse(await readRpc(request, signal));
}

const eventSchema = z.object({
  id: z.coerce.number(),
  event: z.string(),
  from_status: nullableString,
  to_status: nullableString,
  note: nullableString,
  created_at: z.string(),
  actor_name: nullableString,
});
export type InventoryRequestEvent = z.infer<typeof eventSchema>;

export async function fetchInventoryRequestEvents(requestId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_inventory_request_events', {
    target_request_id: requestId,
  });
  return z.array(eventSchema).parse((await readRpc(request, signal)) ?? []);
}

export async function fetchInventoryAssignees(branchId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_inventory_assignees', { target_branch_id: branchId });
  return z
    .array(z.object({ id: z.uuid(), name: z.string(), role: z.string() }))
    .parse((await readRpc(request, signal)) ?? []);
}

export type RequestAction = 'CLAIM' | 'UNCLAIM' | 'REASSIGN' | 'FAIL' | 'NOTE' | 'REOPEN';

export async function updateInventoryRequest(input: {
  requestId: string;
  version: number;
  action: RequestAction;
  note?: string;
  assignee?: string;
}) {
  const { data, error } = await createClient().rpc('update_inventory_request', {
    target_request_id: input.requestId,
    expected_version: input.version,
    target_action: input.action,
    target_note: input.note ?? null,
    target_assignee: input.assignee ?? null,
  });
  if (error) throw error;
  return z.object({ id: z.uuid(), status: z.string(), version: z.coerce.number() }).parse(data);
}

export const replaceReasons = [
  ['CUSTOMER_CHANGE', 'Customer changed colour or variant'],
  ['DAMAGED', 'Car damaged or failed PDI (goes on hold)'],
  ['WRONG_CAR', 'Wrong car allocated'],
  ['SWAP', 'Swapped with another booking'],
  ['OTHER', 'Other (explain)'],
] as const;
export type ReplaceReason = (typeof replaceReasons)[number][0];

export async function replaceStockAllocation(input: {
  allocationId: string;
  allocationVersion: number;
  newUnitId: string;
  newUnitVersion: number;
  reason: ReplaceReason;
  note: string;
  requestId: string;
}) {
  const { data, error } = await createClient().rpc('replace_stock_allocation', {
    target_allocation_id: input.allocationId,
    expected_allocation_version: input.allocationVersion,
    target_new_unit_id: input.newUnitId,
    expected_new_unit_version: input.newUnitVersion,
    target_reason: input.reason,
    target_note: input.note.trim() || null,
    target_request_id: input.requestId,
  });
  if (error) throw error;
  return z
    .object({
      allocation_id: z.uuid(),
      old_vin: z.string(),
      new_vin: z.string(),
      old_unit_status: z.string(),
    })
    .parse(data);
}

const requestErrors: Record<string, string> = {
  INVENTORY_REQUEST_ALREADY_CLAIMED: 'Someone else took this request a moment ago.',
  INVENTORY_REQUEST_VERSION_CONFLICT: 'This request changed a moment ago. The list was refreshed.',
  INVENTORY_REQUEST_CLOSED: 'This request is already closed.',
  INVENTORY_REQUEST_NOT_YOURS: 'Only the person working it, or a manager, can drop it.',
  INVENTORY_LEAD_REQUIRED: 'Only the Inventory Manager can reassign requests.',
  INVENTORY_ASSIGNEE_INVALID: 'That person cannot work requests in this branch.',
  INVENTORY_REQUEST_REASON_REQUIRED: 'Say why in at least 5 characters.',
  INVENTORY_PERMISSION_REQUIRED: 'You do not have permission to work inventory requests.',
  STOCK_NOT_AVAILABLE: 'That car is no longer free. Pick another.',
  STOCK_ALLOCATION_BRANCH_MISMATCH: 'The car is in another branch. Transfer it first.',
  REPLACE_REASON_REQUIRED: 'Explain the reason in at least 5 characters.',
  ALLOCATION_VERSION_CONFLICT: 'The allocation changed a moment ago. Try again.',
  STOCK_VERSION_CONFLICT: 'That car changed a moment ago. Pick again.',
  INVALID_ALLOCATION_RELEASE_REQUEST: 'Give a release reason of at least 5 characters.',
};

export function inventoryRequestErrorText(error: unknown) {
  const message = (error as { message?: string } | null)?.message ?? '';
  return requestErrors[message] ?? 'That did not work. Refresh and try again.';
}

const dashboardWorkSchema = z.object({
  is_lead: z.boolean(),
  requests: z.object({
    unclaimed: count,
    in_process: count,
    mine: count,
    late: count,
    booking_cars: count,
    test_drive_cars: count,
    changes: count,
    done_today: count,
    failed_30d: count,
  }),
  my_requests: z.array(
    z.object({
      id: z.uuid(),
      kind: z.string(),
      status: z.string(),
      booking_number: nullableString,
      customer_name: nullableString,
      vehicle: nullableString,
      due: nullableString,
      late: z.boolean().nullable(),
    }),
  ),
  team_load: z
    .array(
      z.object({ user_id: z.uuid(), name: z.string(), open: count, late: count, done_30d: count }),
    )
    .nullable(),
  orders: z.object({
    on_the_way: count,
    open_orders: count,
    due_this_week: count,
    late: count,
    for_bookings: count,
    next: z.array(
      z.object({
        id: z.uuid(),
        order_number: z.string(),
        vehicle: z.string(),
        color: nullableString,
        due_quantity: count,
        expected_at: z.string(),
        status: z.string(),
        late: z.boolean(),
        booking_number: nullableString,
      }),
    ),
  }),
  fleet: z.object({
    total: count,
    ready: count,
    needs_cleaning: count,
    damaged: count,
    in_service: count,
    insurance_due: count,
    puc_due: count,
    service_due: count,
    papers_missing: count,
    on_drive_now: count,
    drives_today: count,
  }),
});
export type InventoryDashboardWork = z.infer<typeof dashboardWorkSchema>;

/** Requests, own work, team load, cars on order and fleet health for the Inventory dashboard. */
export async function fetchInventoryDashboardWork(branchId: string | null, signal?: AbortSignal) {
  const request = createClient().rpc('get_inventory_dashboard_work', {
    target_branch_id: branchId,
  });
  return dashboardWorkSchema.parse(await readRpc(request, signal));
}
