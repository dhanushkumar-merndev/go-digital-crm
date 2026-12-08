import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { performanceRangeDays, type PerformanceDateRange } from '@/lib/performance-date-range';
import { fetchCachedDashboard } from '@/lib/query/cached-dashboard-api';
import { assertPlatformReviewAccess } from './onboarding-review-api';
import { platformAttentionHref } from './platform-contracts';

export { platformAttentionHref } from './platform-contracts';

const count = z.coerce.number().int().nonnegative();
const seriesSchema = z.array(z.object({ name: z.string(), value: count, secondary: count }));

const platformDashboardSchema = z.object({
  kpis: z.object({
    active_dealerships: count,
    onboarding: count,
    provider_attention: count,
    pending_support: count,
    total_dealerships: count,
    under_review: count,
    suspended: count,
    total_users: count,
    active_users_30d: count,
    leads_today: count,
    bookings_this_month: count,
    credits_used_30d: z.coerce.number().nonnegative(),
    active_integrations: count,
    active_support_sessions: count,
    security_alerts: count,
    failed_jobs_24h: count,
  }),
  tenant_statuses: z.array(z.object({ name: z.string(), value: count })),
  activity: seriesSchema,
  growth_30d: seriesSchema,
  growth_12m: seriesSchema,
  usage_30d: seriesSchema,
  attention: z.array(
    z.object({
      organization_id: z.uuid(),
      title: z.string(),
      detail: z.string(),
      severity: z.enum(['high', 'medium']),
      href: z.string().regex(platformAttentionHref),
    }),
  ),
});

export type PlatformDashboardData = z.infer<typeof platformDashboardSchema>;

export async function fetchPlatformDashboard(): Promise<PlatformDashboardData> {
  await assertPlatformReviewAccess();
  const cached = await fetchCachedDashboard({
    resource: 'platform-dashboard',
    schema: platformDashboardSchema,
  });
  return cached.result;
}

const dashboardHealthSchema = z.object({
  last_backup: z
    .object({
      status: z.string(),
      finished_at: z.string().nullable(),
      error: z.string().nullable(),
    })
    .nullable(),
  failed_jobs_24h: z.array(z.object({ task: z.string(), count })),
});

export type PlatformDashboardHealth = z.infer<typeof dashboardHealthSchema>;

/** Platform-wide lines (last backup, failing job types), not cached: they are cheap and live. */
export async function fetchPlatformDashboardHealth(): Promise<PlatformDashboardHealth> {
  const { data, error } = await createClient().rpc('get_platform_dashboard_health');
  if (error) throw new Error(error.message);
  return dashboardHealthSchema.parse(data);
}

// ---------------------------------------------------------------------------------------
// Dashboard insights (§54.10 §5-9): get_platform_dashboard_insights(days, from, to)
// ---------------------------------------------------------------------------------------
const amount = z.coerce.number();
const insightsSchema = z.object({
  days: count,
  lifecycle: z.object({
    created: count,
    onboarding: count,
    under_review: count,
    active: count,
    suspended: count,
    rejected: count,
    soft_deleted: count,
    avg_review_days: z.coerce.number().nullable(),
    approved_in_range: count,
  }),
  quiet: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      last_sign_in_at: z.string().nullable(),
      users: count,
    }),
  ),
  quiet_total: count,
  active_tenants: z.array(z.object({ id: z.uuid(), name: z.string(), leads: count })),
  plan_mix: z.array(z.object({ name: z.string(), value: count })),
  module_adoption: z.array(
    z.object({ key: z.string(), name: z.string(), enabled: count, total: count }),
  ),
  credits: z.object({
    allocated: amount,
    remaining: amount,
    used: amount,
    low_or_empty: count,
    top: z.array(z.object({ id: z.uuid(), name: z.string(), value: amount })),
  }),
  providers: z.array(
    z.object({ provider: z.string(), healthy: count, warning: count, failed: count }),
  ),
  storage: z.object({
    bytes: amount,
    files: count,
    top: z.array(z.object({ id: z.uuid(), name: z.string(), bytes: amount })),
  }),
  security: z.object({
    privileged: count,
    privileged_mfa: count,
    failed_logins_24h: count,
    locked_now: count,
  }),
  support: z.object({
    pending: count,
    live: z.array(
      z.object({
        id: z.uuid(),
        organization_id: z.uuid(),
        name: z.string(),
        purpose: z.string().nullable(),
        expires_at: z.string(),
      }),
    ),
  }),
  jobs_daily: z.array(z.object({ name: z.string(), done: count, failed: count })),
  feed: z.array(
    z.object({
      id: z.union([z.string(), z.number()]).transform(String),
      created_at: z.string(),
      action: z.string(),
      organization_id: z.uuid().nullable(),
      organization_name: z.string().nullable(),
      actor_name: z.string().nullable(),
    }),
  ),
});
export type PlatformDashboardInsights = z.infer<typeof insightsSchema>;

export async function fetchPlatformDashboardInsights(
  range: PerformanceDateRange,
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_platform_dashboard_insights', {
    target_days: performanceRangeDays(range),
    target_from: range.from,
    target_to: range.to,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw new Error(error.message);
  return insightsSchema.parse(data);
}
