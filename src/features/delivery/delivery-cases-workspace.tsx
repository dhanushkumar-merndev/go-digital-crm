'use client';

import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import {
  AlarmClock,
  CalendarCheck2,
  CarFront,
  Download,
  Inbox,
  Loader2,
  MoreHorizontal,
  PackageCheck,
  Search,
  ShieldAlert,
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
import { istToday } from '@/components/ui/day-picker';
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
  caseSortLabels,
  caseSorts,
  caseStatusLabels,
  caseStatusVariant,
  caseViewLabels,
  caseViews,
  deliveryErrorText,
  fetchDeliveryAssignees,
  fetchDeliveryCases,
  readinessKeys,
  readinessShort,
  updateDeliveryCaseWork,
  type DeliveryCaseQuery,
  type DeliveryCaseRow,
  type DeliveryCaseSort,
  type DeliveryCaseView,
} from './delivery-api';
import { AssignDeliveryCasesDialog } from './delivery-assign-dialog';
import { DeliveryCaseSheet } from './delivery-case-sheet';
import {
  formatRegistration,
  ReadinessChips,
  shortDate,
  slotLabel,
  useInvalidateDelivery,
} from './delivery-shared';

// Deliveries (owner plan 2026-12-16): one list for both Delivery roles. Executives open on My
// cases, take unassigned cases and work only their own; the Delivery Manager assigns, reassigns
// and works any case. A case opens at booking, so the list shows what still blocks each car.

// The old generic desk linked here with ?status= (its tabs); keep those links working.
const legacyStatusViews: Record<string, DeliveryCaseView> = {
  PLANNING: 'WAITING',
  CHECKLIST_PENDING: 'PREPARING',
  READY: 'READY',
  SCHEDULED: 'SLOTTED',
  DELIVERED: 'DELIVERED',
  OPEN: 'MINE',
  ALL: 'ALL',
};

function isDate(value: string | null): value is string {
  return /^\d{4}-\d{2}-\d{2}$/.test(value ?? '');
}

function parseQuery(params: URLSearchParams, defaultView: DeliveryCaseView): DeliveryCaseQuery {
  const view = params.get('view') ?? legacyStatusViews[params.get('status') ?? ''] ?? '';
  const sort = params.get('sort') ?? '';
  const size = Number(params.get('size'));
  const blocker = params.get('blocker') ?? '';
  return {
    view: (caseViews as readonly string[]).includes(view)
      ? (view as DeliveryCaseView)
      : defaultView,
    branchId: params.get('branch') ?? '',
    bayId: params.get('bay') ?? '',
    assignee: params.get('person') ?? '',
    blocker: (readinessKeys as readonly string[]).includes(blocker) ? blocker : '',
    search: params.get('q') ?? '',
    from: isDate(params.get('from')) ? (params.get('from') as string) : '',
    to: isDate(params.get('to')) ? (params.get('to') as string) : '',
    sort: (caseSorts as readonly string[]).includes(sort)
      ? (sort as DeliveryCaseSort)
      : 'action:asc',
    page: Math.max(1, Number(params.get('page')) || 1),
    pageSize: size === 50 || size === 100 ? size : 25,
  };
}

function toQueryString(query: DeliveryCaseQuery, caseId: string | null) {
  const params = new URLSearchParams();
  params.set('view', query.view);
  if (query.branchId) params.set('branch', query.branchId);
  if (query.bayId) params.set('bay', query.bayId);
  if (query.assignee) params.set('person', query.assignee);
  if (query.blocker) params.set('blocker', query.blocker);
  if (query.search) params.set('q', query.search);
  if (query.from) params.set('from', query.from);
  if (query.to) params.set('to', query.to);
  if (query.sort !== 'action:asc') params.set('sort', query.sort);
  if (query.page > 1) params.set('page', String(query.page));
  if (query.pageSize !== 25) params.set('size', String(query.pageSize));
  if (caseId) params.set('case', caseId);
  return params.toString();
}

const emptyText: Partial<Record<DeliveryCaseView, string>> = {
  MINE: 'You have no open deliveries. Take one from “Not taken”.',
  UNASSIGNED: 'Every open delivery has someone on it.',
  ATTENTION: 'Nothing needs action right now.',
  READY: 'No car is ready yet: check what blocks them in “Preparing”.',
  SLOTTED: 'No delivery slot is booked. Book slots from a case or the Planner.',
  TODAY: 'No deliveries are slotted for today.',
  WAITING: 'No booking is waiting for a car.',
};

export function DeliveryCasesWorkspace({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const scope = workspaceQueryScope(session);
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const invalidate = useInvalidateDelivery();
  const [query, setQuery] = useState(() => parseQuery(new URLSearchParams(searchParams), 'MINE'));
  const [openCaseId, setOpenCaseId] = useState<string | null>(searchParams.get('case'));
  const [searchText, setSearchText] = useState(query.search);
  const search = useDebouncedValue(searchText, 300);
  const [selected, setSelected] = useState<string[]>([]);
  const [assignFor, setAssignFor] = useState<DeliveryCaseRow[] | null>(null);
  const [noteFor, setNoteFor] = useState<DeliveryCaseRow | null>(null);
  const effective = { ...query, search, page: search === query.search ? query.page : 1 };

  const page = useQuery({
    queryKey: ['delivery-cases', ...scope, effective],
    queryFn: ({ signal }) => fetchDeliveryCases(effective, signal),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const people = useQuery({
    queryKey: ['delivery-assignees', ...scope, query.branchId],
    queryFn: ({ signal }) => fetchDeliveryAssignees(query.branchId || null, signal),
    staleTime: 5 * 60_000,
  });

  const sync = (next: DeliveryCaseQuery, caseId: string | null) =>
    replaceQueryString(pathname, toQueryString(next, caseId));
  const change = (next: Partial<DeliveryCaseQuery>) => {
    const updated = { ...effective, page: 1, ...next };
    setQuery(updated);
    setSelected([]);
    sync(updated, openCaseId);
  };
  const openCase = (caseId: string | null) => {
    setOpenCaseId(caseId);
    sync(effective, caseId);
  };

  const work = useMutation({
    meta: { toast: false },
    mutationFn: updateDeliveryCaseWork,
    onSuccess: (_result, input) => {
      const titles: Record<string, string> = {
        TAKE: 'The delivery is yours',
        RELEASE: 'Back in the queue',
        NOTE: 'Note added',
      };
      toast.add({ type: 'success', title: titles[input.action] ?? 'Saved' });
      setNoteFor(null);
      invalidate();
    },
    onError: (error) => {
      toast.add({ type: 'error', title: 'Not saved', description: deliveryErrorText(error) });
      invalidate();
    },
  });
  const exportList = useMutation({
    meta: { toast: false },
    mutationFn: () =>
      requestReportExport(
        query.view === 'DELIVERED' ? 'DELIVERY_REGISTER' : 'DELIVERY_PENDING',
        'XLSX',
        { branchId: query.branchId, from: query.from, to: query.to },
      ),
    onSuccess: () =>
      toast.add({
        type: 'success',
        title: 'Export started',
        description: 'The list is being built. Download it from Reports in a minute.',
      }),
    onError: (error) =>
      toast.add({
        type: 'error',
        title: 'Export not started',
        description: deliveryErrorText(error),
      }),
  });

  const filtersOn = Boolean(
    query.branchId ||
    query.bayId ||
    query.assignee ||
    query.blocker ||
    searchText ||
    query.from ||
    query.to,
  );
  const clearFilters = () => {
    setSearchText('');
    change({
      branchId: '',
      bayId: '',
      assignee: '',
      blocker: '',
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
          title="Deliveries could not be loaded"
          description="Try again. If it keeps failing, your Delivery permission or branch may have changed."
          reference="GDM-DELIVERY-CASES"
          onRetry={() => void page.refetch()}
          retrying={page.isFetching}
        />
      </PageShell>
    );

  const data = page.data;
  const rows = data.rows;
  const closed = (row: DeliveryCaseRow) => row.status === 'CANCELLED' || row.status === 'DELIVERED';
  const selectable = data.is_lead ? rows.filter((row) => !closed(row)) : [];
  const allSelected = selectable.length > 0 && selectable.every((row) => selected.includes(row.id));
  const bays = data.bays.filter((bay) => !query.branchId || bay.branch_id === query.branchId);

  return (
    <PageShell>
      {header}
      <UnderlineTabs
        ariaLabel="Delivery lists"
        value={query.view}
        onValueChange={(view) => change({ view: view as DeliveryCaseView })}
        tabs={caseViews.map((view) => ({
          value: view,
          label: caseViewLabels[view],
          count: data.view_counts[view] ?? 0,
        }))}
      />
      <KpiGrid
        metrics={[
          {
            label: 'Open deliveries',
            value: String(data.kpis.open),
            helper: 'Booked, not delivered yet',
            icon: Inbox,
            tone: 'bg-blue-50 text-blue-700',
          },
          {
            label: 'Today',
            value: String(data.kpis.today),
            helper: 'Slots booked for today',
            icon: CalendarCheck2,
            tone: 'bg-indigo-50 text-indigo-700',
          },
          {
            label: 'Ready, no slot',
            value: String(data.kpis.ready_no_slot),
            helper: 'Book a bay with the customer',
            icon: AlarmClock,
            tone:
              data.kpis.ready_no_slot > 0
                ? 'bg-amber-50 text-amber-700'
                : 'bg-slate-50 text-slate-600',
          },
          {
            label: 'Blocked',
            value: String(data.kpis.blocked),
            helper: 'Something still pending',
            icon: ShieldAlert,
            tone: 'bg-orange-50 text-orange-700',
          },
          {
            label: 'Past promised date',
            value: String(data.kpis.overdue),
            helper: 'Not delivered on the date told',
            icon: CarFront,
            tone: data.kpis.overdue > 0 ? 'bg-rose-50 text-rose-700' : 'bg-slate-50 text-slate-600',
          },
          {
            label: 'Delivered this month',
            value: String(data.kpis.delivered_month),
            helper: 'Handed over with a gate pass',
            icon: PackageCheck,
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
                  placeholder="Booking, customer, phone, chassis, number, gate pass"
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
                  onValueChange={(value) =>
                    change({ branchId: value === 'all' ? '' : value, bayId: '' })
                  }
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
              Waiting on
              <Select
                value={query.blocker || 'all'}
                onValueChange={(value) => change({ blocker: value === 'all' ? '' : value })}
              >
                <SelectTrigger
                  className="h-9 w-full bg-white text-xs [&>span]:truncate"
                  aria-label="Waiting on"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Anything</SelectItem>
                  {readinessKeys.map((key) => (
                    <SelectItem key={key} value={key}>
                      {readinessShort[key]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <label className="grid min-w-0 gap-1.5 text-xs font-medium text-label">
              Bay
              <Select
                value={query.bayId || 'all'}
                onValueChange={(value) => change({ bayId: value === 'all' ? '' : value })}
              >
                <SelectTrigger
                  className="h-9 w-full bg-white text-xs [&>span]:truncate"
                  aria-label="Bay"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Any bay</SelectItem>
                  {bays.map((bay) => (
                    <SelectItem key={bay.id} value={bay.id}>
                      {bay.name}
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
              Delivery date
              <DateRangeField
                value={{ from: query.from, to: query.to }}
                title="Delivery date between"
                description="Slot date, delivered date or promised date (IST)."
                placeholder="Any date"
                className="h-9 px-3 text-xs"
                aria-label="Delivery date range"
                onApply={(range) => change({ from: range.from, to: range.to })}
              />
            </div>
            <label className="grid min-w-0 gap-1.5 text-xs font-medium text-label">
              Sort
              <Select
                value={query.sort}
                onValueChange={(value) => change({ sort: value as DeliveryCaseSort })}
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
                      {caseSortLabels[sort]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          </div>
          {selected.length > 0 ? (
            <div className="mt-3 flex items-center justify-between gap-3 rounded-lg border border-blue-200 bg-blue-50/60 px-3 py-2 text-xs text-blue-900">
              <span>
                {selected.length} {selected.length === 1 ? 'delivery' : 'deliveries'} selected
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
              {emptyText[query.view] ?? 'No deliveries match these filters.'}
            </div>
          ) : (
            <div className={cn('overflow-x-auto', page.isFetching && 'opacity-70')}>
              <Table>
                <TableHeader>
                  <TableRow>
                    {data.is_lead ? (
                      <TableHead className="w-8">
                        <Checkbox
                          aria-label="Select all open deliveries on this page"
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
                    <TableHead>Car</TableHead>
                    <TableHead>Still pending</TableHead>
                    <TableHead>Stage</TableHead>
                    <TableHead>Slot</TableHead>
                    <TableHead>Promised</TableHead>
                    <TableHead>Assigned</TableHead>
                    <TableHead className="w-10" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((row) => {
                    const open = !closed(row);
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
                            {row.consultant_name ? `SC ${row.consultant_name}` : 'No consultant'}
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
                        <TableCell className="max-w-52 text-xs">
                          <span className="block truncate text-heading" title={row.vehicle ?? ''}>
                            {row.vehicle ?? 'Car'}
                            {row.color ? ` · ${row.color}` : ''}
                          </span>
                          <span className="block text-[11px] text-muted-foreground tabular-nums">
                            {row.registration_number
                              ? formatRegistration(row.registration_number)
                              : (row.chassis_number ?? 'No car allocated')}
                          </span>
                        </TableCell>
                        <TableCell className="min-w-40">
                          {row.status === 'DELIVERED' ? (
                            <span className="text-[11px] text-emerald-700">
                              {row.gate_pass_number ?? 'Delivered'}
                            </span>
                          ) : row.status === 'CANCELLED' ? (
                            <span className="text-[11px] text-muted-foreground">—</span>
                          ) : row.readiness ? (
                            <ReadinessChips lines={row.readiness.lines} compact />
                          ) : null}
                          {row.payment_overridden && open ? (
                            <span className="mt-1 block text-[11px] text-indigo-700">
                              Payment allowed by manager
                            </span>
                          ) : null}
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
                          {row.status === 'DELIVERED' ? (
                            <span className="text-heading">{slotLabel(row.delivered_at)}</span>
                          ) : row.slot_start ? (
                            <>
                              <span className="block text-heading">
                                {slotLabel(row.slot_start)}
                              </span>
                              <span
                                className={cn(
                                  'block text-[11px]',
                                  row.customer_informed
                                    ? 'text-muted-foreground'
                                    : 'text-amber-700',
                                )}
                              >
                                {row.bay_name ?? 'Bay'}
                                {row.customer_informed
                                  ? ' · customer told'
                                  : ' · customer not told'}
                              </span>
                            </>
                          ) : (
                            <span className="text-muted-foreground">Not booked</span>
                          )}
                        </TableCell>
                        <TableCell
                          className={cn(
                            'whitespace-nowrap text-xs',
                            open &&
                              row.promised_date &&
                              row.promised_date < istToday() &&
                              'font-medium text-rose-700',
                          )}
                        >
                          {shortDate(row.promised_date)}
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-xs">
                          {row.assigned_user_name ?? (
                            <span className="text-amber-700">Not taken</span>
                          )}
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
                                Open delivery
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
                                  Take this delivery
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
        <AssignDeliveryCasesDialog
          cases={assignFor}
          branchId={assignFor.length === 1 ? assignFor[0].branch_id : query.branchId || null}
          onClose={() => setAssignFor(null)}
          onDone={() => {
            setAssignFor(null);
            setSelected([]);
            invalidate();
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
      <DeliveryCaseSheet caseId={openCaseId} onClose={() => openCase(null)} />
    </PageShell>
  );
}

function NoteDialog({
  row,
  busy,
  onClose,
  onSubmit,
}: {
  row: DeliveryCaseRow;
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
      description="Notes are on the delivery timeline for the Delivery team."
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
