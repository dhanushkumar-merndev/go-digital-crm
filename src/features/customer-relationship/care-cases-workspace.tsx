'use client';

import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import {
  AlarmClock,
  Building2,
  CheckCircle2,
  Download,
  Inbox,
  Loader2,
  MessageSquareWarning,
  MoreHorizontal,
  Plus,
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
  careErrorText,
  casePriorities,
  casePriorityLabels,
  caseSortLabels,
  caseSorts,
  caseTypeLabels,
  caseViewLabels,
  caseViews,
  departmentLabels,
  departments,
  fetchCareAssignees,
  fetchCareCases,
  isOpenCase,
  updateCareCaseWork,
  type CareCasePage,
  type CareCaseQuery,
  type CareCaseRow,
  type CareCaseSort,
  type CareCaseView,
  type CareDepartment,
} from './customer-relationship-api';
import { AssignCareDialog } from './care-assign-dialog';
import { CareCaseSheet } from './care-case-sheet';
import { OpenCareCaseDialog } from './care-open-case-dialog';
import {
  CaseStatusBadge,
  PriorityBadge,
  deadlineLabel,
  isPast,
  shortDate,
  useInvalidateCare,
} from './customer-relationship-shared';

// Customer Cases (owner plan 2026-12-16): complaints and queries. A case can be sent to the
// department it is about; that department's manager replies in the case. Past the deadline the
// Customer Relationship Manager is told, past twice the deadline the branch's Sales Manager. A
// case is resolved only once the customer says they are satisfied.

// The old sidebar's Complaints & Escalations page linked here; keep its view.
function parseQuery(params: URLSearchParams): CareCaseQuery {
  const view = params.get('view') ?? '';
  const sort = params.get('sort') ?? '';
  const size = Number(params.get('size'));
  return {
    view: (caseViews as readonly string[]).includes(view) ? (view as CareCaseView) : 'MINE',
    branchId: params.get('branch') ?? '',
    assignee: params.get('person') ?? '',
    department: params.get('department') ?? '',
    priority: params.get('priority') ?? '',
    search: params.get('q') ?? '',
    sort: (caseSorts as readonly string[]).includes(sort) ? (sort as CareCaseSort) : 'deadline:asc',
    page: Math.max(1, Number(params.get('page')) || 1),
    pageSize: size === 50 || size === 100 ? size : 25,
  };
}

function toQueryString(query: CareCaseQuery, caseId: string | null) {
  const params = new URLSearchParams();
  params.set('view', query.view);
  if (query.branchId) params.set('branch', query.branchId);
  if (query.assignee) params.set('person', query.assignee);
  if (query.department) params.set('department', query.department);
  if (query.priority) params.set('priority', query.priority);
  if (query.search) params.set('q', query.search);
  if (query.sort !== 'deadline:asc') params.set('sort', query.sort);
  if (query.page > 1) params.set('page', String(query.page));
  if (query.pageSize !== 25) params.set('size', String(query.pageSize));
  if (caseId) params.set('case', caseId);
  return params.toString();
}

const emptyText: Partial<Record<CareCaseView, string>> = {
  MINE: 'You have no open cases. Take one from “Not taken”.',
  UNASSIGNED: 'Every open case has someone on it.',
  ATTENTION: 'Nothing needs action right now.',
  PAST_DEADLINE: 'No case is past its deadline.',
  WITH_DEPARTMENT: 'No case is waiting on a department.',
  RESOLVED: 'No case is waiting to be closed.',
};

function metrics(data: CareCasePage): Metric[] {
  const k = data.kpis;
  return [
    {
      label: 'Open cases',
      value: String(k.open),
      helper: 'Complaints and queries',
      icon: Inbox,
      tone: 'bg-blue-50 text-blue-700',
    },
    {
      label: 'Complaints open',
      value: String(k.complaints_open),
      helper: 'Customer not satisfied',
      icon: MessageSquareWarning,
      tone: k.complaints_open > 0 ? 'bg-amber-50 text-amber-700' : 'bg-slate-50 text-slate-600',
    },
    {
      label: 'Past deadline',
      value: String(k.past_deadline),
      helper: 'Still open after the deadline',
      icon: AlarmClock,
      tone: k.past_deadline > 0 ? 'bg-rose-50 text-rose-700' : 'bg-slate-50 text-slate-600',
    },
    {
      label: 'With departments',
      value: String(k.with_department),
      helper: 'Waiting for their reply',
      icon: Building2,
      tone: 'bg-violet-50 text-violet-700',
    },
    {
      label: 'With Sales Manager',
      value: String(k.escalated),
      helper: 'Escalated, still open',
      icon: ShieldAlert,
      tone: k.escalated > 0 ? 'bg-orange-50 text-orange-700' : 'bg-slate-50 text-slate-600',
    },
    {
      label: 'Resolved this week',
      value: String(k.resolved_week),
      helper: 'Customer satisfied',
      icon: CheckCircle2,
      tone: 'bg-emerald-50 text-emerald-700',
    },
  ];
}

export function CareCasesWorkspace({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const scope = workspaceQueryScope(session);
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const invalidate = useInvalidateCare();
  const [query, setQuery] = useState(() => parseQuery(new URLSearchParams(searchParams)));
  const [openCaseId, setOpenCaseId] = useState<string | null>(searchParams.get('case'));
  const [searchText, setSearchText] = useState(query.search);
  const search = useDebouncedValue(searchText, 300);
  const [selected, setSelected] = useState<string[]>([]);
  const [assignFor, setAssignFor] = useState<CareCaseRow[] | null>(null);
  const [creating, setCreating] = useState(false);
  const effective = { ...query, search, page: search === query.search ? query.page : 1 };

  const page = useQuery({
    queryKey: ['care-cases', ...scope, effective],
    queryFn: ({ signal }) => fetchCareCases(effective, signal),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const people = useQuery({
    queryKey: ['care-assignees', ...scope, query.branchId],
    queryFn: ({ signal }) => fetchCareAssignees(query.branchId || null, signal),
    staleTime: 5 * 60_000,
  });

  const sync = (next: CareCaseQuery, caseId: string | null) =>
    replaceQueryString(pathname, toQueryString(next, caseId));
  const change = (next: Partial<CareCaseQuery>) => {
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
    mutationFn: updateCareCaseWork,
    onSuccess: (_result, input) => {
      toast.add({
        type: 'success',
        title: input.action === 'TAKE' ? 'The case is yours' : 'Back in the queue',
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
      requestReportExport('CARE_COMPLAINTS', 'XLSX', {
        branchId: query.branchId,
        from: '',
        to: '',
      }),
    onSuccess: () =>
      toast.add({
        type: 'success',
        title: 'Export started',
        description: 'The list is being built. Download it from Reports in a minute.',
      }),
    onError: (error) =>
      toast.add({ type: 'error', title: 'Export not started', description: careErrorText(error) }),
  });

  const filtersOn = Boolean(
    query.branchId || query.assignee || query.department || query.priority || searchText,
  );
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
                change({ branchId: '', assignee: '', department: '', priority: '', search: '' });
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
          <Button size="sm" className="gap-1.5" onClick={() => setCreating(true)}>
            <Plus className="size-3.5" />
            Log a complaint
          </Button>
        </div>
      }
    />
  );
  const dialogs = (
    <>
      {creating ? (
        <OpenCareCaseDialog
          onClose={() => setCreating(false)}
          onCreated={(caseId) => {
            setCreating(false);
            openCase(caseId);
          }}
        />
      ) : null}
      <CareCaseSheet caseId={openCaseId} onClose={() => openCase(null)} />
    </>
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
        {dialogs}
      </PageShell>
    );
  if (page.isError || !page.data)
    return (
      <PageShell>
        {header}
        <ErrorState
          title="Cases could not be loaded"
          description="Try again. If it keeps failing, your Customer Relationship permission or branch may have changed."
          reference="GDM-CARE-CASES"
          onRetry={() => void page.refetch()}
          retrying={page.isFetching}
        />
        {dialogs}
      </PageShell>
    );

  const data = page.data;
  const rows = data.rows;
  const selectable = data.is_lead ? rows.filter((row) => isOpenCase(row.status)) : [];
  const allSelected = selectable.length > 0 && selectable.every((row) => selected.includes(row.id));
  const filterSelect = (
    label: string,
    value: string,
    onChange: (value: string) => void,
    options: Array<[string, string]>,
    any: string,
  ) => (
    <label className="grid min-w-0 gap-1.5 text-xs font-medium text-label">
      {label}
      <Select value={value || 'all'} onValueChange={(next) => onChange(next === 'all' ? '' : next)}>
        <SelectTrigger className="h-9 w-full bg-white text-xs [&>span]:truncate" aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="all">{any}</SelectItem>
          {options.map(([key, text]) => (
            <SelectItem key={key} value={key}>
              {text}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </label>
  );

  return (
    <PageShell>
      {header}
      <UnderlineTabs
        ariaLabel="Case lists"
        value={query.view}
        onValueChange={(view) => change({ view: view as CareCaseView })}
        tabs={caseViews.map((view) => ({
          value: view,
          label: caseViewLabels[view],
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
                  placeholder="Case, customer, phone, booking, subject"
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
            {data.branches.length > 1
              ? filterSelect(
                  'Branch',
                  query.branchId,
                  (value) => change({ branchId: value }),
                  data.branches.map((branch) => [branch.id, branch.name]),
                  'All my branches',
                )
              : null}
            {filterSelect(
              'Department',
              query.department,
              (value) => change({ department: value }),
              departments.map((value) => [value, departmentLabels[value as CareDepartment]]),
              'Any department',
            )}
            {filterSelect(
              'Priority',
              query.priority,
              (value) => change({ priority: value }),
              casePriorities.map((value) => [value, casePriorityLabels[value]]),
              'Any priority',
            )}
            {filterSelect(
              'Assigned to',
              query.assignee,
              (value) => change({ assignee: value }),
              (people.data ?? []).map((person) => [person.id, person.name]),
              'Anyone',
            )}
            <label className="grid min-w-0 gap-1.5 text-xs font-medium text-label">
              Sort
              <Select
                value={query.sort}
                onValueChange={(value) => change({ sort: value as CareCaseSort })}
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
              {emptyText[query.view] ?? 'No cases match these filters.'}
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
                    <TableHead>What it is about</TableHead>
                    <TableHead>Department</TableHead>
                    <TableHead>Stage</TableHead>
                    <TableHead>Deadline</TableHead>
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
                      selected={selected.includes(row.id)}
                      onSelect={(checked) =>
                        setSelected((current) =>
                          checked ? [...current, row.id] : current.filter((id) => id !== row.id),
                        )
                      }
                      onOpen={() => openCase(row.id)}
                      onAssign={() => setAssignFor([row])}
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
        <AssignCareDialog
          kind="case"
          items={assignFor.map((row) => ({ id: row.id, number: row.case_number }))}
          branchId={assignFor.length === 1 ? assignFor[0].branch_id : query.branchId || null}
          onClose={() => setAssignFor(null)}
          onDone={() => {
            setAssignFor(null);
            setSelected([]);
            invalidate();
          }}
        />
      ) : null}
      {dialogs}
    </PageShell>
  );
}

function CaseRow({
  row,
  data,
  selected,
  onSelect,
  onOpen,
  onAssign,
  onWork,
  working,
}: {
  row: CareCaseRow;
  data: CareCasePage;
  selected: boolean;
  onSelect: (checked: boolean) => void;
  onOpen: () => void;
  onAssign: () => void;
  onWork: (action: 'TAKE' | 'RELEASE') => void;
  working: boolean;
}) {
  const open = isOpenCase(row.status);
  const mine = row.assigned_user_id === data.viewer_id;
  const late = open && isPast(row.sla_due_at);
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
          {caseTypeLabels[row.case_type] ?? row.case_type} · {shortDate(row.created_at)}
        </span>
      </TableCell>
      <TableCell className="max-w-44">
        <span className="block truncate text-heading" title={row.customer_name}>
          {row.customer_name}
        </span>
        <span className="block text-[11px] text-muted-foreground">
          {row.customer_phone ?? '—'}
          {data.branches.length > 1 && row.branch_name ? ` · ${row.branch_name}` : ''}
        </span>
      </TableCell>
      <TableCell className="max-w-64 text-xs">
        <span className="block truncate text-heading" title={row.subject}>
          {row.subject}
        </span>
        <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          {row.category ?? ''}
          <PriorityBadge priority={row.priority} />
        </span>
      </TableCell>
      <TableCell className="whitespace-nowrap text-xs">
        {row.department ? (
          <>
            <span className="text-heading">
              {departmentLabels[row.department as CareDepartment] ?? row.department}
            </span>
            <span className="block text-[11px] text-muted-foreground">
              {row.department_done_at
                ? 'Acted'
                : row.department_sent_at
                  ? `Asked ${shortDate(row.department_sent_at)}`
                  : 'Not sent'}
            </span>
          </>
        ) : (
          <span className="text-muted-foreground">—</span>
        )}
      </TableCell>
      <TableCell>
        <CaseStatusBadge status={row.status} stage={row.stage} />
        {row.attention ? (
          <span
            className="mt-1 block max-w-48 truncate text-[11px] text-rose-700"
            title={row.attention}
          >
            {row.attention}
          </span>
        ) : null}
      </TableCell>
      <TableCell className="whitespace-nowrap text-xs">
        {open ? (
          <span className={cn(late ? 'font-medium text-rose-700' : 'text-heading')}>
            {deadlineLabel(row.sla_due_at)}
          </span>
        ) : row.resolved_at ? (
          <span className="text-emerald-700">Resolved {shortDate(row.resolved_at)}</span>
        ) : (
          '—'
        )}
        {row.escalated_at && open ? (
          <span className="block text-[11px] text-orange-700">With Sales Manager</span>
        ) : null}
      </TableCell>
      <TableCell className="whitespace-nowrap text-xs">
        {row.assigned_user_name ?? (open ? <span className="text-amber-700">Not taken</span> : '—')}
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
            <DropdownMenuItem onClick={onOpen}>Open case</DropdownMenuItem>
            {open && !row.assigned_user_id ? (
              <DropdownMenuItem disabled={working} onClick={() => onWork('TAKE')}>
                Take this case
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
          </DropdownMenuContent>
        </DropdownMenu>
      </TableCell>
    </TableRow>
  );
}
