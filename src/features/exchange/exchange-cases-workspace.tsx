'use client';

import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import {
  BadgeCheck,
  CalendarCheck2,
  CarFront,
  Download,
  FileWarning,
  HandCoins,
  Inbox,
  Loader2,
  MoreHorizontal,
  Search,
  Send,
  Stamp,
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
import type { Metric, PageSpec } from '@/lib/domain';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import { requestReportExport } from '@/features/reports/report-export-api';
import {
  caseSortLabels,
  caseSorts,
  caseViewLabels,
  caseViews,
  exchangeErrorText,
  fetchExchangeAssignees,
  fetchExchangeCases,
  isOpenStatus,
  rupees,
  updateExchangeCaseWork,
  type ExchangeCasePage,
  type ExchangeCaseQuery,
  type ExchangeCaseRow,
  type ExchangeCaseSort,
  type ExchangeCaseView,
} from './exchange-api';
import { AssignExchangeCasesDialog } from './exchange-assign-dialog';
import { ExchangeCaseSheet } from './exchange-case-sheet';
import {
  ExchangeStatusBadge,
  formatRegistration,
  gapPercent,
  shortDate,
  useInvalidateExchange,
  whenLabel,
} from './exchange-shared';

// Exchange Requests and Accepted Exchanges (owner plan 2026-12-16): one list for both Exchange
// roles. Executives open on My cases, take unassigned cases and work only their own; the
// Exchange Manager assigns, approves prices above the limit and works any case. Accepted
// Exchanges is the same list from the customer's yes onward: pickup, papers, payoff, transfer.

type Preset = 'DESK' | 'ACCEPTED';
type View = (typeof caseViews)[number];
const presetViews: Record<Preset, readonly View[]> = {
  DESK: caseViews,
  ACCEPTED: ['ACCEPTED', 'PICKED_UP', 'COMPLETED'],
};

// The old generic desk linked here with ?status= (its tabs); keep those links working.
const legacyStatusViews: Record<string, View> = {
  OPEN: 'MINE',
  INSPECTION_SCHEDULED: 'TO_INSPECT',
  ACCEPTED: 'ACCEPTED',
  COMPLETED: 'COMPLETED',
  ALL: 'ALL',
};

function isDate(value: string | null): value is string {
  return /^\d{4}-\d{2}-\d{2}$/.test(value ?? '');
}

function parseQuery(params: URLSearchParams, preset: Preset): ExchangeCaseQuery {
  const allowed = presetViews[preset] as readonly string[];
  const view = params.get('view') ?? legacyStatusViews[params.get('status') ?? ''] ?? '';
  const sort = params.get('sort') ?? '';
  const size = Number(params.get('size'));
  return {
    view: allowed.includes(view) ? (view as View) : preset === 'DESK' ? 'MINE' : 'ACCEPTED',
    branchId: params.get('branch') ?? '',
    assignee: params.get('person') ?? '',
    brand: params.get('brand') ?? '',
    search: params.get('q') ?? '',
    from: isDate(params.get('from')) ? (params.get('from') as string) : '',
    to: isDate(params.get('to')) ? (params.get('to') as string) : '',
    sort: (caseSorts as readonly string[]).includes(sort)
      ? (sort as ExchangeCaseSort)
      : 'action:asc',
    page: Math.max(1, Number(params.get('page')) || 1),
    pageSize: size === 50 || size === 100 ? size : 25,
  };
}

function toQueryString(query: ExchangeCaseQuery, caseId: string | null) {
  const params = new URLSearchParams();
  params.set('view', query.view);
  if (query.branchId) params.set('branch', query.branchId);
  if (query.assignee) params.set('person', query.assignee);
  if (query.brand) params.set('brand', query.brand);
  if (query.search) params.set('q', query.search);
  if (query.from) params.set('from', query.from);
  if (query.to) params.set('to', query.to);
  if (query.sort !== 'action:asc') params.set('sort', query.sort);
  if (query.page > 1) params.set('page', String(query.page));
  if (query.pageSize !== 25) params.set('size', String(query.pageSize));
  if (caseId) params.set('case', caseId);
  return params.toString();
}

const emptyText: Partial<Record<View, string>> = {
  MINE: 'You have no open exchanges. Take one from “Not taken”.',
  UNASSIGNED: 'Every open exchange has someone on it.',
  ATTENTION: 'Nothing needs action right now.',
  TO_INSPECT: 'No old car is waiting for an inspection.',
  TO_PRICE: 'No inspected car is waiting for a price.',
  APPROVAL: 'No price is waiting for the Manager.',
  OFFERED: 'No offer is out with a customer.',
  ACCEPTED: 'No accepted old car is waiting to be taken in.',
  PICKED_UP: 'No car taken in is waiting for its RC transfer.',
};

function deskMetrics(data: ExchangeCasePage): Metric[] {
  const k = data.kpis;
  return [
    {
      label: 'Open exchanges',
      value: String(k.open),
      helper: 'Asked about, not completed',
      icon: Inbox,
      tone: 'bg-blue-50 text-blue-700',
    },
    {
      label: 'Inspections today',
      value: String(k.to_inspect_today),
      helper: 'Booked for today',
      icon: CalendarCheck2,
      tone: 'bg-cyan-50 text-cyan-700',
    },
    {
      label: 'Waiting approval',
      value: String(k.awaiting_approval),
      helper: 'Price above the limit',
      icon: BadgeCheck,
      tone: k.awaiting_approval > 0 ? 'bg-amber-50 text-amber-700' : 'bg-slate-50 text-slate-600',
    },
    {
      label: 'Offers out',
      value: String(k.offers_out),
      helper: 'Waiting for the customer',
      icon: Send,
      tone: 'bg-violet-50 text-violet-700',
    },
    {
      label: 'To take in',
      value: String(k.to_pick_up),
      helper: 'Accepted, old car not in yet',
      icon: CarFront,
      tone: 'bg-teal-50 text-teal-700',
    },
    {
      label: 'RC transfer pending',
      value: String(k.rc_pending),
      helper: 'Taken in, not in our name yet',
      icon: Stamp,
      tone: 'bg-orange-50 text-orange-700',
    },
  ];
}

export function ExchangeCasesWorkspace({ spec, preset }: { spec: PageSpec; preset: Preset }) {
  const session = useWorkspaceSession();
  const scope = workspaceQueryScope(session);
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const invalidate = useInvalidateExchange();
  const [query, setQuery] = useState(() => parseQuery(new URLSearchParams(searchParams), preset));
  const [openCaseId, setOpenCaseId] = useState<string | null>(searchParams.get('case'));
  const [searchText, setSearchText] = useState(query.search);
  const search = useDebouncedValue(searchText, 300);
  const [brandText, setBrandText] = useState(query.brand);
  const brand = useDebouncedValue(brandText, 300);
  const [selected, setSelected] = useState<string[]>([]);
  const [assignFor, setAssignFor] = useState<ExchangeCaseRow[] | null>(null);
  const [noteFor, setNoteFor] = useState<ExchangeCaseRow | null>(null);
  const effective = {
    ...query,
    search,
    brand,
    page: search === query.search && brand === query.brand ? query.page : 1,
  };

  const page = useQuery({
    queryKey: ['exchange-cases', ...scope, effective],
    queryFn: ({ signal }) => fetchExchangeCases(effective, signal),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const people = useQuery({
    queryKey: ['exchange-assignees', ...scope, query.branchId],
    queryFn: ({ signal }) => fetchExchangeAssignees(query.branchId || null, signal),
    staleTime: 5 * 60_000,
  });

  const sync = (next: ExchangeCaseQuery, caseId: string | null) =>
    replaceQueryString(pathname, toQueryString(next, caseId));
  const change = (next: Partial<ExchangeCaseQuery>) => {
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
    mutationFn: updateExchangeCaseWork,
    onSuccess: (_result, input) => {
      const titles: Record<string, string> = {
        TAKE: 'The exchange is yours',
        RELEASE: 'Back in the queue',
        NOTE: 'Note added',
      };
      toast.add({ type: 'success', title: titles[input.action] ?? 'Saved' });
      setNoteFor(null);
      invalidate();
    },
    onError: (error) => {
      toast.add({ type: 'error', title: 'Not saved', description: exchangeErrorText(error) });
      invalidate();
    },
  });
  const exportList = useMutation({
    meta: { toast: false },
    mutationFn: () =>
      requestReportExport(
        preset === 'ACCEPTED'
          ? 'EXCHANGE_TRANSFERS'
          : query.view === 'OFFERED'
            ? 'EXCHANGE_OFFERS'
            : query.view === 'ALL' || query.view === 'COMPLETED' || query.view === 'CLOSED'
              ? 'EXCHANGE_REGISTER'
              : 'EXCHANGE_PENDING',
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
        description: exchangeErrorText(error),
      }),
  });

  const filtersOn = Boolean(
    query.branchId || query.assignee || brandText || searchText || query.from || query.to,
  );
  const clearFilters = () => {
    setSearchText('');
    setBrandText('');
    change({ branchId: '', assignee: '', brand: '', search: '', from: '', to: '' });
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
          title="Exchanges could not be loaded"
          description="Try again. If it keeps failing, your Exchange permission or branch may have changed."
          reference="GDM-EXCHANGE-CASES"
          onRetry={() => void page.refetch()}
          retrying={page.isFetching}
        />
      </PageShell>
    );

  const data = page.data;
  const rows = data.rows;
  const selectable = data.is_lead ? rows.filter((row) => isOpenStatus(row.status)) : [];
  const allSelected = selectable.length > 0 && selectable.every((row) => selected.includes(row.id));
  const views = presetViews[preset];

  return (
    <PageShell>
      {header}
      <UnderlineTabs
        ariaLabel="Exchange lists"
        value={query.view}
        onValueChange={(view) => change({ view: view as ExchangeCaseView })}
        tabs={views.map((view) => ({
          value: view,
          label: caseViewLabels[view],
          count: data.view_counts[view] ?? 0,
        }))}
      />
      <KpiGrid metrics={deskMetrics(data)} />

      <Card className="sales-consultant-list-card border-slate-200/90 shadow-none">
        <CardContent className="p-4">
          <div
            className={cn(
              'grid grid-cols-1 items-end gap-3 sm:grid-cols-2 lg:grid-cols-3',
              data.branches.length > 1
                ? 'xl:grid-cols-[1.6fr_1fr_1fr_1fr_1fr_1fr]'
                : 'xl:grid-cols-[1.6fr_1fr_1fr_1fr_1fr]',
            )}
          >
            <label className="grid min-w-0 gap-1.5 text-xs font-medium text-label">
              Search
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="h-9 bg-white pr-8 pl-8 text-xs"
                  placeholder="Case, registration, customer, phone, booking"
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
              Make
              <div className="relative">
                <Input
                  className="h-9 bg-white pr-8 text-xs"
                  placeholder="e.g. Hyundai"
                  value={brandText}
                  onChange={(event) => setBrandText(event.target.value)}
                />
                {brandText ? (
                  <button
                    type="button"
                    aria-label="Clear make"
                    onClick={() => setBrandText('')}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                  >
                    <X className="size-3.5" />
                  </button>
                ) : null}
              </div>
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
              Asked between
              <DateRangeField
                value={{ from: query.from, to: query.to }}
                title="Valuation asked between"
                description="The day Sales asked for the valuation (IST)."
                placeholder="Any date"
                className="h-9 px-3 text-xs"
                aria-label="Request date range"
                onApply={(range) => change({ from: range.from, to: range.to })}
              />
            </div>
            <label className="grid min-w-0 gap-1.5 text-xs font-medium text-label">
              Sort
              <Select
                value={query.sort}
                onValueChange={(value) => change({ sort: value as ExchangeCaseSort })}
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
                {selected.length} {selected.length === 1 ? 'exchange' : 'exchanges'} selected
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
              {emptyText[query.view as View] ?? 'No exchanges match these filters.'}
            </div>
          ) : (
            <div className={cn('overflow-x-auto', page.isFetching && 'opacity-70')}>
              <Table>
                <TableHeader>
                  <TableRow>
                    {data.is_lead ? (
                      <TableHead className="w-8">
                        <Checkbox
                          aria-label="Select all open exchanges on this page"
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
                    <TableHead>Old car</TableHead>
                    {preset === 'DESK' ? (
                      <>
                        <TableHead className="text-right">Expected</TableHead>
                        <TableHead className="text-right">Our price</TableHead>
                        <TableHead>Stage</TableHead>
                        <TableHead>Inspection</TableHead>
                      </>
                    ) : (
                      <>
                        <TableHead className="text-right">Agreed</TableHead>
                        <TableHead>Loan</TableHead>
                        <TableHead>Papers</TableHead>
                        <TableHead>Stage</TableHead>
                        <TableHead>Taken in</TableHead>
                        <TableHead className="text-right">Credit</TableHead>
                      </>
                    )}
                    <TableHead>Assigned</TableHead>
                    <TableHead className="w-10" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((row) => (
                    <CaseRow
                      key={row.id}
                      row={row}
                      data={data}
                      preset={preset}
                      selected={selected.includes(row.id)}
                      onSelect={(checked) =>
                        setSelected((current) =>
                          checked ? [...current, row.id] : current.filter((id) => id !== row.id),
                        )
                      }
                      onOpen={() => openCase(row.id)}
                      onAssign={() => setAssignFor([row])}
                      onNote={() => setNoteFor(row)}
                      working={work.isPending}
                      onWork={(action) =>
                        work.mutate({ caseId: row.id, version: row.version, action })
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
        <AssignExchangeCasesDialog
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
      <ExchangeCaseSheet caseId={openCaseId} onClose={() => openCase(null)} />
    </PageShell>
  );
}

function CaseRow({
  row,
  data,
  preset,
  selected,
  onSelect,
  onOpen,
  onAssign,
  onNote,
  onWork,
  working,
}: {
  row: ExchangeCaseRow;
  data: ExchangeCasePage;
  preset: Preset;
  selected: boolean;
  onSelect: (checked: boolean) => void;
  onOpen: () => void;
  onAssign: () => void;
  onNote: () => void;
  onWork: (action: 'TAKE' | 'RELEASE') => void;
  working: boolean;
}) {
  const open = isOpenStatus(row.status);
  const mine = row.assigned_user_id === data.viewer_id;
  const ourPrice = row.agreed_value ?? row.offered_value ?? row.proposed_value;
  const gap = gapPercent(row.expected_value, row.offered_value ?? row.proposed_value);
  const papersMissing =
    row.status === 'PICKED_UP' ? row.papers_missing_transfer : row.papers_missing_pickup;
  return (
    <TableRow className="cursor-pointer hover:bg-slate-50/80" onClick={onOpen}>
      {data.is_lead ? (
        <TableCell onClick={(event) => event.stopPropagation()}>
          <Checkbox
            aria-label={`Select ${row.case_number}`}
            disabled={!open}
            checked={selected}
            onCheckedChange={(checked) => onSelect(Boolean(checked))}
          />
        </TableCell>
      ) : null}
      <TableCell>
        <span className="block font-medium text-heading">{row.case_number}</span>
        <span className="block text-[11px] text-muted-foreground">
          {row.booking_number ?? 'Before booking'}
          {data.branches.length > 1 && row.branch_name ? ` · ${row.branch_name}` : ''}
        </span>
      </TableCell>
      <TableCell className="max-w-44">
        <span className="block truncate text-heading" title={row.customer_name}>
          {row.customer_name}
        </span>
        <span className="block text-[11px] text-muted-foreground">
          {row.customer_phone ?? '—'}
          {row.requested_by_name ? ` · SC ${row.requested_by_name}` : ''}
        </span>
      </TableCell>
      <TableCell className="max-w-52 text-xs">
        <span className="block truncate text-heading" title={row.vehicle ?? ''}>
          {row.vehicle ?? 'Car not described'}
        </span>
        <span className="block text-[11px] text-muted-foreground tabular-nums">
          {row.registration ? formatRegistration(row.registration) : '—'}
          {row.odometer_km !== null ? ` · ${row.odometer_km.toLocaleString('en-IN')} km` : ''}
        </span>
      </TableCell>
      {preset === 'DESK' ? (
        <>
          <TableCell className="whitespace-nowrap text-right text-xs tabular-nums">
            {row.expected_value ? rupees(row.expected_value) : '—'}
          </TableCell>
          <TableCell className="whitespace-nowrap text-right text-xs tabular-nums">
            {ourPrice ? rupees(ourPrice) : '—'}
            {gap !== null && gap > 0 ? (
              <span className="block text-[11px] text-muted-foreground">{gap}% below ask</span>
            ) : null}
          </TableCell>
          <TableCell>
            <ExchangeStatusBadge status={row.status} />
            {row.offer_approval === 'PENDING' ? (
              <Badge variant="warning" className="ml-1 rounded px-1.5 py-0 text-[11px]">
                Approval
              </Badge>
            ) : null}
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
            ) : (
              <span className="mt-1 block text-[11px] text-muted-foreground">{row.stage}</span>
            )}
          </TableCell>
          <TableCell className="whitespace-nowrap text-xs">
            {row.inspected_at ? (
              <span className="text-emerald-700">Done {shortDate(row.inspected_at)}</span>
            ) : row.inspection_at ? (
              <span className="text-heading">{whenLabel(row.inspection_at)}</span>
            ) : open ? (
              <span className="text-amber-700">Not booked</span>
            ) : (
              <span className="text-muted-foreground">—</span>
            )}
          </TableCell>
        </>
      ) : (
        <>
          <TableCell className="whitespace-nowrap text-right text-xs tabular-nums">
            {row.agreed_value ? rupees(row.agreed_value) : '—'}
          </TableCell>
          <TableCell className="whitespace-nowrap text-xs">
            {row.on_loan ? (
              <span className={row.loan_payoff_amount ? 'text-emerald-700' : 'text-amber-700'}>
                {row.loan_payoff_amount
                  ? `Paid off ${rupees(row.loan_payoff_amount)}`
                  : `On loan ${rupees(row.loan_outstanding)}`}
              </span>
            ) : (
              <span className="text-muted-foreground">No loan</span>
            )}
          </TableCell>
          <TableCell className="whitespace-nowrap text-xs">
            {row.status === 'COMPLETED' ? (
              <span className="text-emerald-700">All in</span>
            ) : papersMissing > 0 ? (
              <span className="inline-flex items-center gap-1 text-amber-700">
                <FileWarning className="size-3.5" />
                {papersMissing} missing
              </span>
            ) : (
              <span className="text-emerald-700">All in</span>
            )}
          </TableCell>
          <TableCell>
            <ExchangeStatusBadge status={row.status} />
            <span className="mt-1 block max-w-44 truncate text-[11px] text-muted-foreground">
              {row.status === 'PICKED_UP'
                ? row.rc_transfer_submitted_on
                  ? `RC filed ${shortDate(row.rc_transfer_submitted_on)}`
                  : 'RC transfer not filed'
                : row.status === 'COMPLETED'
                  ? `RC transferred ${shortDate(row.rc_transferred_on)}`
                  : (row.attention ?? row.stage)}
            </span>
          </TableCell>
          <TableCell className="whitespace-nowrap text-xs">
            {row.picked_up_at ? shortDate(row.picked_up_at) : '—'}
          </TableCell>
          <TableCell className="whitespace-nowrap text-right text-xs tabular-nums">
            {row.credit_amount !== null ? (
              <span className="inline-flex items-center gap-1 text-emerald-700">
                <HandCoins className="size-3.5" />
                {rupees(row.credit_amount)}
              </span>
            ) : (
              '—'
            )}
          </TableCell>
        </>
      )}
      <TableCell className="whitespace-nowrap text-xs">
        {row.assigned_user_name ?? <span className="text-amber-700">Not taken</span>}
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
            <DropdownMenuItem onClick={onOpen}>Open exchange</DropdownMenuItem>
            {open && !row.assigned_user_id ? (
              <DropdownMenuItem disabled={working} onClick={() => onWork('TAKE')}>
                Take this exchange
              </DropdownMenuItem>
            ) : null}
            {open && data.is_lead ? (
              <DropdownMenuItem onClick={onAssign}>
                {row.assigned_user_id ? 'Reassign…' : 'Assign…'}
              </DropdownMenuItem>
            ) : null}
            {open && (mine || data.is_lead) && row.assigned_user_id ? (
              <DropdownMenuItem disabled={working} onClick={() => onWork('RELEASE')}>
                Put back in the queue
              </DropdownMenuItem>
            ) : null}
            {mine || data.is_lead ? (
              <DropdownMenuItem onClick={onNote}>Add note</DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </TableCell>
    </TableRow>
  );
}

function NoteDialog({
  row,
  busy,
  onClose,
  onSubmit,
}: {
  row: ExchangeCaseRow;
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
      description="Notes are on the exchange timeline for the Exchange team."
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
