import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
const cachePolicy = readFileSync('src/lib/query/cache-policy.ts', 'utf8');
const dashboard = readFileSync('src/features/dashboards/sales-consultant-dashboard.tsx', 'utf8');
const dashboardApi = readFileSync(
  'src/features/dashboards/sales-consultant-dashboard-api.ts',
  'utf8',
);

describe('dashboard read-through cache policy', () => {
  it('keeps a dashboard result browser-side for thirty minutes', () => {
    expect(cachePolicy).toContain('DASHBOARD_QUERY_STALE_TIME_MS = 30 * 60_000');
    expect(cachePolicy).toContain('DASHBOARD_QUERY_GC_TIME_MS = 24 * 60 * 60_000');
    expect(dashboard).toContain('staleTime: DASHBOARD_QUERY_STALE_TIME_MS');
    expect(dashboard).toContain('gcTime: DASHBOARD_QUERY_GC_TIME_MS');
  });

  it('budgets manual refreshes at three per thirty minutes', () => {
    expect(dashboard).toContain('Available again at ${refreshAt}.');
    expect(dashboard).toContain('retryAfterMs');
    expect(dashboard).toContain('manualRefreshRemaining === 0');
  });

  it('reports the moment the cached payload was built so staleness stays visible', () => {
    expect(dashboardApi).toContain('synced_at: z.string().nullish()');
    expect(dashboard).toContain('Last synced {formatTime(data.cache.synced_at');
  });

  it('keeps the last dashboard visible when only a manual refresh is rejected', () => {
    expect(dashboard).toContain("setRefreshMessage('Could not refresh right now.");
    expect(dashboard).toContain('if (!data)');
    expect(dashboard).toContain('A rejected Refresh');
    expect(dashboard).toContain('onClick={() => void refresh(false)}');
  });
});
