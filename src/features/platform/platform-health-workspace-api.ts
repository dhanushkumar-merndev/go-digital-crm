import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { invokePlatformFunction } from './platform-function';

const resultSchema = z.object({
  generated_at: z.string(),
  kpis: z.object({
    provider_connections: z.coerce.number().int().nonnegative(),
    provider_attention: z.coerce.number().int().nonnegative(),
    sync_runs_24h: z.coerce.number().int().nonnegative(),
    errors_24h: z.coerce.number().int().nonnegative(),
    active_tenants: z.coerce.number().int().nonnegative(),
  }),
  services: z.array(
    z.object({
      service: z.string(),
      errors_24h: z.coerce.number().int().nonnegative(),
      last_error_at: z.string().nullable(),
      last_safe_code: z.string().nullable(),
    }),
  ),
  provider_attention: z.array(
    z.object({
      id: z.uuid(),
      provider_key: z.string(),
      display_name: z.string(),
      organization_name: z.string(),
      status: z.string(),
      last_sync_at: z.string().nullable(),
      last_error_code: z.string().nullable(),
    }),
  ),
});

export type PlatformHealth = z.infer<typeof resultSchema>;

export async function fetchPlatformHealth(signal?: AbortSignal) {
  const request = createClient().rpc('get_platform_health_workspace');
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return resultSchema.parse(data);
}

// ---------------------------------------------------------------------------------------
// Database signals (get_platform_health_signals) and live metrics (platform-health)
// ---------------------------------------------------------------------------------------

const count = z.coerce.number().nonnegative();

const signalsSchema = z.object({
  generated_at: z.string(),
  jobs: z.object({
    ready: count,
    scheduled: count,
    running: count,
    succeeded_24h: count,
    failed_24h: count,
    oldest_ready_seconds: count,
  }),
  failing_tasks: z.array(
    z.object({
      task: z.string(),
      failures: count,
      last_error: z.string().nullable(),
      last_failed_at: z.string().nullable(),
    }),
  ),
  database: z.object({
    connections: count,
    max_connections: count,
    size_bytes: count,
    longest_query_seconds: count,
  }),
  storage: z.object({ files: count, bytes: count }),
  backup: z.object({
    last_status: z.string().nullable(),
    last_finished_at: z.string().nullable(),
    last_success_at: z.string().nullable(),
  }),
  integrations: z.object({
    connections: count,
    failing: count,
    sync_failures_24h: count,
    errors_24h: count,
  }),
});

export type PlatformHealthSignals = z.infer<typeof signalsSchema>;

export async function fetchPlatformHealthSignals(signal?: AbortSignal) {
  const request = createClient().rpc('get_platform_health_signals');
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return signalsSchema.parse(data);
}

const pairSchema = z.object({ name: z.string(), value: z.number(), secondary: z.number() });
const namedSchema = z.object({ name: z.string(), value: z.number() });

const metricsSchema = z.discriminatedUnion('available', [
  z.object({ available: z.literal(false), reason: z.string() }),
  z.object({
    available: z.literal(true),
    services: z.array(
      z.object({
        job: z.string(),
        label: z.string(),
        state: z.enum(['UP', 'DOWN', 'NOT_SCRAPED']),
      }),
    ),
    api: z.object({
      requests_per_second: z.number().nullable(),
      error_rate: z.number().nullable(),
      p95_ms: z.number().nullable(),
      realtime_sockets: z.number().nullable(),
      db_pool_connections: z.number().nullable(),
      db_pool_idle: z.number().nullable(),
    }),
    requests_24h: z.array(pairSchema),
    jobs_24h: z.array(pairSchema),
    errors_by_surface: z.array(namedSchema),
    provider_failures_24h: z.array(namedSchema),
    alerts: z.array(
      z.object({
        name: z.string(),
        severity: z.string(),
        summary: z.string(),
        since: z.string().nullable(),
      }),
    ),
  }),
]);

export type PlatformLiveMetrics = z.infer<typeof metricsSchema>;

/** Live metrics from Prometheus through crm-api; `available: false` when it cannot answer. */
export async function fetchPlatformLiveMetrics() {
  return metricsSchema.parse(
    await invokePlatformFunction<unknown>('platform-health', {}, 'PLATFORM_HEALTH_FAILED'),
  );
}
