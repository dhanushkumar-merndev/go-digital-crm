import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { readRpc } from '@/lib/supabase/read-rpc';

export const masterDataKinds = [
  'COLOUR',
  'MODEL',
  'VARIANT',
  'ACCESSORY',
  'VEHICLE',
  'CATEGORY',
] as const;
export type MasterDataKind = (typeof masterDataKinds)[number];
export const masterDataKindLabels: Record<MasterDataKind, string> = {
  COLOUR: 'Colour',
  MODEL: 'Model',
  VARIANT: 'Variant',
  ACCESSORY: 'Accessory',
  VEHICLE: 'New vehicle',
  CATEGORY: 'Accessory category',
};

export type MasterDataRequestValues = {
  name?: string;
  /** VEHICLE: the whole vehicle at once; approval creates whatever is missing. */
  brand?: string;
  model?: string;
  variant?: string;
  color?: string;
  brand_id?: string;
  model_id?: string;
  part_number?: string;
  category?: string;
  price?: number;
};

/** Asks for a missing colour, model, variant or accessory; a repeat joins the open request. */
export async function requestMasterData(input: {
  kind: MasterDataKind;
  values: MasterDataRequestValues;
  note?: string;
  sourceType?: 'STOCK_UNIT' | 'STOCK_ORDER' | 'IMPORT' | 'INTAKE' | 'OTHER';
  sourceId?: string;
}) {
  const { data, error } = await createClient().rpc('request_master_data', {
    target_kind: input.kind,
    target_values: input.values,
    target_note: input.note?.trim() || null,
    target_source_type: input.sourceType ?? null,
    target_source_id: input.sourceId ?? null,
  });
  if (error) throw error;
  return z.object({ id: z.uuid(), status: z.string(), already_requested: z.boolean() }).parse(data);
}

export const masterDataStatuses = ['PENDING', 'APPROVED', 'REJECTED', 'ALL'] as const;
export type MasterDataStatus = (typeof masterDataStatuses)[number];

const rowSchema = z.object({
  id: z.uuid(),
  kind: z.enum(masterDataKinds),
  status: z.string(),
  version: z.coerce.number().int().positive(),
  name: z.string(),
  brand_name: z.string().nullable(),
  model_name: z.string().nullable(),
  part_number: z.string().nullable(),
  category: z.string().nullable(),
  price: z.string().nullable(),
  vehicle_brand: z.string().nullable().optional(),
  vehicle_model: z.string().nullable().optional(),
  vehicle_variant: z.string().nullable().optional(),
  vehicle_color: z.string().nullable().optional(),
  note: z.string().nullable(),
  requested_by_name: z.string(),
  created_at: z.string(),
  decided_by_name: z.string().nullable(),
  decided_at: z.string().nullable(),
  decision_reason: z.string().nullable(),
  can_decide: z.boolean(),
  mine: z.boolean(),
});
export type MasterDataRequestRow = z.infer<typeof rowSchema>;

const count = z.coerce.number().int().nonnegative();
const pageSchema = z.object({
  total: count,
  counts: z.object({ PENDING: count, APPROVED: count, REJECTED: count, ALL: count }),
  can_decide_any: z.boolean(),
  rows: z.array(rowSchema),
});
export type MasterDataRequestPage = z.infer<typeof pageSchema>;

export async function fetchMasterDataRequests(
  input: { status: MasterDataStatus; page: number; pageSize: number },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_master_data_request_page', {
    target_status: input.status,
    page_number: input.page,
    page_size: input.pageSize,
  });
  return pageSchema.parse(await readRpc(request, signal));
}

export async function decideMasterDataRequest(input: {
  id: string;
  version: number;
  decision: 'APPROVE' | 'REJECT';
  reason?: string;
}) {
  const { data, error } = await createClient().rpc('decide_master_data_request', {
    target_request_id: input.id,
    expected_version: input.version,
    target_decision: input.decision,
    target_reason: input.reason?.trim() || null,
  });
  if (error) throw error;
  return z.object({ id: z.uuid(), status: z.string() }).parse(data);
}

const errors: Record<string, string> = {
  MASTER_DATA_ALREADY_EXISTS: 'It already exists. Close this and pick it from the list.',
  MASTER_DATA_NAME_INVALID: 'Give a name of 2 to 80 characters.',
  MASTER_DATA_BRAND_REQUIRED: 'Pick the brand this model belongs to.',
  MASTER_DATA_MODEL_REQUIRED: 'Pick the model this variant belongs to.',
  MASTER_DATA_ACCESSORY_DETAILS_REQUIRED: 'Give the part number, category and price.',
  MASTER_DATA_VEHICLE_DETAILS_REQUIRED: 'Give the brand, model and variant.',
  MASTER_DATA_REQUEST_NOT_ALLOWED: 'Your role cannot ask for new items.',
  MASTER_DATA_DECIDE_NOT_ALLOWED: 'Only an administrator can approve this.',
  MASTER_DATA_REQUEST_VERSION_CONFLICT: 'Someone else just decided this. The list was refreshed.',
  MASTER_DATA_REQUEST_CLOSED: 'This request is already decided.',
  MASTER_DATA_REASON_REQUIRED: 'Give a reason of at least 5 characters, so they know why.',
};

export function masterDataErrorText(error: unknown) {
  const message = (error as { message?: string } | null)?.message ?? '';
  return errors[message] ?? 'That did not work. Try again.';
}
