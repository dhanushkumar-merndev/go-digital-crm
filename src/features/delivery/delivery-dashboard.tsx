'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  AlarmClock,
  CalendarCheck2,
  CalendarDays,
  CarFront,
  Hand,
  Inbox,
  PackageCheck,
  ShieldAlert,
  ShieldCheck,
  Star,
  Timer,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { PipelineFunnel } from '@/components/charts/pipeline-funnel';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { KpiGrid, kpiGridColumns } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { PerformanceDateRangeSelector } from '@/components/shared/performance-date-range-selector';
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
import { performanceRangeLabel, type PerformanceDateRange } from '@/lib/performance-date-range';
import {
  DASHBOARD_QUERY_GC_TIME_MS,
  DASHBOARD_QUERY_STALE_TIME_MS,
} from '@/lib/query/cache-policy';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import {
  caseStatusLabels,
  caseStatusVariant,
  fetchDeliveryDashboard,
  readinessKeys,
  readinessShort,
  type DeliveryCaseView,
} from './delivery-api';
import { DeliveryCaseSheet } from './delivery-case-sheet';
import { InfoItem, slotLabel } from './delivery-shared';

function monthToDate(): PerformanceDateRange {
  const now = new Date();
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 10);
  return { from: `${local.slice(0, 8)}01`, to: local };
}

export function DeliveryDashboard({ spec, role }: { spec: PageSpec; role: string }) {
  const router = useRouter();
  const session = useWorkspaceSession();
  const [range, setRange] = useState(monthToDate);
  const [branchId, setBranchId] = useState('');
  const [openCase, setOpenCase] = useState<string | null>(null);
  const [hoveredBlocker, setHoveredBlocker] = useState<number | null>(null);
  const query = useQuery({
    queryKey: [
      'delivery-dashboard',
      ...workspaceQueryScope(session),
      range.from,
      range.to,
      branchId,
    ],
    queryFn: ({ signal }) => fetchDeliveryDashboard({ ...range, branchId }, signal),
    staleTime: DASHBOARD_QUERY_STALE_TIME_MS,
    gcTime: DASHBOARD_QUERY_GC_TIME_MS,
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const cases = `/${role}/upcoming-deliveries`;
  const casesView = (view: DeliveryCaseView, extra = '') => `${cases}?view=${view}${extra}`;
  const branches = query.data?.branches ?? [];
  const header = (
    <PageHeader
      spec={{ ...spec, primaryAction: undefined }}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          {branches.length > 1 ? (
            <Select
              value={branchId || 'all'}
              onValueChange={(value) => setBranchId(value === 'all' ? '' : String(value))}
            >
              <SelectTrigger className="h-9 w-48 [&>span]:truncate" aria-label="Branch">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All my branches</SelectItem>
                {branches.map((branch) => (
                  <SelectItem key={branch.id} value={branch.id}>
                    {branch.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}
          <PerformanceDateRangeSelector value={range} onChange={setRange} />
        </div>
      }
    />
  );

  if (query.isPending)
    return (
      <PageShell>
        {header}
        <div className={cn('grid gap-2.5', kpiGridColumns(10), 'xl:grid-cols-5')}>
          {Array.from({ length: 10 }, (_, index) => (
            <Skeleton key={index} className="h-[118px] rounded-xl" />
          ))}
        </div>
        <Skeleton className="h-[360px] rounded-xl" />
      </PageShell>
    );
  if (query.isError || !query.data)
    return (
      <PageShell>
        {header}
        <ErrorState
          title="The Delivery dashboard could not be loaded"
          description="Try again. If it keeps failing, your Delivery permission or branch may have changed."
          reference="GDM-DELIVERY-DASHBOARD"
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      </PageShell>
    );

  const data = query.data;
  const k = data.kpis;
  const label = performanceRangeLabel(range);
  const metrics: Metric[] = [
    {
      label: data.is_lead ? 'Open deliveries' : 'My open deliveries',
      value: String(data.is_lead ? k.open : k.mine_open),
      helper: data.is_lead
        ? `${k.needs_action} need action now`
        : `${k.open} open in your branches`,
      icon: Inbox,
      tone: 'bg-blue-50 text-blue-600',
      href: casesView(data.is_lead ? 'ALL' : 'MINE'),
    },
    {
      label: 'Not taken',
      value: String(k.unassigned),
      helper: 'Waiting for someone to take them',
      icon: Hand,
      tone: 'bg-slate-100 text-slate-600',
      href: casesView('UNASSIGNED'),
    },
    {
      label: 'Today',
      value: String(k.today),
      helper: `${k.today_delivered} already delivered today`,
      icon: CalendarCheck2,
      tone: 'bg-indigo-50 text-indigo-600',
      href: casesView('TODAY'),
    },
    {
      label: 'Tomorrow',
      value: String(k.tomorrow),
      helper: `${k.this_week} slotted this week`,
      icon: CalendarDays,
      tone: 'bg-sky-50 text-sky-600',
      href: `/${role}/delivery-planner`,
    },
    {
      label: 'Ready',
      value: String(k.ready),
      helper: `${k.ready_no_slot} without a slot`,
      icon: ShieldCheck,
      tone: k.ready_no_slot > 0 ? 'bg-amber-50 text-amber-600' : 'bg-teal-50 text-teal-600',
      href: casesView('READY'),
    },
    {
      label: 'Waiting',
      value: String(k.waiting),
      helper: 'Something still blocks the car',
      icon: ShieldAlert,
      tone: 'bg-orange-50 text-orange-600',
      href: casesView('PREPARING'),
    },
    {
      label: 'Past promised date',
      value: String(k.overdue),
      helper: 'Not delivered on the date told',
      icon: AlarmClock,
      tone: k.overdue > 0 ? 'bg-rose-50 text-rose-600' : 'bg-slate-100 text-slate-600',
      href: casesView('ATTENTION'),
    },
    {
      label: 'Delivered',
      value: String(k.delivered_count),
      helper: `Handed over ${label}`,
      icon: PackageCheck,
      tone: 'bg-emerald-50 text-emerald-600',
      href: casesView('DELIVERED'),
    },
    {
      label: 'On time',
      value: k.on_time_pct === null ? '—' : `${k.on_time_pct}%`,
      helper: 'Delivered on or before the promised date',
      icon: Timer,
      tone: 'bg-violet-50 text-violet-600',
    },
    {
      label: 'Booking to delivery',
      value: k.avg_days_to_deliver === null ? '—' : `${k.avg_days_to_deliver} days`,
      helper:
        k.avg_days_ready_to_delivered === null
          ? 'Average for cars delivered'
          : `${k.avg_days_ready_to_delivered} days from ready to delivered`,
      icon: CarFront,
      tone: 'bg-teal-50 text-teal-600',
    },
  ];

  const blockers = readinessKeys
    .map((key) => ({ key, value: data.blocked_by[key] ?? 0 }))
    .filter((row) => row.value > 0);
  const blockerShown = hoveredBlocker === null ? null : (blockers[hoveredBlocker] ?? null);
  const teamMaxOpen = Math.max(1, ...(data.team ?? []).map((person) => person.open));
  const funnelEmpty = data.funnel.every((stage) => stage.value === 0);
  const dailyQuiet = data.daily.every((row) => row.delivered === 0 && row.ready === 0);
  const funnelHref: Record<string, string> = {
    Booked: casesView('ALL'),
    'Car allocated': casesView('PREPARING'),
    Ready: casesView('READY'),
    Delivered: casesView('DELIVERED'),
  };

  return (
    <PageShell>
      {header}
      <KpiGrid metrics={metrics} className="xl:grid-cols-5" />

      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title="Needs action now"
          description="Late or about to be late first"
          className="min-w-0 xl:col-span-7"
          actionHref={casesView('ATTENTION')}
          actionLabel="See all"
          flush
        >
          {data.attention.length === 0 ? (
            <EmptyState bare title="Nothing needs action" description="Every delivery is moving." />
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Delivery</TableHead>
                    <TableHead>Why</TableHead>
                    <TableHead>Stage</TableHead>
                    <TableHead>Promised</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.attention.map((row) => (
                    <TableRow
                      key={row.id}
                      className="cursor-pointer hover:bg-slate-50/80"
                      onClick={() => setOpenCase(row.id)}
                    >
                      <TableCell>
                        <span className="block font-medium text-heading">{row.case_number}</span>
                        <span className="block text-[11px] text-muted-foreground">
                          {row.customer_name} · {row.assigned_user_name ?? 'not taken'}
                        </span>
                      </TableCell>
                      <TableCell className="max-w-56 text-xs text-rose-700">{row.reason}</TableCell>
                      <TableCell>
                        <Badge
                          variant={caseStatusVariant[row.status]}
                          className="rounded px-2 py-0 text-[11px]"
                        >
                          {caseStatusLabels[row.status]}
                        </Badge>
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-xs">
                        {row.promised_date ? formatDayMonth(row.promised_date) : '—'}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </SectionCard>
        <SectionCard
          title="Today and tomorrow"
          description="Booked delivery slots"
          className="min-w-0 xl:col-span-5"
          actionHref={`/${role}/delivery-planner`}
          actionLabel="Planner"
          flush
        >
          {data.upcoming.length === 0 ? (
            <EmptyState bare title="No deliveries slotted for today or tomorrow" />
          ) : (
            <ul className="divide-y divide-slate-100">
              {data.upcoming.map((row) => (
                <li key={row.id}>
                  <button
                    type="button"
                    onClick={() => setOpenCase(row.id)}
                    className="flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left hover:bg-slate-50/80"
                  >
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-medium text-heading">
                        {row.customer_name}
                      </span>
                      <span className="block text-[11px] text-muted-foreground">
                        {row.case_number} · {row.bay_name ?? 'Bay'} ·{' '}
                        {row.assigned_user_name ?? 'not taken'}
                      </span>
                    </span>
                    <span className="shrink-0 text-right">
                      <span className="block text-xs tabular-nums text-heading">
                        {slotLabel(row.slot_start)}
                      </span>
                      <span
                        className={cn(
                          'block text-[11px]',
                          row.ready ? 'text-emerald-700' : 'text-amber-700',
                        )}
                      >
                        {row.ready ? 'Ready' : 'Not ready yet'}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>
      </div>

      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title="What is holding open deliveries"
          description="One car can wait on more than one thing"
          className="min-w-0 xl:col-span-5"
        >
          {blockers.length === 0 ? (
            <EmptyState bare title="Nothing is blocked" />
          ) : (
            <>
              <EChart
                kind="bar"
                data={blockers.map((row) => ({ name: readinessShort[row.key], value: row.value }))}
                series={[{ name: 'Cars', values: blockers.map((row) => row.value) }]}
                colors={['#ea580c']}
                onHoverIndex={setHoveredBlocker}
                className="h-[240px]"
              />
              <p className="mt-1.5 text-center text-[11px] text-muted-foreground">
                {blockerShown
                  ? `${readinessShort[blockerShown.key]}: ${blockerShown.value} car${blockerShown.value === 1 ? '' : 's'} waiting`
                  : 'Click a chip below to open matching deliveries'}
              </p>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {blockers.map((row) => (
                  <Link
                    key={row.key}
                    href={casesView('ALL', `&blocker=${row.key}`)}
                    className="rounded bg-orange-50 px-1.5 py-0.5 text-[11px] text-orange-700 hover:underline"
                  >
                    {readinessShort[row.key]} {row.value}
                  </Link>
                ))}
              </div>
            </>
          )}
        </SectionCard>
        <SectionCard
          title="Readiness funnel"
          description={`Bookings made ${label}`}
          className="min-w-0 xl:col-span-7"
        >
          {funnelEmpty ? (
            <EmptyState bare title="No bookings in this period" />
          ) : (
            <PipelineFunnel
              stages={data.funnel.map((stage) => ({
                name: stage.stage,
                value: stage.value,
                href: funnelHref[stage.stage],
              }))}
              valueLabel="Cars"
              chartClassName="h-[260px]"
            />
          )}
        </SectionCard>
      </div>

      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title="Ready and delivered by day"
          description={label}
          className={data.team ? 'min-w-0 xl:col-span-7' : 'min-w-0 xl:col-span-12'}
        >
          {dailyQuiet ? (
            <EmptyState bare title="Nothing marked ready or delivered in this period" />
          ) : (
            <EChart
              kind="line"
              data={data.daily.map((row) => ({
                name: formatDayMonth(row.day),
                value: row.ready,
                secondary: row.delivered,
              }))}
              seriesNames={['Ready', 'Delivered']}
              className="h-[220px]"
            />
          )}
        </SectionCard>
        {data.team ? (
          <SectionCard
            title="Team load"
            description={`Open deliveries per person · delivered ${label}`}
            className="min-w-0 xl:col-span-5"
            flush
          >
            {data.team.length === 0 ? (
              <EmptyState bare title="No Delivery people in your branches" />
            ) : (
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Person</TableHead>
                      <TableHead className="text-right">Open</TableHead>
                      <TableHead className="text-right">Need action</TableHead>
                      <TableHead className="text-right">Delivered</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.team.map((person) => (
                      <TableRow
                        key={person.user_id}
                        className="cursor-pointer hover:bg-slate-50/80"
                        onClick={() => router.push(casesView('ALL', `&person=${person.user_id}`))}
                      >
                        <TableCell className="font-medium text-heading">{person.name}</TableCell>
                        <TableCell className="text-right tabular-nums">
                          <div className="flex items-center justify-end gap-2">
                            <Progress
                              className="hidden h-1.5 w-14 bg-slate-100 sm:block"
                              value={Math.min(Math.round((person.open / teamMaxOpen) * 100), 100)}
                            />
                            <span>{person.open}</span>
                          </div>
                        </TableCell>
                        <TableCell
                          className={cn(
                            'text-right tabular-nums',
                            person.needs_action > 0 && 'text-rose-700',
                          )}
                        >
                          {person.needs_action}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {person.delivered}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </SectionCard>
        ) : null}
      </div>

      {data.is_lead ? (
        <div className="grid gap-4 xl:grid-cols-12">
          <SectionCard
            title="Allowed before full payment"
            description={`Payment overrides ${label} · Delivery Manager only`}
            className="min-w-0 xl:col-span-7"
            flush
          >
            {(data.overrides ?? []).length === 0 ? (
              <EmptyState bare title="No payment overrides in this period" />
            ) : (
              <ul className="divide-y divide-slate-100">
                {(data.overrides ?? []).map((row) => (
                  <li key={row.id}>
                    <button
                      type="button"
                      onClick={() => setOpenCase(row.id)}
                      className="flex w-full items-start justify-between gap-3 px-4 py-2.5 text-left hover:bg-slate-50/80"
                    >
                      <span className="min-w-0">
                        <span className="block text-sm font-medium text-heading">
                          {row.case_number} · {row.customer_name}
                        </span>
                        <span className="block truncate text-[11px] text-muted-foreground">
                          {row.reason ?? '—'}
                        </span>
                      </span>
                      <span className="shrink-0 text-[11px] text-muted-foreground">
                        {formatDayMonth(row.at)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>
          <SectionCard
            title="Customer feedback"
            description={`Delivered ${label}`}
            className="min-w-0 xl:col-span-5"
            actionHref={`/${role}/feedback`}
            actionLabel="Feedback"
          >
            <div className="space-y-4">
              <div className="grid grid-cols-3 gap-4">
                <InfoItem label="Asked">{data.feedback.requested}</InfoItem>
                <InfoItem label="Answered">{data.feedback.completed}</InfoItem>
                <InfoItem label="Average">
                  <span className="inline-flex items-center gap-1">
                    {data.feedback.average !== null ? (
                      <Star className="size-3.5 fill-amber-400 text-amber-500" />
                    ) : null}
                    {data.feedback.average === null ? '—' : `${data.feedback.average} / 5`}
                  </span>
                </InfoItem>
              </div>
              <div className="space-y-3 border-t border-slate-100 pt-3">
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                    <span>Response rate</span>
                    <span className="font-medium tabular-nums text-heading">
                      {data.feedback.requested > 0
                        ? `${Math.min(Math.round((data.feedback.completed / data.feedback.requested) * 100), 100)}%`
                        : '—'}
                    </span>
                  </div>
                  <Progress
                    className="h-2 bg-slate-100"
                    value={
                      data.feedback.requested > 0
                        ? Math.min(
                            Math.round((data.feedback.completed / data.feedback.requested) * 100),
                            100,
                          )
                        : 0
                    }
                  />
                </div>
                {data.feedback.average !== null ? (
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                      <span>Average rating</span>
                      <span className="font-medium tabular-nums text-heading">
                        {data.feedback.average} / 5
                      </span>
                    </div>
                    <Progress
                      className="h-2 bg-slate-100"
                      value={Math.min(Math.round((data.feedback.average / 5) * 100), 100)}
                    />
                  </div>
                ) : null}
              </div>
            </div>
          </SectionCard>
        </div>
      ) : null}
      <DeliveryCaseSheet caseId={openCase} onClose={() => setOpenCase(null)} />
    </PageShell>
  );
}
