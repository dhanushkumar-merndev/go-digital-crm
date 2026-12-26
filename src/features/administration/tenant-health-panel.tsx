'use client';

import { useQuery } from '@tanstack/react-query';
import {
  ArchiveRestore,
  Cable,
  CircleAlert,
  Clock3,
  HardDrive,
  ListTodo,
  Workflow,
} from 'lucide-react';
import { EChart } from '@/components/charts/e-chart';
import { Meter, ScoreRing, healthTone, type MeterTone } from '@/components/shared/meter';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Skeleton } from '@/components/ui/skeleton';
import { formatDateTime } from '@/lib/format';
import { cn } from '@/lib/utils';
import {
  fetchSystemHealthExtras,
  formatBytes,
  type SystemHealthExtras,
} from './system-health-workspace-api';

const toneClass: Record<MeterTone, string> = {
  good: 'bg-emerald-50 text-emerald-700',
  warn: 'bg-amber-50 text-amber-700',
  bad: 'bg-rose-50 text-rose-700',
  info: 'bg-blue-50 text-blue-700',
  muted: 'bg-muted text-muted-foreground',
};

function Tile({
  label,
  value,
  detail,
  icon: Icon,
  tone,
}: {
  label: string;
  value: string;
  detail?: string;
  icon: typeof Cable;
  tone: MeterTone;
}) {
  return (
    <div className="flex items-center gap-3 rounded-lg border p-3">
      <span className={cn('grid size-9 shrink-0 place-items-center rounded-lg', toneClass[tone])}>
        <Icon className="size-4" />
      </span>
      <div className="min-w-0">
        <p className="truncate text-lg font-semibold tabular-nums">{value}</p>
        <p className="truncate text-xs text-muted-foreground">{label}</p>
        {detail ? <p className="truncate text-[11px] text-muted-foreground">{detail}</p> : null}
      </div>
    </div>
  );
}

/** Hours since the last good backup; a daily backup is fresh up to about a day and a bit. */
function backupTone(backup: SystemHealthExtras['backup']): MeterTone {
  if (!backup.last_success_at) return 'muted';
  const hours = (Date.now() - new Date(backup.last_success_at).getTime()) / 3_600_000;
  return hours <= 26 ? 'good' : hours <= 50 ? 'warn' : 'bad';
}

/**
 * The health card on System Health (AGENTS.md §54.8 §36-37): one score over provider
 * connections, background work and backups, then the 14-day trend and where errors come from.
 */
export function TenantHealthPanel({
  scopeKey,
  connections,
  attentionConnections,
}: {
  scopeKey: readonly unknown[];
  connections: number;
  attentionConnections: number;
}) {
  const query = useQuery({
    queryKey: ['tenant-health-extras', ...scopeKey],
    queryFn: ({ signal }) => fetchSystemHealthExtras(signal),
    staleTime: 60_000,
  });

  if (query.isPending)
    return (
      <div className="grid gap-4 xl:grid-cols-12">
        <Skeleton className="h-[300px] min-w-0 xl:col-span-5" />
        <Skeleton className="h-[300px] min-w-0 xl:col-span-7" />
      </div>
    );
  if (query.isError)
    return (
      <ErrorState
        title="Background work could not be loaded"
        description={query.error.message}
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    );

  const data = query.data;
  const done14 = data.daily.reduce((sum, day) => sum + day.done, 0);
  const failed14 = data.daily.reduce((sum, day) => sum + day.failed, 0);
  const healthyConnections = Math.max(0, connections - attentionConnections);
  const backup = backupTone(data.backup);
  const parts = [
    connections ? healthyConnections / connections : 1,
    done14 + failed14 ? done14 / (done14 + failed14) : 1,
    backup === 'good' ? 1 : backup === 'warn' ? 0.6 : backup === 'bad' ? 0.2 : 1,
  ];
  const score = (parts.reduce((sum, part) => sum + part, 0) / parts.length) * 100;

  return (
    <div className="space-y-4">
      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title="Health at a glance"
          description="Your connections, the work they cause and the platform backup."
          className="min-w-0 xl:col-span-5"
        >
          <div className="flex flex-col gap-5 sm:flex-row sm:items-center">
            <ScoreRing score={score} label="Health score" />
            <div className="min-w-0 flex-1 space-y-4">
              <Meter
                label="Connections healthy"
                part={healthyConnections}
                whole={connections}
                icon={Cable}
                tone={healthTone(healthyConnections, connections)}
                detail={
                  attentionConnections
                    ? `${attentionConnections} reporting an error, listed below`
                    : 'No connection reports an error'
                }
              />
              <Meter
                label="Background work succeeded · 14 days"
                part={done14}
                whole={done14 + failed14}
                icon={Workflow}
                tone={done14 + failed14 ? healthTone(done14, done14 + failed14) : 'muted'}
                detail={
                  done14 + failed14
                    ? `${failed14} failed of ${done14 + failed14}`
                    : 'Nothing has run in 14 days'
                }
              />
            </div>
          </div>
          <div className="mt-5 grid grid-cols-2 gap-2">
            <Tile
              label="Failed · 24h"
              value={data.kpis.work_failed_24h.toLocaleString('en-IN')}
              icon={CircleAlert}
              tone={data.kpis.work_failed_24h ? 'bad' : 'good'}
            />
            <Tile
              label="Waiting in queue"
              value={data.kpis.queue_backlog.toLocaleString('en-IN')}
              icon={ListTodo}
              tone={data.kpis.queue_backlog > 50 ? 'warn' : 'muted'}
            />
            <Tile
              label="Storage used"
              value={formatBytes(data.kpis.storage_bytes)}
              detail={`${data.kpis.storage_files.toLocaleString('en-IN')} files`}
              icon={HardDrive}
              tone="info"
            />
            <Tile
              label="Last good backup"
              value={
                data.backup.last_success_at
                  ? formatDateTime(data.backup.last_success_at)
                  : 'None yet'
              }
              detail={
                data.backup.failed_30d ? `${data.backup.failed_30d} failed in 30 days` : undefined
              }
              icon={data.backup.last_success_at ? ArchiveRestore : Clock3}
              tone={backup}
            />
          </div>
        </SectionCard>
        <SectionCard
          title="Background work, last 14 days"
          description="Provider events, syncs, automations and report exports for this dealership."
          className="min-w-0 xl:col-span-7"
        >
          {done14 + failed14 ? (
            <EChart
              kind="bar"
              data={data.daily.map((day) => ({ name: day.day, value: 0 }))}
              series={[
                { name: 'Succeeded', values: data.daily.map((day) => day.done) },
                { name: 'Failed', values: data.daily.map((day) => day.failed) },
              ]}
              colors={['#10b981', '#f43f5e']}
              className="h-[300px]"
            />
          ) : (
            <EmptyState
              bare
              icon={Workflow}
              title="No background work in 14 days"
              description="Nothing was synced, automated or exported for this dealership."
              className="h-[300px]"
            />
          )}
        </SectionCard>
      </div>
      <div className="grid gap-4 xl:grid-cols-2">
        <SectionCard title="Where the work comes from" description="Last 14 days, by kind of job.">
          {data.by_source.length ? (
            <div className="space-y-4">
              {data.by_source.map((row) => {
                const total = row.done + row.failed + row.waiting;
                return (
                  <Meter
                    key={row.source}
                    label={row.source}
                    part={row.done}
                    whole={total}
                    tone={healthTone(row.done, total)}
                    detail={`${row.failed} failed · ${row.waiting} waiting`}
                    valueText={`${row.done} of ${total} done`}
                  />
                );
              })}
            </div>
          ) : (
            <EmptyState bare title="No jobs in 14 days" />
          )}
        </SectionCard>
        <SectionCard
          title="Errors by service, last 7 days"
          description="Logged errors and failed provider events. The longest bar needs a look first."
        >
          {data.errors_by_service.length ? (
            <EChart
              kind="bar"
              data={data.errors_by_service.map((row) => ({ name: row.service, value: row.count }))}
              colors={['#f43f5e']}
              className="h-[240px]"
            />
          ) : (
            <EmptyState
              bare
              icon={CircleAlert}
              title="No errors in 7 days"
              description="Nothing failed for this dealership this week."
            />
          )}
        </SectionCard>
      </div>
    </div>
  );
}
