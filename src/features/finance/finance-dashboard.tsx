'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  BadgeIndianRupee,
  CircleAlert,
  FileWarning,
  Hand,
  Inbox,
  Landmark,
  Percent,
  WalletCards,
} from 'lucide-react';
import Link from 'next/link';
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
  caseStatuses,
  fetchFinanceDashboard,
  rupees,
} from './finance-api';
import { FinanceCaseSheet } from './finance-case-sheet';
import { useInvalidateFinance } from './finance-case-shared';

// Same hue as each status badge, so the donut reads like the case list.
const statusColors: Record<(typeof caseStatuses)[number], string> = {
  DOCUMENTS_PENDING: '#f59e0b',
  APPLICATION_SUBMITTED: '#3b82f6',
  UNDER_REVIEW: '#6366f1',
  QUERY_RAISED: '#f43f5e',
  APPROVED: '#8b5cf6',
  DO_RECEIVED: '#14b8a6',
  DISBURSED: '#10b981',
  REJECTED: '#94a3b8',
  CANCELLED: '#cbd5e1',
};

function monthToDate(): PerformanceDateRange {
  const now = new Date();
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 10);
  return { from: `${local.slice(0, 8)}01`, to: local };
}

export function FinanceDashboard({ spec, role }: { spec: PageSpec; role: string }) {
  const session = useWorkspaceSession();
  const [range, setRange] = useState(monthToDate);
  const [branchId, setBranchId] = useState('');
  const [openCase, setOpenCase] = useState<string | null>(null);
  const invalidate = useInvalidateFinance();
  const query = useQuery({
    queryKey: [
      'finance-dashboard',
      ...workspaceQueryScope(session),
      range.from,
      range.to,
      branchId,
    ],
    queryFn: ({ signal }) => fetchFinanceDashboard({ ...range, branchId }, signal),
    staleTime: DASHBOARD_QUERY_STALE_TIME_MS,
    gcTime: DASHBOARD_QUERY_GC_TIME_MS,
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const cases = `/${role}/finance-cases`;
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
              <SelectTrigger className="h-9 w-48" aria-label="Branch">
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
        <div className={cn('grid gap-2.5', kpiGridColumns(4))}>
          {Array.from({ length: 8 }, (_, index) => (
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
          title="The Finance dashboard could not be loaded"
          description="Try again. If it keeps failing, your Finance permission or branch may have changed."
          reference="GDM-FINANCE-DASHBOARD"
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
      label: data.is_lead ? 'Open cases' : 'My open cases',
      value: String(data.is_lead ? k.open : k.mine_open),
      helper: data.is_lead
        ? `${k.unassigned} not taken yet`
        : `${k.open} open in your branches · ${k.unassigned} not taken`,
      icon: Inbox,
      tone: 'bg-blue-50 text-blue-600',
      href: `${cases}?view=${data.is_lead ? 'ALL' : 'MINE'}`,
    },
    {
      label: 'Needs action now',
      value: String(k.needs_action),
      helper: 'Queries, rejected papers, delivery close',
      icon: CircleAlert,
      tone: 'bg-rose-50 text-rose-600',
      href: `${cases}?view=ATTENTION`,
    },
    {
      label: 'Documents pending',
      value: String(k.documents_pending),
      helper: 'Still collecting papers',
      icon: FileWarning,
      tone: 'bg-amber-50 text-amber-600',
      href: `${cases}?view=DOCUMENTS`,
    },
    {
      label: 'With lenders',
      value: String(k.with_lender),
      helper: `${k.queries} with an open query`,
      icon: Landmark,
      tone: 'bg-indigo-50 text-indigo-600',
      href: `${cases}?view=WITH_LENDER`,
    },
    {
      label: 'Awaiting disbursal',
      value: String(k.awaiting_disbursement),
      helper: `${k.do_received} with the DO in`,
      icon: Hand,
      tone: 'bg-violet-50 text-violet-600',
      href: `${cases}?view=APPROVED`,
    },
    {
      label: 'Disbursed',
      value: rupees(k.disbursed_amount),
      helper: `${k.disbursed_count} loans, ${label}`,
      icon: BadgeIndianRupee,
      tone: 'bg-emerald-50 text-emerald-600',
      href: `${cases}?view=DISBURSED`,
    },
    {
      label: 'Approval rate',
      value: k.approval_rate === null ? '—' : `${k.approval_rate}%`,
      helper:
        k.avg_days_to_disburse === null
          ? 'Of lender decisions in the period'
          : `${k.avg_days_to_disburse} days booking → disbursal`,
      icon: Percent,
      tone: 'bg-cyan-50 text-cyan-600',
    },
    data.is_lead && data.payout
      ? {
          label: 'Payout due',
          value: rupees(Math.max(data.payout.expected - data.payout.received, 0)),
          helper: `${rupees(data.payout.received)} received · ${data.payout.pending_cases} cases waiting`,
          icon: WalletCards,
          tone: 'bg-slate-100 text-slate-600',
        }
      : {
          label: 'Finance penetration',
          value: k.penetration_percent === null ? '—' : `${k.penetration_percent}%`,
          helper: `${k.bookings_with_finance} of ${k.bookings} bookings took a loan`,
          icon: Percent,
          tone: 'bg-slate-100 text-slate-600',
        },
  ];
  const funnelEmpty = data.funnel.every((stage) => stage.value === 0);
  const statusRows = caseStatuses
    .map((status) => ({
      name: caseStatusLabels[status],
      value: data.status_counts[status] ?? 0,
      color: statusColors[status],
    }))
    .filter((row) => row.value > 0);
  const statusData = statusRows.map(({ name, value }) => ({ name, value }));
  const lenders = data.lenders.filter(Boolean).slice(0, 8);
  const dailyQuiet = data.daily.every((row) => row.opened === 0 && row.disbursed === 0);

  return (
    <PageShell>
      {header}
      <KpiGrid metrics={metrics} />

      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title="Needs action now"
          description="Oldest delivery dates first"
          className="xl:col-span-7"
          actionHref={`${cases}?view=ATTENTION`}
          actionLabel="See all"
          flush
        >
          {data.attention.length === 0 ? (
            <EmptyState
              bare
              title="Nothing needs action"
              description="Every open case is moving."
            />
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Case</TableHead>
                    <TableHead>Why</TableHead>
                    <TableHead>Stage</TableHead>
                    <TableHead>Delivery</TableHead>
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
                        {row.expected_delivery_date
                          ? formatDayMonth(row.expected_delivery_date)
                          : '—'}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </SectionCard>
        <SectionCard
          title="Finance funnel"
          description={`Cases opened ${label}`}
          className="xl:col-span-5"
        >
          {funnelEmpty ? (
            <EmptyState bare title="No finance cases opened in this period" />
          ) : (
            <PipelineFunnel
              stages={data.funnel.map((stage) => ({ name: stage.stage, value: stage.value }))}
              valueLabel="Cases"
            />
          )}
        </SectionCard>
      </div>

      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title="Opened and disbursed by day"
          description={label}
          className="xl:col-span-7"
        >
          {dailyQuiet ? (
            <EmptyState bare title="No cases opened or disbursed in this period" />
          ) : (
            <EChart
              kind="line"
              data={data.daily.map((row) => ({
                name: formatDayMonth(row.day),
                value: row.opened,
                secondary: row.disbursed,
              }))}
              seriesNames={['Opened', 'Disbursed']}
              className="h-[280px]"
            />
          )}
        </SectionCard>
        <SectionCard
          title="Where cases are"
          description="All cases in your branches"
          className="xl:col-span-5"
        >
          {statusData.length === 0 ? (
            <EmptyState bare title="No finance cases yet" />
          ) : (
            <EChart
              kind="donut"
              data={statusData}
              colors={statusRows.map((row) => row.color)}
              className="h-[280px]"
            />
          )}
        </SectionCard>
      </div>

      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title="Lenders"
          description={`Applications sent ${label}, with their result so far`}
          className={data.team ? 'xl:col-span-7' : 'xl:col-span-12'}
          actionHref={`/${role}/lenders`}
          actionLabel="All lenders"
        >
          {lenders.length === 0 ? (
            <EmptyState bare title="No applications in this period" />
          ) : (
            <EChart
              kind="bar"
              data={lenders.map((row) => ({ name: row.lender, value: row.submitted }))}
              series={[
                { name: 'Sent', values: lenders.map((row) => row.submitted) },
                { name: 'Approved', values: lenders.map((row) => row.approved) },
                { name: 'Rejected', values: lenders.map((row) => row.rejected) },
              ]}
              colors={['#2563eb', '#22c55e', '#ef4444']}
              className="h-[280px]"
            />
          )}
        </SectionCard>
        {data.team ? (
          <SectionCard
            title="Team load"
            description="Open cases per Finance person"
            className="xl:col-span-5"
            flush
          >
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Person</TableHead>
                    <TableHead className="text-right">Open</TableHead>
                    <TableHead className="text-right">Need action</TableHead>
                    <TableHead className="text-right">Queries</TableHead>
                    <TableHead className="text-right">Disbursed</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.team.map((person) => (
                    <TableRow key={person.user_id} className="hover:bg-slate-50/80">
                      <TableCell className="font-medium text-heading">
                        <Link
                          href={`${cases}?view=ALL&person=${person.user_id}`}
                          className="hover:underline"
                        >
                          {person.name ?? 'Unknown'}
                        </Link>
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{person.open}</TableCell>
                      <TableCell
                        className={cn(
                          'text-right tabular-nums',
                          person.needs_action > 0 && 'text-rose-700',
                        )}
                      >
                        {person.needs_action}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{person.queries}</TableCell>
                      <TableCell className="text-right tabular-nums">{person.disbursed}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </SectionCard>
        ) : null}
      </div>
      <FinanceCaseSheet
        caseId={openCase}
        onClose={() => setOpenCase(null)}
        onChanged={invalidate}
      />
    </PageShell>
  );
}
