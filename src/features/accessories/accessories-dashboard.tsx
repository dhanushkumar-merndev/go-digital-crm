'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  AlarmClock,
  BadgeCheck,
  CarFront,
  ChevronRight,
  ClipboardCheck,
  Hammer,
  IndianRupee,
  PackageSearch,
  ShoppingBag,
  TriangleAlert,
  Wrench,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { KpiGrid, kpiGridColumns } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Badge } from '@/components/ui/badge';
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
import type { Metric, PageSpec } from '@/lib/domain';
import { formatDayMonth } from '@/lib/format';
import {
  DASHBOARD_QUERY_GC_TIME_MS,
  DASHBOARD_QUERY_STALE_TIME_MS,
} from '@/lib/query/cache-policy';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import { useAccessoryCategoryLabel } from '@/features/inventory/accessory-category-select';
import { fetchAccessoriesDashboard, rupees, type AccessoriesDashboard } from './accessories-api';
import { AccessoryJobSheet } from './accessories-job-sheet';
import { dateOnly } from './accessories-shared';

// The Accessories dashboard (owner plan 2026-12-17): what to fit and what is stuck, what the desk
// sold this month, and for the Manager the team's load and accessories per car by consultant.

export function AccessoriesDashboardPage({ spec, role }: { spec: PageSpec; role: string }) {
  const session = useWorkspaceSession();
  const router = useRouter();
  const categoryLabel = useAccessoryCategoryLabel();
  const [branchId, setBranchId] = useState('');
  const [openJob, setOpenJob] = useState<string | null>(null);
  const [hoveredItem, setHoveredItem] = useState<number | null>(null);
  const dashboard = useQuery({
    queryKey: ['accessories', 'dashboard', ...workspaceQueryScope(session), branchId],
    queryFn: ({ signal }) => fetchAccessoriesDashboard(branchId, signal),
    placeholderData: keepPreviousData,
    staleTime: DASHBOARD_QUERY_STALE_TIME_MS,
    gcTime: DASHBOARD_QUERY_GC_TIME_MS,
    retry: retryRpcRead,
  });
  const jobs = (view: string) => `/${role}/fitting-jobs?view=${view}`;
  const header = (
    <PageHeader
      spec={{ ...spec, primaryAction: undefined }}
      actions={
        dashboard.data && dashboard.data.branches.length > 1 ? (
          <Select
            value={branchId || 'all'}
            onValueChange={(value) => setBranchId(value === 'all' ? '' : String(value))}
          >
            <SelectTrigger
              className="h-9 w-52 bg-white text-xs [&>span]:truncate"
              aria-label="Branch"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All my branches</SelectItem>
              {dashboard.data.branches.map((branch) => (
                <SelectItem key={branch.id} value={branch.id}>
                  {branch.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null
      }
    />
  );
  if (dashboard.isPending)
    return (
      <PageShell>
        {header}
        <div className={cn('grid gap-2.5', kpiGridColumns(5), 'xl:grid-cols-5')}>
          {Array.from({ length: 10 }, (_, index) => (
            <Skeleton key={index} className="h-[118px] rounded-xl" />
          ))}
        </div>
        <Skeleton className="h-80 rounded-xl" />
      </PageShell>
    );
  if (dashboard.isError || !dashboard.data)
    return (
      <PageShell>
        {header}
        <ErrorState
          title="The dashboard could not be loaded"
          description="Try again. If it keeps failing, your Accessories permission or branch may have changed."
          reference="GDM-ACCESSORIES-DASHBOARD"
          onRetry={() => void dashboard.refetch()}
          retrying={dashboard.isFetching}
        />
      </PageShell>
    );
  const data = dashboard.data;
  const k = data.kpis;
  const metrics: Metric[] = [
    {
      label: 'Jobs to fit',
      value: String(k.jobs_open),
      helper: `${k.ready} ready now`,
      icon: Wrench,
      tone: 'bg-blue-50 text-blue-700',
      href: jobs('ALL'),
    },
    {
      label: 'Waiting for the car',
      value: String(k.waiting_car),
      helper: 'Not allocated yet',
      icon: CarFront,
      tone: k.waiting_car > 0 ? 'bg-amber-50 text-amber-700' : 'bg-slate-50 text-slate-600',
      href: jobs('WAITING'),
    },
    {
      label: 'Waiting for parts',
      value: String(k.waiting_parts),
      helper: `${k.low_stock} items low in stock`,
      icon: PackageSearch,
      tone: k.waiting_parts > 0 ? 'bg-orange-50 text-orange-700' : 'bg-slate-50 text-slate-600',
      href: `/${role}/stock?tab=low`,
    },
    {
      label: 'Quality check',
      value: String(k.in_qc),
      helper: `${k.fitted_week} done this week`,
      icon: ClipboardCheck,
      tone: 'bg-violet-50 text-violet-700',
      href: jobs('QC'),
    },
    {
      label: 'Due in 3 days',
      value: String(k.due_soon),
      helper: k.overdue > 0 ? `${k.overdue} overdue` : 'None overdue',
      icon: AlarmClock,
      tone: k.overdue > 0 ? 'bg-rose-50 text-rose-700' : 'bg-teal-50 text-teal-700',
      href: jobs('ALL'),
    },
    {
      label: 'Sales this month',
      value: rupees(k.sales_month),
      helper: `${rupees(k.booking_sales_month)} on cars · ${rupees(k.counter_sales_month)} counter`,
      icon: IndianRupee,
      tone: 'bg-emerald-50 text-emerald-700',
    },
    {
      label: 'Per car',
      value: rupees(k.per_car),
      helper: `${k.delivered_month} cars delivered this month`,
      icon: Hammer,
      tone: 'bg-indigo-50 text-indigo-700',
    },
    {
      label: 'Counter sales',
      value: String(k.counter_count_month),
      helper: 'This month',
      icon: ShoppingBag,
      tone: 'bg-cyan-50 text-cyan-700',
      href: `/${role}/counter-sales?view=MONTH`,
    },
    {
      label: 'Low stock',
      value: String(k.low_stock),
      helper: 'At or under the reorder level',
      icon: TriangleAlert,
      tone: k.low_stock > 0 ? 'bg-amber-50 text-amber-700' : 'bg-slate-50 text-slate-600',
      href: `/${role}/stock?tab=low`,
    },
    {
      label: data.is_lead ? 'For you to approve' : 'Waiting approval',
      value: String(
        k.waiting_approval + k.orders_to_approve + k.sales_to_approve + k.returns_to_approve,
      ),
      helper: `${k.waiting_approval} items · ${k.orders_to_approve} orders · ${k.sales_to_approve} sales · ${k.returns_to_approve} returns`,
      icon: BadgeCheck,
      tone:
        k.waiting_approval + k.orders_to_approve + k.sales_to_approve + k.returns_to_approve > 0
          ? 'bg-amber-50 text-amber-700'
          : 'bg-slate-50 text-slate-600',
    },
  ];

  const openAttention = (row: AccessoriesDashboard['attention'][number]) => {
    if (row.job_id) setOpenJob(row.job_id);
    else if (row.order_id) router.push(`/${role}/stock?tab=orders&order=${row.order_id}`);
    else if (row.sale_id) router.push(`/${role}/counter-sales?view=PENDING&sale=${row.sale_id}`);
  };
  // One line per job, order or sale: a job late and in quality check shows both reasons once,
  // under its most urgent one (the list comes ranked).
  type AttentionRow = AccessoriesDashboard['attention'][number] & { reasons: string[] };
  const attention = data.attention.reduce<AttentionRow[]>((rows, row) => {
    const key = row.job_id ?? row.order_id ?? row.sale_id;
    const found = key
      ? rows.find((item) => (item.job_id ?? item.order_id ?? item.sale_id) === key)
      : null;
    if (found) {
      if (!found.reasons.includes(row.label)) found.reasons.push(row.label);
    } else rows.push({ ...row, reasons: [row.label] });
    return rows;
  }, []);
  const salesQuiet = data.sales_by_week.every((row) => row.booking === 0 && row.counter === 0);
  const weekBookingTotal = data.sales_by_week.reduce((sum, row) => sum + row.booking, 0);
  const weekCounterTotal = data.sales_by_week.reduce((sum, row) => sum + row.counter, 0);
  const categoryPalette = [
    '#2563eb',
    '#0ea5e9',
    '#14b8a6',
    '#f59e0b',
    '#ef4444',
    '#8b5cf6',
    '#22c55e',
    '#ec4899',
  ];
  const categoryRows = [...data.by_category].sort((a, b) => b.value - a.value);
  const categoryTotal = categoryRows.reduce((sum, row) => sum + row.value, 0);
  const categoryMax = Math.max(1, ...categoryRows.map((row) => row.value));
  const categoryColors = categoryRows.map(
    (_, index) => categoryPalette[index % categoryPalette.length],
  );
  const topShown = hoveredItem === null ? null : (data.top_items[hoveredItem] ?? null);
  const teamMaxOpen = Math.max(1, ...(data.team ?? []).map((person) => person.open_jobs));
  const maxPerCar = Math.max(1, ...(data.per_car_by_consultant ?? []).map((row) => row.per_car));
  const kindMeta: Record<
    AccessoriesDashboard['attention'][number]['kind'],
    { label: string; variant: 'rose' | 'warning' | 'violet' | 'teal' | 'info' }
  > = {
    OVERDUE: { label: 'Overdue', variant: 'rose' },
    APPROVAL: { label: 'Approval', variant: 'warning' },
    QC: { label: 'QC', variant: 'violet' },
    READY: { label: 'Ready', variant: 'teal' },
    ORDER: { label: 'Order', variant: 'info' },
    SALE: { label: 'Sale', variant: 'warning' },
  };

  return (
    <PageShell>
      {header}
      <KpiGrid metrics={metrics} className="xl:grid-cols-5" />

      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title="Needs action now"
          description="Approvals, late fittings, quality checks and cars ready to fit"
          className="min-w-0 xl:col-span-7"
          actionHref={jobs(data.is_lead ? 'UNTAKEN' : 'MINE')}
          actionLabel="Fitting jobs"
          flush
        >
          {attention.length === 0 ? (
            <EmptyState bare title="Nothing needs action" description="Every job is moving." />
          ) : (
            <ul className="divide-y divide-slate-100">
              {attention.map((row, index) => (
                <li key={`${row.kind}:${row.job_id ?? row.order_id ?? row.sale_id ?? index}`}>
                  <button
                    type="button"
                    onClick={() => openAttention(row)}
                    className="group flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left hover:bg-slate-50/80"
                  >
                    <span className="min-w-0">
                      <span className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium text-heading">
                          {row.job_number ?? row.po_number ?? row.sale_number}
                        </span>
                        <Badge
                          variant={kindMeta[row.kind].variant}
                          className="shrink-0 rounded px-1.5 py-0 text-[10px]"
                        >
                          {kindMeta[row.kind].label}
                        </Badge>
                      </span>
                      <span
                        className={cn(
                          'mt-0.5 block truncate text-[11px]',
                          row.kind === 'OVERDUE' ? 'text-rose-700' : 'text-muted-foreground',
                        )}
                      >
                        {row.reasons.join(' · ')}
                      </span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5 text-xs tabular-nums text-heading">
                      {row.due_on ? dateOnly(row.due_on) : ''}
                      <ChevronRight className="size-3.5 text-slate-300 transition-colors group-hover:text-slate-600" />
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>
        <SectionCard
          title="Sales by category"
          description="This month, on cars and at the counter"
          className="min-w-0 xl:col-span-5"
          action={
            categoryTotal > 0 ? (
              <span className="text-xs font-semibold tabular-nums text-heading">
                Total {rupees(categoryTotal)}
              </span>
            ) : undefined
          }
        >
          {categoryRows.length === 0 ? (
            <EmptyState bare title="Nothing sold this month yet" />
          ) : (
            <div>
              <EChart
                kind="donut"
                hideLegend
                colors={categoryColors}
                data={categoryRows.map((row) => ({
                  name: categoryLabel(row.category),
                  value: Math.round(row.value),
                }))}
                className="h-[185px]"
              />
              <ul className="mt-3 space-y-2 border-t border-slate-100 pt-3">
                {categoryRows.map((row, index) => {
                  const pct = categoryTotal > 0 ? Math.round((row.value / categoryTotal) * 100) : 0;
                  return (
                    <li key={row.category} className="space-y-1 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex min-w-0 items-center gap-2 text-heading">
                          <span
                            className="size-2 shrink-0 rounded-full"
                            style={{ backgroundColor: categoryColors[index] }}
                          />
                          <span className="truncate font-medium">
                            {categoryLabel(row.category)}
                          </span>
                        </span>
                        <span className="shrink-0 tabular-nums text-muted-foreground">
                          <span className="font-medium text-heading">{rupees(row.value)}</span> ·{' '}
                          {pct}%
                        </span>
                      </div>
                      <Progress
                        className="h-1 bg-slate-100"
                        value={Math.min(Math.round((row.value / categoryMax) * 100), 100)}
                      />
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </SectionCard>
      </div>

      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title="Sales by week"
          description="Fitted on booked cars and sold at the counter, last 8 weeks"
          className="min-w-0 xl:col-span-7"
          action={
            !salesQuiet ? (
              <span className="text-[11px] tabular-nums text-muted-foreground">
                On cars {rupees(weekBookingTotal)} · Counter {rupees(weekCounterTotal)}
              </span>
            ) : undefined
          }
        >
          {salesQuiet ? (
            <EmptyState bare title="No accessory sales in the last 8 weeks" />
          ) : (
            <EChart
              kind="line"
              data={data.sales_by_week.map((row) => ({
                name: formatDayMonth(row.week),
                value: Math.round(row.booking),
                secondary: Math.round(row.counter),
              }))}
              seriesNames={['On cars', 'Counter']}
              className="h-[220px]"
            />
          )}
        </SectionCard>
        <SectionCard
          title="Top items"
          description="This month, by value"
          className="min-w-0 xl:col-span-5"
        >
          {data.top_items.length === 0 ? (
            <EmptyState bare title="Nothing sold this month yet" />
          ) : (
            <>
              <EChart
                kind="bar"
                data={data.top_items.map((row) => ({
                  name: row.name,
                  value: Math.round(row.value),
                }))}
                onHoverIndex={setHoveredItem}
                className="h-[205px]"
              />
              <p className="mt-1.5 text-center text-[11px] text-muted-foreground">
                {topShown
                  ? `${topShown.name}: ${rupees(topShown.value)} · ${topShown.units} units`
                  : 'Point at a bar to see units sold'}
              </p>
            </>
          )}
        </SectionCard>
      </div>

      {data.is_lead ? (
        <div className="grid gap-4 xl:grid-cols-12">
          <SectionCard
            title="Team load"
            description="Open jobs and jobs done this month"
            className="min-w-0 xl:col-span-5"
            flush
          >
            {(data.team ?? []).length === 0 ? (
              <EmptyState bare title="No Accessories people in your branches" />
            ) : (
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Person</TableHead>
                      <TableHead className="text-right">Open</TableHead>
                      <TableHead className="text-right">Done this month</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(data.team ?? []).map((person) => (
                      <TableRow
                        key={person.id}
                        className="cursor-pointer hover:bg-slate-50/80"
                        onClick={() => router.push(`${jobs('ALL')}&person=${person.id}`)}
                      >
                        <TableCell className="font-medium text-heading">{person.name}</TableCell>
                        <TableCell className="text-right tabular-nums">
                          <div className="flex items-center justify-end gap-2">
                            <Progress
                              className="hidden h-1.5 w-12 bg-slate-100 sm:block"
                              value={Math.min(
                                Math.round((person.open_jobs / teamMaxOpen) * 100),
                                100,
                              )}
                            />
                            <span>{person.open_jobs}</span>
                          </div>
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {person.fitted_month}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </SectionCard>
          <SectionCard
            title="Accessories per car by Sales Consultant"
            description="Cars delivered this month"
            className="min-w-0 xl:col-span-7"
            flush
          >
            {(data.per_car_by_consultant ?? []).length === 0 ? (
              <EmptyState bare title="No cars delivered this month yet" />
            ) : (
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Sales Consultant</TableHead>
                      <TableHead className="text-right">Cars</TableHead>
                      <TableHead className="text-right">Accessories</TableHead>
                      <TableHead className="text-right">Per car</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(data.per_car_by_consultant ?? []).map((row) => (
                      <TableRow key={row.name} className="hover:bg-slate-50/80">
                        <TableCell className="font-medium text-heading">{row.name}</TableCell>
                        <TableCell className="text-right tabular-nums">{row.delivered}</TableCell>
                        <TableCell className="text-right tabular-nums">
                          {rupees(row.value)}
                        </TableCell>
                        <TableCell className="text-right font-medium tabular-nums">
                          <div className="flex items-center justify-end gap-2">
                            <Progress
                              className="hidden h-1.5 w-14 bg-slate-100 sm:block"
                              value={Math.min(Math.round((row.per_car / maxPerCar) * 100), 100)}
                            />
                            <span>{rupees(row.per_car)}</span>
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </SectionCard>
        </div>
      ) : null}
      <AccessoryJobSheet jobId={openJob} onClose={() => setOpenJob(null)} />
    </PageShell>
  );
}
