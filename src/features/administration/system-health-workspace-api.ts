import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

const resultSchema = z.object({
  generated_at: z.string(),
  scope: z.object({
    organization_wide: z.boolean(),
    accessible_branches: z.coerce.number().int().nonnegative(),
  }),
  kpis: z.object({
    visible_connections: z.coerce.number().int().nonnegative(),
    attention_connections: z.coerce.number().int().nonnegative(),
    sync_runs_24h: z.coerce.number().int().nonnegative(),
    failed_syncs_24h: z.coerce.number().int().nonnegative(),
  }),
  provider_summary: z.array(
    z.object({
      provider_key: z.string(),
      connections: z.coerce.number().int().nonnegative(),
      attention_connections: z.coerce.number().int().nonnegative(),
      sync_runs_7d: z.coerce.number().int().nonnegative(),
    }),
  ),
  attention_connections: z.array(
    z.object({
      id: z.uuid(),
      provider_key: z.string(),
      display_name: z.string(),
      scope_mode: z.string(),
      status: z.string(),
      last_tested_at: z.string().nullable(),
      last_sync_at: z.string().nullable(),
      last_error_code: z.string().nullable(),
      visible_branch_names: z.array(z.string()),
    }),
  ),
  recent_sync_runs: z.array(
    z.object({
      id: z.uuid(),
      connection_id: z.uuid(),
      provider_key: z.string(),
      display_name: z.string(),
      sync_type: z.string(),
      status: z.string(),
      records_processed: z.coerce.number().int().nonnegative(),
      started_at: z.string(),
      completed_at: z.string().nullable(),
    }),
  ),
});

export type SystemHealthWorkspaceResult = z.infer<typeof resultSchema>;

export async function fetchSystemHealthWorkspace(signal?: AbortSignal) {
  const request = createClient().rpc('get_system_administrator_health_workspace');
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return resultSchema.parse(data);
}

// Background work, errors, storage and backups (§54.8 §36-37): get_tenant_system_health_extras
const healthExtrasSchema = z.object({
  kpis: z.object({
    work_done_24h: z.coerce.number(),
    work_failed_24h: z.coerce.number(),
    queue_backlog: z.coerce.number(),
    errors_24h: z.coerce.number(),
    storage_bytes: z.coerce.number(),
    storage_files: z.coerce.number(),
  }),
  backup: z.object({
    last_success_at: z.string().nullable(),
    last_status: z.string().nullable(),
    failed_30d: z.coerce.number(),
  }),
  daily: z.array(z.object({ day: z.string(), done: z.coerce.number(), failed: z.coerce.number() })),
  by_source: z.array(
    z.object({
      source: z.string(),
      done: z.coerce.number(),
      failed: z.coerce.number(),
      waiting: z.coerce.number(),
    }),
  ),
  errors_by_service: z.array(z.object({ service: z.string(), count: z.coerce.number() })),
});
export type SystemHealthExtras = z.infer<typeof healthExtrasSchema>;

export async function fetchSystemHealthExtras(signal?: AbortSignal) {
  const request = createClient().rpc('get_tenant_system_health_extras');
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return healthExtrasSchema.parse(data);
}

const backupStatusSchema = z.object({
  last_success_at: z.string().nullable(),
  last_size_bytes: z.coerce.number().nullable(),
  succeeded_30d: z.coerce.number(),
  failed_30d: z.coerce.number(),
  runs: z.array(
    z.object({
      id: z.string(),
      kind: z.string(),
      trigger: z.string().nullable(),
      status: z.string(),
      requested_at: z.string(),
      finished_at: z.string().nullable(),
      size_bytes: z.coerce.number().nullable(),
    }),
  ),
});
export type TenantBackupStatus = z.infer<typeof backupStatusSchema>;

export async function fetchTenantBackupStatus(signal?: AbortSignal) {
  const request = createClient().rpc('get_tenant_backup_status');
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return backupStatusSchema.parse(data);
}

/** Daily full backup at 21:30 UTC (03:00 IST), as installed by infra/scripts/deploy.sh. */
export function nextScheduledBackup(now = new Date()) {
  const next = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 21, 30, 0),
  );
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  return next;
}

export function formatBytes(bytes: number | null | undefined) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const power = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / 1024 ** power;
  return `${value >= 10 || power === 0 ? Math.round(value) : value.toFixed(1)} ${units[power]}`;
}
