'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ArrowRight, Building2, Clock3, LifeBuoy } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { DealershipDetailSkeleton } from '@/components/skeletons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { toast } from '@/components/ui/toast';
import { plainAction } from '@/lib/plain-action';
import { formatCountdown, useCountdown } from '@/hooks/use-countdown';
import { ReasonDialog } from '../reason-dialog';
import { fetchSupportSessionDetail, terminateSupportSession } from '../support-session-api';
import { supportAreaLabel, supportAreaPages } from './support-areas';

const dateTime = new Intl.DateTimeFormat('en-IN', {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

function Fact({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <p className="text-xs text-muted-foreground">{label}</p>
      <div className="mt-0.5 truncate text-sm font-medium">{value}</div>
    </div>
  );
}

function statusOf(detail: Awaited<ReturnType<typeof fetchSupportSessionDetail>>) {
  if (detail.session?.live) return { label: 'Active', variant: 'warning' as const };
  if (detail.session?.ended_at) return { label: 'Ended', variant: 'secondary' as const };
  if (detail.request.status === 'PENDING')
    return { label: 'Waiting for approval', variant: 'info' as const };
  if (detail.request.status === 'REJECTED')
    return { label: 'Declined', variant: 'destructive' as const };
  return { label: detail.request.status.toLowerCase(), variant: 'outline' as const };
}

/** `/super-admin/support-sessions/<requestId>`: one request, its window, and every action. */
export function SupportSessionDetailWorkspace({ requestId }: { requestId: string }) {
  const queryClient = useQueryClient();
  const [ending, setEnding] = useState(false);
  const [endError, setEndError] = useState<string | null>(null);
  const query = useQuery({
    queryKey: ['support-session-detail', requestId],
    queryFn: ({ signal }) => fetchSupportSessionDetail(requestId, signal),
    refetchInterval: (state) => (state.state.data?.session?.live ? 15_000 : false),
  });
  const left = useCountdown(query.data?.session?.live ? query.data.session.expires_at : null);
  const end = useMutation({ mutationFn: terminateSupportSession });

  if (query.isPending) return <DealershipDetailSkeleton />;
  if (query.isError || !query.data)
    return (
      <PageShell>
        <ErrorState
          title="Support session is unavailable"
          description="It may not exist, or you need to sign in again."
          onRetry={() => void query.refetch()}
          action={
            <Button asChild size="sm" variant="ghost">
              <Link href="/super-admin/support-sessions">Back to support sessions</Link>
            </Button>
          }
        />
      </PageShell>
    );

  const { request, session, events } = query.data;
  const status = statusOf(query.data);
  const supportActions = events.filter((event) => event.support_action).length;

  return (
    <PageShell>
      <PageHeader
        title={`Support · ${request.organization_name}`}
        description={request.purpose}
        meta={<Badge variant={status.variant}>{status.label}</Badge>}
        actions={
          <div className="flex flex-wrap gap-2">
            <Button asChild variant="ghost">
              <Link href="/super-admin/support-sessions">
                <ArrowLeft className="size-4" /> Support sessions
              </Link>
            </Button>
            <Button asChild variant="outline">
              <Link href={`/super-admin/dealerships/${request.organization_id}`}>
                <Building2 className="size-4" /> Dealership
              </Link>
            </Button>
            {session?.live ? (
              <Button variant="destructive" onClick={() => setEnding(true)}>
                End session
              </Button>
            ) : null}
          </div>
        }
      />
      {session?.live ? (
        <Card className="border-amber-300 bg-amber-50 shadow-none">
          <CardContent className="flex flex-wrap items-center gap-4 p-4 text-amber-950">
            <LifeBuoy className="size-5" />
            <span className="font-medium">Their staff cannot use the CRM until this ends.</span>
            <span className="ml-auto flex items-center gap-2 tabular-nums">
              <Clock3 className="size-4" /> {formatCountdown(left)} left
            </span>
          </CardContent>
        </Card>
      ) : null}
      {session?.live ? (
        <SectionCard
          title="Fix something"
          description="Open a part the dealership accepted. Passwords and provider keys are never shown."
        >
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {request.permissions
              .filter((permission) => supportAreaPages[permission.replace('area:', '')])
              .map((permission) => (
                <Link
                  key={permission}
                  href={`/super-admin/support-sessions/${requestId}/${supportAreaPages[permission.replace('area:', '')].slug}`}
                  className="flex items-center justify-between rounded-lg border p-4 text-sm font-medium hover:border-primary/40 hover:bg-primary/5"
                >
                  {supportAreaLabel(permission)}
                  <ArrowRight className="size-4 text-muted-foreground" />
                </Link>
              ))}
          </div>
        </SectionCard>
      ) : null}
      <Card className="shadow-none">
        <CardContent className="grid gap-4 p-5 md:grid-cols-2 xl:grid-cols-4">
          <Fact label="Requested by" value={request.requested_by?.name ?? '—'} />
          <Fact label="Requested at" value={dateTime.format(new Date(request.created_at))} />
          <Fact label="Approved by" value={request.approved_by?.name ?? '—'} />
          <Fact
            label="Decided at"
            value={request.decided_at ? dateTime.format(new Date(request.decided_at)) : '—'}
          />
          <Fact
            label="Window"
            value={
              session
                ? `${dateTime.format(new Date(session.starts_at))} → ${dateTime.format(new Date(session.expires_at))}`
                : 'Not started'
            }
          />
          <Fact
            label="Ended"
            value={session?.ended_at ? dateTime.format(new Date(session.ended_at)) : '—'}
          />
          <Fact label="Ending reason" value={session?.termination_reason ?? '—'} />
          <Fact
            label="Session ID"
            value={<span className="font-mono text-xs">{session?.id ?? '—'}</span>}
          />
          <div className="md:col-span-2 min-w-0 xl:col-span-4">
            <p className="text-xs text-muted-foreground">Allowed parts</p>
            <div className="mt-1 flex flex-wrap gap-1">
              {request.permissions.map((permission) => (
                <Badge key={permission} variant="outline">
                  {supportAreaLabel(permission)}
                </Badge>
              ))}
            </div>
          </div>
        </CardContent>
      </Card>
      <SectionCard
        title="Timeline"
        description={`${events.length} recorded, ${supportActions} by support during the session. Nothing here can be changed.`}
        flush
      >
        {events.length ? (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Time</TableHead>
                  <TableHead>Action</TableHead>
                  <TableHead>Resource</TableHead>
                  <TableHead>By</TableHead>
                  <TableHead>Details</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {events.map((event) => (
                  <TableRow key={event.id}>
                    <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                      {dateTime.format(new Date(event.created_at))}
                    </TableCell>
                    <TableCell>
                      <div className="flex items-center gap-2">
                        <span className="font-medium">{plainAction(event.action)}</span>
                        {event.support_action ? <Badge variant="warning">support</Badge> : null}
                      </div>
                    </TableCell>
                    <TableCell className="text-xs">
                      {event.resource_type}
                      {event.resource_id ? (
                        <span className="block max-w-48 truncate font-mono text-muted-foreground">
                          {event.resource_id}
                        </span>
                      ) : null}
                    </TableCell>
                    <TableCell className="text-sm">{event.actor_name}</TableCell>
                    <TableCell className="max-w-md">
                      {Object.keys(event.metadata).length ? (
                        <details className="text-xs">
                          <summary className="cursor-pointer text-muted-foreground">
                            {Object.keys(event.metadata).slice(0, 3).join(', ')}
                          </summary>
                          <pre className="mt-1 max-h-48 overflow-auto rounded bg-muted p-2 text-[11px]">
                            {JSON.stringify(event.metadata, null, 2)}
                          </pre>
                        </details>
                      ) : (
                        <span className="text-xs text-muted-foreground">—</span>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        ) : (
          <EmptyState bare title="No events yet" />
        )}
      </SectionCard>
      {session ? (
        <ReasonDialog
          open={ending}
          onOpenChange={setEnding}
          title="End support session"
          description="The dealership leaves maintenance at once and staff can use the CRM again."
          confirmLabel="End session"
          destructive
          minReason={3}
          error={endError}
          onConfirm={async (reason) => {
            try {
              await end.mutateAsync({ sessionId: session.id, reason });
              toast.add({ type: 'success', title: 'Support session ended' });
              setEnding(false);
              await Promise.all([
                queryClient.invalidateQueries({ queryKey: ['support-session-detail', requestId] }),
                queryClient.invalidateQueries({ queryKey: ['my-active-support-sessions'] }),
                queryClient.invalidateQueries({ queryKey: ['support-workspace'] }),
              ]);
            } catch {
              setEndError('The session could not be ended. Try again.');
            }
          }}
        />
      ) : null}
    </PageShell>
  );
}
