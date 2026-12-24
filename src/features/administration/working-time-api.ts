import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

const workingTimeSchema = z.object({
  open_hours_only: z.boolean(),
  branches: z.array(z.object({ id: z.uuid(), name: z.string(), hours_set: z.boolean() })),
  holidays: z.array(
    z.object({
      id: z.uuid(),
      branch_id: z.uuid().nullable(),
      branch_name: z.string().nullable(),
      holiday_on: z.string(),
      name: z.string(),
    }),
  ),
});

export const workingTimeKey = ['working-time'] as const;

export async function fetchWorkingTime(signal: AbortSignal) {
  const { data, error } = await createClient().rpc('get_working_time').abortSignal(signal);
  if (error) throw error;
  return workingTimeSchema.parse(data);
}

export async function setOpenHoursOnly(enabled: boolean) {
  const { error } = await createClient().rpc('set_sla_open_hours_only', {
    target_enabled: enabled,
  });
  if (error) throw error;
}

export async function addHoliday(input: { branchId: string | null; date: string; name: string }) {
  const { error } = await createClient().rpc('add_branch_holiday', {
    target_branch_id: input.branchId,
    target_date: input.date,
    target_name: input.name.trim(),
  });
  if (error) throw error;
}

export async function removeHoliday(id: string) {
  const { error } = await createClient().rpc('remove_branch_holiday', { target_holiday_id: id });
  if (error) throw error;
}
