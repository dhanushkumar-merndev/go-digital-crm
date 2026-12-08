import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { readRpc } from '@/lib/supabase/read-rpc';

const lineSchema = z.object({
  id: z.uuid(),
  vin: z.string(),
  expected: z.boolean(),
  result: z.enum(['FOUND', 'MISSING', 'EXTRA']).nullable(),
  note: z.string().nullable(),
  checked_at: z.string().nullable(),
  vehicle: z.string().nullable(),
  color: z.string().nullable(),
  yard_location: z.string().nullable(),
  car_status: z.string().nullable(),
  stock_class: z.string().nullable(),
  home_branch: z.string().nullable(),
});
export type StockCountLine = z.infer<typeof lineSchema>;

const countSchema = z.object({
  is_lead: z.boolean(),
  count: z
    .object({
      id: z.uuid(),
      version: z.coerce.number().int().positive(),
      status: z.string(),
      branch_id: z.uuid(),
      branch_name: z.string(),
      started_at: z.string(),
      started_by_name: z.string().nullable(),
      closed_at: z.string().nullable(),
      lines: z.array(lineSchema),
    })
    .nullable(),
  history: z.array(
    z.object({
      id: z.uuid(),
      branch_name: z.string(),
      status: z.string(),
      started_at: z.string(),
      closed_at: z.string().nullable(),
      missing: z.coerce.number(),
      extra: z.coerce.number(),
      expected: z.coerce.number(),
    }),
  ),
});
export type StockCountState = z.infer<typeof countSchema>;

export async function fetchStockCount(
  input: { branchId: string; countId?: string },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_stock_count', {
    target_branch_id: input.branchId || null,
    target_count_id: input.countId ?? null,
  });
  return countSchema.parse(await readRpc(request, signal));
}

export async function startStockCount(branchId: string) {
  const { error } = await createClient().rpc('start_stock_count', { target_branch_id: branchId });
  if (error) throw error;
}

export async function markStockCountLine(input: {
  countId: string;
  vin: string;
  result: 'FOUND' | 'MISSING' | 'CLEAR';
  note?: string;
}) {
  const { data, error } = await createClient().rpc('mark_stock_count_line', {
    target_count_id: input.countId,
    target_vin: input.vin,
    target_result: input.result,
    target_note: input.note ?? null,
  });
  if (error) throw error;
  return z.object({ result: z.string().nullable(), expected: z.boolean() }).parse(data);
}

export async function closeStockCount(countId: string, version: number) {
  const { data, error } = await createClient().rpc('close_stock_count', {
    target_count_id: countId,
    expected_version: version,
  });
  if (error) throw error;
  return z
    .object({ expected: z.number(), found: z.number(), missing: z.number(), extra: z.number() })
    .parse(data);
}

const errors: Record<string, string> = {
  STOCK_COUNT_ALREADY_OPEN: 'A count is already open for this branch. Finish that one first.',
  STOCK_COUNT_CLOSED: 'This count is closed.',
  STOCK_COUNT_LINE_INVALID: 'Type at least 6 letters or digits of the VIN.',
  STOCK_COUNT_VIN_NOT_LISTED: 'That VIN is not on the list. Use Found to add it as an extra car.',
  STOCK_COUNT_VERSION_CONFLICT: 'The count changed a moment ago. It was refreshed.',
  INVENTORY_LEAD_REQUIRED: 'Only the Inventory Manager can start or close a count.',
};

export function stockCountErrorText(error: unknown) {
  const message = (error as { message?: string } | null)?.message ?? '';
  return errors[message] ?? 'That did not work. Try again.';
}
