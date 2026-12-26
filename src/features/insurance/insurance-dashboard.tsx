'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  BadgeIndianRupee,
  CalendarClock,
  CircleAlert,
  FileSearch,
  Hand,
  Inbox,
  MessageSquareQuote,
  Percent,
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
  fetchInsuranceDashboard,
  rupees,
  type InsuranceCaseView,
} from './insurance-api';
import { InsuranceCaseSheet } from './insurance-case-sheet';
import { InfoItem, useInvalidateInsurance } from './insurance-case-shared';

function monthToDate(): PerformanceDateRange {
  const now = new Date();
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 10);
  return { from: `${local.slice(0, 8)}01`, to: local };
}

export function InsuranceDashboard({ spec, role }: { spec: PageSpec; role: string }) {
  const session = useWorkspaceSession();
  const [range, setRange] = useState(monthToDate);
  const [branchId, setBranchId] = useState('');
  const [openCase, setOpenCase] = useState<string | null>(null);
  const [hoveredInsurer, setHoveredInsurer] = useState<number | null>(null);
  const invalidate = useInvalidateInsurance();
  const query = useQuery({
    queryKey: [
      'insurance-dashboard',
      ...workspaceQueryScope(session),
      range.from,
      range.to,
      branchId,
    ],
    queryFn: ({ signal }) => fetchInsuranceDashboard({ ...range, branchId }, signal),
    staleTime: DASHBOARD_QUERY_STALE_TIME_MS,
    gcTime: DASHBOARD_QUERY_GC_TIME_MS,
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const cases = `/${role}/insurance-cases`;
  const casesView = (view: InsuranceCaseView) => `${cases}?view=${view}`;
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
          title="The Insurance dashboard could not be loaded"
          description="Try again. If it keeps failing, your Insurance permission or branch may have changed."
          reference="GDM-INSURANCE-DASHBOARD"
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      </PageShell>
    );

  const data = query.data;
  const k = data.kpis;
  const label = performanceRangeLabel(range);
  const openCard: Metric = {
    label: data.is_lead ? 'Open cases' : 'My open cases',
    value: String(data.is_lead ? k.open : k.mine_open),
    helper: data.is_lead
      ? `${k.needs_action} need action now`
      : `${k.open} open in your branches · ${k.unassigned} not taken`,
    icon: Inbox,
    tone: 'bg-blue-50 text-blue-600',
    href: casesView(data.is_lead ? 'ALL' : 'MINE'),
  };
  const notTakenCard: Metric = {
    label: 'Not taken',
    value: String(k.unassigned),
    helper: 'Waiting for someone to take them',
    icon: Hand,
    tone: 'bg-slate-100 text-slate-600',
    href: casesView('UNASSIGNED'),
  };
  const workCards: Metric[] = [
    {
      label: 'Quotes to get',
      value: String(k.quotes_to_send),
      helper: 'Get quotes from insurers and share them',
      icon: FileSearch,
      tone: 'bg-amber-50 text-amber-600',
      href: casesView('QUOTES'),
    },
    {
      label: 'Waiting on customer',
      value: String(k.waiting_customer),
      helper: 'Quotes shared, no choice yet',
      icon: MessageSquareQuote,
      tone: 'bg-indigo-50 text-indigo-600',
      href: casesView('WAITING'),
    },
    {
      label: 'Due before delivery',
      value: String(k.due_before_delivery),
      helper: 'Not insured and delivery is close',
      icon: CircleAlert,
      tone: k.due_before_delivery > 0 ? 'bg-rose-50 text-rose-600' : 'bg-slate-100 text-slate-600',
      href: casesView('ATTENTION'),
    },
    {
      label: 'Issued',
      value: String(k.issued_count),
      helper: `${rupees(k.issued_premium)} premium, ${label}`,
      icon: BadgeIndianRupee,
      tone: 'bg-emerald-50 text-emerald-600',
      href: casesView('ISSUED'),
    },
    {
      label: 'Renewals due',
      value: String(k.renewals_due),
      helper: 'Own-damage covers ending in 30 days',
      icon: CalendarClock,
      tone: 'bg-violet-50 text-violet-600',
      href: `/${role}/renewals`,
    },
  ];
  const metrics: Metric[] = data.is_lead
    ? [
        openCard,
        notTakenCard,
        ...workCards,
        {
          label: 'Dealer-insured',
          value: k.dealer_insured_percent === null ? '—' : `${k.dealer_insured_percent}%`,
          helper: `${k.own_policy_count} brought their own policy`,
          icon: Percent,
          tone: 'bg-cyan-50 text-cyan-600',
          href: casesView('OWN'),
        },
      ]
    : [openCard, ...workCards];

  const funnelEmpty = data.funnel.every((stage) => stage.value === 0);
  const dailyQuiet = data.daily.every((row) => row.opened === 0 && row.issued === 0);
  const insurers = data.insurers.slice(0, 8);
  const insurerShown = hoveredInsurer === null ? null : (insurers[hoveredInsurer] ?? null);
  const insurerPremium = insurers.reduce((sum, row) => sum + row.premium, 0);
  const addons = data.addons
    .filter((row) => row.policies > 0)
    .map((row) => ({ name: row.name, value: row.policies }));

  return (
    <PageShell>
      {header}
      <KpiGrid metrics={metrics} className={metrics.length === 8 ? 'xl:grid-cols-4' : undefined} />

      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title="Needs action now"
          description="Oldest delivery dates first"
          className="min-w-0 xl:col-span-7"
          actionHref={casesView('ATTENTION')}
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
        <div className="flex flex-col gap-4 min-w-0 xl:col-span-5">
          <SectionCard title="Opened and issued by day" description={label} className="flex-1">
            {dailyQuiet ? (
              <EmptyState bare title="No cases opened or policies issued in this period" />
            ) : (
              <EChart
                kind="line"
                data={data.daily.map((row) => ({
                  name: formatDayMonth(row.day),
                  value: row.opened,
                  secondary: row.issued,
                }))}
                seriesNames={['Opened', 'Issued']}
                className="h-[195px]"
              />
            )}
          </SectionCard>
          <SectionCard
            title="Add-on take-up"
            description={`Policies issued ${label} with each add-on`}
            className="flex-1"
          >
            {addons.length === 0 ? (
              <EmptyState bare title="No add-ons sold in this period" />
            ) : (
              <EChart kind="donut" data={addons} className="h-[195px]" />
            )}
          </SectionCard>
        </div>
      </div>

      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title="Insurance funnel"
          description={`Cases opened ${label}`}
          className="min-w-0 xl:col-span-6"
        >
          {funnelEmpty ? (
            <EmptyState bare title="No insurance cases opened in this period" />
          ) : (
            <PipelineFunnel
              stages={data.funnel.map((stage) => ({ name: stage.stage, value: stage.value }))}
              valueLabel="Cases"
              chartClassName="h-[260px]"
            />
          )}
        </SectionCard>
        <SectionCard
          title="Policies by insurer"
          description={`Policies issued ${label}`}
          className="min-w-0 xl:col-span-6"
          actionHref={`/${role}/insurers`}
          actionLabel="All insurers"
        >
          {insurers.length === 0 ? (
            <EmptyState bare title="No policies issued in this period" />
          ) : (
            <>
              <EChart
                kind="bar"
                data={insurers.map((row) => ({ name: row.insurer, value: row.policies }))}
                series={[{ name: 'Policies', values: insurers.map((row) => row.policies) }]}
                colors={['#2563eb']}
                onHoverIndex={setHoveredInsurer}
                className="h-[260px]"
              />
              <p className="mt-2 text-center text-xs text-muted-foreground">
                {insurerShown
                  ? `${insurerShown.insurer}: ${insurerShown.policies} policies · ${rupees(insurerShown.premium)} premium`
                  : `${rupees(insurerPremium)} premium in all · point at a bar for its premium`}
              </p>
            </>
          )}
        </SectionCard>
      </div>

      {data.team || data.payout ? (
        <div className="grid gap-4 xl:grid-cols-12">
          {data.team ? (
            <SectionCard
              title="Team load"
              description={`Open cases per Insurance person · issued ${label}`}
              className={data.payout ? 'min-w-0 xl:col-span-8' : 'min-w-0 xl:col-span-12'}
              flush
            >
              {data.team.length === 0 ? (
                <EmptyState bare title="No Insurance people in your branches" />
              ) : (
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Person</TableHead>
                        <TableHead className="text-right">Open</TableHead>
                        <TableHead className="text-right">Need action</TableHead>
                        <TableHead className="text-right">Issued</TableHead>
                        <TableHead className="text-right">Premium</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {data.team.map((person) => (
                        <TableRow key={person.user_id} className="hover:bg-slate-50/80">
                          <TableCell className="font-medium text-heading">
                            <Link
                              href={`${casesView('ALL')}&person=${person.user_id}`}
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
                          <TableCell className="text-right tabular-nums">{person.issued}</TableCell>
                          <TableCell className="text-right tabular-nums">
                            {rupees(person.premium)}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </SectionCard>
          ) : null}
          {data.payout ? (
            <SectionCard
              title="Insurer payout"
              description="Commission on issued policies"
              className={data.team ? 'min-w-0 xl:col-span-4' : 'min-w-0 xl:col-span-12'}
            >
              <div className="grid grid-cols-2 gap-4">
                <InfoItem label="Expected">{rupees(data.payout.expected)}</InfoItem>
                <InfoItem label="Received">{rupees(data.payout.received)}</InfoItem>
                <InfoItem label="Still due">
                  {rupees(Math.max(data.payout.expected - data.payout.received, 0))}
                </InfoItem>
                <InfoItem label="Cases waiting">{data.payout.pending_cases}</InfoItem>
              </div>
            </SectionCard>
          ) : null}
        </div>
      ) : null}
      <InsuranceCaseSheet
        caseId={openCase}
        onClose={() => setOpenCase(null)}
        onChanged={invalidate}
      />
    </PageShell>
  );
}
