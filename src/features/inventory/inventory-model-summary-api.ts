import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { readRpc } from '@/lib/supabase/read-rpc';

const count = z.coerce.number().int().nonnegative();

const modelRowSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  brand_name: z.string(),
  cover_image_id: z.uuid().nullable(),
  in_stock: count,
  available: count,
  allocated: count,
  ready: count,
  on_hold: count,
  incoming: count,
  on_order: count,
  demo_fleet: count,
  bookings_waiting: count,
  variants: z.array(
    z.object({
      variant: z.string(),
      color: z.string(),
      in_stock: count,
      available: count,
      allocated: count,
      ready: count,
      incoming: count,
    }),
  ),
});
export type ModelSummaryRow = z.infer<typeof modelRowSchema>;

const modelSummarySchema = z.object({
  models: z.array(modelRowSchema),
  totals: z.object({
    models: count,
    in_stock: count,
    available: count,
    allocated: count,
    ready: count,
    on_order: count,
    demo_fleet: count,
    bookings_waiting: count,
    short_models: count,
  }),
});
export type ModelSummary = z.infer<typeof modelSummarySchema>;

/** Every model with its stock, fleet, order and booking counts (Vehicle Inventory → By model). */
export async function fetchModelSummary(
  input: { branchId: string; search: string },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_inventory_model_summary', {
    target_branch_id: input.branchId || null,
    target_search: input.search.trim(),
  });
  return modelSummarySchema.parse(await readRpc(request, signal));
}
