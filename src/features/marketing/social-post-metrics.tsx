'use client';

import { useQuery } from '@tanstack/react-query';
import { createContext, useContext, type ReactNode } from 'react';
import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

/**
 * Likes, comments, shares, views and clicks for published posts. crm-worker reads them back
 * from each provider (every 3 hours for two days, then daily, for 90 days); this only
 * reads what it stored.
 */
const count = z.number().nonnegative().nullable().optional();
const entrySchema = z.object({
  metrics: z
    .object({ likes: count, comments: count, shares: count, views: count, clicks: count })
    .nullable(),
  synced_at: z.string().nullable(),
  error_code: z.string().nullable(),
});
export type SocialPostMetrics = z.infer<typeof entrySchema>;

export async function fetchSocialPostMetrics(postIds: string[], signal?: AbortSignal) {
  if (postIds.length === 0) return {};
  const request = createClient().rpc('get_social_post_metrics', {
    target_post_ids: postIds.slice(0, 100),
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return z.record(z.string(), entrySchema).parse(data);
}

const MetricsContext = createContext<Record<string, SocialPostMetrics>>({});

/** Loads the numbers for the published posts on the current page in one request. */
export function SocialPostMetricsProvider({
  organizationId,
  postIds,
  children,
}: {
  organizationId: string;
  postIds: string[];
  children: ReactNode;
}) {
  const metrics = useQuery({
    queryKey: ['social-post-metrics', organizationId, postIds],
    queryFn: ({ signal }) => fetchSocialPostMetrics(postIds, signal),
    enabled: postIds.length > 0,
    staleTime: 5 * 60_000,
  });
  return <MetricsContext.Provider value={metrics.data ?? {}}>{children}</MetricsContext.Provider>;
}

const compact = new Intl.NumberFormat('en-IN', { notation: 'compact', maximumFractionDigits: 1 });

const errorText: Record<string, string> = {
  SOCIAL_METRICS_PERMISSION_MISSING: 'Reconnect with insights permission to see numbers',
  SOCIAL_RECONNECT_REQUIRED: 'Reconnect the account to see numbers',
  SOCIAL_POST_NOT_FOUND_AT_PROVIDER: 'Removed on the platform',
  SOCIAL_PROVIDER_RATE_LIMITED: 'Platform busy, numbers will refresh later',
};

export function SocialPostEngagement({ postId }: { postId: string }) {
  const entry = useContext(MetricsContext)[postId];
  if (!entry) return <span className="text-muted-foreground">—</span>;
  const parts = (
    [
      ['views', 'views'],
      ['likes', 'likes'],
      ['comments', 'comments'],
      ['shares', 'shares'],
      ['clicks', 'clicks'],
    ] as const
  ).flatMap(([key, label]) => {
    const value = entry.metrics?.[key];
    return typeof value === 'number' ? [`${compact.format(value)} ${label}`] : [];
  });
  const problem = entry.error_code ? errorText[entry.error_code] : undefined;
  if (parts.length === 0)
    return (
      <span className="text-xs text-muted-foreground">
        {problem ?? (entry.synced_at ? 'No numbers yet' : 'Waiting for first read')}
      </span>
    );
  return (
    <div className="space-y-0.5">
      <div className="whitespace-nowrap text-sm tabular-nums">{parts.join(' · ')}</div>
      {problem ? <div className="text-xs text-muted-foreground">{problem}</div> : null}
    </div>
  );
}
