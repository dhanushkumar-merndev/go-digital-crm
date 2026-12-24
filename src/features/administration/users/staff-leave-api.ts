import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

const leaveSchema = z.array(
  z.object({
    id: z.uuid(),
    user_id: z.uuid(),
    user_name: z.string(),
    starts_on: z.string(),
    ends_on: z.string(),
    note: z.string().nullable(),
    now: z.boolean(),
  }),
);
export type StaffLeave = z.infer<typeof leaveSchema>[number];

export const staffLeaveKey = ['staff-leave'] as const;

/** Leave that is on now or still to come: for one person, or for everyone the caller manages. */
export async function fetchStaffLeave(userId: string | null, signal?: AbortSignal) {
  const request = createClient().rpc('get_staff_leave', { target_user_id: userId });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return leaveSchema.parse(data);
}

export async function saveStaffLeave(input: {
  userId: string;
  startsOn: string;
  endsOn: string;
  note: string;
  requestId: string;
}) {
  const { error } = await createClient().rpc('save_staff_leave', {
    target_user_id: input.userId,
    target_starts_on: input.startsOn,
    target_ends_on: input.endsOn,
    target_note: input.note.trim() || null,
    target_request_id: input.requestId,
  });
  if (error) throw error;
}

export async function cancelStaffLeave(leaveId: string) {
  const { error } = await createClient().rpc('cancel_staff_leave', { target_leave_id: leaveId });
  if (error) throw error;
}
