import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { readRpc } from '@/lib/supabase/read-rpc';

export const arrivalViews = ['PENDING', 'DAMAGED', 'PASSED', 'ALL'] as const;
export type ArrivalView = (typeof arrivalViews)[number];

/** What an arriving car is checked for. */
export const arrivalChecklist = [
  'Body and paint',
  'Glass and mirrors',
  'Interior and seats',
  'Tyres and wheels',
  'Battery and electrics',
  'Documents (invoice, form 22)',
  'Keys (both sets)',
  'Tool kit and spare wheel',
] as const;

const itemSchema = z.object({
  label: z.string(),
  ok: z.boolean(),
  note: z.string().nullable().optional(),
  photo_object_file_id: z.uuid().nullable().optional(),
});
export type ArrivalItem = z.infer<typeof itemSchema>;

const count = z.coerce.number().int().nonnegative();
const rowSchema = z.object({
  id: z.uuid(),
  version: z.coerce.number().int().positive(),
  status: z.string(),
  source: z.string(),
  stock_unit_id: z.uuid(),
  vin: z.string(),
  vehicle: z.string(),
  color: z.string().nullable(),
  branch_name: z.string(),
  car_status: z.string(),
  items: z.array(itemSchema),
  notes: z.string().nullable(),
  created_at: z.string(),
  inspected_at: z.string().nullable(),
  inspected_by_name: z.string().nullable(),
  cover_image_id: z.uuid().nullable(),
  photo_object_file_id: z.uuid().nullable(),
  damaged_items: count,
});
export type ArrivalRow = z.infer<typeof rowSchema>;

const pageSchema = z.object({
  total: count,
  counts: z.object({ PENDING: count, DAMAGED: count, PASSED: count, ALL: count }),
  rows: z.array(rowSchema),
});

export async function fetchArrivalChecks(
  input: { view: ArrivalView; branchId: string; search: string; page: number; pageSize: number },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_arrival_check_page', {
    target_view: input.view,
    target_branch_id: input.branchId || null,
    target_search: input.search.trim(),
    page_number: input.page,
    page_size: input.pageSize,
  });
  return pageSchema.parse(await readRpc(request, signal));
}

export async function completeArrivalCheck(input: {
  id: string;
  version: number;
  items: ArrivalItem[];
  notes: string;
}) {
  const { data, error } = await createClient().rpc('complete_arrival_check', {
    target_check_id: input.id,
    expected_version: input.version,
    target_items: input.items,
    target_notes: input.notes.trim() || null,
  });
  if (error) throw error;
  return z.object({ id: z.uuid(), status: z.string(), car_status: z.string() }).parse(data);
}

const errors: Record<string, string> = {
  ARRIVAL_CHECK_VERSION_CONFLICT: 'Someone else just checked this car. The list was refreshed.',
  ARRIVAL_CHECK_CLOSED: 'This car was already checked.',
  ARRIVAL_DAMAGE_NOTE_REQUIRED: 'Say what is wrong for each damaged item (a few words).',
  ARRIVAL_CHECK_ITEMS_REQUIRED: 'Mark every item OK or Damaged.',
  INVENTORY_UPDATE_PERMISSION_REQUIRED: 'Your role cannot check cars in this branch.',
};

export function arrivalErrorText(error: unknown) {
  const message = (error as { message?: string } | null)?.message ?? '';
  return errors[message] ?? 'That did not work. Try again.';
}
