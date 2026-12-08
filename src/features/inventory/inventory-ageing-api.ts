import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { readRpc } from '@/lib/supabase/read-rpc';

// Stock Ageing summary: unsold sales cars by age band and by variant, with a suggested action.

const count = z.coerce.number().int().nonnegative();
const money = z.coerce.number();
const bands = z.object({ '0-30': count, '31-60': count, '61-90': count, '90+': count });
const bandValues = z.object({ '0-30': money, '31-60': money, '61-90': money, '90+': money });

export const ageingActions = ['ALLOCATE', 'TRANSFER', 'DISCOUNT', 'PUSH_SALES', 'NONE'] as const;

const variantSchema = z.object({
  variant_id: z.uuid(),
  vehicle: z.string(),
  units: count,
  avg_age: count,
  oldest_age: count,
  over_90: count,
  d61_90: count,
  value: money,
  waiting_here: count,
  waiting_elsewhere: count,
  busiest_other_branch: z.string().nullable(),
  open_enquiries: count,
  action: z.enum(ageingActions),
});
export type AgeingVariant = z.infer<typeof variantSchema>;

const summarySchema = z.object({
  bands,
  band_values: bandValues,
  unsold_units: count,
  unsold_value: money,
  avg_age: z.coerce.number().nullable(),
  variants: z.array(variantSchema),
});
export type AgeingSummary = z.infer<typeof summarySchema>;

export async function fetchAgeingSummary(branchId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_stock_ageing_summary', {
    target_branch_id: branchId || null,
  });
  return summarySchema.parse(await readRpc(request, signal));
}
