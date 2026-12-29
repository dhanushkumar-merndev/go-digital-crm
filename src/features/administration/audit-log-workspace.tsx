'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  Bot,
  Building2,
  CalendarCheck,
  Cable,
  FileText,
  History,
  Inbox,
  KeyRound,
  LifeBuoy,
  MessageCircle,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  UserCog,
  UsersRound,
  type LucideIcon,
} from 'lucide-react';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { DateRangeField } from '@/components/shared/date-range-dialog';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { TablePagination } from '@/components/shared/table-pagination';
import { AuditLogWorkspaceSkeleton } from '@/components/skeletons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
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
import {
  auditModules,
  auditResults,
  fetchAuditBranches,
  fetchAuditLogEvent,
  fetchAuditLogPage,
  type AuditLogCursor,
  type AuditLogFilters,
  type AuditLogRecord,
  type AuditPageSize,
  type AuditResult,
} from './audit-log-api';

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
        second: '2-digit',
        timeZone: 'Asia/Kolkata',
      }).format(date);
}

/** A colour and icon per area, so a page of events can be scanned without reading. */
function moduleLook(module: string): [LucideIcon, string] {
  if (/^(lead|customer|followup|appointment)/.test(module))
    return [Inbox, 'bg-blue-50 text-blue-600'];
  if (/^(tenant_user|user|role|team)/.test(module))
    return [UsersRound, 'bg-violet-50 text-violet-600'];
  if (/^(security|auth|mfa)/.test(module)) return [ShieldCheck, 'bg-rose-50 text-rose-600'];
  if (/^(integration|provider|connected|webhook)/.test(module))
    return [Cable, 'bg-teal-50 text-teal-600'];
  if (/whatsapp|message|email|sms/.test(module))
    return [MessageCircle, 'bg-emerald-50 text-emerald-600'];
  if (/^(ai|credit)/.test(module)) return [Bot, 'bg-amber-50 text-amber-600'];
  if (/^(branch)/.test(module)) return [Building2, 'bg-sky-50 text-sky-600'];
  if (/^(booking|quotation|approval)/.test(module))
    return [CalendarCheck, 'bg-indigo-50 text-indigo-600'];
  if (/^(custom_field|module|setting|config)/.test(module))
    return [SlidersHorizontal, 'bg-slate-100 text-slate-600'];
  if (/^support/.test(module)) return [LifeBuoy, 'bg-orange-50 text-orange-600'];
  if (/^report/.test(module)) return [FileText, 'bg-slate-100 text-slate-600'];
  if (/password|invite/.test(module)) return [KeyRound, 'bg-rose-50 text-rose-600'];
  return [UserCog, 'bg-muted text-muted-foreground'];
}

function identifier(value: string | null) {
  return value ? `${value.slice(0, 8)}…` : '—';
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
  // A built-in role change names the permissions it gave and took away.
  if (Array.isArray(metadata.added) && Array.isArray(metadata.removed)) {
    return [
      metadata.added.length ? `added ${metadata.added.join(', ')}` : '',
      metadata.removed.length ? `removed ${metadata.removed.join(', ')}` : '',
    ]
      .filter(Boolean)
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

function auditSummary(record: Pick<AuditLogRecord, 'metadata'>) {
  const message = record.metadata.safe_message ?? record.metadata.summary ?? record.metadata.reason;
  const text = typeof message === 'string' ? message.trim() : '';
  const changes = auditChanges(record.metadata);
  const summary = [changes, text].filter(Boolean).join(' · ');
  return summary ? summary.slice(0, 240) : 'No detail recorded';
}

function AuditEventSheet({ id, onClose }: { id: string; onClose: () => void }) {
  const session = useWorkspaceSession();
  const query = useQuery({
    queryKey: ['audit-log-event', ...workspaceQueryScope(session), id],
    queryFn: ({ signal }) => fetchAuditLogEvent(id, signal),
    staleTime: 5 * 60_000,
  });
  const event = query.data;
  const rows: Array<[string, string]> = event
    ? [
        ['Time', formatDate(event.created_at)],
        ['Action', event.action],
        ['Result', event.result === 'FAILED' ? 'Failed' : 'Success'],
        ['User', event.actor_name ?? 'System'],
        ['Email', event.actor_email ?? '—'],
        ['Role', event.actor_role ?? '—'],
        ['Branch', event.branch_name ?? 'Organization'],
        ['Resource', `${event.resource_type} ${event.resource_id ?? ''}`.trim()],
        ['Request', event.request_id ?? '—'],
        ['Client address', event.ip_recorded ? 'Recorded (stored hashed)' : 'Not recorded'],
        ['Support session', event.support_session_id ?? '—'],
      ]
    : [];
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent
        side="right"
        className="flex w-full flex-col gap-4 overflow-y-auto p-6 sm:max-w-xl"
      >
        <SheetHeader>
          <SheetTitle>Audit event</SheetTitle>
          <SheetDescription>
            Audit records are permanent and cannot be edited from the CRM.
          </SheetDescription>
        </SheetHeader>
        {query.isPending ? <Skeleton className="h-72" /> : null}
        {query.isError ? (
          <ErrorState
            title="This event could not be loaded"
            description="It may be outside your branch scope."
            onRetry={() => void query.refetch()}
            retrying={query.isFetching}
          />
        ) : null}
        {event ? (
          <>
            <dl className="grid grid-cols-[8rem_1fr] gap-x-3 gap-y-2 text-sm">
              {rows.map(([label, value]) => (
                <div key={label} className="contents">
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="break-all">{value}</dd>
                </div>
              ))}
            </dl>
            {auditChanges(event.metadata) ? (
              <div className="rounded-md border bg-muted/30 p-3 text-sm">
                <p className="mb-1 font-medium">Changes</p>
                <p className="text-muted-foreground">{auditChanges(event.metadata)}</p>
              </div>
            ) : null}
            <div>
              <p className="mb-1 text-sm font-medium">Recorded detail</p>
              <pre className="max-h-96 overflow-auto rounded-md border bg-muted/30 p-3 text-xs">
                {JSON.stringify(event.metadata, null, 2)}
              </pre>
            </div>
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

const emptyFilters: AuditLogFilters = {
  action: '',
  resource: '',
  actor: '',
  module: '',
  result: 'ALL',
  branchId: '',
  from: '',
  to: '',
};

export function AuditLogWorkspace({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const [input, setInput] = useState(emptyFilters);
  // Debounce the typed fields as one string so the hook sees a stable value.
  const typed = useDebouncedValue(JSON.stringify([input.action, input.resource, input.actor]), 300);
  const [action, resource, actor] = JSON.parse(typed) as [string, string, string];
  const filters: AuditLogFilters = { ...input, action, resource, actor };
  const filterKey = JSON.stringify(filters);
  const [pageSize, setPageSize] = useState<AuditPageSize>(25);
  const [page, setPage] = useState(1);
  const [cursors, setCursors] = useState<Array<AuditLogCursor | null>>([null]);
  const [prevKey, setPrevKey] = useState(`${filterKey}|${pageSize}`);
  if (prevKey !== `${filterKey}|${pageSize}`) {
    setPrevKey(`${filterKey}|${pageSize}`);
    setPage(1);
    setCursors([null]);
  }
  const [openEvent, setOpenEvent] = useState<string | null>(null);
  const cursor = cursors[page - 1] ?? null;
  const query = useQuery({
    queryKey: [
      'audit-log-page',
      ...workspaceQueryScope(session),
      filterKey,
      pageSize,
      cursor?.created_at ?? null,
      cursor?.id ?? null,
    ],
    queryFn: ({ signal }) => fetchAuditLogPage({ filters, cursor, pageSize, signal }),
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });
  const branches = useQuery({
    queryKey: ['audit-log-branches', ...workspaceQueryScope(session)],
    queryFn: ({ signal }) => fetchAuditBranches(signal),
    staleTime: 10 * 60_000,
  });
  const update = (next: Partial<AuditLogFilters>) =>
    setInput((current) => ({ ...current, ...next }));
  const nextPage = () => {
    const next = query.data?.next_cursor;
    if (!next) return;
    setCursors((current) => {
      const list = [...current];
      list[page] = { created_at: next.created_at, id: next.id };
      return list;
    });
    setPage((current) => current + 1);
  };
  const filtered = filterKey !== JSON.stringify(emptyFilters);

  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="Who changed what, when, in the showrooms you look after. Records cannot be edited."
      />
      <Card className="shadow-none">
        <CardContent className="grid gap-3 p-4 md:grid-cols-2 xl:grid-cols-4">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={input.actor}
              onChange={(event) => update({ actor: event.target.value })}
              className="pl-9"
              placeholder="User name or email"
              aria-label="Filter by user"
            />
          </div>
          <Select
            value={input.module || 'all'}
            onValueChange={(value) => update({ module: value === 'all' ? '' : value })}
          >
            <SelectTrigger className="[&>span]:truncate" aria-label="Filter by module">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All modules</SelectItem>
              {auditModules.map((module) => (
                <SelectItem key={module} value={module}>
                  {module.replaceAll('_', ' ')}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select
            value={input.result}
            onValueChange={(value) => update({ result: value as AuditResult })}
          >
            <SelectTrigger className="[&>span]:truncate" aria-label="Filter by result">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {auditResults.map((result) => (
                <SelectItem key={result} value={result}>
                  {result === 'ALL' ? 'All results' : result === 'SUCCESS' ? 'Success' : 'Failed'}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select
            value={input.branchId || 'all'}
            disabled={!branches.data?.length}
            onValueChange={(value) => update({ branchId: value === 'all' ? '' : value })}
          >
            <SelectTrigger className="[&>span]:truncate" aria-label="Filter by branch">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All branches</SelectItem>
              {(branches.data ?? []).map((branch) => (
                <SelectItem key={branch.id} value={branch.id}>
                  {branch.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Input
            value={input.action}
            onChange={(event) => update({ action: event.target.value })}
            placeholder="Action, for example lead.assigned"
            aria-label="Filter audit log actions"
          />
          <Input
            value={input.resource}
            onChange={(event) => update({ resource: event.target.value })}
            placeholder="Resource type"
            aria-label="Filter audit log resources"
          />
          <DateRangeField
            value={{ from: input.from, to: input.to }}
            pastOnly
            title="Audit log date range"
            description="Show dealership audit events recorded in this period (IST)."
            onApply={(range) => update({ from: range.from, to: range.to })}
          />
          {filtered ? (
            <div className="flex items-center md:col-span-2 min-w-0 xl:col-span-1">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setInput(emptyFilters)}
              >
                Clear filters
              </Button>
            </div>
          ) : null}
        </CardContent>
      </Card>
      {query.isPending ? <AuditLogWorkspaceSkeleton /> : null}
      {query.isError ? (
        <ErrorState
          title="Audit records could not be loaded"
          description="Viewing the audit log needs the audit permission and MFA."
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      ) : null}
      {query.data ? (
        <Card className="overflow-hidden shadow-none">
          <CardHeader className="flex-row items-center gap-3 space-y-0 border-b">
            <span className="grid size-9 place-items-center rounded-lg bg-blue-50 text-blue-600">
              <History className="size-4" />
            </span>
            <div>
              <CardTitle className="text-base">Audit activity</CardTitle>
              <CardDescription>Newest first · open a row for the full record</CardDescription>
            </div>
          </CardHeader>
          <CardContent className="overflow-x-auto p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Time</TableHead>
                  <TableHead>User</TableHead>
                  <TableHead>Branch</TableHead>
                  <TableHead>Module</TableHead>
                  <TableHead>Action</TableHead>
                  <TableHead>Resource</TableHead>
                  <TableHead>Result</TableHead>
                  <TableHead>Detail</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {query.data.rows.map((record) => (
                  <TableRow
                    key={record.id}
                    className="cursor-pointer hover:bg-slate-50/80"
                    tabIndex={0}
                    onClick={() => setOpenEvent(record.id)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') setOpenEvent(record.id);
                    }}
                  >
                    <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                      {formatDate(record.created_at)}
                    </TableCell>
                    <TableCell>
                      <p className="text-sm font-medium">{record.actor_name ?? 'System'}</p>
                      <p className="text-xs text-muted-foreground">{record.actor_role ?? ''}</p>
                    </TableCell>
                    <TableCell className="text-sm">
                      {record.branch_name ?? 'Organization'}
                    </TableCell>
                    <TableCell className="text-sm capitalize">
                      {(() => {
                        const [Icon, tone] = moduleLook(record.module);
                        return (
                          <span className="flex items-center gap-2">
                            <span
                              className={`grid size-7 shrink-0 place-items-center rounded-md ${tone}`}
                            >
                              <Icon className="size-3.5" />
                            </span>
                            {record.module.replaceAll('_', ' ')}
                          </span>
                        );
                      })()}
                    </TableCell>
                    <TableCell>
                      <Badge variant="outline">{record.action}</Badge>
                      {record.support_session_id ? (
                        <Badge variant="warning" className="ml-1">
                          Support
                        </Badge>
                      ) : null}
                    </TableCell>
                    <TableCell className="text-sm">
                      {record.resource_type}
                      <span className="ml-1 text-xs text-muted-foreground">
                        {identifier(record.resource_id)}
                      </span>
                    </TableCell>
                    <TableCell>
                      <Badge variant={record.result === 'FAILED' ? 'destructive' : 'success'}>
                        {record.result === 'FAILED' ? 'Failed' : 'Success'}
                      </Badge>
                    </TableCell>
                    <TableCell
                      className="max-w-72 truncate text-xs text-muted-foreground"
                      title={auditSummary(record)}
                    >
                      {auditSummary(record)}
                    </TableCell>
                  </TableRow>
                ))}
                {!query.data.rows.length ? (
                  <TableRow>
                    <TableCell
                      colSpan={8}
                      className="py-10 text-center text-sm text-muted-foreground"
                    >
                      No audit records match these filters.
                    </TableCell>
                  </TableRow>
                ) : null}
              </TableBody>
            </Table>
          </CardContent>
          <TablePagination
            page={page}
            pageSize={pageSize}
            hasNextPage={query.data.has_more}
            onPageChange={(next) => (next > page ? nextPage() : setPage(next))}
            onPageSizeChange={(size) => setPageSize(size)}
          />
        </Card>
      ) : null}
      {openEvent ? <AuditEventSheet id={openEvent} onClose={() => setOpenEvent(null)} /> : null}
    </PageShell>
  );
}
