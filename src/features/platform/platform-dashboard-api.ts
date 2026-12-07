import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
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
