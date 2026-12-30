'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ArrowLeft, LifeBuoy } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { DateRangeField } from '@/components/shared/date-range-dialog';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { plainAction } from '@/lib/plain-action';
import { PagePictures } from './page-pictures';
import { SectionCard } from '@/components/shared/section-card';
import { TablePagination } from '@/components/shared/table-pagination';
import { AuditLogWorkspaceSkeleton, DealershipDetailSkeleton } from '@/components/skeletons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useCursorPages } from '@/hooks/use-cursor-pages';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { PageSpec } from '@/lib/domain';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import {
  fetchPlatformAudit,
  fetchPlatformAuditEvent,
  type AuditFilters,
  type LogCursor,
} from './governance-api';

const dateTime = new Intl.DateTimeFormat('en-IN', {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function dayStart(value: string) {
  return value ? new Date(`${value}T00:00:00`).toISOString() : null;
}
function dayEnd(value: string) {
  return value
    ? new Date(new Date(`${value}T00:00:00`).getTime() + 86_400_000).toISOString()
    : null;
}

/**
 * The platform audit log: every dealership and the platform's own actions, newest first,
 * keyset paged so it stays fast at any size. `?org=<id>` opens it filtered to a dealership.
 */
export function PlatformAuditWorkspace({ spec }: { spec: PageSpec }) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const initialOrg = searchParams.get('org');
  const [organizationId, setOrganizationId] = useState<string | null>(
    initialOrg && uuidPattern.test(initialOrg) ? initialOrg : null,
  );
  const [scope, setScope] = useState<AuditFilters['scope']>('ALL');
  const [action, setAction] = useState('');
  const [resource, setResource] = useState('');
  const [actor, setActor] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [pageSize, setPageSize] = useState<25 | 50 | 100>(25);
  const pages = useCursorPages<LogCursor>();
  const debounced = {
    action: useDebouncedValue(action, 300),
    resource: useDebouncedValue(resource, 300),
    actor: useDebouncedValue(actor, 300),
  };
  const filters: AuditFilters = {
    organizationId,
    scope,
    ...debounced,
    from: dayStart(from),
    to: dayEnd(to),
  };
  const query = useQuery({
    queryKey: ['platform-audit', filters, pageSize, pages.cursor],
    queryFn: ({ signal }) =>
      fetchPlatformAudit({ ...filters, cursor: pages.cursor, pageSize }, signal),
    placeholderData: keepPreviousData,
  });
  const change = (apply: () => void) => {
    apply();
    pages.reset();
  };

  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="Who did what, on the platform and in every dealership. Nothing here can be changed or deleted."
      />
      {organizationId ? (
        <Card className="shadow-none">
          <CardContent className="flex items-center gap-3 p-3 text-sm">
            Showing one dealership
            {query.data?.rows[0]?.organization_name ? (
              <span className="font-medium">· {query.data.rows[0].organization_name}</span>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              className="ml-auto"
              onClick={() =>
                change(() => {
                  setOrganizationId(null);
                  replaceQueryString(pathname, '');
                })
              }
            >
              Show all
            </Button>
          </CardContent>
        </Card>
      ) : null}
      <PagePictures page="audit" />
      <SectionCard
        title="Events"
        flush
        action={
          scope !== 'ALL' || action || resource || actor || from || to ? (
            <Button
              variant="ghost"
              size="sm"
              className="h-8 px-2 text-xs"
              onClick={() =>
                change(() => {
                  setScope('ALL');
                  setAction('');
                  setResource('');
                  setActor('');
                  setFrom('');
                  setTo('');
                })
              }
            >
              Clear filters
            </Button>
          ) : undefined
        }
      >
        <div className="grid gap-3 border-b p-4 md:grid-cols-3 xl:grid-cols-5">
          <Select
            value={scope}
            onValueChange={(value) => change(() => setScope(value as AuditFilters['scope']))}
          >
            <SelectTrigger aria-label="Scope">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="ALL">Platform and dealerships</SelectItem>
              <SelectItem value="PLATFORM">Platform only</SelectItem>
              <SelectItem value="DEALERSHIP">Dealerships only</SelectItem>
            </SelectContent>
          </Select>
          <Input
            value={action}
            placeholder="What happened, e.g. billing"
            aria-label="Action starts with"
            onChange={(e) => change(() => setAction(e.target.value))}
          />
          <Input
            value={resource}
            placeholder="Resource type or id"
            aria-label="Resource"
            onChange={(e) => change(() => setResource(e.target.value))}
          />
          <Input
            value={actor}
            placeholder="User name or email"
            aria-label="User"
            onChange={(e) => change(() => setActor(e.target.value))}
          />
          <DateRangeField
            value={{ from, to }}
            pastOnly
            title="Audit log date range"
            description="Show platform audit events recorded in this period (IST)."
            onApply={(range) =>
              change(() => {
                setFrom(range.from);
                setTo(range.to);
              })
            }
          />
        </div>
        {query.isPending ? (
          <AuditLogWorkspaceSkeleton />
        ) : query.isError || !query.data ? (
          <ErrorState
            title="Audit log is unavailable"
            description="Try again. If it keeps failing, sign out and in again."
            onRetry={() => void query.refetch()}
          />
        ) : query.data.rows.length ? (
          <div className={query.isFetching ? 'overflow-x-auto opacity-65' : 'overflow-x-auto'}>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Time</TableHead>
                  <TableHead>Dealership</TableHead>
                  <TableHead>User</TableHead>
                  <TableHead>Action</TableHead>
                  <TableHead>Resource</TableHead>
                  <TableHead>Result</TableHead>
                  <TableHead className="text-right">
                    <span className="sr-only">Open</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {query.data.rows.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                      {dateTime.format(new Date(row.created_at))}
                    </TableCell>
                    <TableCell className="text-sm">
                      {row.organization_name ?? (
                        <span className="text-muted-foreground">Platform</span>
                      )}
                    </TableCell>
                    <TableCell className="text-sm">
                      {row.actor_name ?? '—'}
                      {row.actor_role ? (
                        <span className="block text-xs text-muted-foreground">
                          {row.actor_role}
                        </span>
                      ) : null}
                    </TableCell>
                    <TableCell>
                      <span className="font-medium">{plainAction(row.action)}</span>
                      {row.support_session_id ? (
                        <Badge variant="warning" className="ml-2">
                          support
                        </Badge>
                      ) : null}
                    </TableCell>
                    <TableCell className="max-w-56 text-xs">
                      {plainAction(row.resource_type)}
                      {row.resource_id ? (
                        <span className="block truncate font-mono text-muted-foreground">
                          {row.resource_id}
                        </span>
                      ) : null}
                    </TableCell>
                    <TableCell>
                      <Badge variant={row.result === 'SUCCESS' ? 'success' : 'destructive'}>
                        {row.result.toLowerCase()}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-right">
                      <Link
                        className="text-sm text-blue-700 hover:underline"
                        href={`/super-admin/audit-logs/${row.id}`}
                      >
                        Details
                      </Link>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        ) : (
          <EmptyState bare title="No events" description="Nothing matches these filters." />
        )}
        <TablePagination
          page={pages.page}
          pageSize={pageSize}
          hasNextPage={Boolean(query.data?.nextCursor)}
          onPageChange={(next) =>
            next < pages.page ? pages.previous() : pages.next(query.data?.nextCursor ?? null)
          }
          onPageSizeChange={(size) => change(() => setPageSize(size))}
        />
      </SectionCard>
    </PageShell>
  );
}

function Fact({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <p className="text-xs text-muted-foreground">{label}</p>
      <div className="mt-0.5 break-words text-sm font-medium">{value}</div>
    </div>
  );
}

/** `/super-admin/audit-logs/<id>`: one audit row with its full metadata. */
export function PlatformAuditEventWorkspace({ eventId }: { eventId: number }) {
  const query = useQuery({
    queryKey: ['platform-audit-event', eventId],
    queryFn: ({ signal }) => fetchPlatformAuditEvent(eventId, signal),
    staleTime: Infinity,
  });
  if (query.isPending) return <DealershipDetailSkeleton />;
  if (query.isError || !query.data)
    return (
      <PageShell>
        <ErrorState
          title="Audit event is unavailable"
          description="It may not exist, or you need to sign in again."
          onRetry={() => void query.refetch()}
          action={
            <Button asChild size="sm" variant="ghost">
              <Link href="/super-admin/audit-logs">Back to audit logs</Link>
            </Button>
          }
        />
      </PageShell>
    );
  const event = query.data;
  return (
    <PageShell>
      <PageHeader
        title={plainAction(event.action)}
        description={`${event.resource_type}${event.resource_id ? ` · ${event.resource_id}` : ''}`}
        actions={
          <div className="flex flex-wrap gap-2">
            <Button asChild variant="ghost">
              <Link href="/super-admin/audit-logs">
                <ArrowLeft className="size-4" /> Audit logs
              </Link>
            </Button>
            {event.support_request_id ? (
              <Button asChild variant="outline">
                <Link href={`/super-admin/support-sessions/${event.support_request_id}`}>
                  <LifeBuoy className="size-4" /> Support session
                </Link>
              </Button>
            ) : null}
          </div>
        }
      />
      <Card className="shadow-none">
        <CardContent className="grid gap-4 p-5 md:grid-cols-2 xl:grid-cols-4">
          <Fact label="Time" value={dateTime.format(new Date(event.created_at))} />
          <Fact
            label="Dealership"
            value={
              event.organization_id ? (
                <Link
                  className="text-blue-700 hover:underline"
                  href={`/super-admin/dealerships/${event.organization_id}`}
                >
                  {event.organization_name}
                </Link>
              ) : (
                'Platform'
              )
            }
          />
          <Fact
            label="User"
            value={
              event.actor_name
                ? `${event.actor_name}${event.actor_email ? ` · ${event.actor_email}` : ''}`
                : 'System'
            }
          />
          <Fact label="Event ID" value={<span className="font-mono">{event.id}</span>} />
          <Fact
            label="Request ID"
            value={<span className="font-mono text-xs">{event.request_id ?? '—'}</span>}
          />
          <Fact
            label="Branch"
            value={<span className="font-mono text-xs">{event.branch_id ?? '—'}</span>}
          />
          <Fact
            label="Address (hashed)"
            value={<span className="font-mono text-xs">{event.ip_hash ?? '—'}</span>}
          />
        </CardContent>
      </Card>
      <SectionCard
        title="Metadata"
        description="Recorded with the event. Secrets and passwords are never written here."
      >
        {Object.keys(event.metadata).length ? (
          <pre className="max-h-[480px] overflow-auto rounded-lg bg-muted p-4 text-xs">
            {JSON.stringify(event.metadata, null, 2)}
          </pre>
        ) : (
          <p className="text-sm text-muted-foreground">No metadata.</p>
        )}
      </SectionCard>
    </PageShell>
  );
}
