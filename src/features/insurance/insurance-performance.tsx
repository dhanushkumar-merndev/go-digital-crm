'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  BadgeIndianRupee,
  CalendarCheck,
  FileCheck2,
  Inbox,
  MessageSquareQuote,
  Percent,
  Puzzle,
  Timer,
} from 'lucide-react';
import { useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { KpiGrid, kpiGridColumns } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { PerformanceDateRangeSelector } from '@/components/shared/performance-date-range-selector';
import { SectionCard } from '@/components/shared/section-card';
import { Button } from '@/components/ui/button';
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
import { performanceRangeForLastDays, performanceRangeLabel } from '@/lib/performance-date-range';
import {
  DASHBOARD_QUERY_GC_TIME_MS,
  DASHBOARD_QUERY_STALE_TIME_MS,
} from '@/lib/query/cache-policy';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import { fetchInsurancePerformance, rupees } from './insurance-api';

function percent(value: number | null) {
  return value === null ? '—' : `${value}%`;
}

/** My Performance for the Insurance desk; the Insurance Manager can switch to any person. */
export function InsurancePerformance({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const [range, setRange] = useState(() => performanceRangeForLastDays(30));
  const [person, setPerson] = useState<{ id: string; name: string } | null>(null);
  const [hoveredInsurer, setHoveredInsurer] = useState<number | null>(null);
  const query = useQuery({
    queryKey: [
      'insurance-performance',
      ...workspaceQueryScope(session),
      range.from,
      range.to,
      person?.id ?? '',
    ],
    queryFn: ({ signal }) =>
      fetchInsurancePerformance({ ...range, userId: person?.id ?? '' }, signal),
    staleTime: DASHBOARD_QUERY_STALE_TIME_MS,
    gcTime: DASHBOARD_QUERY_GC_TIME_MS,
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const people = query.data?.people ?? null;
  const header = (
    <PageHeader
      spec={{ ...spec, primaryAction: undefined }}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          {people && people.length > 0 ? (
            <Select
              value={person?.id ?? 'mine'}
              onValueChange={(value) => {
                if (value === 'mine') setPerson(null);
                else {
                  const found = people.find((item) => item.user_id === value);
                  if (found) setPerson({ id: found.user_id, name: found.name ?? 'Unknown' });
                }
              }}
            >
              <SelectTrigger
                className="h-9 w-56 gap-2 bg-white [&>span]:truncate"
                aria-label="Insurance person"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="mine">My performance</SelectItem>
                {people.map((row) => (
                  <SelectItem key={row.user_id} value={row.user_id}>
                    {row.name ?? 'Unknown'}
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
        <Skeleton className="h-[320px] rounded-xl" />
      </PageShell>
    );
  if (query.isError || !query.data)
    return (
      <PageShell>
        {header}
        <ErrorState
          title="Performance is not available"
          description="Your Insurance permission or branch needs attention."
          reference="GDM-INSURANCE-PERFORMANCE"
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
      label: 'Open now',
      value: String(k.open_now),
      helper: `${k.taken} taken in the period`,
      icon: Inbox,
      tone: 'bg-blue-50 text-blue-600',
    },
    {
      label: 'Quotes shared',
      value: String(k.quotes_shared),
      helper: `${k.quotes_added} quotes added`,
      icon: MessageSquareQuote,
      tone: 'bg-indigo-50 text-indigo-600',
    },
    {
      label: 'Policies issued',
      value: String(k.policies_issued),
      helper: `${rupees(k.premium_issued)} premium`,
      icon: BadgeIndianRupee,
      tone: 'bg-emerald-50 text-emerald-600',
    },
    {
      label: 'Own policies checked',
      value: String(k.own_policies_checked),
      helper: 'Customer brought their own policy',
      icon: FileCheck2,
      tone: 'bg-teal-50 text-teal-600',
    },
    {
      label: 'Dealer-insured',
      value: percent(k.dealer_insured_percent),
      helper: 'Of cars insured, insured by us',
      icon: Percent,
      tone: 'bg-cyan-50 text-cyan-600',
    },
    {
      label: 'Add-on take-up',
      value: percent(k.addon_take_up_percent),
      helper: 'Of policies issued, with an add-on',
      icon: Puzzle,
      tone: 'bg-violet-50 text-violet-600',
    },
    {
      label: 'Booking to policy',
      value: k.avg_days_booking_to_policy === null ? '—' : `${k.avg_days_booking_to_policy} days`,
      helper: 'Average for policies issued',
      icon: Timer,
      tone: 'bg-amber-50 text-amber-600',
    },
    {
      label: 'Renewals won',
      value: String(k.renewals_won),
      helper: `${k.renewals_lost} lost`,
      icon: CalendarCheck,
      tone: 'bg-emerald-50 text-emerald-600',
    },
  ];
  const quiet = data.daily.every(
    (row) => row.quotes === 0 && row.issued === 0 && row.renewed === 0,
  );
  const insurers = data.insurers.slice(0, 8);
  const totalPolicies = insurers.reduce((sum, row) => sum + row.policies, 0);
  const totalPremium = insurers.reduce((sum, row) => sum + row.premium, 0);
  const insurerShown = hoveredInsurer === null ? null : (insurers[hoveredInsurer] ?? null);
  const renewalDecisions = k.renewals_won + k.renewals_lost;
  const totalCovers = k.policies_issued + k.own_policies_checked;
  const rateBars = [
    {
      label: 'Dealer-insured share',
      percent: k.dealer_insured_percent ?? 0,
      hasData: k.dealer_insured_percent !== null,
      detail: `${k.policies_issued} / ${totalCovers}`,
    },
    {
      label: 'Add-on take-up',
      percent: k.addon_take_up_percent ?? 0,
      hasData: k.addon_take_up_percent !== null,
      detail: `${k.policies_issued} issued`,
    },
    {
      label: 'Quotes to policy',
      percent:
        k.quotes_shared > 0
          ? Math.min(Math.round((k.policies_issued / k.quotes_shared) * 100), 100)
          : 0,
      hasData: k.quotes_shared > 0,
      detail: `${k.policies_issued} / ${k.quotes_shared}`,
    },
    {
      label: 'Renewal win rate',
      percent: renewalDecisions > 0 ? Math.round((k.renewals_won / renewalDecisions) * 100) : 0,
      hasData: renewalDecisions > 0,
      detail: `${k.renewals_won} / ${renewalDecisions}`,
    },
  ];

  return (
    <PageShell>
      {header}
      {person ? (
        <div className="flex items-center justify-between rounded-lg border border-blue-200 bg-blue-50/60 px-3 py-2 text-sm text-blue-900">
          <span>
            Showing <span className="font-medium">{person.name}</span>
          </span>
          <Button variant="ghost" size="sm" onClick={() => setPerson(null)}>
            Back to mine
          </Button>
        </div>
      ) : null}
      <KpiGrid metrics={metrics} className="xl:grid-cols-4" />
      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard title="Work by day" description={label} className="min-w-0 xl:col-span-7">
          {quiet ? (
            <EmptyState bare title="No quotes, policies or renewals in this period" />
          ) : (
            <EChart
              kind="line"
              data={data.daily.map((row) => ({ name: formatDayMonth(row.day), value: row.quotes }))}
              series={[
                { name: 'Quotes', values: data.daily.map((row) => row.quotes) },
                { name: 'Issued', values: data.daily.map((row) => row.issued) },
                { name: 'Renewed', values: data.daily.map((row) => row.renewed) },
              ]}
              className="h-[280px]"
            />
          )}
        </SectionCard>
        <SectionCard
          title="Conversion & take-up"
          description={label}
          className="min-w-0 xl:col-span-5"
        >
          <div className="flex h-full flex-col justify-center space-y-5 py-1">
            {rateBars.map((rate) => (
              <div key={rate.label} className="space-y-1.5">
                <div className="flex items-baseline justify-between gap-3 text-xs">
                  <span className="font-medium text-heading-soft">{rate.label}</span>
                  <span className="shrink-0 tabular-nums">
                    <span className="font-semibold text-heading">
                      {rate.hasData ? `${rate.percent}%` : '—'}
                    </span>
                    <span className="ml-1.5 text-[11px] text-muted-foreground">
                      ({rate.detail})
                    </span>
                  </span>
                </div>
                <Progress className="h-2 bg-slate-100" value={rate.hasData ? rate.percent : 0} />
              </div>
            ))}
          </div>
        </SectionCard>
      </div>
      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title="Policies by insurer"
          description={label}
          className="min-w-0 xl:col-span-7"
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
                className="h-[280px]"
              />
              <p className="mt-2 text-center text-xs text-muted-foreground">
                {insurerShown
                  ? `${insurerShown.insurer}: ${insurerShown.policies} policies · ${rupees(insurerShown.premium)} premium`
                  : `${rupees(totalPremium)} premium across ${totalPolicies} policies · point at a bar for its premium`}
              </p>
            </>
          )}
        </SectionCard>
        <SectionCard
          title="Insurer mix"
          description={label}
          className="min-w-0 xl:col-span-5"
          flush
        >
          {insurers.length === 0 ? (
            <EmptyState bare title="No policies issued in this period" />
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Insurer</TableHead>
                    <TableHead className="text-right">Policies</TableHead>
                    <TableHead className="text-right">Share</TableHead>
                    <TableHead className="text-right">Premium</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {insurers.map((row) => (
                    <TableRow key={row.insurer} className="hover:bg-slate-50/80">
                      <TableCell className="max-w-44 truncate font-medium text-heading">
                        {row.insurer}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{row.policies}</TableCell>
                      <TableCell className="text-right tabular-nums text-muted-foreground">
                        {totalPolicies > 0
                          ? `${Math.round((row.policies / totalPolicies) * 100)}%`
                          : '—'}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {rupees(row.premium)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </SectionCard>
      </div>
      {data.people ? (
        <SectionCard
          title="Each person"
          description="Every Insurance person in your branches"
          flush
        >
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Person</TableHead>
                  <TableHead className="text-right">Open now</TableHead>
                  <TableHead className="text-right">Quotes shared</TableHead>
                  <TableHead className="text-right">Issued</TableHead>
                  <TableHead className="text-right">Own policies</TableHead>
                  <TableHead className="text-right">Renewals won</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.people.map((row) => {
                  const active = person?.id === row.user_id;
                  return (
                    <TableRow
                      key={row.user_id}
                      className={cn(
                        'cursor-pointer hover:bg-slate-50/80',
                        active && 'bg-blue-50/50',
                      )}
                      onClick={() => setPerson({ id: row.user_id, name: row.name ?? 'Unknown' })}
                    >
                      <TableCell className="font-medium text-heading">
                        {row.name ?? 'Unknown'}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{row.open_now}</TableCell>
                      <TableCell className="text-right tabular-nums">{row.quotes_shared}</TableCell>
                      <TableCell className="text-right tabular-nums">
                        {row.policies_issued}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {row.own_policies_checked}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{row.renewals_won}</TableCell>
                      <TableCell className="text-right">
                        <Button
                          variant={active ? 'secondary' : 'ghost'}
                          size="sm"
                          className="h-7"
                          onClick={(event) => {
                            event.stopPropagation();
                            setPerson(
                              active ? null : { id: row.user_id, name: row.name ?? 'Unknown' },
                            );
                          }}
                        >
                          {active ? 'Viewing' : 'View'}
                        </Button>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        </SectionCard>
      ) : null}
    </PageShell>
  );
}
