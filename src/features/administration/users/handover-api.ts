import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

const count = z.coerce.number().int().nonnegative();

const openWorkSchema = z.object({
  user: z.object({ id: z.uuid(), name: z.string(), active: z.boolean() }),
  total: count,
  can_move: count,
  kinds: z.array(z.object({ kind: z.string(), count })),
  receivers: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      role: z.string().nullable(),
      covers: count,
      open_leads: count,
    }),
  ),
});
export type OpenWork = z.infer<typeof openWorkSchema>;

const withoutOwnerSchema = z.object({
  leads: count,
  other: count,
  people: z.array(
    z.object({ id: z.uuid(), name: z.string(), active: z.boolean(), leads: count, other: count }),
  ),
});

export const workWithoutOwnerKey = ['work-without-owner'] as const;

export async function fetchOpenWork(
  userId: string,
  onlyOutOfReach: boolean,
  signal?: AbortSignal,
): Promise<OpenWork> {
  const request = createClient().rpc('get_user_open_work', {
    target_user_id: userId,
    only_out_of_reach: onlyOutOfReach,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return openWorkSchema.parse(data);
}

export async function fetchWorkWithoutOwner(signal?: AbortSignal) {
  const request = createClient().rpc('get_work_without_owner');
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return withoutOwnerSchema.parse(data);
}

/**
 * Moves everything in batches. `receiverId` null shares it equally. Work that moved no longer
 * belongs to the old person, so stopping half way and starting again is safe.
 */
export async function handOverWork(input: {
  userId: string;
  receiverId: string | null;
  reason: string;
  onlyOutOfReach: boolean;
  /** How many open items are still with the old person. */
  onProgress: (left: number) => void;
}) {
  const requestId = crypto.randomUUID();
  for (;;) {
    const { data, error } = await createClient().rpc('hand_over_user_work', {
      target_user_id: input.userId,
      target_receiver_id: input.receiverId,
      target_reason: input.reason,
      target_request_id: requestId,
      only_out_of_reach: input.onlyOutOfReach,
    });
    if (error) throw error;
    const step = z.object({ moved: count, failed: count, left: count }).parse(data);
    input.onProgress(step.left);
    if (step.moved === 0 || step.left === 0) return { left: step.left };
  }
}

const kindNames: Record<string, [string, string]> = {
  LEAD: ['lead', 'leads'],
  FOLLOWUP: ['follow-up', 'follow-ups'],
  TASK: ['task', 'tasks'],
  APPOINTMENT: ['appointment', 'appointments'],
  TEST_DRIVE: ['test drive', 'test drives'],
  QUOTATION: ['quotation', 'quotations'],
  BOOKING: ['booking', 'bookings'],
  FINANCE: ['finance case', 'finance cases'],
  INSURANCE: ['insurance case', 'insurance cases'],
  RTO: ['RTO case', 'RTO cases'],
  DELIVERY: ['delivery', 'deliveries'],
  EXCHANGE: ['exchange case', 'exchange cases'],
  ACCESSORIES: ['fitting job', 'fitting jobs'],
  CARE_CASE: ['customer case', 'customer cases'],
  CARE_CALL: ['follow-up call', 'follow-up calls'],
};

export function workKindLabel(kind: string, amount: number) {
  const names = kindNames[kind] ?? ['item', 'items'];
  return `${amount.toLocaleString('en-IN')} ${amount === 1 ? names[0] : names[1]}`;
}
