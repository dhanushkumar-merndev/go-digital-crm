'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarClock, DatabaseBackup, RotateCcw, ShieldCheck, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { z } from 'zod';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { StatusBadge } from '@/components/shared/status-badge';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import type { Metric, PageSpec } from '@/lib/domain';
import { createClient } from '@/lib/supabase/client';

const runSchema = z.object({
  id: z.uuid(),
  kind: z.enum(['FULL', 'VERIFY']),
  trigger: z.enum(['SCHEDULE', 'MANUAL']),
  status: z.enum(['REQUESTED', 'RUNNING', 'SUCCEEDED', 'FAILED']),
  requested_by_name: z.string().nullable(),
  requested_at: z.string(),
  started_at: z.string().nullable(),
  finished_at: z.string().nullable(),
  backup_name: z.string().nullable(),
  size_bytes: z.coerce.number().nullable(),
  error: z.string().nullable(),
});
const restoreSchema = z.object({
  id: z.uuid(),
  requested_by_name: z.string().nullable(),
  reason: z.string(),
  restore_to: z.string().nullable(),
  status: z.enum(['OPEN', 'DONE', 'DECLINED']),
  created_at: z.string(),
  resolved_at: z.string().nullable(),
  resolution_note: z.string().nullable(),
});
const overviewSchema = z.object({
  last_success: z.string().nullable(),
  last_verify: z.object({ at: z.string(), ok: z.boolean() }).nullable(),
  failed_30d: z.coerce.number(),
  pending: z.boolean(),
  runs: z.array(runSchema),
  restore_requests: z.array(restoreSchema),
});
type Overview = z.infer<typeof overviewSchema>;

const queryKey = ['platform-backups'] as const;

async function fetchOverview(signal?: AbortSignal) {
  const request = createClient().rpc('get_backup_overview');
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return overviewSchema.parse(data);
}

async function rpc(name: string, args: Record<string, unknown> = {}) {
  const { error } = await createClient().rpc(name, args);
  if (error) throw new Error(error.message);
}

const errorLabels: Record<string, string> = {
  BACKUP_ALREADY_PENDING: 'A backup is already queued or running.',
  RESTORE_REASON_REQUIRED: 'Give a reason of at least 10 characters.',
  RESTORE_TIME_IN_FUTURE: 'The restore point cannot be in the future.',
  RESTORE_REQUEST_NOT_OPEN: 'This request was already resolved.',
  INVALID_RESTORE_RESOLUTION: 'Add a short note (at least 3 characters).',
};
const errorText = (error: unknown) =>
  errorLabels[error instanceof Error ? error.message : ''] ?? 'That did not work. Try again.';

function when(value: string | null) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? '—'
    : new Intl.DateTimeFormat('en-IN', {
        day: '2-digit',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'Asia/Kolkata',
      }).format(date);
}

function size(bytes: number | null) {
  if (bytes == null) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function duration(run: z.infer<typeof runSchema>) {
  if (!run.started_at || !run.finished_at) return '—';
  const seconds = Math.max(
    0,
    Math.round((new Date(run.finished_at).getTime() - new Date(run.started_at).getTime()) / 1000),
  );
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** Next daily full backup: 21:30 UTC (03:00 IST), as installed by deploy.sh. */
function nextScheduled() {
  const now = new Date();
  const next = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 21, 30, 0),
  );
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString();
}

function metrics(data: Overview): Metric[] {
  const hoursSince = data.last_success
    ? (Date.now() - new Date(data.last_success).getTime()) / 3_600_000
    : null;
  return [
    {
      label: 'Last full backup',
      value: when(data.last_success),
      helper: hoursSince == null ? 'None recorded yet' : hoursSince > 26 ? 'Overdue' : 'On time',
      icon: DatabaseBackup,
      tone: hoursSince == null || hoursSince > 26 ? 'rose' : 'emerald',
    },
    {
      label: 'Next scheduled',
      value: when(nextScheduled()),
      helper: 'Daily; WAL is shipped every minute in between',
      icon: CalendarClock,
      tone: 'blue',
    },
    {
      label: 'Last restore check',
      value: data.last_verify ? when(data.last_verify.at) : '—',
      helper: data.last_verify ? (data.last_verify.ok ? 'Restored with data' : 'Failed') : 'Weekly',
      icon: ShieldCheck,
      tone: data.last_verify && !data.last_verify.ok ? 'rose' : 'emerald',
    },
    {
      label: 'Failed (30 days)',
      value: String(data.failed_30d),
      icon: TriangleAlert,
      tone: data.failed_30d > 0 ? 'amber' : 'emerald',
    },
  ];
}

export function BackupWorkspace({ spec }: { spec: PageSpec }) {
  const queryClient = useQueryClient();
  const [sectionTab, setSectionTab] = useState<'runs' | 'restores'>('runs');
  const overview = useQuery({
    queryKey,
    queryFn: ({ signal }) => fetchOverview(signal),
    refetchInterval: (query) => (query.state.data?.pending ? 15_000 : false),
  });
  const refresh = () => void queryClient.invalidateQueries({ queryKey });
  const runNow = useMutation({
    mutationFn: () => rpc('request_backup_run'),
    onSuccess: () => {
      toast.add({ type: 'success', title: 'Full backup queued' });
      refresh();
    },
  });
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [restoreTo, setRestoreTo] = useState('');
  const requestRestore = useMutation({
    mutationFn: () =>
      rpc('request_database_restore', {
        target_reason: reason,
        target_restore_to: restoreTo ? new Date(restoreTo).toISOString() : null,
      }),
    onSuccess: () => {
      toast.add({ type: 'success', title: 'Restore request submitted' });
      setRestoreOpen(false);
      setReason('');
      setRestoreTo('');
      setSectionTab('restores');
      refresh();
    },
  });
  const [resolving, setResolving] = useState<{ id: string; status: 'DONE' | 'DECLINED' } | null>(
    null,
  );
  const [note, setNote] = useState('');
  const resolve = useMutation({
    mutationFn: () =>
      rpc('resolve_restore_request', {
        target_request_id: resolving?.id,
        target_status: resolving?.status,
        target_note: note,
      }),
    onSuccess: () => {
      toast.add({ type: 'success', title: 'Restore request updated' });
      setResolving(null);
      setNote('');
      refresh();
    },
  });

  if (overview.isPending)
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <div className="grid gap-3 md:grid-cols-4">
          {[0, 1, 2, 3].map((index) => (
            <Skeleton key={index} className="h-24" />
          ))}
        </div>
        <Skeleton className="mt-4 h-72" />
      </PageShell>
    );
  if (overview.isError)
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <ErrorState
          title="Backups could not be loaded"
          description="Reference: GDM-PLATFORM-BACKUPS."
          onRetry={() => void overview.refetch()}
        />
      </PageShell>
    );
  const data = overview.data;
  const openRequests = data.restore_requests.filter((request) => request.status === 'OPEN');

  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        actions={
          <>
            <Button variant="outline" onClick={() => setRestoreOpen(true)}>
              <RotateCcw className="size-4" /> Request restore
            </Button>
            <Button disabled={data.pending || runNow.isPending} onClick={() => runNow.mutate()}>
              <DatabaseBackup className="size-4" />
              {data.pending ? 'Backup queued…' : 'Run backup now'}
            </Button>
          </>
        }
      />
      {runNow.isError && (
        <Alert variant="destructive">
          <AlertTitle>Backup not queued</AlertTitle>
          <AlertDescription>{errorText(runNow.error)}</AlertDescription>
        </Alert>
      )}
      {data.pending && (
        <Alert>
          <DatabaseBackup className="size-4" />
          <div>
            <AlertTitle>A full backup is queued or running</AlertTitle>
            <AlertDescription>
              The server starts a requested backup within a minute. This page refreshes on its own.
            </AlertDescription>
          </div>
        </Alert>
      )}
      {openRequests.length > 0 && (
        <Alert variant="destructive">
          <RotateCcw className="size-4" />
          <div>
            <AlertTitle>
              {openRequests.length} restore request(s) waiting for an operator
            </AlertTitle>
            <AlertDescription>
              The operators have been alerted. A restore is run on the server with restore.sh, then
              marked done here.
            </AlertDescription>
          </div>
        </Alert>
      )}
      <KpiGrid metrics={metrics(data)} />
      <UnderlineTabs
        ariaLabel="Backup sections"
        value={sectionTab}
        onValueChange={(value) => setSectionTab(value as typeof sectionTab)}
        tabs={[
          { value: 'runs', label: `Backup runs (${data.runs.length})` },
          { value: 'restores', label: `Restore requests (${data.restore_requests.length})` },
        ]}
      />

      {sectionTab === 'runs' ? (
        <SectionCard
          title="Backup history"
          description="The last 50 full backups and weekly restore checks. Backups are encrypted and stored off-site."
          flush
        >
          {data.runs.length === 0 ? (
            <EmptyState
              bare
              icon={DatabaseBackup}
              title="No backups recorded yet"
              description="The first scheduled run triggers tonight, or press Run backup now."
            />
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Started</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Size</TableHead>
                    <TableHead>Took</TableHead>
                    <TableHead>Backup</TableHead>
                    <TableHead>Requested by</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.runs.map((run) => (
                    <TableRow key={run.id} className="hover:bg-slate-50/70">
                      <TableCell className="text-xs tabular-nums">
                        {when(run.started_at ?? run.requested_at)}
                      </TableCell>
                      <TableCell>
                        <span className="flex items-center gap-1.5">
                          {run.kind === 'FULL' ? 'Full backup' : 'Restore check'}
                          {run.trigger === 'MANUAL' && <Badge variant="outline">Manual</Badge>}
                        </span>
                      </TableCell>
                      <TableCell title={run.error ?? undefined}>
                        <StatusBadge value={run.status} />
                      </TableCell>
                      <TableCell className="text-xs tabular-nums">{size(run.size_bytes)}</TableCell>
                      <TableCell className="text-xs tabular-nums">{duration(run)}</TableCell>
                      <TableCell className="font-mono text-xs text-muted-foreground">
                        {run.backup_name ?? (run.error ? run.error : '—')}
                      </TableCell>
                      <TableCell className="text-xs">
                        {run.requested_by_name ?? 'Schedule'}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </SectionCard>
      ) : (
        <SectionCard
          title="Restore requests"
          description="Restoring replaces live data, so operators execute it on the server and record the outcome here."
          flush
        >
          {data.restore_requests.length === 0 ? (
            <EmptyState
              bare
              icon={RotateCcw}
              title="No restore requests"
              description="Database restore requests submitted by Super Admins appear here."
            />
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Requested</TableHead>
                    <TableHead>By</TableHead>
                    <TableHead>Restore to</TableHead>
                    <TableHead>Reason</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="text-right">Action</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.restore_requests.map((request) => (
                    <TableRow key={request.id} className="hover:bg-slate-50/70">
                      <TableCell className="text-xs tabular-nums">
                        {when(request.created_at)}
                      </TableCell>
                      <TableCell className="text-xs">{request.requested_by_name ?? '—'}</TableCell>
                      <TableCell className="text-xs">
                        {request.restore_to ? when(request.restore_to) : 'Latest'}
                      </TableCell>
                      <TableCell className="max-w-sm text-xs">
                        {request.reason}
                        {request.resolution_note && (
                          <span className="mt-1 block text-muted-foreground">
                            Outcome: {request.resolution_note}
                          </span>
                        )}
                      </TableCell>
                      <TableCell>
                        <StatusBadge value={request.status} />
                      </TableCell>
                      <TableCell className="space-x-2 text-right">
                        {request.status === 'OPEN' && (
                          <>
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => setResolving({ id: request.id, status: 'DONE' })}
                            >
                              Mark done
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => setResolving({ id: request.id, status: 'DECLINED' })}
                            >
                              Decline
                            </Button>
                          </>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </SectionCard>
      )}

      <Dialog open={restoreOpen} onOpenChange={setRestoreOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Request a database restore</DialogTitle>
            <DialogDescription>
              This alerts the operators; nothing is restored automatically. A restore affects every
              dealership on the platform.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <label className="grid gap-1.5 text-sm font-medium">
              Reason
              <Textarea
                value={reason}
                maxLength={1000}
                placeholder="What went wrong and what must be recovered"
                onChange={(event) => setReason(event.target.value)}
              />
            </label>
            <label className="grid gap-1.5 text-sm font-medium">
              Restore to (optional; leave empty for the latest point)
              <Input
                type="datetime-local"
                value={restoreTo}
                onChange={(event) => setRestoreTo(event.target.value)}
              />
            </label>
            {requestRestore.isError && (
              <p className="text-sm text-destructive">{errorText(requestRestore.error)}</p>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRestoreOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={reason.trim().length < 10 || requestRestore.isPending}
              onClick={() => requestRestore.mutate()}
            >
              Send request
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={resolving != null} onOpenChange={(open) => !open && setResolving(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {resolving?.status === 'DONE' ? 'Mark restore done' : 'Decline restore request'}
            </DialogTitle>
            <DialogDescription>
              Record what was done. This is kept in the audit log.
            </DialogDescription>
          </DialogHeader>
          <Textarea
            value={note}
            maxLength={1000}
            onChange={(event) => setNote(event.target.value)}
          />
          {resolve.isError && (
            <p className="text-sm text-destructive">{errorText(resolve.error)}</p>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setResolving(null)}>
              Cancel
            </Button>
            <Button
              disabled={note.trim().length < 3 || resolve.isPending}
              onClick={() => resolve.mutate()}
            >
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </PageShell>
  );
}
