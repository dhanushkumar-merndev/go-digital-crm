import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

export const aiUsagePeriods = [7, 30, 90] as const;
export type AiUsagePeriod = (typeof aiUsagePeriods)[number];

const credits = z.coerce.number();
const usageSchema = z.object({
  period_days: z.coerce.number().int(),
  kpis: z.object({
    credits_allocated: credits,
    credits_used: credits,
    credits_remaining: credits,
    used_today: credits,
    used_this_month: credits,
    active_ai_users: z.coerce.number().int(),
    unattributed_credits: credits,
  }),
  daily: z.array(
    z.object({
      date: z.string(),
      transcription: credits,
      summary: credits,
      extraction: credits,
      other: credits,
    }),
  ),
  by_feature: z.array(z.object({ name: z.string(), value: credits })),
  by_user: z.array(
    z.object({
      user_id: z.uuid(),
      full_name: z.string(),
      role_name: z.string().nullable(),
      branch_name: z.string().nullable(),
      transcription: credits,
      summary: credits,
      extraction: credits,
      credits_used: credits,
      last_used_at: z.string().nullable(),
    }),
  ),
  tracking: z.object({ boost_sessions: z.coerce.number().int(), credits_used: credits }),
  features: z.array(
    z.object({
      feature_key: z.string(),
      enabled: z.boolean(),
      updated_at: z.string().nullable(),
      credits_used: credits,
    }),
  ),
  can_manage_features: z.boolean(),
});

export type TenantAiUsage = z.infer<typeof usageSchema>;

/** The dealership's Credits spend on AI features (§54.6 §50-55). */
export async function fetchTenantAiUsage(days: AiUsagePeriod, signal?: AbortSignal) {
  const request = createClient().rpc('get_tenant_ai_usage', { target_days: days });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return usageSchema.parse(data);
}

/** Turns one AI feature on or off for the whole dealership; audited with the reason. */
export async function setTenantAiFeature(input: {
  featureKey: string;
  enabled: boolean;
  reason: string;
}) {
  const { error } = await createClient().rpc('set_tenant_ai_feature', {
    target_feature_key: input.featureKey,
    target_enabled: input.enabled,
    target_reason: input.reason.trim(),
  });
  if (error)
    throw new Error(
      error.message === 'TENANT_CONFIGURATION_ACCESS_REQUIRED'
        ? 'Only an organization-wide administrator with MFA can change AI features.'
        : error.message === 'INVALID_AI_FEATURE_SETTING'
          ? 'Give a reason of at least 5 characters.'
          : 'The feature could not be changed.',
    );
}
