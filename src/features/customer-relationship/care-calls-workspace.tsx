'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  CalendarClock,
  CalendarX2,
  CheckCircle2,
  Download,
  Gauge,
  Inbox,
  Loader2,
  MoreHorizontal,
  PhoneOff,
  Search,
  UserRoundPlus,
  X,
} from 'lucide-react';
import { usePathname, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { KpiGrid, kpiGridColumns } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { TablePagination } from '@/components/shared/table-pagination';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { toast } from '@/components/ui/toast';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { Metric, PageSpec } from '@/lib/domain';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import { requestReportExport } from '@/features/reports/report-export-api';
import {
  callOutcomeLabels,
  callSortLabels,
  callSorts,
  callViewLabels,
  callViews,
  careErrorText,
  fetchCareAssignees,
  fetchCareCalls,
  isAfterDeliveryCall,
  updateCareCallWork,
  type CareCallOutcome,
  type CareCallPage,
  type CareCallQuery,
  type CareCallRow,
  type CareCallSort,
  type CareCallView,
} from './customer-relationship-api';
import { AssignCareDialog } from './care-assign-dialog';
import { CareCallSheet } from './care-call-sheet';
import {
  CallStatusBadge,
  CallTypeBadge,
  dateOnly,
  ScoreChip,
  useInvalidateCare,
} from './customer-relationship-shared';

// Follow-up Calls (owner plan 2026-12-16): the day 1, 7 and 30 calls made when a car is delivered,
// and the calls through the car's life (birthday, anniversary, first service, insurance renewal).
// Executives open on My calls, take unassigned calls and work only their own; the Customer
// Relationship Manager assigns in bulk and works any call.

function parseQuery(params: URLSearchParams): CareCallQuery {
  const view = params.get('view') ?? '';
  const sort = params.get('sort') ?? '';
  const size = Number(params.get('size'));
  return {
    view: (callViews as readonly string[]).includes(view) ? (view as CareCallView) : 'MINE',
    branchId: params.get('branch') ?? '',
    assignee: params.get('person') ?? '',
    search: params.get('q') ?? '',
    sort: (callSorts as readonly string[]).includes(sort) ? (sort as CareCallSort) : 'due:asc',
    page: Math.max(1, Number(params.get('page')) || 1),
    pageSize: size === 50 || size === 100 ? size : 25,
  };
}

function toQueryString(query: CareCallQuery, callId: string | null) {
  const params = new URLSearchParams();
  params.set('view', query.view);
  if (query.branchId) params.set('branch', query.branchId);
  if (query.assignee) params.set('person', query.assignee);
  if (query.search) params.set('q', query.search);
  if (query.sort !== 'due:asc') params.set('sort', query.sort);
  if (query.page > 1) params.set('page', String(query.page));
  if (query.pageSize !== 25) params.set('size', String(query.pageSize));
  if (callId) params.set('call', callId);
  return params.toString();
}

const emptyText: Partial<Record<CareCallView, string>> = {
  MINE: 'You have no calls due. Take one from “Not taken”.',
  UNASSIGNED: 'Every due call has someone on it.',
  TODAY: 'No call is due today.',
  OVERDUE: 'No call is overdue. Well done.',
  DAY_1: 'No day 1 call is due.',
  DAY_7: 'No day 7 call is due.',
  DAY_30: 'No day 30 call is due.',
  OCCASIONS: 'No birthday or anniversary this week.',
  SERVICE: 'No first service is coming up.',
  RENEWAL: 'No insurance renewal call is due.',
  DONE: 'No call is finished yet.',
};

function metrics(data: CareCallPage): Metric[] {
  const k = data.kpis;
  return [
    {
      label: 'Due today',
      value: String(k.due_today),
      helper: 'Calls to make today',
      icon: CalendarClock,
      tone: 'bg-blue-50 text-blue-700',
    },
    {
      label: 'Overdue',
      value: String(k.overdue),
      helper: 'Past their day',
      icon: CalendarX2,
      tone: k.overdue > 0 ? 'bg-rose-50 text-rose-700' : 'bg-slate-50 text-slate-600',
    },
    {
      label: 'Not taken',
      value: String(k.not_taken),
      helper: 'Due, nobody on it',
      icon: Inbox,
      tone: k.not_taken > 0 ? 'bg-amber-50 text-amber-700' : 'bg-slate-50 text-slate-600',
    },
    {
      label: 'Done today',
      value: String(k.done_today),
      helper: 'Spoke to the customer',
      icon: CheckCircle2,
      tone: 'bg-emerald-50 text-emerald-700',
    },
    {
      label: 'Could not reach',
      value: String(k.unreachable_month),
      helper: 'This month',
      icon: PhoneOff,
      tone: 'bg-slate-50 text-slate-600',
    },
    {
      label: 'Average score',
      value: k.average_score_month == null ? '—' : `${k.average_score_month}/10`,
      helper: 'Calls after delivery, this month',
      icon: Gauge,
      tone: 'bg-violet-50 text-violet-700',
    },
  ];
}

export function CareCallsWorkspace({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const scope = workspaceQueryScope(session);
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const invalidate = useInvalidateCare();
  const [query, setQuery] = useState(() => parseQuery(new URLSearchParams(searchParams)));
  const [openCallId, setOpenCallId] = useState<string | null>(searchParams.get('call'));
  const [searchText, setSearchText] = useState(query.search);
  const search = useDebouncedValue(searchText, 300);
  const [selected, setSelected] = useState<string[]>([]);
  const [assignFor, setAssignFor] = useState<CareCallRow[] | null>(null);
  const effective = { ...query, search, page: search === query.search ? query.page : 1 };

  const page = useQuery({
    queryKey: ['care-calls', ...scope, effective],
    queryFn: ({ signal }) => fetchCareCalls(effective, signal),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const people = useQuery({
    queryKey: ['care-assignees', ...scope, query.branchId],
    queryFn: ({ signal }) => fetchCareAssignees(query.branchId || null, signal),
    staleTime: 5 * 60_000,
  });

  const sync = (next: CareCallQuery, callId: string | null) =>
    replaceQueryString(pathname, toQueryString(next, callId));
  const change = (next: Partial<CareCallQuery>) => {
    const updated = { ...effective, page: 1, ...next };
    setQuery(updated);
    setSelected([]);
    sync(updated, openCallId);
  };
  const openCall = (callId: string | null) => {
    setOpenCallId(callId);
    sync(effective, callId);
  };

  const work = useMutation({
    meta: { toast: false },
    mutationFn: updateCareCallWork,
    onSuccess: (_result, input) => {
      toast.add({
        type: 'success',
        title: input.action === 'TAKE' ? 'The call is yours' : 'Back in the queue',
      });
      invalidate();
    },
    onError: (error) => {
      toast.add({ type: 'error', title: 'Not saved', description: careErrorText(error) });
      invalidate();
    },
  });
  const exportList = useMutation({
    meta: { toast: false },
    mutationFn: () =>
      requestReportExport(
        ['OCCASIONS', 'SERVICE', 'RENEWAL'].includes(query.view) ? 'CARE_LIFE_CALLS' : 'CARE_CALLS',
        'XLSX',
        { branchId: query.branchId, from: '', to: '' },
      ),
    onSuccess: () =>
      toast.add({
        type: 'success',
        title: 'Export started',
        description: 'The list is being built. Download it from Reports in a minute.',
      }),
    onError: (error) =>
      toast.add({ type: 'error', title: 'Export not started', description: careErrorText(error) }),
  });

  const filtersOn = Boolean(query.branchId || query.assignee || searchText);
  const header = (
    <PageHeader
      spec={{ ...spec, primaryAction: undefined }}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          {filtersOn ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setSearchText('');
                change({ branchId: '', assignee: '', search: '' });
              }}
            >
              Clear filters
            </Button>
          ) : null}
          <Button
            variant="outline"
            size="sm"
            className="gap-1.5 bg-white"
            disabled={exportList.isPending}
            onClick={() => exportList.mutate()}
          >
            {exportList.isPending ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <Download className="size-3.5" />
            )}
            Export
          </Button>
        </div>
      }
    />
  );
  if (page.isPending)
    return (
      <PageShell>
        {header}
        <Skeleton className="h-10 rounded-lg" />
        <div className={cn('grid gap-2.5', kpiGridColumns(6))}>
          {Array.from({ length: 6 }, (_, index) => (
            <Skeleton key={index} className="h-[118px] rounded-xl" />
          ))}
        </div>
        <Skeleton className="h-96 rounded-xl" />
      </PageShell>
    );
  if (page.isError || !page.data)
    return (
      <PageShell>
        {header}
        <ErrorState
          title="Calls could not be loaded"
          description="Try again. If it keeps failing, your Customer Relationship permission or branch may have changed."
          reference="GDM-CARE-CALLS"
          onRetry={() => void page.refetch()}
          retrying={page.isFetching}
        />
      </PageShell>
    );

  const data = page.data;
  const rows = data.rows;
  const selectable = data.is_lead ? rows.filter((row) => row.status === 'DUE') : [];
  const allSelected = selectable.length > 0 && selectable.every((row) => selected.includes(row.id));

  return (
    <PageShell>
      {header}
      <UnderlineTabs
        ariaLabel="Call lists"
        value={query.view}
        onValueChange={(view) => change({ view: view as CareCallView })}
        tabs={callViews.map((view) => ({
          value: view,
          label: callViewLabels[view],
          count: data.view_counts[view] ?? 0,
        }))}
      />
      <KpiGrid metrics={metrics(data)} />

      <Card className="sales-consultant-list-card border-slate-200/90 shadow-none">
        <CardContent className="p-4">
          <div
            className={cn(
              'grid grid-cols-1 items-end gap-3 sm:grid-cols-2 lg:grid-cols-3',
              data.branches.length > 1
                ? 'xl:grid-cols-[1.8fr_1fr_1fr_1fr]'
                : 'xl:grid-cols-[1.8fr_1fr_1fr]',
            )}
          >
            <label className="grid min-w-0 gap-1.5 text-xs font-medium text-label">
              Search
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="h-9 bg-white pr-8 pl-8 text-xs"
                  placeholder="Call, customer, phone, booking, registration"
                  value={searchText}
                  onChange={(event) => setSearchText(event.target.value)}
                />
                {searchText ? (
                  <button
                    type="button"
                    aria-label="Clear search"
                    onClick={() => setSearchText('')}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                  >
                    <X className="size-3.5" />
                  </button>
                ) : null}
              </div>
            </label>
            {data.branches.length > 1 ? (
              <label className="grid min-w-0 gap-1.5 text-xs font-medium text-label">
                Branch
                <Select
                  value={query.branchId || 'all'}
                  onValueChange={(value) => change({ branchId: value === 'all' ? '' : value })}
                >
                  <SelectTrigger
                    className="h-9 w-full bg-white text-xs [&>span]:truncate"
                    aria-label="Branch"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All my branches</SelectItem>
                    {data.branches.map((branch) => (
                      <SelectItem key={branch.id} value={branch.id}>
                        {branch.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </label>
            ) : null}
            <label className="grid min-w-0 gap-1.5 text-xs font-medium text-label">
              Assigned to
              <Select
                value={query.assignee || 'all'}
                onValueChange={(value) => change({ assignee: value === 'all' ? '' : value })}
              >
                <SelectTrigger
                  className="h-9 w-full bg-white text-xs [&>span]:truncate"
                  aria-label="Assigned to"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Anyone</SelectItem>
                  {(people.data ?? []).map((person) => (
                    <SelectItem key={person.id} value={person.id}>
                      {person.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <label className="grid min-w-0 gap-1.5 text-xs font-medium text-label">
              Sort
              <Select
                value={query.sort}
                onValueChange={(value) => change({ sort: value as CareCallSort })}
              >
                <SelectTrigger
                  className="h-9 w-full bg-white text-xs [&>span]:truncate"
                  aria-label="Sort"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {callSorts.map((sort) => (
                    <SelectItem key={sort} value={sort}>
                      {callSortLabels[sort]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          </div>
          {selected.length > 0 ? (
            <div className="mt-3 flex items-center justify-between gap-3 rounded-lg border border-blue-200 bg-blue-50/60 px-3 py-2 text-xs text-blue-900">
              <span>
                {selected.length} {selected.length === 1 ? 'call' : 'calls'} selected
              </span>
              <span className="flex gap-2">
                <Button variant="ghost" size="sm" onClick={() => setSelected([])}>
                  Clear
                </Button>
                <Button
                  size="sm"
                  onClick={() => setAssignFor(rows.filter((row) => selected.includes(row.id)))}
                >
                  <UserRoundPlus className="size-3.5" />
                  Assign to…
                </Button>
              </span>
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
        <CardContent className="p-0">
          {rows.length === 0 ? (
            <div className="m-4 rounded-md border border-dashed p-10 text-center text-sm text-muted-foreground">
              {emptyText[query.view] ?? 'No calls match these filters.'}
            </div>
          ) : (
            <div className={cn('overflow-x-auto', page.isFetching && 'opacity-70')}>
              <Table>
                <TableHeader>
                  <TableRow>
                    {data.is_lead ? (
                      <TableHead className="w-8">
                        <Checkbox
                          aria-label="Select all due calls on this page"
                          checked={allSelected}
                          disabled={selectable.length === 0}
                          onCheckedChange={(checked) =>
                            setSelected(checked ? selectable.map((row) => row.id) : [])
                          }
                        />
                      </TableHead>
                    ) : null}
                    <TableHead>Call</TableHead>
                    <TableHead>Customer</TableHead>
                    <TableHead>Car</TableHead>
                    <TableHead>Due</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Score</TableHead>
                    <TableHead>Assigned</TableHead>
                    <TableHead className="w-10" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((row) => (
                    <CallRow
                      key={row.id}
                      row={row}
                      data={data}
                      selected={selected.includes(row.id)}
                      onSelect={(checked) =>
                        setSelected((current) =>
                          checked ? [...current, row.id] : current.filter((id) => id !== row.id),
                        )
                      }
                      onOpen={() => openCall(row.id)}
                      onAssign={() => setAssignFor([row])}
                      working={work.isPending}
                      onWork={(action) =>
                        work.mutate({ callId: row.id, version: row.version, action })
                      }
                    />
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          <TablePagination
            page={effective.page}
            pageSize={effective.pageSize}
            total={data.total}
            onPageChange={(next) => change({ page: next })}
            onPageSizeChange={(size) => change({ pageSize: size as 25 | 50 | 100 })}
          />
        </CardContent>
      </Card>

      {assignFor ? (
        <AssignCareDialog
          kind="call"
          items={assignFor.map((row) => ({ id: row.id, number: row.call_number }))}
          branchId={assignFor.length === 1 ? assignFor[0].branch_id : query.branchId || null}
          onClose={() => setAssignFor(null)}
          onDone={() => {
            setAssignFor(null);
            setSelected([]);
            invalidate();
          }}
        />
      ) : null}
      <CareCallSheet callId={openCallId} onClose={() => openCall(null)} />
    </PageShell>
  );
}

function CallRow({
  row,
  data,
  selected,
  onSelect,
  onOpen,
  onAssign,
  onWork,
  working,
}: {
  row: CareCallRow;
  data: CareCallPage;
  selected: boolean;
  onSelect: (checked: boolean) => void;
  onOpen: () => void;
  onAssign: () => void;
  onWork: (action: 'TAKE' | 'RELEASE') => void;
  working: boolean;
}) {
  const due = row.status === 'DUE';
  const mine = row.assigned_user_id === data.viewer_id;
  const overdue = due && row.due_on < data.today;
  return (
    <TableRow className="cursor-pointer hover:bg-slate-50/80" onClick={onOpen}>
      {data.is_lead ? (
        <TableCell onClick={(event) => event.stopPropagation()}>
          <Checkbox
            aria-label={`Select ${row.call_number}`}
            disabled={!due}
            checked={selected}
            onCheckedChange={(checked) => onSelect(Boolean(checked))}
          />
        </TableCell>
      ) : null}
      <TableCell>
        <span className="block font-medium text-heading">{row.call_number}</span>
        <CallTypeBadge type={row.call_type} className="mt-1" />
      </TableCell>
      <TableCell className="max-w-48">
        <span className="block truncate text-heading" title={row.customer_name}>
          {row.customer_name}
        </span>
        <span className="block text-[11px] text-muted-foreground">
          {row.customer_phone ?? '—'}
          {data.branches.length > 1 && row.branch_name ? ` · ${row.branch_name}` : ''}
        </span>
      </TableCell>
      <TableCell className="max-w-56 text-xs">
        <span className="block truncate text-heading" title={row.car ?? ''}>
          {row.car ?? '—'}
        </span>
        <span className="block truncate text-[11px] text-muted-foreground" title={row.reason ?? ''}>
          {row.reason ?? row.booking_number ?? ''}
        </span>
      </TableCell>
      <TableCell className="whitespace-nowrap text-xs">
        <span className={cn(overdue ? 'font-medium text-rose-700' : 'text-heading')}>
          {row.due_on === data.today ? 'Today' : dateOnly(row.due_on)}
        </span>
        {row.attention ? (
          <span className="block max-w-40 truncate text-[11px] text-rose-700" title={row.attention}>
            {row.attention}
          </span>
        ) : null}
      </TableCell>
      <TableCell className="text-xs">
        <CallStatusBadge status={row.status} />
        <span className="mt-1 block max-w-44 truncate text-[11px] text-muted-foreground">
          {row.case_number
            ? `Complaint ${row.case_number}`
            : row.attempts > 0 && row.last_outcome
              ? `${row.attempts} ${row.attempts === 1 ? 'try' : 'tries'} · ${
                  callOutcomeLabels[row.last_outcome as CareCallOutcome] ?? row.last_outcome
                }`
              : isAfterDeliveryCall(row.call_type) && row.feedback_sent_at
                ? 'Feedback link sent'
                : ''}
        </span>
      </TableCell>
      <TableCell>
        {isAfterDeliveryCall(row.call_type) ? <ScoreChip score={row.score} /> : '—'}
      </TableCell>
      <TableCell className="whitespace-nowrap text-xs">
        {row.assigned_user_name ?? (due ? <span className="text-amber-700">Not taken</span> : '—')}
      </TableCell>
      <TableCell onClick={(event) => event.stopPropagation()}>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="size-7"
              aria-label={`Actions for ${row.call_number}`}
            >
              <MoreHorizontal className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={onOpen}>Open call</DropdownMenuItem>
            {due && !row.assigned_user_id ? (
              <DropdownMenuItem disabled={working} onClick={() => onWork('TAKE')}>
                Take this call
              </DropdownMenuItem>
            ) : null}
            {due && data.is_lead ? (
              <DropdownMenuItem onClick={onAssign}>
                {row.assigned_user_id ? 'Reassign…' : 'Assign…'}
              </DropdownMenuItem>
            ) : null}
            {due && (mine || data.is_lead) && row.assigned_user_id ? (
              <DropdownMenuItem disabled={working} onClick={() => onWork('RELEASE')}>
                Put back in the queue
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </TableCell>
    </TableRow>
  );
}
