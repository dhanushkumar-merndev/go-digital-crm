'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  BadgeCheck,
  CalendarCheck2,
  CarFront,
  ClipboardCheck,
  FileWarning,
  Hand,
  Inbox,
  Percent,
  Send,
  Stamp,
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
import { fetchExchangeDashboard, rupees, type ExchangeCaseView } from './exchange-api';
import { ExchangeCaseSheet } from './exchange-case-sheet';
import { ExchangeStatusBadge, whenLabel } from './exchange-shared';

function monthToDate(): PerformanceDateRange {
  const now = new Date();
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 10);
  return { from: `${local.slice(0, 8)}01`, to: local };
}

const funnelViews: Record<string, ExchangeCaseView> = {
  Requested: 'ALL',
  Inspected: 'TO_PRICE',
  Offered: 'OFFERED',
  Accepted: 'ACCEPTED',
  'Picked up': 'PICKED_UP',
  Transferred: 'COMPLETED',
};

export function ExchangeDashboard({ spec, role }: { spec: PageSpec; role: string }) {
  const router = useRouter();
  const session = useWorkspaceSession();
  const [range, setRange] = useState(monthToDate);
  const [branchId, setBranchId] = useState('');
  const [openCase, setOpenCase] = useState<string | null>(null);
  const [hoveredBrand, setHoveredBrand] = useState<number | null>(null);
  const query = useQuery({
    queryKey: [
      'exchange-dashboard',
      ...workspaceQueryScope(session),
      range.from,
      range.to,
      branchId,
    ],
    queryFn: ({ signal }) => fetchExchangeDashboard({ ...range, branchId }, signal),
    staleTime: DASHBOARD_QUERY_STALE_TIME_MS,
    gcTime: DASHBOARD_QUERY_GC_TIME_MS,
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const cases = `/${role}/exchange-requests`;
  const casesView = (view: ExchangeCaseView, extra = '') => `${cases}?view=${view}${extra}`;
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
          title="The Exchange dashboard could not be loaded"
          description="Try again. If it keeps failing, your Exchange permission or branch may have changed."
          reference="GDM-EXCHANGE-DASHBOARD"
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
      label: data.is_lead ? 'Open exchanges' : 'My open exchanges',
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
      helper: `${k.new_requests} new requests ${label}`,
      icon: Hand,
      tone: 'bg-slate-100 text-slate-600',
      href: casesView('UNASSIGNED'),
    },
    {
      label: 'Inspections today',
      value: String(k.inspections_today),
      helper: 'Booked for today',
      icon: CalendarCheck2,
      tone: 'bg-cyan-50 text-cyan-600',
      href: `/${role}/evaluations`,
    },
    {
      label: 'To price',
      value: String(k.to_price),
      helper: 'Inspected, no price yet',
      icon: ClipboardCheck,
      tone: 'bg-indigo-50 text-indigo-600',
      href: casesView('TO_PRICE'),
    },
    {
      label: 'Waiting approval',
      value: String(k.awaiting_approval),
      helper: data.is_lead ? 'Prices above your limit' : 'With the Exchange Manager',
      icon: BadgeCheck,
      tone: k.awaiting_approval > 0 ? 'bg-amber-50 text-amber-600' : 'bg-slate-100 text-slate-600',
      href: casesView('APPROVAL'),
    },
    {
      label: 'Offers out',
      value: String(k.offers_out),
      helper: `${k.offers_expiring} expire in 2 days`,
      icon: Send,
      tone: k.offers_expiring > 0 ? 'bg-amber-50 text-amber-600' : 'bg-violet-50 text-violet-600',
      href: casesView('OFFERED'),
    },
    {
      label: 'To take in',
      value: String(k.to_pick_up),
      helper: 'Accepted, old car not in yet',
      icon: CarFront,
      tone: 'bg-teal-50 text-teal-600',
      href: `/${role}/accepted-exchanges?view=ACCEPTED`,
    },
    {
      label: 'RC transfer pending',
      value: String(k.rc_pending),
      helper:
        k.papers_pending > 0
          ? `${k.papers_pending} with transfer papers missing`
          : 'Taken in, not in our name',
      icon: Stamp,
      tone: 'bg-orange-50 text-orange-600',
      href: `/${role}/accepted-exchanges?view=PICKED_UP`,
    },
    {
      label: 'Conversion',
      value: k.conversion_pct === null ? '—' : `${k.conversion_pct}%`,
      helper: `Offers accepted ${label}`,
      icon: Percent,
      tone: 'bg-emerald-50 text-emerald-600',
    },
    {
      label: 'Gap to ask',
      value: k.avg_gap_pct === null ? '—' : `${k.avg_gap_pct}%`,
      helper:
        k.avg_days_to_offer === null
          ? 'Offer below the customer’s ask'
          : `Offer in ${k.avg_days_to_offer} days on average`,
      icon: FileWarning,
      tone: 'bg-rose-50 text-rose-600',
    },
  ];
  const funnelEmpty = data.funnel.every((stage) => stage.value === 0);
  const weeklyQuiet = data.weekly.every((row) => row.offers === 0 && row.accepted === 0);
  const teamMaxOpen = Math.max(1, ...(data.team ?? []).map((person) => person.open));
  const brandShown = hoveredBrand === null ? null : (data.by_brand[hoveredBrand] ?? null);

  return (
    <PageShell>
      {header}
      <KpiGrid metrics={metrics} className="xl:grid-cols-5" />

      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title="Needs action now"
          description="Overdue inspections, prices waiting, offers expiring, cars to take in"
          className="min-w-0 xl:col-span-7"
          actionHref={casesView('ATTENTION')}
          actionLabel="See all"
          flush
        >
          {data.attention.length === 0 ? (
            <EmptyState bare title="Nothing needs action" description="Every exchange is moving." />
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Exchange</TableHead>
                    <TableHead>Why</TableHead>
                    <TableHead>Stage</TableHead>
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
                        <span className="block max-w-52 truncate text-[11px] text-muted-foreground">
                          {row.customer_name} · {row.vehicle ?? 'Old car'} ·{' '}
                          {row.assigned_user_name ?? 'not taken'}
                        </span>
                      </TableCell>
                      <TableCell className="max-w-56 text-xs text-rose-700">{row.reason}</TableCell>
                      <TableCell>
                        <ExchangeStatusBadge status={row.status} />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </SectionCard>
        <SectionCard
          title="Inspections today and tomorrow"
          description="Booked, not yet done"
          className="min-w-0 xl:col-span-5"
          actionHref={`/${role}/evaluations`}
          actionLabel="Evaluations"
          flush
        >
          {data.inspections.length === 0 ? (
            <EmptyState bare title="No inspections booked for today or tomorrow" />
          ) : (
            <ul className="divide-y divide-slate-100">
              {data.inspections.map((row) => (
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
                      <span className="block truncate text-[11px] text-muted-foreground">
                        {row.case_number} · {row.vehicle ?? 'Old car'} ·{' '}
                        {row.assigned_user_name ?? 'not taken'}
                      </span>
                    </span>
                    <span className="shrink-0 text-xs tabular-nums text-heading">
                      {whenLabel(row.inspection_at)}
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
          title="Exchange funnel"
          description={`Valuations asked ${label}`}
          className="min-w-0 xl:col-span-7"
        >
          {funnelEmpty ? (
            <EmptyState bare title="No valuations asked in this period" />
          ) : (
            <PipelineFunnel
              stages={data.funnel.map((stage) => ({
                name: stage.stage,
                value: stage.value,
                href: funnelViews[stage.stage] ? casesView(funnelViews[stage.stage]) : undefined,
              }))}
              valueLabel="Cars"
              chartClassName="h-[260px]"
              footer={
                k.accepted_value
                  ? `${rupees(k.accepted_value)} of old cars accepted ${label}`
                  : undefined
              }
            />
          )}
        </SectionCard>
        <SectionCard
          title="Old cars by make"
          description={`Asked and accepted ${label}`}
          className="min-w-0 xl:col-span-5"
        >
          {data.by_brand.length === 0 ? (
            <EmptyState bare title="No valuations asked in this period" />
          ) : (
            <>
              <EChart
                kind="bar"
                data={data.by_brand.map((row) => ({ name: row.brand, value: row.requests }))}
                series={[
                  { name: 'Asked', values: data.by_brand.map((row) => row.requests) },
                  { name: 'Accepted', values: data.by_brand.map((row) => row.accepted) },
                ]}
                colors={['#6366f1', '#10b981']}
                onHoverIndex={setHoveredBrand}
                className="h-[240px]"
              />
              <p className="mt-1.5 text-center text-[11px] text-muted-foreground">
                {brandShown
                  ? `${brandShown.brand}: ${brandShown.requests} asked · ${brandShown.accepted} accepted (${brandShown.requests > 0 ? Math.round((brandShown.accepted / brandShown.requests) * 100) : 0}%)`
                  : 'Point at a bar or click a make below to open requests'}
              </p>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {data.by_brand.slice(0, 6).map((row) => (
                  <Link
                    key={row.brand}
                    href={casesView('ALL', `&brand=${encodeURIComponent(row.brand)}`)}
                    className="rounded bg-indigo-50 px-1.5 py-0.5 text-[11px] text-indigo-700 hover:underline"
                  >
                    {row.brand} {row.requests}
                  </Link>
                ))}
              </div>
            </>
          )}
        </SectionCard>
      </div>

      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title="Offers and acceptances by week"
          description={label}
          className={data.team ? 'min-w-0 xl:col-span-7' : 'min-w-0 xl:col-span-12'}
        >
          {weeklyQuiet ? (
            <EmptyState bare title="No offers made in this period" />
          ) : (
            <EChart
              kind="line"
              data={data.weekly.map((row) => ({
                name: formatDayMonth(row.week),
                value: row.offers,
                secondary: row.accepted,
              }))}
              seriesNames={['Offers', 'Accepted']}
              className="h-[220px]"
            />
          )}
        </SectionCard>
        {data.team ? (
          <SectionCard
            title="Team load"
            description={`Open exchanges per person · accepted ${label}`}
            className="min-w-0 xl:col-span-5"
            flush
          >
            {data.team.length === 0 ? (
              <EmptyState bare title="No Exchange people in your branches" />
            ) : (
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Person</TableHead>
                      <TableHead className="text-right">Open</TableHead>
                      <TableHead className="text-right">Need action</TableHead>
                      <TableHead className="text-right">Accepted</TableHead>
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
                        <TableCell className="text-right tabular-nums">{person.accepted}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </SectionCard>
        ) : null}
      </div>
      <ExchangeCaseSheet caseId={openCase} onClose={() => setOpenCase(null)} />
    </PageShell>
  );
}
