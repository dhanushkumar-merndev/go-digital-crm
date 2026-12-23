'use client';

import { useQuery } from '@tanstack/react-query';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { ArchiveRestore, CalendarClock, CircleAlert, HardDrive } from 'lucide-react';
import { ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Skeleton } from '@/components/ui/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { formatDateTime } from '@/lib/format';
import { cn } from '@/lib/utils';
import {
  fetchTenantBackupStatus,
  formatBytes,
  nextScheduledBackup,
} from './system-health-workspace-api';

const runColour: Record<string, string> = {
  succeeded: 'bg-emerald-500',
  failed: 'bg-rose-500',
  running: 'bg-blue-500',
  queued: 'bg-slate-300',
};

/**
 * Backup status for a dealership administrator (AGENTS.md §54.8 §40-41). Backups are taken by
 * the platform for every dealership at once, so this shows timing and outcome only.
 */
export function TenantBackupCard() {
  const session = useWorkspaceSession();
  const scopeKey = workspaceQueryScope(session);
  const query = useQuery({
    queryKey: ['tenant-backup-status', ...scopeKey],
    queryFn: ({ signal }) => fetchTenantBackupStatus(signal),
    staleTime: 60_000,
  });
  if (query.isPending) return <Skeleton className="h-[180px]" />;
  if (query.isError)
    return (
      <ErrorState
        title="Backup status could not be loaded"
        description={query.error.message}
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    );
  const data = query.data;
  // Measured from when the status was fetched, so rendering stays pure.
  const hours = data.last_success_at
    ? (query.dataUpdatedAt - new Date(data.last_success_at).getTime()) / 3_600_000
    : null;
  const health =
    hours === null
      ? { label: 'No backup yet', tone: 'text-muted-foreground', dot: 'bg-slate-300' }
      : hours <= 26
        ? { label: 'Healthy', tone: 'text-emerald-700', dot: 'bg-emerald-500' }
        : hours <= 50
          ? { label: 'Late', tone: 'text-amber-700', dot: 'bg-amber-500' }
          : { label: 'Overdue', tone: 'text-rose-700', dot: 'bg-rose-500' };
  const runs = [...data.runs].reverse();

  return (
    <SectionCard
      title="Backups"
      description="The platform backs up every dealership's data once a day. Files stay with the platform; ask support to restore."
    >
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
        <div className="grid grid-cols-2 gap-2">
          {[
            {
              label: 'Backup health',
              value: health.label,
              icon: ArchiveRestore,
              className: health.tone,
            },
            {
              label: 'Last good backup',
              value: data.last_success_at ? formatDateTime(data.last_success_at) : 'None yet',
              icon: ArchiveRestore,
            },
            {
              label: 'Next scheduled',
              value: formatDateTime(nextScheduledBackup()),
              icon: CalendarClock,
            },
            {
              label: 'Failed · 30 days',
              value: data.failed_30d.toLocaleString('en-IN'),
              icon: CircleAlert,
              className: data.failed_30d ? 'text-rose-700' : undefined,
            },
          ].map((tile) => (
            <div key={tile.label} className="rounded-lg border p-3">
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <tile.icon className="size-3.5" /> {tile.label}
              </p>
              <p className={cn('mt-1 truncate text-sm font-semibold', tile.className)}>
                {tile.value}
              </p>
            </div>
          ))}
        </div>
        <div className="rounded-lg border p-3">
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm font-medium">Last {runs.length || 10} runs</p>
            <span className={cn('flex items-center gap-1.5 text-xs font-medium', health.tone)}>
              <span className={cn('size-2 rounded-full', health.dot)} /> {health.label}
            </span>
          </div>
          {runs.length ? (
            <>
              <div className="mt-3 flex gap-1.5">
                {runs.map((run) => (
                  <Tooltip key={run.id}>
                    <TooltipTrigger asChild>
                      <span
                        className={cn(
                          'h-10 flex-1 rounded',
                          runColour[run.status] ?? 'bg-slate-300',
                        )}
                        aria-label={`${run.status} ${formatDateTime(run.requested_at)}`}
                      />
                    </TooltipTrigger>
                    <TooltipContent>
                      {run.status} · {formatDateTime(run.requested_at)}
                      {run.size_bytes ? ` · ${formatBytes(run.size_bytes)}` : ''}
                    </TooltipContent>
                  </Tooltip>
                ))}
              </div>
              <p className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
                <HardDrive className="size-3.5" />
                Oldest on the left. Last backup size {formatBytes(data.last_size_bytes)}.
              </p>
            </>
          ) : (
            <p className="mt-3 text-sm text-muted-foreground">
              No backup has run yet. The first one runs at the next scheduled time.
            </p>
          )}
        </div>
      </div>
    </SectionCard>
  );
}
