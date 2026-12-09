import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { readRpc } from '@/lib/supabase/read-rpc';

// Branch-to-branch stock transfers with acceptance (AGENTS.md §54.7 §15).

export const transferViews = [
  'OPEN',
  'TO_SEND',
  'TO_RECEIVE',
  'IN_TRANSIT',
  'MY_REQUESTS',
  'CLOSED',
  'ALL',
] as const;
export type TransferView = (typeof transferViews)[number];

const count = z.coerce.number().int().nonnegative();
const text = z.string().nullable();

const transferRowSchema = z.object({
  id: z.uuid(),
  transfer_number: z.string(),
  version: z.coerce.number().int().positive(),
  status: z.enum(['REQUESTED', 'DISPATCHED', 'RECEIVED', 'REJECTED', 'CANCELLED']),
  origin: z.enum(['REQUEST', 'SEND']),
  reason: z.string(),
  stock_unit_id: z.uuid(),
  vin: z.string(),
  vehicle: z.string(),
  color: text,
  from_branch_name: z.string(),
  to_branch_name: z.string(),
  needed_by: text,
  transporter: text,
  eta: text,
  is_late: z.boolean(),
  requested_at: z.string(),
  requested_by: z.uuid(),
  requested_by_name: text,
  dispatched_at: text,
  dispatched_by_name: text,
  received_at: text,
  received_by_name: text,
  closed_reason: text,
  can_send: z.boolean(),
  can_receive: z.boolean(),
  photo_object_file_id: z.uuid().nullable().optional(),
  cover_image_id: z.uuid().nullable().optional(),
  updated_at: text.optional(),
});
export type TransferRow = z.infer<typeof transferRowSchema>;

const transferPageSchema = z.object({
  total: count,
  can_move: z.boolean(),
  is_lead: z.boolean(),
  viewer_id: z.uuid(),
  branches: z.array(z.object({ id: z.uuid(), name: z.string() })),
  counts: z.record(z.enum(transferViews), count),
  kpis: z.object({
    late: count,
    received_30d: count,
    rejected_30d: count,
    avg_transit_days: z.coerce.number().nullable(),
  }),
  rows: z.array(transferRowSchema),
});
export type TransferPage = z.infer<typeof transferPageSchema>;

export type TransferQuery = {
  view: TransferView;
  branchId: string;
  search: string;
  from: string;
  to: string;
  page: number;
  pageSize: 25 | 50 | 100;
};

export async function fetchTransferPage(query: TransferQuery, signal?: AbortSignal) {
  const request = createClient().rpc('get_stock_transfer_page', {
    target_view: query.view,
    target_branch_id: query.branchId || null,
    target_search: query.search.trim() || null,
    page_number: query.page,
    page_size: query.pageSize,
    target_from: query.from || null,
    target_to: query.to || null,
  });
  return transferPageSchema.parse(await readRpc(request, signal));
}

const candidateSchema = z.object({
  stock_unit_id: z.uuid(),
  vin: z.string(),
  color: text,
  vehicle: z.string(),
  branch_id: z.uuid(),
  branch_name: z.string(),
  days_in_stock: count,
});
export type TransferCandidate = z.infer<typeof candidateSchema>;

const optionCountSchema = z.object({ id: z.uuid(), name: z.string(), free_cars: count });
const transferOptionsSchema = z.object({
  total_free: count,
  total: count,
  branches: z.array(optionCountSchema),
  models: z.array(optionCountSchema),
  cars: z.array(
    candidateSchema.extend({
      brand: text,
      model: z.string(),
      variant: z.string(),
      photo_object_file_id: z.uuid().nullable(),
      cover_image_id: z.uuid().nullable(),
    }),
  ),
});
export type TransferOptions = z.infer<typeof transferOptionsSchema>;
export type TransferOptionCar = TransferOptions['cars'][number];

/** Free cars in other branches, with per-branch and per-model counts (migration 202612090047). */
export async function fetchTransferOptions(
  input: { toBranchId: string; search: string; fromBranchId: string; modelId: string },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_transfer_request_options', {
    target_to_branch_id: input.toBranchId,
    target_search: input.search.trim() || null,
    target_from_branch_id: input.fromBranchId || null,
    target_model_id: input.modelId || null,
  });
  return transferOptionsSchema.parse(await readRpc(request, signal));
}

export async function createStockTransfer(input: {
  stockUnitId: string;
  toBranchId: string;
  origin: 'REQUEST' | 'SEND';
  reason: string;
  neededBy?: string;
  transporter?: string;
  eta?: string;
}) {
  const { data, error } = await createClient().rpc('create_stock_transfer', {
    target_stock_unit_id: input.stockUnitId,
    target_to_branch_id: input.toBranchId,
    target_origin: input.origin,
    target_reason: input.reason.trim(),
    target_needed_by: input.neededBy || null,
    target_transporter: input.transporter?.trim() || null,
    target_eta: input.eta || null,
  });
  if (error) throw error;
  return z.object({ transfer_number: z.string(), status: z.string() }).parse(data);
}

export async function updateStockTransfer(input: {
  transferId: string;
  version: number;
  action: 'DISPATCH' | 'RECEIVE' | 'REJECT' | 'CANCEL' | 'RESCHEDULE';
  reason?: string;
  transporter?: string;
  eta?: string;
}) {
  const { data, error } = await createClient().rpc('update_stock_transfer', {
    target_transfer_id: input.transferId,
    expected_version: input.version,
    target_action: input.action,
    target_reason: input.reason?.trim() || null,
    target_transporter: input.transporter?.trim() || null,
    target_eta: input.eta || null,
  });
  if (error) throw error;
  return z.object({ status: z.string() }).parse(data);
}

const transferErrors: Record<string, string> = {
  TRANSFER_REASON_REQUIRED: 'Give a reason of at least 5 characters.',
  TRANSFER_CAR_NOT_FREE:
    'That car was just allocated, put on hold or moved. Pick another car from the list.',
  TRANSFER_SAME_BRANCH: 'The car is already in that branch. Choose a different branch.',
  TRANSFER_ALREADY_OPEN:
    'This car already has an open transfer. Find it in the Open tab and use that one.',
  TRANSFER_SENDING_BRANCH_ONLY:
    'Only the branch holding the car can dispatch it. Ask that branch, or the Inventory Manager.',
  TRANSFER_RECEIVING_BRANCH_ONLY:
    'Only the receiving branch can accept or reject it. Ask that branch, or the Inventory Manager.',
  TRANSFER_CANCEL_NOT_ALLOWED:
    'Only the person who asked, or the Inventory Manager, can cancel. Ask them to cancel it.',
  TRANSFER_NOT_REQUESTED: 'This transfer has already been dispatched or closed.',
  TRANSFER_NOT_DISPATCHED: 'This transfer is not on the way yet. Dispatch it first.',
  TRANSFER_ETA_REQUIRED: 'Pick a new arrival date.',
  STOCK_TRANSFER_VERSION_CONFLICT: 'This transfer changed a moment ago. The list was refreshed.',
  BRANCH_ACCESS_REQUIRED: 'You cannot move stock for that branch.',
};

export function transferErrorText(error: unknown) {
  const message = (error as { message?: string } | null)?.message ?? '';
  return transferErrors[message] ?? 'That did not work. Refresh and try again.';
}
