'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BadgeCheck,
  CalendarClock,
  Download,
  FileStack,
  Inbox,
  Loader2,
  MoreHorizontal,
  Search,
  Send,
  Timer,
  UserRoundPlus,
  X,
} from 'lucide-react';
import { usePathname, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { DateRangeField } from '@/components/shared/date-range-dialog';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { KpiGrid, kpiGridColumns } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { TablePagination } from '@/components/shared/table-pagination';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Badge } from '@/components/ui/badge';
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
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { PageSpec } from '@/lib/domain';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import { requestReportExport } from '@/features/reports/report-export-api';
import {
  caseSorts,
  caseStatusLabels,
  caseStatusVariant,
  caseViewLabels,
  caseViews,
  fetchRtoAssignees,
  fetchRtoCases,
  registrationTypeShort,
  registrationTypes,
  rtoErrorText,
  rupees,
  updateRtoCaseWork,
  type RegistrationType,
  type RtoCaseQuery,
  type RtoCaseRow,
  type RtoCaseSort,
  type RtoCaseView,
} from './rto-api';
import { AssignRtoCasesDialog } from './rto-assign-dialog';
import { formatRegistration } from './rto-case-shared';
import { RtoCaseSheet } from './rto-case-sheet';

// RTO Cases (owner plan 2026-12-16): one list for both RTO roles. Executives open on My cases,
// take unassigned cases and work only their own; the RTO Manager assigns, reassigns and works any
// case. Clicking a row opens the case on the right.

const sortLabels: Record<RtoCaseSort, string> = {
  'action:asc': 'Needs action first',
  'updated:desc': 'Recently changed',
  'created:desc': 'Newest first',
  'created:asc': 'Oldest first',
  'delivery:asc': 'Delivery date',
};

// The old generic desk linked here with ?status= (its tabs); keep those links working.
const legacyStatusViews: Record<string, RtoCaseView> = {
  NEW: 'DOCUMENTS',
  DOCUMENTS_PENDING: 'DOCUMENTS',
  SUBMITTED: 'VAHAN',
  REGISTRATION_PENDING: 'VAHAN',
  IN_PROCESS: 'VAHAN',
  NUMBER_ALLOCATION: 'REGISTERED',
  REGISTERED: 'REGISTERED',
  COMPLETED: 'COMPLETED',
  OPEN: 'MINE',
};

function isDate(value: string | null): value is string {
  return /^\d{4}-\d{2}-\d{2}$/.test(value ?? '');
}

function parseQuery(params: URLSearchParams, defaultView: RtoCaseView): RtoCaseQuery {
  const view = params.get('view') ?? legacyStatusViews[params.get('status') ?? ''] ?? '';
  const sort = params.get('sort') ?? '';
  const size = Number(params.get('size'));
  return {
    view: (caseViews as readonly string[]).includes(view) ? (view as RtoCaseView) : defaultView,
    branchId: params.get('branch') ?? '',
    officeId: params.get('office') ?? '',
    registrationType: (registrationTypes as readonly string[]).includes(params.get('type') ?? '')
      ? (params.get('type') as string)
      : '',
    assignee: params.get('person') ?? '',
    search: params.get('q') ?? '',
    from: isDate(params.get('from')) ? (params.get('from') as string) : '',
    to: isDate(params.get('to')) ? (params.get('to') as string) : '',
    sort: (caseSorts as readonly string[]).includes(sort) ? (sort as RtoCaseSort) : 'action:asc',
    page: Math.max(1, Number(params.get('page')) || 1),
    pageSize: size === 50 || size === 100 ? size : 25,
  };
}

function toQueryString(query: RtoCaseQuery, caseId: string | null) {
  const params = new URLSearchParams();
  params.set('view', query.view);
  if (query.branchId) params.set('branch', query.branchId);
  if (query.officeId) params.set('office', query.officeId);
  if (query.registrationType) params.set('type', query.registrationType);
  if (query.assignee) params.set('person', query.assignee);
  if (query.search) params.set('q', query.search);
  if (query.from) params.set('from', query.from);
  if (query.to) params.set('to', query.to);
  if (query.sort !== 'action:asc') params.set('sort', query.sort);
  if (query.page > 1) params.set('page', String(query.page));
  if (query.pageSize !== 25) params.set('size', String(query.pageSize));
  if (caseId) params.set('case', caseId);
  return params.toString();
}

function shortDate(value: string | null) {
  if (!value) return '—';
  return new Date(value).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });
}

export function RtoCasesWorkspace({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const scope = workspaceQueryScope(session);
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const [query, setQuery] = useState(() => parseQuery(new URLSearchParams(searchParams), 'MINE'));
  const [openCaseId, setOpenCaseId] = useState<string | null>(searchParams.get('case'));
  const [searchText, setSearchText] = useState(query.search);
  const search = useDebouncedValue(searchText, 300);
  const [selected, setSelected] = useState<string[]>([]);
  const [assignFor, setAssignFor] = useState<RtoCaseRow[] | null>(null);
  const [noteFor, setNoteFor] = useState<RtoCaseRow | null>(null);
  const effective = { ...query, search, page: search === query.search ? query.page : 1 };

  const page = useQuery({
    queryKey: ['rto-cases', ...scope, effective],
    queryFn: ({ signal }) => fetchRtoCases(effective, signal),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const people = useQuery({
    queryKey: ['rto-assignees', ...scope, query.branchId],
    queryFn: ({ signal }) => fetchRtoAssignees(query.branchId || null, signal),
    staleTime: 5 * 60_000,
  });

  const sync = (next: RtoCaseQuery, caseId: string | null) =>
    replaceQueryString(pathname, toQueryString(next, caseId));
  const change = (next: Partial<RtoCaseQuery>) => {
    const updated = { ...effective, page: 1, ...next };
    setQuery(updated);
    setSelected([]);
    sync(updated, openCaseId);
  };
  const openCase = (caseId: string | null) => {
    setOpenCaseId(caseId);
    sync(effective, caseId);
  };
  const refresh = () => {
    for (const key of [
      'rto-cases',
      'rto-case',
      'rto-dashboard',
      'rto-performance',
      'rto-plates-rc',
    ])
      void queryClient.invalidateQueries({ queryKey: [key] });
  };

  const work = useMutation({
    meta: { toast: false },
    mutationFn: updateRtoCaseWork,
    onSuccess: (_result, input) => {
      const titles: Record<string, string> = {
        TAKE: 'The case is yours',
        RELEASE: 'Back in the queue',
        NOTE: 'Note added',
      };
      toast.add({ type: 'success', title: titles[input.action] ?? 'Saved' });
      setNoteFor(null);
      refresh();
    },
    onError: (error) => {
      toast.add({ type: 'error', title: 'Not saved', description: rtoErrorText(error) });
      refresh();
    },
  });
  const exportList = useMutation({
    meta: { toast: false },
    mutationFn: () =>
      requestReportExport('RTO_REGISTER', 'XLSX', {
        branchId: query.branchId,
        from: query.from,
        to: query.to,
      }),
    onSuccess: () =>
      toast.add({
        type: 'success',
        title: 'Export started',
        description: 'The case register is being built. Download it from Reports in a minute.',
      }),
    onError: (error) =>
      toast.add({
        type: 'error',
        title: 'Export not started',
        description: rtoErrorText(error),
      }),
  });

  const filtersOn = Boolean(
    query.branchId ||
    query.officeId ||
    query.registrationType ||
    query.assignee ||
    searchText ||
    query.from ||
    query.to,
  );
  const clearFilters = () => {
    setSearchText('');
    change({
      branchId: '',
      officeId: '',
      registrationType: '',
      assignee: '',
      search: '',
      from: '',
      to: '',
    });
  };
  const header = (
    <PageHeader
      spec={{ ...spec, primaryAction: undefined }}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          {filtersOn ? (
            <Button variant="ghost" size="sm" onClick={clearFilters}>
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
          title="RTO cases could not be loaded"
          description="Try again. If it keeps failing, your RTO permission or branch may have changed."
          reference="GDM-RTO-CASES"
          onRetry={() => void page.refetch()}
          retrying={page.isFetching}
        />
      </PageShell>
    );

  const data = page.data;
  const rows = data.rows;
  const selectable = data.is_lead
    ? rows.filter((row) => row.status !== 'CANCELLED' && row.status !== 'COMPLETED')
    : [];
  const allSelected = selectable.length > 0 && selectable.every((row) => selected.includes(row.id));

  return (
    <PageShell>
      {header}
      <UnderlineTabs
        ariaLabel="RTO case lists"
        value={query.view}
        onValueChange={(view) => change({ view })}
        tabs={caseViews.map((view) => ({
          value: view,
          label: caseViewLabels[view],
          count: data.view_counts[view] ?? 0,
        }))}
      />
      <KpiGrid
        metrics={[
          {
            label: 'Open cases',
            value: String(data.kpis.open),
            helper: 'Not completed or cancelled',
            icon: Inbox,
            tone: 'bg-blue-50 text-blue-700',
          },
          {
            label: 'Papers to collect',
            value: String(data.kpis.documents),
            helper: 'Not yet applied on Vahan',
            icon: FileStack,
            tone: 'bg-amber-50 text-amber-700',
          },
          {
            label: 'Ready to submit',
            value: String(data.kpis.ready),
            helper: 'Car, insurance, papers and tax done',
            icon: Send,
            tone: 'bg-indigo-50 text-indigo-700',
          },
          {
            label: 'On Vahan',
            value: String(data.kpis.on_vahan),
            helper: 'Applied, waiting for the number',
            icon: Timer,
            tone: 'bg-sky-50 text-sky-700',
          },
          {
            label: 'Due before delivery',
            value: String(data.kpis.due_before_delivery),
            helper: 'Delivery within 7 days, not cleared',
            icon: CalendarClock,
            tone:
              data.kpis.due_before_delivery > 0
                ? 'bg-rose-50 text-rose-700'
                : 'bg-slate-50 text-slate-600',
          },
          {
            label: 'Registered this month',
            value: String(data.kpis.registered_month),
            helper: 'Numbers allotted',
            icon: BadgeCheck,
            tone: 'bg-emerald-50 text-emerald-700',
          },
        ]}
      />

      <Card className="sales-consultant-list-card border-slate-200/90 shadow-none">
        <CardContent className="p-4">
          <div
            className={cn(
              'grid grid-cols-1 items-end gap-3 sm:grid-cols-2 lg:grid-cols-4',
              data.branches.length > 1
                ? 'xl:grid-cols-[1.6fr_1fr_1fr_1fr_1fr_1fr_1fr]'
                : 'xl:grid-cols-[1.6fr_1fr_1fr_1fr_1fr_1fr]',
            )}
          >
            <label className="grid min-w-0 gap-1.5 text-xs font-medium text-label">
              Search
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="h-9 bg-white pr-8 pl-8 text-xs"
                  placeholder="Case, booking, customer, phone, chassis, number, application no."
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
              RTO office
              <Select
                value={query.officeId || 'all'}
                onValueChange={(value) => change({ officeId: value === 'all' ? '' : value })}
              >
                <SelectTrigger
                  className="h-9 w-full bg-white text-xs [&>span]:truncate"
                  aria-label="RTO office"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Any office</SelectItem>
                  {data.offices.map((office) => (
                    <SelectItem key={office.id} value={office.id}>
                      {office.code} · {office.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <label className="grid min-w-0 gap-1.5 text-xs font-medium text-label">
              Registration
              <Select
                value={query.registrationType || 'all'}
                onValueChange={(value) =>
                  change({ registrationType: value === 'all' ? '' : value })
                }
              >
                <SelectTrigger
                  className="h-9 w-full bg-white text-xs [&>span]:truncate"
                  aria-label="Registration type"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Any type</SelectItem>
                  {registrationTypes.map((type) => (
                    <SelectItem key={type} value={type}>
                      {registrationTypeShort[type]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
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
            <div className="grid min-w-0 gap-1.5 text-xs font-medium text-label">
              Opened
              <DateRangeField
                value={{ from: query.from, to: query.to }}
                pastOnly
                title="Opened between"
                description="Show cases opened in this period (IST)."
                placeholder="Any date"
                className="h-9 px-3 text-xs"
                aria-label="Opened date range"
                onApply={(range) => change({ from: range.from, to: range.to })}
              />
            </div>
            <label className="grid min-w-0 gap-1.5 text-xs font-medium text-label">
              Sort
              <Select
                value={query.sort}
                onValueChange={(value) => change({ sort: value as RtoCaseSort })}
              >
                <SelectTrigger
                  className="h-9 w-full bg-white text-xs [&>span]:truncate"
                  aria-label="Sort"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {caseSorts.map((sort) => (
                    <SelectItem key={sort} value={sort}>
                      {sortLabels[sort]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          </div>
          {selected.length > 0 ? (
            <div className="mt-3 flex items-center justify-between gap-3 rounded-lg border border-blue-200 bg-blue-50/60 px-3 py-2 text-xs text-blue-900">
              <span>
                {selected.length} {selected.length === 1 ? 'case' : 'cases'} selected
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
              {query.view === 'MINE'
                ? 'You have no open cases. Take one from “Not taken”.'
                : query.view === 'READY'
                  ? 'No case is ready for Vahan yet: papers, tax, insurance or the car is pending.'
                  : query.view === 'UNASSIGNED'
                    ? 'Every open case has someone on it.'
                    : query.view === 'ATTENTION'
                      ? 'Nothing needs action right now.'
                      : 'No cases match these filters.'}
            </div>
          ) : (
            <div className={cn('overflow-x-auto', page.isFetching && 'opacity-70')}>
              <Table>
                <TableHeader>
                  <TableRow>
                    {data.is_lead ? (
                      <TableHead className="w-8">
                        <Checkbox
                          aria-label="Select all open cases on this page"
                          checked={allSelected}
                          disabled={selectable.length === 0}
                          onCheckedChange={(checked) =>
                            setSelected(checked ? selectable.map((row) => row.id) : [])
                          }
                        />
                      </TableHead>
                    ) : null}
                    <TableHead>Case</TableHead>
                    <TableHead>Customer</TableHead>
                    <TableHead>Registration</TableHead>
                    <TableHead>Papers</TableHead>
                    <TableHead>Tax &amp; fees</TableHead>
                    <TableHead>Stage</TableHead>
                    <TableHead>Number</TableHead>
                    <TableHead>Assigned</TableHead>
                    <TableHead>Delivery</TableHead>
                    <TableHead className="w-10" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((row) => {
                    const open = row.status !== 'CANCELLED' && row.status !== 'COMPLETED';
                    const mine = row.assigned_user_id === data.viewer_id;
                    return (
                      <TableRow
                        key={row.id}
                        className="cursor-pointer hover:bg-slate-50/80"
                        onClick={() => openCase(row.id)}
                      >
                        {data.is_lead ? (
                          <TableCell onClick={(event) => event.stopPropagation()}>
                            <Checkbox
                              aria-label={`Select ${row.case_number}`}
                              disabled={!open}
                              checked={selected.includes(row.id)}
                              onCheckedChange={(checked) =>
                                setSelected((current) =>
                                  checked
                                    ? [...current, row.id]
                                    : current.filter((id) => id !== row.id),
                                )
                              }
                            />
                          </TableCell>
                        ) : null}
                        <TableCell>
                          <span className="block font-medium text-heading">{row.case_number}</span>
                          <span className="block text-[11px] text-muted-foreground">
                            {row.vehicle ?? 'Car'}
                            {data.branches.length > 1 && row.branch_name
                              ? ` · ${row.branch_name}`
                              : ''}
                          </span>
                        </TableCell>
                        <TableCell className="max-w-44">
                          <span className="block truncate text-heading" title={row.customer_name}>
                            {row.customer_name}
                          </span>
                          <span className="block text-[11px] text-muted-foreground">
                            {row.customer_phone ?? '—'}
                          </span>
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-xs">
                          <span className="block text-heading">
                            {registrationTypeShort[row.registration_type as RegistrationType]}
                          </span>
                          <span className="block text-[11px] text-muted-foreground">
                            {row.office_code ?? 'No office'}
                          </span>
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-xs">
                          {row.docs_total > 0 ? (
                            <span
                              className={cn(
                                'tabular-nums',
                                row.docs_done === row.docs_total
                                  ? 'text-emerald-700'
                                  : 'text-heading-soft',
                              )}
                            >
                              {row.docs_done}/{row.docs_total}
                            </span>
                          ) : (
                            '—'
                          )}
                          {row.docs_rejected > 0 ? (
                            <span className="block text-[11px] text-rose-700">
                              {row.docs_rejected} rejected
                            </span>
                          ) : null}
                        </TableCell>
                        <TableCell className="whitespace-nowrap">
                          <span className="block tabular-nums text-heading">
                            {rupees(row.tax_paid ? row.paid_amount : row.estimated_amount)}
                          </span>
                          <span
                            className={cn(
                              'block text-[11px]',
                              row.tax_paid ? 'text-emerald-700' : 'text-muted-foreground',
                            )}
                          >
                            {row.tax_paid ? 'paid' : 'estimate'}
                          </span>
                        </TableCell>
                        <TableCell>
                          <Badge
                            variant={caseStatusVariant[row.status]}
                            className="rounded px-2 py-0 text-[11px]"
                          >
                            {caseStatusLabels[row.status]}
                          </Badge>
                          {row.attention ? (
                            <span
                              className="mt-1 block max-w-48 truncate text-[11px] text-rose-700"
                              title={row.attention}
                            >
                              {row.attention}
                            </span>
                          ) : row.close_reason ? (
                            <span
                              className="mt-1 block max-w-48 truncate text-[11px] text-muted-foreground"
                              title={row.close_reason}
                            >
                              {row.close_reason}
                            </span>
                          ) : null}
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-xs">
                          {row.registration_number ? (
                            <span className="font-medium tabular-nums text-heading">
                              {formatRegistration(row.registration_number)}
                            </span>
                          ) : row.tr_number ? (
                            <>
                              <span className="block tabular-nums text-heading">
                                {row.tr_number}
                              </span>
                              <span className="block text-[11px] text-muted-foreground">
                                Temporary till {shortDate(row.tr_valid_until)}
                              </span>
                            </>
                          ) : row.application_number ? (
                            <>
                              <span className="block tabular-nums text-heading-soft">
                                {row.application_number}
                              </span>
                              <span className="block text-[11px] text-muted-foreground">
                                Application
                                {row.query_count > 0 ? ` · ${row.query_count} query` : ''}
                              </span>
                            </>
                          ) : (
                            <span className="text-muted-foreground">
                              {row.ready ? 'Ready to apply' : '—'}
                            </span>
                          )}
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-xs">
                          {row.assigned_user_name ?? (
                            <span className="text-amber-700">Not taken</span>
                          )}
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-xs">
                          {shortDate(row.expected_delivery_date)}
                          {row.cleared ? (
                            <span className="block text-[11px] text-emerald-700">Cleared</span>
                          ) : !row.insured ? (
                            <span className="block text-[11px] text-amber-700">Not insured</span>
                          ) : null}
                        </TableCell>
                        <TableCell onClick={(event) => event.stopPropagation()}>
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button
                                variant="ghost"
                                size="icon"
                                className="size-7"
                                aria-label={`Actions for ${row.case_number}`}
                              >
                                <MoreHorizontal className="size-4" />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                              <DropdownMenuItem onClick={() => openCase(row.id)}>
                                Open case
                              </DropdownMenuItem>
                              {open && data.can_manage && !row.assigned_user_id ? (
                                <DropdownMenuItem
                                  disabled={work.isPending}
                                  onClick={() =>
                                    work.mutate({
                                      caseId: row.id,
                                      version: row.version,
                                      action: 'TAKE',
                                    })
                                  }
                                >
                                  Take this case
                                </DropdownMenuItem>
                              ) : null}
                              {open && data.is_lead ? (
                                <DropdownMenuItem onClick={() => setAssignFor([row])}>
                                  {row.assigned_user_id ? 'Reassign…' : 'Assign…'}
                                </DropdownMenuItem>
                              ) : null}
                              {open && (mine || data.is_lead) && row.assigned_user_id ? (
                                <DropdownMenuItem
                                  disabled={work.isPending}
                                  onClick={() =>
                                    work.mutate({
                                      caseId: row.id,
                                      version: row.version,
                                      action: 'RELEASE',
                                    })
                                  }
                                >
                                  Put back in the queue
                                </DropdownMenuItem>
                              ) : null}
                              {mine || data.is_lead ? (
                                <DropdownMenuItem onClick={() => setNoteFor(row)}>
                                  Add note
                                </DropdownMenuItem>
                              ) : null}
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </TableCell>
                      </TableRow>
                    );
                  })}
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
        <AssignRtoCasesDialog
          cases={assignFor}
          branchId={assignFor.length === 1 ? assignFor[0].branch_id : query.branchId || null}
          onClose={() => setAssignFor(null)}
          onDone={() => {
            setAssignFor(null);
            setSelected([]);
            refresh();
          }}
        />
      ) : null}
      {noteFor ? (
        <NoteDialog
          row={noteFor}
          busy={work.isPending}
          onClose={() => setNoteFor(null)}
          onSubmit={(note) =>
            work.mutate({ caseId: noteFor.id, version: noteFor.version, action: 'NOTE', note })
          }
        />
      ) : null}
      <RtoCaseSheet caseId={openCaseId} onClose={() => openCase(null)} onChanged={refresh} />
    </PageShell>
  );
}

function NoteDialog({
  row,
  busy,
  onClose,
  onSubmit,
}: {
  row: RtoCaseRow;
  busy: boolean;
  onClose: () => void;
  onSubmit: (note: string) => void;
}) {
  const [note, setNote] = useState('');
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`Note on ${row.case_number}`}
      description="Notes are on the case timeline for the RTO team."
      size="md"
      submitLabel="Add note"
      pending={busy}
      submitDisabled={note.trim().length < 2}
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit(note.trim());
      }}
    >
      <FormDialogSection title="Note" columns={1}>
        <FormDialogField label="What happened" required>
          <Textarea
            value={note}
            maxLength={2000}
            onChange={(event) => setNote(event.target.value)}
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}
