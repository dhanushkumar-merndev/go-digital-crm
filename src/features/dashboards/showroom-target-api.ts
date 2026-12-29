import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

const showroomTargetSchema = z.object({
  month: z.string(),
  branch: z.object({ id: z.uuid(), name: z.string() }),
  // The caller's branches, for the picker; absent before the branch-choice migration.
  branches: z.array(z.object({ id: z.uuid(), name: z.string() })).default([]),
  kpis: z.object({
    sales_target: z.coerce.number().nonnegative(),
    sales_value: z.coerce.number().nonnegative(),
    booking_target: z.coerce.number().nonnegative(),
    bookings: z.coerce.number().int().nonnegative(),
    // True while no consultant has a target and the Client Admin's plan is shown.
    planned: z.boolean().nullish(),
    retail_target: z.coerce.number().nonnegative().optional(),
    retailed: z.coerce.number().int().nonnegative().optional(),
    drive_target: z.coerce.number().nonnegative(),
    test_drives: z.coerce.number().int().nonnegative(),
  }),
  daily: z.array(
    z.object({
      day: z.string(),
      sales_value: z.coerce.number().nonnegative(),
      target_to_date: z.coerce.number().nonnegative(),
    }),
  ),
  models: z.array(
    z.object({
      model: z.string(),
      bookings: z.coerce.number().int().nonnegative(),
      sales_value: z.coerce.number().nonnegative(),
    }),
  ),
  consultants: z.array(
    z.object({
      user_id: z.uuid(),
      full_name: z.string(),
      sales_target: z.coerce.number().nonnegative(),
      sales_value: z.coerce.number().nonnegative(),
      bookings: z.coerce.number().int().nonnegative(),
      test_drives: z.coerce.number().int().nonnegative(),
      booking_target: z.coerce.number().nonnegative().default(0),
    }),
  ),
});

export type ShowroomTargetResult = z.infer<typeof showroomTargetSchema>;

export async function fetchShowroomTarget(
  month: string,
  branchId: string | null,
  signal?: AbortSignal,
): Promise<ShowroomTargetResult> {
  const request = createClient().rpc('get_showroom_target_workspace', {
    target_month: `${month}-01`,
    target_branch_id: branchId,
    target_timezone: 'Asia/Kolkata',
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return showroomTargetSchema.parse(data);
}
