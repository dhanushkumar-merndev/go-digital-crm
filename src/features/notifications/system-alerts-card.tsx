'use client';

import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleCheck } from 'lucide-react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/toast';
import { formatDateTime } from '@/lib/format';
import {
  fetchSystemAlerts,
  setSystemAlertEmail,
  systemAlertFix,
  systemAlertsKey,
} from './system-alerts-api';

/** Technical problems the CRM found by itself: what is broken, since when, and where to fix it. */
export function SystemAlertsCard({ role }: { role: string }) {
  const session = useWorkspaceSession();
  const client = useQueryClient();
  const query = useQuery({
    queryKey: [...systemAlertsKey, ...workspaceQueryScope(session)],
    queryFn: ({ signal }) => fetchSystemAlerts(signal),
    staleTime: 60_000,
  });
  const email = useMutation({
    meta: { toast: false },
    mutationFn: setSystemAlertEmail,
    onSuccess: (_, enabled) =>
      toast.add({
        type: 'success',
        title: enabled ? 'Emails switched on' : 'Emails switched off',
        description: enabled
          ? 'Serious problems are emailed to the admins of the branches concerned.'
          : 'Alerts still show here and under the bell.',
      }),
    onError: () =>
      toast.add({ type: 'error', title: 'Not changed', description: 'Try again in a moment.' }),
    onSettled: () => void client.invalidateQueries({ queryKey: systemAlertsKey }),
  });
  if (query.isPending) return <Skeleton className="h-40 w-full" />;
  if (query.isError)
    return (
      <ErrorState
        title="System alerts could not be loaded"
        description="Try again in a moment."
        onRetry={() => void query.refetch()}
      />
    );
  const { open, fixed, email_enabled: emailEnabled, can_change_email: canChange } = query.data;
  return (
    <SectionCard
      flush
      className="h-auto"
      title={open.length ? `System alerts (${open.length})` : 'System alerts'}
      description="Checked every 5 minutes: connections, stuck leads, Credits, backups, locked users and rules."
      action={
        <label className="flex shrink-0 items-center gap-2 text-xs font-medium">
          <Switch
            checked={emailEnabled}
            disabled={!canChange || email.isPending}
            onCheckedChange={(enabled) => email.mutate(enabled)}
            aria-label="Email serious problems"
          />
          Email serious problems
        </label>
      }
    >
      {open.length ? (
        <ul className="divide-y">
          {open.map((alert) => {
            const fix = systemAlertFix(role, alert);
            return (
              <li key={alert.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                <div className="min-w-0 flex-1 basis-72">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={alert.severity === 'SERIOUS' ? 'destructive' : 'warning'}>
                      {alert.severity === 'SERIOUS' ? 'Serious' : 'Warning'}
                    </Badge>
                    <p className="text-sm font-semibold text-heading">{alert.title}</p>
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">{alert.detail}</p>
                  <p className="mt-1 text-[11px] text-muted-foreground">
                    {alert.branches.length ? alert.branches.join(', ') : 'All branches'} · Since{' '}
                    {formatDateTime(alert.opened_at)}
                  </p>
                </div>
                {fix ? (
                  <Button asChild size="sm" variant="outline">
                    <Link href={fix.href}>{fix.label}</Link>
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : (
        <EmptyState
          bare
          icon={CircleCheck}
          title={canChange ? 'Everything is working' : 'Everything is working in your branches'}
          description={
            canChange
              ? 'If something breaks, you are told here and under the bell.'
              : 'Problems that affect every branch are told to the all-branches admins.'
          }
        />
      )}
      {fixed.length ? (
        <details className="border-t px-4 py-3 text-xs">
          <summary className="cursor-pointer font-medium text-heading">
            Fixed in the last 7 days ({fixed.length})
          </summary>
          <ul className="mt-2 space-y-1 text-muted-foreground">
            {fixed.map((alert) => (
              <li key={alert.id}>
                {alert.title} · fixed {formatDateTime(alert.closed_at ?? alert.opened_at)}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </SectionCard>
  );
}
