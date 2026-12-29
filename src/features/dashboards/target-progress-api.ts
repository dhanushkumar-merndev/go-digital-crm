import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

const cell = z.object({ target: z.coerce.number(), actual: z.coerce.number() });
const metrics = z.object({
  BOOKING: cell.optional(),
  RETAIL: cell.optional(),
  TEST_DRIVE: cell.optional(),
  ENQUIRY: cell.optional(),
});

/** This month's targets rolled up to the level the caller manages (migration 202612290002). */
const targetProgressSchema = z.object({
  month: z.string(),
  // SELF: my own · PEOPLE: my consultants · TEAMS: my teams · BRANCHES: my showrooms.
  level: z.enum(['SELF', 'PEOPLE', 'TEAMS', 'BRANCHES']),
  kind: z.enum(['SALES_CONSULTANT', 'TELECALLER']).nullable(),
  day: z.coerce.number(),
  days: z.coerce.number(),
  can_edit: z.boolean(),
  planned: z.boolean(),
  booking_value: z.coerce.number().nullable(),
  retail_value: z.coerce.number().nullable(),
  totals: metrics,
  telecallers: cell.nullable(),
  rows: z.array(
    z.object({
      id: z.uuid().nullable(),
      name: z.string(),
      detail: z.string().nullable(),
      people: z.coerce.number(),
      metrics,
      booking_value: z.coerce.number().nullable(),
      retail_value: z.coerce.number().nullable(),
    }),
  ),
});
export type TargetProgress = z.infer<typeof targetProgressSchema>;

export async function fetchTargetProgress(signal?: AbortSignal): Promise<TargetProgress> {
  const request = createClient().rpc('get_target_progress', {});
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return targetProgressSchema.parse(data);
}
