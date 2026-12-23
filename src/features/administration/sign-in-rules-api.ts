import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

const rulesSchema = z.object({
  idle_minutes: z.number(),
  staff_session_hours: z.number(),
  version: z.coerce.number(),
  updated_at: z.string().nullable(),
  updated_by_name: z.string().nullable(),
  can_edit: z.boolean(),
  code_enforced: z.boolean().default(true),
  roles: z.array(
    z.object({
      key: z.string(),
      name: z.string(),
      always: z.boolean(),
      required: z.boolean(),
      people: z.number(),
      without_code: z.number(),
    }),
  ),
});
export type SignInRules = z.infer<typeof rulesSchema>;

export const signInRulesKey = ['sign-in-rules'] as const;
export const idleOptions: Record<string, string> = {
  0: 'Off',
  15: 'After 15 minutes',
  30: 'After 30 minutes',
  60: 'After 1 hour',
  120: 'After 2 hours',
  240: 'After 4 hours',
};
export const staffSessionOptions: Record<string, string> = {
  12: '12 hours',
  24: '1 day',
  72: '3 days',
  168: '7 days',
};

export async function fetchSignInRules(signal?: AbortSignal) {
  const request = createClient().rpc('get_sign_in_rules');
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return rulesSchema.parse(data);
}

export async function saveSignInRules(input: {
  idleMinutes: number;
  staffHours: number;
  mfaRoleKeys: string[];
  reason: string;
  version: number;
}) {
  const { error } = await createClient().rpc('save_sign_in_rules', {
    target_idle_minutes: input.idleMinutes,
    target_staff_hours: input.staffHours,
    target_mfa_role_keys: input.mfaRoleKeys,
    target_reason: input.reason,
    target_expected_version: input.version,
  });
  if (error) throw error;
}
