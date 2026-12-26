'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  AlarmClock,
  Building2,
  CalendarClock,
  CalendarX2,
  CheckCircle2,
  ExternalLink,
  Gauge,
  ThumbsUp,
  MessageSquareHeart,
  MessageSquareWarning,
  PhoneOff,
  UserRound,
} from 'lucide-react';
import Link from 'next/link';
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
import {
  csiPercent,
  fetchCustomerRelationshipDashboard,
  npsLabel,
} from './customer-relationship-api';
import { CareCallSheet } from './care-call-sheet';
import { CareCaseSheet } from './care-case-sheet';

// Customer Relationship dashboard (owner plan 2026-12-16): calls to make today, complaints and
// their deadlines, the CSI score (average of the 1–10 scores on the calls after delivery, as a
// percent), feedback and Google reviews. The Manager also sees team load and CSI by branch and
// Sales Consultant.

export function CareDashboard({ spec, role }: { spec: PageSpec; role: string }) {
  const session = useWorkspaceSession();
  const router = useRouter();
  const [branchId, setBranchId] = useState('');
  const [openCall, setOpenCall] = useState<string | null>(null);
  const [openCase, setOpenCase] = useState<string | null>(null);
  const [hoveredDept, setHoveredDept] = useState<number | null>(null);
  const dashboard = useQuery({
    queryKey: ['care-dashboard', ...workspaceQueryScope(session), branchId],
    queryFn: ({ signal }) => fetchCustomerRelationshipDashboard(branchId || null, signal),
    placeholderData: keepPreviousData,
    staleTime: DASHBOARD_QUERY_STALE_TIME_MS,
    gcTime: DASHBOARD_QUERY_GC_TIME_MS,
    retry: retryRpcRead,
  });
  const calls = (view: string, extra = '') => `/${role}/follow-ups?view=${view}${extra}`;
  const cases = (view: string, extra = '') => `/${role}/customer-cases?view=${view}${extra}`;
  const branches = dashboard.data?.branches ?? [];
  const header = (
    <PageHeader
      spec={{ ...spec, primaryAction: undefined }}
      actions={
        branches.length > 1 ? (
          <Select
            value={branchId || 'all'}
            onValueChange={(value) => setBranchId(value === 'all' ? '' : value)}
          >
            <SelectTrigger
              className="h-9 w-48 bg-white text-xs [&>span]:truncate"
              aria-label="Branch"
            >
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
        ) : null
      }
    />
  );
  if (dashboard.isPending)
    return (
      <PageShell>
        {header}
        <div className={cn('grid gap-2.5', kpiGridColumns(5))}>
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
          description="Try again. If it keeps failing, your Customer Relationship permission or branch may have changed."
          reference="GDM-CARE-DASHBOARD"
          onRetry={() => void dashboard.refetch()}
          retrying={dashboard.isFetching}
        />
      </PageShell>
    );
  const data = dashboard.data;
  const k = data.kpis;
  const csi = csiPercent(k.csi_month);
  const csiLast = csiPercent(k.csi_last_month);
  const metrics: Metric[] = [
    {
      label: 'Calls due today',
      value: String(k.calls_today),
      helper: `${k.my_calls} on you`,
      icon: CalendarClock,
      tone: 'bg-blue-50 text-blue-600',
      href: calls('TODAY'),
    },
    {
      label: 'Calls overdue',
      value: String(k.calls_overdue),
      helper: `${k.calls_not_taken} not taken`,
      icon: CalendarX2,
      tone: k.calls_overdue > 0 ? 'bg-rose-50 text-rose-600' : 'bg-slate-100 text-slate-600',
      href: calls('OVERDUE'),
    },
    {
      label: 'Complaints open',
      value: String(k.complaints_open),
      helper: `${k.cases_open} cases open in all`,
      icon: MessageSquareWarning,
      tone: k.complaints_open > 0 ? 'bg-amber-50 text-amber-600' : 'bg-slate-100 text-slate-600',
      href: cases('OPEN'),
    },
    {
      label: 'Past deadline',
      value: String(k.past_deadline),
      helper: 'Open after the deadline',
      icon: AlarmClock,
      tone: k.past_deadline > 0 ? 'bg-rose-50 text-rose-600' : 'bg-slate-100 text-slate-600',
      href: cases('PAST_DEADLINE'),
    },
    {
      label: 'With departments',
      value: String(k.with_department),
      helper: 'Waiting for their reply',
      icon: Building2,
      tone: 'bg-violet-50 text-violet-600',
      href: cases('WITH_DEPARTMENT'),
    },
    {
      label: 'Resolved this week',
      value: String(k.resolved_week),
      helper: 'Customer satisfied',
      icon: CheckCircle2,
      tone: 'bg-emerald-50 text-emerald-600',
      href: cases('RESOLVED'),
    },
    {
      label: 'CSI this month',
      value: csi == null ? '—' : `${csi}%`,
      helper:
        csiLast == null
          ? 'Average call score × 10'
          : `Last month ${csiLast}%${csi != null ? ` (${csi >= csiLast ? '+' : ''}${csi - csiLast})` : ''}`,
      icon: Gauge,
      tone: csi != null && csi < 70 ? 'bg-rose-50 text-rose-600' : 'bg-teal-50 text-teal-600',
    },
    {
      label: 'NPS this month',
      value: npsLabel(k.nps_month),
      helper:
        k.nps_last_month == null
          ? '% scoring 9–10 less % scoring 0–6'
          : `Last month ${npsLabel(k.nps_last_month)}`,
      icon: ThumbsUp,
      tone:
        k.nps_month != null && k.nps_month < 0
          ? 'bg-rose-50 text-rose-600'
          : 'bg-emerald-50 text-emerald-600',
    },
    {
      label: 'Feedback received',
      value:
        k.feedback_sent_month > 0
          ? `${Math.round((k.feedback_received_month / k.feedback_sent_month) * 100)}%`
          : '—',
      helper: `${k.feedback_received_month} of ${k.feedback_sent_month} links this month`,
      icon: MessageSquareHeart,
      tone: 'bg-blue-50 text-blue-600',
      href: `/${role}/feedback?view=RECEIVED`,
    },
    {
      label: 'Google reviews',
      value: String(k.reviews_sent_month),
      helper: 'Opened the review page, this month',
      icon: ExternalLink,
      tone: 'bg-teal-50 text-teal-600',
      href: `/${role}/feedback?view=REVIEWS`,
    },
    {
      label: 'Could not reach',
      value: String(k.unreachable_month),
      helper: 'Calls given up, this month',
      icon: PhoneOff,
      tone: 'bg-slate-100 text-slate-600',
    },
  ];
  const trendEmpty = data.score_trend.every((row) => row.calls === 0);
  const outcomes = [
    { name: 'Satisfied', value: data.call_outcomes.spoke - data.call_outcomes.unhappy },
    { name: 'Not satisfied', value: data.call_outcomes.unhappy },
    { name: 'Could not reach', value: data.call_outcomes.unreachable },
    { name: 'Skipped', value: data.call_outcomes.skipped },
  ].filter((item) => item.value > 0);
  const deptShown = hoveredDept === null ? null : (data.by_department[hoveredDept] ?? null);
  const scoredMonth = k.promoters_month + k.passives_month + k.detractors_month;
  const npsBands = [
    { label: 'Promoters (9–10)', value: k.promoters_month, tone: 'bg-emerald-500' },
    { label: 'Passives (7–8)', value: k.passives_month, tone: 'bg-amber-400' },
    { label: 'Detractors (0–6)', value: k.detractors_month, tone: 'bg-rose-500' },
  ];
  const teamMaxLoad = Math.max(
    1,
    ...(data.team ?? []).map((person) => person.calls_due + person.open_cases),
  );

  return (
    <PageShell>
      {header}
      <KpiGrid metrics={metrics} className="xl:grid-cols-6" />

      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title="Needs action now"
          description="Cases past or near their deadline, department replies, overdue calls"
          className="min-w-0 xl:col-span-7"
          actionHref={cases('ATTENTION')}
          actionLabel="See all"
          flush
        >
          {data.attention.length === 0 ? (
            <EmptyState
              bare
              title="Nothing needs action"
              description="Every customer is looked after."
            />
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>What</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead>Why</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.attention.map((row) => (
                    <TableRow
                      key={`${row.kind}:${row.id}`}
                      className="cursor-pointer hover:bg-slate-50/80"
                      onClick={() =>
                        row.kind === 'call' ? setOpenCall(row.id) : setOpenCase(row.id)
                      }
                    >
                      <TableCell>
                        <span className="block font-medium text-heading">{row.number}</span>
                        <span className="block max-w-72 truncate text-[11px] text-muted-foreground">
                          {row.customer_name ? `${row.customer_name} · ` : ''}
                          {row.title}
                        </span>
                      </TableCell>
                      <TableCell>
                        <Badge
                          variant={row.kind === 'call' ? 'info' : 'warning'}
                          className="rounded px-1.5 py-0 text-[10px]"
                        >
                          {row.kind === 'call' ? 'Call' : 'Case'}
                        </Badge>
                      </TableCell>
                      <TableCell className="max-w-64 text-xs text-rose-700">{row.reason}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </SectionCard>
        <SectionCard
          title="Complaints by department"
          description="This month · open now in darker colour"
          className="min-w-0 xl:col-span-5"
        >
          {data.by_department.length === 0 ? (
            <EmptyState bare title="No complaint sent to a department this month" />
          ) : (
            <>
              <EChart
                kind="bar"
                data={data.by_department.map((row) => ({ name: row.label, value: row.total }))}
                series={[
                  { name: 'This month', values: data.by_department.map((row) => row.total) },
                  { name: 'Open now', values: data.by_department.map((row) => row.open) },
                ]}
                colors={['#a5b4fc', '#4f46e5']}
                onHoverIndex={setHoveredDept}
                className="h-[220px]"
              />
              <p className="mt-1.5 text-center text-[11px] text-muted-foreground">
                {deptShown
                  ? `${deptShown.label}: ${deptShown.total} this month · ${deptShown.open} open now`
                  : 'Click a department chip below to filter Customer Cases'}
              </p>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {data.by_department.map((row) => (
                  <Link
                    key={row.department}
                    href={cases('ALL', `&department=${row.department}`)}
                    className="rounded bg-indigo-50 px-1.5 py-0.5 text-[11px] text-indigo-700 hover:underline"
                  >
                    {row.label} {row.open} open
                  </Link>
                ))}
              </div>
            </>
          )}
        </SectionCard>
      </div>

      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title="Customer score by week"
          description="Average 1–10 score on the calls after delivery"
          className="min-w-0 xl:col-span-7"
        >
          {trendEmpty ? (
            <EmptyState bare title="No calls with a score yet" />
          ) : (
            <EChart
              kind="line"
              data={data.score_trend.map((row) => ({
                name: formatDayMonth(row.week),
                value: row.score ?? 0,
                secondary: row.calls,
              }))}
              seriesNames={['Average score', 'Calls']}
              className="h-[240px]"
            />
          )}
        </SectionCard>
        <SectionCard
          title="Call outcomes"
          description="This month"
          className="min-w-0 xl:col-span-5"
        >
          {outcomes.length === 0 ? (
            <EmptyState bare title="No calls finished this month" />
          ) : (
            <EChart
              kind="donut"
              data={outcomes}
              colors={['#10b981', '#f43f5e', '#94a3b8', '#cbd5e1']}
              className="h-[240px]"
            />
          )}
        </SectionCard>
      </div>

      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title="Why complaints happen"
          description="Root cause of complaints resolved or closed in the last 90 days"
          className="min-w-0 xl:col-span-7"
        >
          {data.root_causes.length === 0 ? (
            <EmptyState
              bare
              title="No root causes yet"
              description="The root cause is asked when a complaint is resolved."
            />
          ) : (
            <EChart
              kind="bar"
              data={data.root_causes.map((row) => ({ name: row.label, value: row.total }))}
              colors={['#f59e0b']}
              className="h-[240px]"
            />
          )}
        </SectionCard>
        <SectionCard
          title="Net Promoter Score"
          description="Calls after delivery this month"
          className="min-w-0 xl:col-span-5"
        >
          {scoredMonth === 0 ? (
            <EmptyState bare title="No calls with a score this month" />
          ) : (
            <div className="space-y-4">
              <div className="flex items-baseline gap-2">
                <span
                  className={cn(
                    'text-3xl font-semibold tabular-nums',
                    k.nps_month != null && k.nps_month < 0 ? 'text-rose-700' : 'text-emerald-700',
                  )}
                >
                  {npsLabel(k.nps_month)}
                </span>
                <span className="text-xs text-muted-foreground">
                  from {scoredMonth} scored {scoredMonth === 1 ? 'call' : 'calls'}
                </span>
              </div>
              <div className="flex h-2.5 overflow-hidden rounded-full bg-slate-100">
                {npsBands.map((band) =>
                  band.value > 0 ? (
                    <div
                      key={band.label}
                      className={band.tone}
                      style={{ width: `${(band.value / scoredMonth) * 100}%` }}
                    />
                  ) : null,
                )}
              </div>
              <ul className="space-y-1.5 text-sm">
                {npsBands.map((band) => (
                  <li key={band.label} className="flex items-center justify-between gap-3">
                    <span className="flex items-center gap-2 text-slate-700">
                      <span className={cn('size-2.5 rounded-sm', band.tone)} />
                      {band.label}
                    </span>
                    <span className="tabular-nums text-heading">
                      {band.value}{' '}
                      <span className="text-xs text-muted-foreground">
                        ({Math.round((band.value / scoredMonth) * 100)}%)
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </SectionCard>
      </div>

      {data.is_lead ? (
        <div className="grid gap-4 xl:grid-cols-12">
          <SectionCard
            title="Team load"
            description="Calls due and open cases per person"
            className="min-w-0 xl:col-span-6"
            flush
          >
            {(data.team ?? []).length === 0 ? (
              <EmptyState bare title="No Customer Relationship people in your branches" />
            ) : (
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Person</TableHead>
                      <TableHead className="text-right">Calls due</TableHead>
                      <TableHead className="text-right">Calls this month</TableHead>
                      <TableHead className="text-right">Open cases</TableHead>
                      <TableHead className="text-right">Past deadline</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(data.team ?? []).map((person) => {
                      const load = person.calls_due + person.open_cases;
                      return (
                        <TableRow
                          key={person.id}
                          className="cursor-pointer hover:bg-slate-50/80"
                          onClick={() => router.push(cases('OPEN', `&person=${person.id}`))}
                        >
                          <TableCell className="font-medium text-heading">
                            <UserRound className="mr-1.5 inline size-3.5 text-muted-foreground" />
                            {person.name}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">
                            <div className="flex items-center justify-end gap-2">
                              <Progress
                                className="hidden h-1.5 w-12 bg-slate-100 sm:block"
                                value={Math.min(Math.round((load / teamMaxLoad) * 100), 100)}
                              />
                              <span>{person.calls_due}</span>
                            </div>
                          </TableCell>
                          <TableCell className="text-right tabular-nums">
                            {person.calls_done_month}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">
                            {person.open_cases}
                          </TableCell>
                          <TableCell
                            className={cn(
                              'text-right tabular-nums',
                              person.past_deadline > 0 && 'font-medium text-rose-700',
                            )}
                          >
                            {person.past_deadline}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            )}
          </SectionCard>
          <SectionCard
            title="CSI by showroom and Sales Consultant"
            description="Calls after delivery, last 90 days"
            className="min-w-0 xl:col-span-6"
            flush
          >
            {(data.csi_by_branch ?? []).length === 0 &&
            (data.csi_by_consultant ?? []).length === 0 ? (
              <EmptyState bare title="No scored calls yet" />
            ) : (
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Showroom / consultant</TableHead>
                      <TableHead className="text-right">Calls</TableHead>
                      <TableHead className="text-right">CSI</TableHead>
                      <TableHead className="text-right">NPS</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {[
                      ...(data.csi_by_branch ?? []).map((row) => ({ ...row, branch: true })),
                      ...(data.csi_by_consultant ?? []).map((row) => ({ ...row, branch: false })),
                    ].map((row) => {
                      const value = csiPercent(row.score);
                      return (
                        <TableRow
                          key={`${row.branch ? 'b' : 'c'}:${row.name}`}
                          className={cn(row.branch && 'bg-slate-50/70')}
                        >
                          <TableCell
                            className={cn(
                              row.branch ? 'font-medium text-heading' : 'pl-8 text-slate-700',
                            )}
                          >
                            {row.branch ? (
                              <Building2 className="mr-1.5 inline size-3.5 text-muted-foreground" />
                            ) : null}
                            {row.name}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">{row.calls}</TableCell>
                          <TableCell className="text-right tabular-nums">
                            <div className="flex items-center justify-end gap-2">
                              {value != null ? (
                                <Progress
                                  className="hidden h-1.5 w-16 bg-slate-100 sm:block"
                                  value={Math.min(value, 100)}
                                />
                              ) : null}
                              <span
                                className={cn(
                                  'w-10 text-right font-medium',
                                  value != null && value < 70
                                    ? 'text-rose-700'
                                    : 'text-emerald-700',
                                )}
                              >
                                {value == null ? '—' : `${value}%`}
                              </span>
                            </div>
                          </TableCell>
                          <TableCell
                            className={cn(
                              'text-right tabular-nums',
                              row.nps != null && row.nps < 0 ? 'text-rose-700' : 'text-slate-700',
                            )}
                          >
                            {npsLabel(row.nps)}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            )}
          </SectionCard>
        </div>
      ) : null}
      <CareCallSheet callId={openCall} onClose={() => setOpenCall(null)} />
      <CareCaseSheet caseId={openCase} onClose={() => setOpenCase(null)} />
    </PageShell>
  );
}
