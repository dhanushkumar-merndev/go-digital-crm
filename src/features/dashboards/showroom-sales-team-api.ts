import { z } from 'zod';
import type { PerformanceDateRange } from '@/lib/performance-date-range';
import { performanceRangeDays, performanceRpcTimezone } from '@/lib/performance-date-range';
import { createClient } from '@/lib/supabase/client';

const showroomSalesTeamSchema = z.object({
  days: z.coerce.number().int().positive().max(9999),
  branch: z.object({ id: z.uuid(), name: z.string() }),
  // The caller's branches, for the picker; absent before the branch-choice migration.
  branches: z.array(z.object({ id: z.uuid(), name: z.string() })).default([]),
  total: z.coerce.number().int().nonnegative(),
  kpis: z.object({
    consultants: z.coerce.number().int().nonnegative(),
    active_in_period: z.coerce.number().int().nonnegative(),
    active_leads: z.coerce.number().int().nonnegative(),
    test_drives: z.coerce.number().int().nonnegative(),
    bookings: z.coerce.number().int().nonnegative(),
    retailed: z.coerce.number().int().nonnegative().optional(),
    sales_value: z.coerce.number().nonnegative().optional(),
    conversion: z.coerce.number().nonnegative(),
  }),
  distribution: z.array(
    z.object({ name: z.string(), value: z.coerce.number().int().nonnegative() }),
  ),
  workload: z.object({
    up_to_10: z.coerce.number().int().nonnegative(),
    up_to_20: z.coerce.number().int().nonnegative(),
    up_to_30: z.coerce.number().int().nonnegative(),
    over_30: z.coerce.number().int().nonnegative(),
  }),
  records: z.array(
    z.object({
      rank: z.coerce.number().int().positive(),
      user_id: z.uuid(),
      full_name: z.string(),
      member_type: z.enum(['SALES_CONSULTANT', 'TELECALLER_BDC']),
      active_leads: z.coerce.number().int().nonnegative(),
      calls: z.coerce.number().int().nonnegative(),
      test_drives: z.coerce.number().int().nonnegative(),
      quotations: z.coerce.number().int().nonnegative(),
      bookings: z.coerce.number().int().nonnegative(),
      retailed: z.coerce.number().int().nonnegative().optional(),
      sales_value: z.coerce.number().nonnegative(),
      sales_target: z.coerce.number().nonnegative(),
    }),
  ),
});

export type ShowroomSalesTeamResult = z.infer<typeof showroomSalesTeamSchema>;

export async function fetchShowroomSalesTeam(
  input: {
    range: PerformanceDateRange;
    page: number;
    pageSize: 25 | 50 | 100;
    branchId?: string | null;
  },
  signal?: AbortSignal,
): Promise<ShowroomSalesTeamResult> {
  const request = createClient().rpc('get_showroom_sales_team_workspace', {
    target_days: performanceRangeDays(input.range),
    target_page: input.page,
    target_page_size: input.pageSize,
    target_timezone: performanceRpcTimezone(input.range),
    ...(input.branchId ? { target_branch_id: input.branchId } : {}),
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return showroomSalesTeamSchema.parse(data);
}
