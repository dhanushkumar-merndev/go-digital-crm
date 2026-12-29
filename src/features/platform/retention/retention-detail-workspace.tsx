'use client';

import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, Building2 } from 'lucide-react';
import Link from 'next/link';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { StatusBadge } from '@/components/shared/status-badge';
import { DealershipDetailSkeleton } from '@/components/skeletons';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Progress } from '@/components/ui/progress';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { fetchRetentionDetail } from '../governance-api';

const dateTime = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
const when = (value: string | null) => (value ? dateTime.format(new Date(value)) : '—');

function Fact({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <p className="text-xs text-muted-foreground">{label}</p>
      <div className="mt-0.5 break-words text-sm font-medium">{value}</div>
    </div>
  );
}

function share(done: number, planned: number) {
  return planned ? Math.round((done / planned) * 100) : 100;
}

/**
 * `/super-admin/data-retention/<requestId>`: one deletion request, its purge manifest and
 * job runs. Read-only; restore, hold and purge stay on the list page's guarded actions.
 */
export function RetentionDetailWorkspace({ requestId }: { requestId: string }) {
  const query = useQuery({
    queryKey: ['platform-retention-detail', requestId],
    queryFn: ({ signal }) => fetchRetentionDetail(requestId, signal),
  });
  if (query.isPending) return <DealershipDetailSkeleton />;
  if (query.isError || !query.data)
    return (
      <PageShell>
        <ErrorState
          title="Deletion request is unavailable"
          description="It may not exist, or you need to sign in again."
          onRetry={() => void query.refetch()}
          action={
            <Button asChild size="sm" variant="ghost">
              <Link href="/super-admin/data-retention">Back to retention</Link>
            </Button>
          }
        />
      </PageShell>
    );
  const { request, manifests, jobs, events } = query.data;

  return (
    <PageShell>
      <PageHeader
        title={`${request.organization_name ?? 'Dealership'} · deletion`}
        description={request.reason}
        meta={<StatusBadge value={request.status} />}
        actions={
          <div className="flex flex-wrap gap-2">
            <Button asChild variant="ghost">
              <Link href="/super-admin/data-retention">
                <ArrowLeft className="size-4" /> Data retention
              </Link>
            </Button>
            <Button asChild variant="outline">
              <Link href={`/super-admin/dealerships/${request.organization_id}`}>
                <Building2 className="size-4" /> Dealership
              </Link>
            </Button>
          </div>
        }
      />
      {request.legal_hold ? (
        <Alert className="border-amber-200 bg-amber-50 text-amber-900">
          <AlertTitle>Legal hold</AlertTitle>
          <AlertDescription>
            Purge is blocked since {when(request.legal_hold_at)}. {request.legal_hold_reason}
          </AlertDescription>
        </Alert>
      ) : null}
      <Card className="shadow-none">
        <CardContent className="grid gap-4 p-5 md:grid-cols-2 xl:grid-cols-4">
          <Fact label="Requested by" value={request.requested_by ?? '—'} />
          <Fact label="Requested at" value={when(request.created_at)} />
          <Fact label="Approved by" value={request.approved_by ?? '—'} />
          <Fact label="Approved at" value={when(request.approved_at)} />
          <Fact label="Purge after" value={when(request.purge_after)} />
          <Fact label="Status before deletion" value={request.original_status ?? '—'} />
          <Fact label="Dealership status now" value={request.organization_status ?? '—'} />
          <Fact
            label="Restored"
            value={
              request.restored_at ? `${when(request.restored_at)} by ${request.restored_by}` : '—'
            }
          />
        </CardContent>
      </Card>
      <SectionCard
        title="Purge manifest"
        description="What the purge plans to remove and what it has removed. Created when the purge starts."
      >
        {manifests.length ? (
          <div className="grid gap-4">
            {manifests.map((manifest) => (
              <div key={manifest.id} className="grid gap-3 rounded-lg border p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <StatusBadge value={manifest.status} />
                  <span className="text-xs text-muted-foreground">{manifest.disposition}</span>
                  {manifest.current_table ? (
                    <Badge variant="outline">working on {manifest.current_table}</Badge>
                  ) : null}
                  {manifest.failed_objects ? (
                    <Badge variant="destructive">{manifest.failed_objects} file(s) failing</Badge>
                  ) : null}
                </div>
                <div className="grid gap-3 md:grid-cols-2">
                  <div className="grid gap-1.5">
                    <div className="flex justify-between text-sm">
                      <span>Stored files</span>
                      <span className="tabular-nums">
                        {manifest.deleted_objects} / {manifest.planned_objects}
                      </span>
                    </div>
                    <Progress value={share(manifest.deleted_objects, manifest.planned_objects)} />
                  </div>
                  <div className="grid gap-1.5">
                    <div className="flex justify-between text-sm">
                      <span>Sign-in accounts</span>
                      <span className="tabular-nums">
                        {manifest.deleted_auth_identities} / {manifest.planned_auth_identities}
                      </span>
                    </div>
                    <Progress
                      value={share(
                        manifest.deleted_auth_identities,
                        manifest.planned_auth_identities,
                      )}
                    />
                  </div>
                </div>
                <p className="text-xs text-muted-foreground">
                  External connections to disconnect: {manifest.planned_external_connections}
                  {manifest.final_checksum ? (
                    <>
                      {' '}
                      · final checksum <span className="font-mono">{manifest.final_checksum}</span>
                    </>
                  ) : null}
                </p>
                {Object.keys(manifest.deleted_row_counts).length ? (
                  <details className="text-xs">
                    <summary className="cursor-pointer text-muted-foreground">
                      Rows removed per table
                    </summary>
                    <pre className="mt-2 max-h-64 overflow-auto rounded bg-muted p-3">
                      {JSON.stringify(manifest.deleted_row_counts, null, 2)}
                    </pre>
                  </details>
                ) : null}
              </div>
            ))}
          </div>
        ) : (
          <EmptyState
            bare
            title="No manifest yet"
            description="It is created when the purge starts."
          />
        )}
      </SectionCard>
      <SectionCard title="Purge job runs" flush>
        {jobs.length ? (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Created</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Attempts</TableHead>
                <TableHead>Started</TableHead>
                <TableHead>Completed</TableHead>
                <TableHead>Next attempt</TableHead>
                <TableHead>Last error</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {jobs.map((job) => (
                <TableRow key={job.id}>
                  <TableCell className="text-xs">{when(job.created_at)}</TableCell>
                  <TableCell>
                    <StatusBadge value={job.status} />
                  </TableCell>
                  <TableCell>{job.attempts}</TableCell>
                  <TableCell className="text-xs">{when(job.started_at)}</TableCell>
                  <TableCell className="text-xs">{when(job.completed_at)}</TableCell>
                  <TableCell className="text-xs">{when(job.next_attempt_at)}</TableCell>
                  <TableCell className="font-mono text-xs">{job.last_error_code ?? '—'}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : (
          <EmptyState bare title="No purge has run" />
        )}
      </SectionCard>
      <SectionCard title="History" flush>
        {events.length ? (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Time</TableHead>
                <TableHead>Action</TableHead>
                <TableHead>By</TableHead>
                <TableHead className="text-right">
                  <span className="sr-only">Open</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {events.map((event) => (
                <TableRow key={event.id}>
                  <TableCell className="text-xs">{when(event.created_at)}</TableCell>
                  <TableCell className="font-medium">{event.action}</TableCell>
                  <TableCell>{event.actor_name}</TableCell>
                  <TableCell className="text-right">
                    <Link
                      className="text-sm text-blue-700 hover:underline"
                      href={`/super-admin/audit-logs/${event.id}`}
                    >
                      Details
                    </Link>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : (
          <EmptyState bare title="No history" />
        )}
      </SectionCard>
    </PageShell>
  );
}
