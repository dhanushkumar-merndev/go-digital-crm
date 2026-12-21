'use client';

import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import {
  AlarmClock,
  BadgeCheck,
  CarFront,
  ClipboardCheck,
  Download,
  Hammer,
  Loader2,
  MoreHorizontal,
  PackageSearch,
  Search,
  UserRoundPlus,
  Wrench,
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
import { Progress } from '@/components/ui/progress';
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
  accessoriesErrorText,
  fetchAccessoryAssignees,
  fetchAccessoryJobs,
  jobSortLabels,
  jobSorts,
  jobViewLabels,
  jobViews,
  rupees,
  updateAccessoryJobWork,
  type JobPage,
  type JobQuery,
  type JobRow,
  type JobSort,
  type JobView,
} from './accessories-api';
import { AssignAccessoryJobsDialog } from './accessories-assign-dialog';
import { AccessoryJobSheet } from './accessories-job-sheet';
import {
  BlockerText,
  dateOnly,
  fittedText,
  JobStageBadge,
  TextDialog,
  useInvalidateAccessories,
} from './accessories-shared';

// Fitting Jobs (owner plan 2026-12-17): one list for both Accessories roles. A booking with
// accessories opens one job; a counter sale that needs fitting opens one too. Executives open on
// My jobs, take jobs nobody has and work only their own; the Manager assigns and works any job.

type View = (typeof jobViews)[number];

function parseQuery(params: URLSearchParams, isLead: boolean | null): JobQuery {
  const view = params.get('view') ?? '';
  const sort = params.get('sort') ?? '';
  const size = Number(params.get('size'));
  return {
    view: (jobViews as readonly string[]).includes(view)
      ? (view as View)
      : isLead
        ? 'UNTAKEN'
        : 'MINE',
    branchId: params.get('branch') ?? '',
    assignee: params.get('person') ?? '',
    search: params.get('q') ?? '',
    sort: (jobSorts as readonly string[]).includes(sort) ? (sort as JobSort) : 'due:asc',
    page: Math.max(1, Number(params.get('page')) || 1),
    pageSize: size === 50 || size === 100 ? size : 25,
  };
}

function toQueryString(query: JobQuery, jobId: string | null) {
  const params = new URLSearchParams();
  params.set('view', query.view);
  if (query.branchId) params.set('branch', query.branchId);
  if (query.assignee) params.set('person', query.assignee);
  if (query.search) params.set('q', query.search);
  if (query.sort !== 'due:asc') params.set('sort', query.sort);
  if (query.page > 1) params.set('page', String(query.page));
  if (query.pageSize !== 25) params.set('size', String(query.pageSize));
  if (jobId) params.set('job', jobId);
  return params.toString();
}

const emptyText: Partial<Record<View, string>> = {
  MINE: 'You have no open fitting jobs. Take one from “Not taken”.',
  UNTAKEN: 'Every open fitting job has someone on it.',
  WAITING: 'No job is waiting for a car, parts or an approval.',
  READY: 'No job is ready to fit right now.',
  FITTING: 'Nothing is being fitted right now.',
  QC: 'No job is waiting for its quality check.',
  DONE: 'No job is done yet.',
  CANCELLED: 'No job was cancelled.',
};

function jobMetrics(data: JobPage, role: string): Metric[] {
  const k = data.kpis;
  const link = (view: string) => `/${role}/fitting-jobs?view=${view}`;
  return [
    {
      label: 'Open jobs',
      value: String(k.open),
      helper: 'Not done or cancelled',
      icon: Wrench,
      tone: 'bg-blue-50 text-blue-700',
      href: link('ALL'),
    },
    {
      label: 'Waiting for the car',
      value: String(k.waiting_car),
      helper: 'Inventory has not allocated it',
      icon: CarFront,
      tone: k.waiting_car > 0 ? 'bg-amber-50 text-amber-700' : 'bg-slate-50 text-slate-600',
      href: link('WAITING'),
    },
    {
      label: 'Waiting for parts',
      value: String(k.waiting_parts),
      helper: 'Short in stock or on order',
      icon: PackageSearch,
      tone: k.waiting_parts > 0 ? 'bg-orange-50 text-orange-700' : 'bg-slate-50 text-slate-600',
      href: link('WAITING'),
    },
    {
      label: 'Ready to fit',
      value: String(k.ready),
      helper: 'Car and parts here',
      icon: Hammer,
      tone: 'bg-teal-50 text-teal-700',
      href: link('READY'),
    },
    {
      label: 'Quality check',
      value: String(k.in_qc),
      helper: 'Fitted, not checked',
      icon: ClipboardCheck,
      tone: 'bg-violet-50 text-violet-700',
      href: link('QC'),
    },
    {
      label: 'Overdue',
      value: String(k.overdue),
      helper: `${k.due_soon} more due in 3 days`,
      icon: AlarmClock,
      tone: k.overdue > 0 ? 'bg-rose-50 text-rose-700' : 'bg-slate-50 text-slate-600',
      href: link('ALL'),
    },
  ];
}

export function AccessoryJobsWorkspace({ spec, role }: { spec: PageSpec; role: string }) {
  const session = useWorkspaceSession();
  const scope = workspaceQueryScope(session);
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const invalidate = useInvalidateAccessories();
  const [query, setQuery] = useState(() =>
    parseQuery(new URLSearchParams(searchParams), role === 'accessories-manager'),
  );
  const [openJobId, setOpenJobId] = useState<string | null>(searchParams.get('job'));
  const [searchText, setSearchText] = useState(query.search);
  const search = useDebouncedValue(searchText, 300);
  const [selected, setSelected] = useState<string[]>([]);
  const [assignFor, setAssignFor] = useState<JobRow[] | null>(null);
  const [noteFor, setNoteFor] = useState<JobRow | null>(null);
  const effective = { ...query, search, page: search === query.search ? query.page : 1 };

  const page = useQuery({
    queryKey: ['accessories', 'jobs', ...scope, effective],
    queryFn: ({ signal }) => fetchAccessoryJobs(effective, signal),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const people = useQuery({
    queryKey: ['accessories', 'assignees', ...scope, query.branchId],
    queryFn: ({ signal }) => fetchAccessoryAssignees(query.branchId || null, signal),
    staleTime: 5 * 60_000,
  });

  const sync = (next: JobQuery, jobId: string | null) =>
    replaceQueryString(pathname, toQueryString(next, jobId));
  const change = (next: Partial<JobQuery>) => {
    const updated = { ...effective, page: 1, ...next };
    setQuery(updated);
    setSelected([]);
    sync(updated, openJobId);
  };
  const openJob = (jobId: string | null) => {
    setOpenJobId(jobId);
    sync(effective, jobId);
  };

  const work = useMutation({
    meta: { toast: false },
    mutationFn: updateAccessoryJobWork,
    onSuccess: (_result, input) => {
      const titles: Record<string, string> = {
        TAKE: 'The job is yours',
        RELEASE: 'Back in the queue',
        NOTE: 'Note added',
      };
      toast.add({ type: 'success', title: titles[input.action] ?? 'Saved' });
      setNoteFor(null);
      invalidate();
    },
    onError: (error) => {
      toast.add({ type: 'error', title: 'Not saved', description: accessoriesErrorText(error) });
      invalidate();
    },
  });
  const exportList = useMutation({
    meta: { toast: false },
    mutationFn: () =>
      requestReportExport('ACCESSORY_FITTING', 'XLSX', { branchId: query.branchId }),
    onSuccess: () =>
      toast.add({
        type: 'success',
        title: 'Export started',
        description: 'The fitting register is being built. Download it from Reports in a minute.',
      }),
    onError: (error) =>
      toast.add({
        type: 'error',
        title: 'Export not started',
        description: accessoriesErrorText(error),
      }),
  });

  const filtersOn = Boolean(query.branchId || query.assignee || searchText);
  const clearFilters = () => {
    setSearchText('');
    change({ branchId: '', assignee: '', search: '' });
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
          title="Fitting jobs could not be loaded"
          description="Try again. If it keeps failing, your Accessories permission or branch may have changed."
          reference="GDM-ACCESSORY-JOBS"
          onRetry={() => void page.refetch()}
          retrying={page.isFetching}
        />
      </PageShell>
    );

  const data = page.data;
  const rows = data.rows;
  const isOpen = (row: JobRow) => row.stage !== 'DONE' && row.stage !== 'CANCELLED';
  const selectable = data.is_lead ? rows.filter(isOpen) : [];
  const allSelected = selectable.length > 0 && selectable.every((row) => selected.includes(row.id));

  return (
    <PageShell>
      {header}
      <UnderlineTabs
        ariaLabel="Fitting job lists"
        value={query.view}
        onValueChange={(view) => change({ view: view as JobView })}
        tabs={jobViews.map((view) => ({
          value: view,
          label: jobViewLabels[view],
          count: data.view_counts[view] ?? 0,
        }))}
      />
      <KpiGrid metrics={jobMetrics(data, role)} />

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
                  placeholder="Job, booking, sale, customer, phone"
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
                onValueChange={(value) => change({ sort: value as JobSort })}
              >
                <SelectTrigger
                  className="h-9 w-full bg-white text-xs [&>span]:truncate"
                  aria-label="Sort"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {jobSorts.map((sort) => (
                    <SelectItem key={sort} value={sort}>
                      {jobSortLabels[sort]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          </div>
          {selected.length > 0 ? (
            <div className="mt-3 flex items-center justify-between gap-3 rounded-lg border border-blue-200 bg-blue-50/60 px-3 py-2 text-xs text-blue-900">
              <span>
                {selected.length} {selected.length === 1 ? 'job' : 'jobs'} selected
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
              {emptyText[query.view as View] ?? 'No fitting jobs match these filters.'}
            </div>
          ) : (
            <div className={cn('overflow-x-auto', page.isFetching && 'opacity-70')}>
              <Table>
                <TableHeader>
                  <TableRow>
                    {data.is_lead ? (
                      <TableHead className="w-8">
                        <Checkbox
                          aria-label="Select all open jobs on this page"
                          checked={allSelected}
                          disabled={selectable.length === 0}
                          onCheckedChange={(checked) =>
                            setSelected(checked ? selectable.map((row) => row.id) : [])
                          }
                        />
                      </TableHead>
                    ) : null}
                    <TableHead>Job</TableHead>
                    <TableHead>Customer</TableHead>
                    <TableHead>Car</TableHead>
                    <TableHead>Items</TableHead>
                    <TableHead className="text-right">Value</TableHead>
                    <TableHead>Stage</TableHead>
                    <TableHead>Due</TableHead>
                    <TableHead>Assigned</TableHead>
                    <TableHead className="w-10" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((row) => {
                    const open = isOpen(row);
                    const mine = row.assigned_user_id === data.viewer_id;
                    return (
                      <TableRow
                        key={row.id}
                        className="cursor-pointer hover:bg-slate-50/80"
                        onClick={() => openJob(row.id)}
                      >
                        {data.is_lead ? (
                          <TableCell onClick={(event) => event.stopPropagation()}>
                            <Checkbox
                              aria-label={`Select ${row.job_number}`}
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
                          <span className="block font-medium text-heading">{row.job_number}</span>
                          <span className="block text-[11px] text-muted-foreground">
                            {row.booking_number ??
                              (row.sale_number ? `Sale ${row.sale_number}` : '—')}
                            {data.branches.length > 1 && row.branch_name
                              ? ` · ${row.branch_name}`
                              : ''}
                          </span>
                        </TableCell>
                        <TableCell className="max-w-44">
                          <span
                            className="block truncate text-heading"
                            title={row.customer_name ?? ''}
                          >
                            {row.customer_name ?? 'Walk-in'}
                          </span>
                          <span className="block text-[11px] text-muted-foreground">
                            {row.customer_phone ?? '—'}
                            {row.consultant_name ? ` · SC ${row.consultant_name}` : ''}
                          </span>
                        </TableCell>
                        <TableCell className="max-w-48 text-xs">
                          <span className="block truncate text-heading" title={row.vehicle ?? ''}>
                            {row.vehicle ?? '—'}
                          </span>
                          {row.expected_delivery_date ? (
                            <span className="block text-[11px] text-muted-foreground">
                              Delivery {dateOnly(row.expected_delivery_date)}
                            </span>
                          ) : null}
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-xs">
                          <span>{fittedText(row.items_fitted, row.items_total)}</span>
                          {row.items_total > 0 ? (
                            <Progress
                              className="mt-1 h-1 w-20 bg-slate-100"
                              value={Math.min(
                                Math.round((row.items_fitted / row.items_total) * 100),
                                100,
                              )}
                            />
                          ) : null}
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-right text-xs tabular-nums">
                          {rupees(row.value)}
                        </TableCell>
                        <TableCell>
                          <JobStageBadge stage={row.stage} />
                          {row.stage === 'WAITING' ? <BlockerText blockers={row.blockers} /> : null}
                          {row.qc_fail_count > 0 && open ? (
                            <span className="block text-[11px] text-rose-700">
                              QC failed {row.qc_fail_count}×
                            </span>
                          ) : null}
                          {row.close_reason ? (
                            <span
                              className="block max-w-40 truncate text-[11px] text-muted-foreground"
                              title={row.close_reason}
                            >
                              {row.close_reason}
                            </span>
                          ) : null}
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-xs">
                          {row.stage === 'DONE' ? (
                            <span className="text-emerald-700">
                              Done {dateOnly(row.completed_at)}
                            </span>
                          ) : row.due_on ? (
                            <span className={row.overdue ? 'text-rose-700' : 'text-heading'}>
                              {dateOnly(row.due_on)}
                              {row.overdue ? ' · late' : ''}
                            </span>
                          ) : (
                            <span className="text-muted-foreground">No date</span>
                          )}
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
                                aria-label={`Actions for ${row.job_number}`}
                              >
                                <MoreHorizontal className="size-4" />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                              <DropdownMenuItem onClick={() => openJob(row.id)}>
                                Open job
                              </DropdownMenuItem>
                              {open && !row.assigned_user_id ? (
                                <DropdownMenuItem
                                  disabled={work.isPending}
                                  onClick={() =>
                                    work.mutate({
                                      jobId: row.id,
                                      version: row.version,
                                      action: 'TAKE',
                                    })
                                  }
                                >
                                  Take this job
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
                                      jobId: row.id,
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

      {data.is_lead && data.kpis.waiting_approval > 0 ? (
        <p className="flex items-center gap-1.5 text-xs text-amber-800">
          <BadgeCheck className="size-3.5" />
          {data.kpis.waiting_approval}{' '}
          {data.kpis.waiting_approval === 1 ? 'job has an item' : 'jobs have items'} waiting for
          your discount approval. Open the job, Items tab.
        </p>
      ) : null}

      {assignFor ? (
        <AssignAccessoryJobsDialog
          jobs={assignFor}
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
        <TextDialog
          title={`Note on ${noteFor.job_number}`}
          description="Notes are on the job's timeline for the Accessories desk."
          label="Note"
          submitLabel="Add note"
          pending={work.isPending}
          onClose={() => setNoteFor(null)}
          onSubmit={(note) =>
            work.mutate({ jobId: noteFor.id, version: noteFor.version, action: 'NOTE', note })
          }
        />
      ) : null}
      <AccessoryJobSheet jobId={openJobId} onClose={() => openJob(null)} />
    </PageShell>
  );
}
