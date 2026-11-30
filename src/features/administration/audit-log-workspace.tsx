'use client';

import { TablePagination } from '@/components/shared/table-pagination';
import { PageHeader } from '@/components/shared/page-header';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { History, Search } from 'lucide-react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { AuditLogWorkspaceSkeleton } from '@/components/skeletons';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { PageSpec } from '@/lib/domain';
import { fetchAuditLogPage, type AuditLogCursor, type AuditLogRecord } from './audit-log-api';

function formatDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? 'Time unavailable'
    : new Intl.DateTimeFormat('en-IN', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'Asia/Kolkata',
      }).format(date);
}

function identifier(value: string | null) {
  return value ? `${value.slice(0, 8)}…` : 'System';
}

function auditValue(value: unknown) {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'string') return value.length > 40 ? `${value.slice(0, 39)}…` : value;
  if (Array.isArray(value)) return value.length ? `${value.length} item(s)` : 'none';
  return typeof value === 'object' ? 'changed' : String(value);
}

/** "field: old → new" for each change the field trigger recorded, or a top-level from/to. */
function auditChanges(metadata: AuditLogRecord['metadata']) {
  const changes = metadata.changes;
  if (changes && typeof changes === 'object' && !Array.isArray(changes)) {
    return Object.entries(changes as Record<string, { from?: unknown; to?: unknown }>)
      .map(
        ([field, change]) =>
          `${field.replaceAll('_', ' ')}: ${auditValue(change?.from)} → ${auditValue(change?.to)}`,
      )
      .join('; ');
  }
  if ('from' in metadata || 'to' in metadata) {
    return `${auditValue(metadata.from)} → ${auditValue(metadata.to)}`;
  }
  if (typeof metadata.from_status === 'string') {
    const to = (metadata.result as { status?: unknown } | undefined)?.status;
    return `status: ${metadata.from_status} → ${auditValue(to)}`;
  }
  return '';
}

function auditSummary(record: AuditLogRecord) {
  const message = record.metadata.safe_message ?? record.metadata.summary ?? record.metadata.reason;
  const text = typeof message === 'string' ? message.trim() : '';
  const changes = auditChanges(record.metadata);
  const summary = [changes, text].filter(Boolean).join(' · ');
  return summary ? summary.slice(0, 240) : 'No detail recorded';
}

export function AuditLogWorkspace({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const [actionInput, setActionInput] = useState('');
  const [resourceInput, setResourceInput] = useState('');
  const action = useDebouncedValue(actionInput, 300);
  const resource = useDebouncedValue(resourceInput, 300);
  const [page, setPage] = useState(1);
  const [cursors, setCursors] = useState<Array<AuditLogCursor | null>>([null]);
  const [prevFilter, setPrevFilter] = useState({ action, resource });
  if (prevFilter.action !== action || prevFilter.resource !== resource) {
    setPrevFilter({ action, resource });
    setPage(1);
    setCursors([null]);
  }
  const cursor = cursors[page - 1] ?? null;
  const query = useQuery({
    queryKey: [
      'audit-log-page',
      ...workspaceQueryScope(session),
      action,
      resource,
      cursor?.created_at ?? null,
      cursor?.id ?? null,
    ],
    queryFn: ({ signal }) => fetchAuditLogPage({ action, resource, cursor, signal }),
    staleTime: 60_000,
  });
  const nextPage = () => {
    const last = query.data?.records.at(-1);
    if (!last) return;
    setCursors((current) => {
      const next = [...current];
      next[page] = { created_at: last.created_at, id: last.id };
      return next;
    });
    setPage((current) => current + 1);
  };

  return (
    <div className="mx-auto w-full space-y-5">
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="Who changed what, when and from where, across your authorized scope. Records cannot be edited."
      />
      <Card className="shadow-none">
        <CardContent className="flex flex-col gap-3 p-4 md:flex-row">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={actionInput}
              onChange={(event) => setActionInput(event.target.value)}
              className="pl-9"
              placeholder="Filter action, for example followup.created"
              aria-label="Filter audit log actions"
            />
          </div>
          <Input
            value={resourceInput}
            onChange={(event) => setResourceInput(event.target.value)}
            className="md:max-w-64"
            placeholder="Filter resource type"
            aria-label="Filter audit log resources"
          />
        </CardContent>
      </Card>
      {query.isPending ? <AuditLogWorkspaceSkeleton /> : null}
      {query.isError ? (
        <Card className="shadow-none">
          <CardContent className="p-8 text-center text-sm text-muted-foreground">
            Audit records could not be loaded for your current permission and branch scope.
          </CardContent>
        </Card>
      ) : null}
      {query.data ? (
        <>
          <Card className="overflow-hidden shadow-none">
            <CardHeader className="flex-row items-center gap-3 space-y-0 border-b">
              <span className="grid size-9 place-items-center rounded-lg bg-blue-50 text-blue-600">
                <History className="size-4" />
              </span>
              <div>
                <CardTitle className="text-base">Audit activity</CardTitle>
                <CardDescription>Newest first · 25 records per server page</CardDescription>
              </div>
            </CardHeader>
            <CardContent className="overflow-x-auto p-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Time</TableHead>
                    <TableHead>Action</TableHead>
                    <TableHead>Resource</TableHead>
                    <TableHead>Actor</TableHead>
                    <TableHead>Branch</TableHead>
                    <TableHead>Detail</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {query.data.records.map((record) => (
                    <TableRow key={record.id}>
                      <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                        {formatDate(record.created_at)}
                      </TableCell>
                      <TableCell>
                        <Badge variant="outline">{record.action}</Badge>
                      </TableCell>
                      <TableCell className="font-medium">
                        {record.resource_type}
                        <span className="ml-1 text-xs text-muted-foreground">
                          {identifier(record.resource_id)}
                        </span>
                      </TableCell>
                      <TableCell className="font-mono text-xs text-muted-foreground">
                        {identifier(record.actor_id)}
                      </TableCell>
                      <TableCell className="font-mono text-xs text-muted-foreground">
                        {identifier(record.branch_id)}
                      </TableCell>
                      <TableCell
                        className="max-w-80 truncate text-xs text-muted-foreground"
                        title={auditSummary(record)}
                      >
                        {auditSummary(record)}
                      </TableCell>
                    </TableRow>
                  ))}
                  {!query.data.records.length ? (
                    <TableRow>
                      <TableCell
                        colSpan={6}
                        className="py-10 text-center text-sm text-muted-foreground"
                      >
                        No audit records match these server-side filters.
                      </TableCell>
                    </TableRow>
                  ) : null}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
          <TablePagination
            className="rounded-lg border bg-white"
            page={page}
            pageSize={25}
            hasNextPage={query.data.hasNext}
            onPageChange={(next) => (next > page ? nextPage() : setPage(next))}
          />
        </>
      ) : null}
    </div>
  );
}
