'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  BadgeCheck,
  BellOff,
  CalendarCheck,
  CalendarDays,
  CalendarRange,
  Clock,
  Inbox,
  PhoneCall,
  PlugZap,
  TrendingUp,
  TriangleAlert,
} from 'lucide-react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useState, type ReactNode } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { PipelineFunnel } from '@/components/charts/pipeline-funnel';
import { KpiGrid, kpiGridColumns } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { PerformanceDateRangeSelector } from '@/components/shared/performance-date-range-selector';
import { SectionCard } from '@/components/shared/section-card';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Badge } from '@/components/ui/badge';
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
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import type { Metric, PageSpec } from '@/lib/domain';
import { formatDayMonth } from '@/lib/format';
import {
  performanceRangeForLastDays,
  performanceRangeLabel,
  type PerformanceDateRange,
} from '@/lib/performance-date-range';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import {
  analyticsTabLabels,
  analyticsTabs,
  fetchLeadAnalytics,
  type AnalyticsTab,
  type LeadAnalytics,
  type LeadAnalyticsAlerts,
  type LeadAnalyticsBranchModel,
  type LeadAnalyticsByDay,
  type LeadAnalyticsQuality,
  type LeadAnalyticsResponse,
} from './marketing-desk-api';
import { MarketingAdFieldMapping } from './marketing-ad-field-mapping';
import { MetaLeadResults } from './meta-lead-results';
import {
  dateOnly,
  dateTime,
  istDate,
  minutesText,
  percent,
  rupees,
  whole,
} from './marketing-desk-shared';

// Leads (owner review 2026-12-21; was Lead Analytics + Lead Sources): which sources are worth it,
// leads by day, which showroom and car they are for, how fast they are answered, and the lead
// connections with their health, quiet sources and (Manager) form field mapping.

const MAX_DAYS = 365;

/** The page reads at most a year at a time; "All time" becomes the last year. */
function clamp(range: PerformanceDateRange): PerformanceDateRange {
  const to = new Date(`${range.to}T00:00:00Z`);
  const earliest = new Date(to.getTime() - (MAX_DAYS - 1) * 86_400_000).toISOString().slice(0, 10);
  return { from: range.from < earliest ? earliest : range.from, to: range.to };
}

const tableHead = 'h-9 bg-slate-50 text-xs font-semibold uppercase tracking-wide text-heading-soft';

export function LeadAnalytics({ spec, isLead }: { spec: PageSpec; isLead: boolean }) {
  const session = useWorkspaceSession();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const initial = (searchParams.get('tab') ?? 'QUALITY').toUpperCase() as AnalyticsTab;
  const [tab, setTab] = useState<AnalyticsTab>(
    analyticsTabs.includes(initial) ? initial : 'QUALITY',
  );
  const [range, setRange] = useState(() => performanceRangeForLastDays(30));
  const [sources, setSources] = useState<string[]>([]);
  const period = clamp(range);
  const analytics = useQuery({
    queryKey: [
      'marketing-desk',
      'analytics',
      ...workspaceQueryScope(session),
      tab,
      period.from,
      period.to,
      sources,
    ],
    queryFn: ({ signal }) =>
      fetchLeadAnalytics({ tab, from: period.from, to: period.to, sources }, signal),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  // Connections now, for the strip on the Sources tab; shares the Connections tab's cache.
  const today = istDate();
  const alerts = useQuery({
    queryKey: ['marketing-desk', 'analytics', ...workspaceQueryScope(session), 'ALERTS', today],
    queryFn: ({ signal }) =>
      fetchLeadAnalytics({ tab: 'ALERTS', from: istDate(-29), to: today }, signal),
    enabled: tab === 'QUALITY',
    retry: retryRpcRead,
  });
  const changeTab = (next: AnalyticsTab) => {
    setTab(next);
    setSources([]);
    const params = new URLSearchParams(searchParams.toString());
    params.set('tab', next);
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  };
  const data = analytics.data?.tab === tab ? analytics.data : null;
  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        actions={
          tab === 'ALERTS' ? undefined : (
            <PerformanceDateRangeSelector value={range} onChange={setRange} />
          )
        }
      />
      <UnderlineTabs
        ariaLabel="Leads"
        tabs={analyticsTabs.map((value) => ({ value, label: analyticsTabLabels[value] }))}
        value={tab}
        onValueChange={changeTab}
      />
      {period.from !== range.from ? (
        <p className="text-xs text-amber-700">
          Showing the last {MAX_DAYS} days ({performanceRangeLabel(period)}): the page reads a year
          at a time.
        </p>
      ) : null}
      {analytics.isError ? (
        <ErrorState
          title="Leads could not be loaded"
          description="Try again. If it keeps failing, your lead or marketing permission may have changed."
          reference="GDM-LEAD-ANALYTICS"
          onRetry={() => void analytics.refetch()}
          retrying={analytics.isFetching}
        />
      ) : !data ? (
        <div className="space-y-4">
          <div className={cn('grid gap-2.5', kpiGridColumns(4))}>
            {Array.from({ length: 4 }, (_, index) => (
              <Skeleton key={index} className="h-[118px] rounded-xl" />
            ))}
          </div>
          <Skeleton className="h-80 rounded-xl" />
        </div>
      ) : (
        <>
          {tab === 'QUALITY' && alerts.data?.tab === 'ALERTS' ? (
            <ConnectionStrip data={alerts.data} onOpen={() => changeTab('ALERTS')} />
          ) : null}
          <TabBody
            data={data}
            isLead={isLead}
            sources={sources}
            onSources={setSources}
            label={performanceRangeLabel(period)}
            previousLabel={previousRangeLabel(period.from, period.to)}
          />
          {tab === 'QUALITY' ? <MetaLeadResults range={period} /> : null}
        </>
      )}
    </PageShell>
  );
}

function TabBody({
  data,
  isLead,
  sources,
  onSources,
  label,
  previousLabel,
}: {
  data: LeadAnalytics;
  isLead: boolean;
  sources: string[];
  onSources: (sources: string[]) => void;
  label: string;
  previousLabel: string;
}) {
  if (data.tab === 'BY_DAY')
    return (
      <ByDay
        data={data}
        sources={sources}
        onSources={onSources}
        label={label}
        previousLabel={previousLabel}
      />
    );
  if (data.tab === 'QUALITY')
    return <Quality data={data} sources={sources} onSources={onSources} label={label} />;
  if (data.tab === 'BRANCH_MODEL') return <BranchModel data={data} label={label} />;
  if (data.tab === 'RESPONSE') return <Response data={data} label={label} />;
  return <Connections data={data} isLead={isLead} />;
}

/** The same number of days just before the chosen period, as words. */
function previousRangeLabel(from: string, to: string) {
  const day = 86_400_000;
  const start = new Date(`${from}T00:00:00Z`).getTime();
  const end = new Date(`${to}T00:00:00Z`).getTime();
  const length = Math.round((end - start) / day) + 1;
  const format = (time: number) =>
    new Date(time).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  return `${format(start - length * day)} – ${format(start - day)}`;
}

/** A change only means something against enough leads; under 10 before, say so instead. */
function change(period: number, previous: number, previousLabel: string) {
  if (previous < 10) return `${whole(previous)} in ${previousLabel}: too few to compare`;
  const pct = ((period - previous) * 100) / previous;
  return `${pct >= 0 ? '+' : ''}${pct.toFixed(0)}% vs ${whole(previous)} in ${previousLabel}`;
}

function SourceToggles({
  all,
  chosen,
  onChange,
  max = 6,
}: {
  all: string[];
  chosen: string[];
  onChange: (sources: string[]) => void;
  max?: number;
}) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="text-xs font-medium text-label">Sources:</span>
      {all.map((source) => {
        const active = chosen.includes(source);
        return (
          <button
            key={source}
            type="button"
            aria-pressed={active}
            disabled={!active && chosen.length >= max}
            onClick={() =>
              onChange(active ? chosen.filter((item) => item !== source) : [...chosen, source])
            }
            className={cn(
              'rounded-full border px-2.5 py-0.5 text-xs font-medium transition-colors disabled:opacity-40',
              active
                ? 'border-blue-300 bg-blue-50 text-blue-700'
                : 'border-slate-200 bg-white text-heading-soft hover:bg-slate-50',
            )}
          >
            {source}
          </button>
        );
      })}
      {chosen.length > 0 ? (
        <button
          type="button"
          onClick={() => onChange([])}
          className="text-xs text-blue-700 hover:underline"
        >
          Top sources
        </button>
      ) : null}
    </div>
  );
}

function ByDay({
  data,
  sources,
  onSources,
  label,
  previousLabel,
}: {
  data: LeadAnalyticsByDay;
  sources: string[];
  onSources: (sources: string[]) => void;
  label: string;
  previousLabel: string;
}) {
  const t = data.totals;
  const metrics: Metric[] = [
    {
      label: 'Today',
      value: whole(t.today),
      helper: `${whole(t.yesterday)} yesterday`,
      icon: Inbox,
      tone: 'bg-blue-50 text-blue-700',
    },
    {
      label: 'This week',
      value: whole(t.this_week),
      helper: 'Monday to today',
      icon: CalendarDays,
      tone: 'bg-indigo-50 text-indigo-700',
    },
    {
      label: 'This month',
      value: whole(t.this_month),
      helper: 'From the 1st',
      icon: CalendarRange,
      tone: 'bg-violet-50 text-violet-700',
    },
    {
      label: 'In the period',
      value: whole(t.period),
      helper: change(t.period, t.previous, previousLabel),
      icon: TrendingUp,
      tone: 'bg-emerald-50 text-emerald-700',
    },
  ];
  const all = data.sources.map((row) => row.source);
  return (
    <>
      <KpiGrid metrics={metrics} className="xl:grid-cols-4" />
      <SectionCard title="Leads by day" description={label}>
        <SourceToggles all={all} chosen={sources} onChange={onSources} />
        {data.series.length === 0 ? (
          <EmptyState bare title="No leads in this period" description="Pick a longer period." />
        ) : (
          <EChart
            kind="line"
            className="mt-2 h-80"
            data={data.dates.map((date) => ({ name: formatDayMonth(date), value: 0 }))}
            series={data.series.map((series) => ({ name: series.source, values: series.values }))}
          />
        )}
      </SectionCard>
      <SectionCard
        title="Every source"
        description="Today, this week, this month and the chosen period"
        flush
      >
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className={cn(tableHead, 'pl-4')}>Source</TableHead>
                <TableHead className={cn(tableHead, 'text-right')}>Today</TableHead>
                <TableHead className={cn(tableHead, 'text-right')}>Yesterday</TableHead>
                <TableHead className={cn(tableHead, 'text-right')}>This week</TableHead>
                <TableHead className={cn(tableHead, 'text-right')}>This month</TableHead>
                <TableHead className={cn(tableHead, 'text-right')}>Period</TableHead>
                <TableHead className={cn(tableHead, 'pr-4 text-right')}>Change</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.sources.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={7}>
                    <EmptyState bare title="No leads yet" />
                  </TableCell>
                </TableRow>
              ) : (
                data.sources.map((row) => (
                  <TableRow key={row.source} className="hover:bg-slate-50/80">
                    <TableCell className="pl-4 font-medium text-heading">{row.source}</TableCell>
                    <TableCell className="text-right tabular-nums">{whole(row.today)}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {whole(row.yesterday)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {whole(row.this_week)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {whole(row.this_month)}
                    </TableCell>
                    <TableCell className="text-right font-semibold tabular-nums text-heading">
                      {whole(row.period)}
                    </TableCell>
                    <TableCell
                      className={cn(
                        'pr-4 text-right text-xs tabular-nums',
                        row.change_pct === null || row.previous < 10
                          ? 'text-muted-foreground'
                          : row.change_pct >= 0
                            ? 'text-emerald-700'
                            : 'text-rose-700',
                      )}
                    >
                      {row.previous < 10 || row.change_pct === null ? (
                        <span title={`${whole(row.previous)} in ${previousLabel}`}>
                          Too few to compare
                        </span>
                      ) : (
                        <span title={`${whole(row.previous)} in ${previousLabel}`}>
                          {`${row.change_pct >= 0 ? '+' : ''}${Math.round(row.change_pct)}%`}
                          <span className="block text-muted-foreground">
                            from {whole(row.previous)}
                          </span>
                        </span>
                      )}
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>
      </SectionCard>
      <SectionCard
        title="Campaigns"
        description="The 25 campaigns that brought the most leads in the period"
        flush
      >
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className={cn(tableHead, 'pl-4')}>Campaign</TableHead>
                <TableHead className={tableHead}>Source</TableHead>
                <TableHead className={cn(tableHead, 'text-right')}>Leads</TableHead>
                <TableHead className={cn(tableHead, 'text-right')}>Qualified</TableHead>
                <TableHead className={cn(tableHead, 'pr-4 text-right')}>Bookings</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.campaigns.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={5}>
                    <EmptyState bare title="No campaign named on the leads in this period" />
                  </TableCell>
                </TableRow>
              ) : (
                data.campaigns.map((row) => (
                  <TableRow key={`${row.source}:${row.campaign}`} className="hover:bg-slate-50/80">
                    <TableCell
                      className="max-w-80 truncate pl-4 font-medium text-heading"
                      title={row.campaign}
                    >
                      {row.campaign}
                    </TableCell>
                    <TableCell className="text-xs">{row.source}</TableCell>
                    <TableCell className="text-right tabular-nums">{whole(row.leads)}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {whole(row.qualified)}
                    </TableCell>
                    <TableCell className="pr-4 text-right tabular-nums">
                      {whole(row.bookings)}
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>
      </SectionCard>
    </>
  );
}

function Quality({
  data,
  sources,
  onSources,
  label,
}: {
  data: LeadAnalyticsQuality;
  sources: string[];
  onSources: (sources: string[]) => void;
  label: string;
}) {
  // A funnel counts the leads that got at least this far, so it can only narrow: a lead that
  // reached a quotation without a recorded test drive still passed the test-drive step.
  const funnel = data.funnel.map((stage, index) => ({
    name: stage.name,
    value: Math.max(...data.funnel.slice(index).map((later) => later.value)),
  }));
  const stage = (name: string) =>
    data.funnel.find((row) => row.name.toLowerCase().startsWith(name))?.value ?? 0;
  const leads = data.funnel[0]?.value ?? 0;
  const share = (value: number) => (leads ? `${Math.round((value / leads) * 100)}% of leads` : '—');
  const metrics: Metric[] = [
    {
      label: 'Leads',
      value: whole(leads),
      helper: label,
      icon: Inbox,
      tone: 'bg-blue-50 text-blue-700',
    },
    {
      label: 'Contacted',
      value: whole(funnel[1]?.value ?? stage('contact')),
      helper: share(funnel[1]?.value ?? stage('contact')),
      icon: PhoneCall,
      tone: 'bg-indigo-50 text-indigo-700',
    },
    {
      label: 'Qualified',
      value: whole(funnel[2]?.value ?? stage('qualif')),
      helper: share(funnel[2]?.value ?? stage('qualif')),
      icon: BadgeCheck,
      tone: 'bg-violet-50 text-violet-700',
    },
    {
      label: 'Bookings',
      value: whole(stage('book')),
      helper: leads ? `${percent((stage('book') / leads) * 100)} of leads booked` : '—',
      icon: CalendarCheck,
      tone: 'bg-emerald-50 text-emerald-700',
    },
  ];
  const ranked = [...data.sources]
    .filter((row) => row.leads > 0)
    .sort(
      (a, b) =>
        Number(b.leads >= 10) - Number(a.leads >= 10) ||
        b.bookings / b.leads - a.bookings / a.leads ||
        b.leads - a.leads,
    )
    .slice(0, 8);
  const bestRate = Math.max(0.0001, ...ranked.map((row) => row.bookings / row.leads));
  return (
    <>
      <KpiGrid metrics={metrics} className="xl:grid-cols-4" />
      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title={
            sources.length === 1
              ? `${sources[0]}: from lead to booking`
              : 'Every source: from lead to booking'
          }
          description={`${label} · each stage counts leads that got at least that far`}
          className="min-w-0 xl:col-span-5"
          action={
            <Select
              value={sources[0] ?? 'all'}
              onValueChange={(value) => onSources(value === 'all' ? [] : [String(value)])}
            >
              <SelectTrigger
                className="h-8 w-44 bg-white text-xs [&>span]:truncate"
                aria-label="Funnel source"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Every source</SelectItem>
                {data.sources.map((row) => (
                  <SelectItem key={row.source} value={row.source}>
                    {row.source}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        >
          {data.funnel[0]?.value ? (
            <PipelineFunnel stages={funnel} valueLabel="Leads" />
          ) : (
            <EmptyState bare title="No leads in this period" />
          )}
        </SectionCard>
        <SectionCard
          title="Conversion by source"
          description="Bookings out of every 100 leads, best first"
          className="min-w-0 xl:col-span-7"
          flush
        >
          {ranked.length === 0 ? (
            <EmptyState bare title="No leads in this period" />
          ) : (
            <ul className="divide-y divide-slate-100">
              {ranked.map((row) => {
                const rate = row.bookings / row.leads;
                const few = row.leads < 10;
                return (
                  <li
                    key={row.source}
                    className="grid grid-cols-[minmax(0,10rem)_minmax(0,1fr)_7rem] items-center gap-3 px-4 py-3"
                  >
                    <span className="truncate text-sm font-medium text-heading" title={row.source}>
                      {row.source}
                    </span>
                    <Progress
                      className={cn('h-2 bg-slate-100', few && 'opacity-50')}
                      value={Math.round((rate / bestRate) * 100)}
                    />
                    <span className="text-right text-xs tabular-nums text-muted-foreground">
                      <span className="text-sm font-semibold text-heading">
                        {percent(rate * 100)}
                      </span>
                      <span className="block">
                        {few
                          ? `${whole(row.leads)} lead${row.leads === 1 ? '' : 's'}: too few`
                          : `${whole(row.bookings)} of ${whole(row.leads)} leads`}
                      </span>
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </SectionCard>
      </div>
      <SectionCard
        title="Quality by source"
        description="Leads that arrived in the period and what became of them"
        flush
      >
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className={cn(tableHead, 'pl-4')}>Source</TableHead>
                <TableHead className={cn(tableHead, 'text-right')}>Leads</TableHead>
                <TableHead className={cn(tableHead, 'text-right')}>Contacted</TableHead>
                <TableHead className={cn(tableHead, 'text-right')}>Qualified</TableHead>
                <TableHead className={cn(tableHead, 'text-right')}>Test drives</TableHead>
                <TableHead className={cn(tableHead, 'text-right')}>Bookings</TableHead>
                <TableHead className={cn(tableHead, 'text-right')}>Retailed</TableHead>
                <TableHead className={cn(tableHead, 'text-right')}>Conversion</TableHead>
                <TableHead className={cn(tableHead, 'text-right')}>Duplicates</TableHead>
                <TableHead className={cn(tableHead, 'text-right')}>Cost / lead</TableHead>
                <TableHead className={cn(tableHead, 'pr-4')}>Why lost</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.sources.map((row) => (
                <TableRow key={row.source} className="hover:bg-slate-50/80">
                  <TableCell className="pl-4 font-medium text-heading">{row.source}</TableCell>
                  <TableCell className="text-right tabular-nums">{whole(row.leads)}</TableCell>
                  <TableCell className="text-right tabular-nums">{whole(row.contacted)}</TableCell>
                  <TableCell className="text-right tabular-nums">{whole(row.qualified)}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {whole(row.test_drives)}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{whole(row.bookings)}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {row.retailed === undefined ? '—' : whole(row.retailed)}
                  </TableCell>
                  <TableCell className="text-right font-semibold tabular-nums text-heading">
                    <div className="flex items-center justify-end gap-2">
                      {row.conversion !== null ? (
                        <Progress
                          className="hidden h-1.5 w-12 bg-slate-100 sm:block"
                          value={Math.min(Math.round(row.conversion), 100)}
                        />
                      ) : null}
                      <span>{percent(row.conversion)}</span>
                    </div>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {percent(row.duplicates_pct)}
                  </TableCell>
                  <TableCell
                    className="text-right tabular-nums"
                    title={
                      row.spend === null
                        ? 'No ad spend recorded for this source'
                        : `Spend ${rupees(row.spend)}`
                    }
                  >
                    {rupees(row.cost_per_lead)}
                  </TableCell>
                  <TableCell className="max-w-64 truncate pr-4 text-xs text-heading-soft">
                    {row.lost === 0
                      ? '—'
                      : row.lost_reasons
                          .map((reason) => `${reason.reason} (${reason.count})`)
                          .join(', ')}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </SectionCard>
    </>
  );
}

function BranchModel({ data, label }: { data: LeadAnalyticsBranchModel; label: string }) {
  const matrix = (
    rows: Array<{ key: string; source: string; leads: number; bookings: number }>,
    keyLabel: string,
  ) => {
    const keys = [...new Set(rows.map((row) => row.key))];
    return (
      <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className={cn(tableHead, 'pl-4')}>{keyLabel}</TableHead>
              <TableHead className={tableHead}>Source</TableHead>
              <TableHead className={cn(tableHead, 'text-right')}>Leads</TableHead>
              <TableHead className={cn(tableHead, 'pr-4 text-right')}>Bookings</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {keys.length === 0 ? (
              <TableRow>
                <TableCell colSpan={4}>
                  <EmptyState bare title="No leads in this period" />
                </TableCell>
              </TableRow>
            ) : (
              keys.flatMap((key) =>
                rows
                  .filter((row) => row.key === key)
                  .map((row, index) => (
                    <TableRow key={`${key}:${row.source}`} className="hover:bg-slate-50/80">
                      <TableCell className="pl-4 font-medium text-heading">
                        {index === 0 ? key : ''}
                      </TableCell>
                      <TableCell className="text-xs">{row.source}</TableCell>
                      <TableCell className="text-right tabular-nums">{whole(row.leads)}</TableCell>
                      <TableCell className="pr-4 text-right tabular-nums">
                        {whole(row.bookings)}
                      </TableCell>
                    </TableRow>
                  )),
              )
            )}
          </TableBody>
        </Table>
      </div>
    );
  };
  return (
    <>
      <div className="grid gap-4 xl:grid-cols-2">
        <SectionCard title="Leads by showroom" description={label}>
          {data.branch_chart.length === 0 ? (
            <EmptyState bare title="No leads in this period" />
          ) : (
            <EChart
              kind="bar"
              className="h-72"
              data={data.branch_chart.map((row) => ({
                name: row.name,
                value: row.value,
                secondary: row.secondary ?? 0,
              }))}
              seriesNames={['Leads', 'Bookings']}
            />
          )}
        </SectionCard>
        <SectionCard title="Leads by car" description="The ten most asked-for models">
          {data.model_chart.length === 0 ? (
            <EmptyState bare title="No leads in this period" />
          ) : (
            <EChart
              kind="bar"
              className="h-72"
              data={data.model_chart.map((row) => ({
                name: row.name,
                value: row.value,
                secondary: row.secondary ?? 0,
              }))}
              seriesNames={['Leads', 'Bookings']}
            />
          )}
        </SectionCard>
      </div>
      <div className="grid gap-4 xl:grid-cols-2">
        <SectionCard title="Showroom × source" flush>
          {matrix(
            data.by_branch.map((row) => ({ ...row, key: row.branch })),
            'Showroom',
          )}
        </SectionCard>
        <SectionCard title="Car × source" flush>
          {matrix(
            data.by_model.map((row) => ({ ...row, key: row.model })),
            'Car',
          )}
        </SectionCard>
      </div>
    </>
  );
}

function Response({ data, label }: { data: LeadAnalyticsResponse; label: string }) {
  return (
    <>
      <SectionCard
        title="How fast each source is answered"
        description={`${label} · first contact after the lead arrived`}
        flush
      >
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className={cn(tableHead, 'pl-4')}>Source</TableHead>
                <TableHead className={cn(tableHead, 'text-right')}>Leads</TableHead>
                <TableHead className={cn(tableHead, 'text-right')}>Not contacted</TableHead>
                <TableHead className={cn(tableHead, 'text-right')}>Median first contact</TableHead>
                <TableHead className={cn(tableHead, 'text-right')}>Average</TableHead>
                <TableHead className={cn(tableHead, 'text-right')}>Within SLA</TableHead>
                <TableHead className={cn(tableHead, 'pr-4 text-right')}>SLA missed</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.sources.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={7}>
                    <EmptyState bare title="No leads in this period" />
                  </TableCell>
                </TableRow>
              ) : (
                data.sources.map((row) => (
                  <TableRow key={row.source} className="hover:bg-slate-50/80">
                    <TableCell className="pl-4 font-medium text-heading">{row.source}</TableCell>
                    <TableCell className="text-right tabular-nums">{whole(row.leads)}</TableCell>
                    <TableCell
                      className={cn(
                        'text-right tabular-nums',
                        row.not_contacted > 0 && 'text-amber-700',
                      )}
                    >
                      {whole(row.not_contacted)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {minutesText(row.median_minutes)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {minutesText(row.average_minutes)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      <div className="flex items-center justify-end gap-2">
                        {row.within_sla_pct !== null ? (
                          <Progress
                            className="hidden h-1.5 w-12 bg-slate-100 sm:block"
                            value={Math.min(Math.round(row.within_sla_pct), 100)}
                          />
                        ) : null}
                        <span>{percent(row.within_sla_pct)}</span>
                      </div>
                    </TableCell>
                    <TableCell
                      className={cn(
                        'pr-4 text-right tabular-nums',
                        row.sla_breaches > 0 && 'text-rose-700',
                      )}
                    >
                      {whole(row.sla_breaches)}
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>
      </SectionCard>
      <SectionCard
        title="When leads arrive"
        description="By hour of the day (India time), the five busiest sources"
      >
        {data.hour_series.length === 0 ? (
          <EmptyState bare title="No leads in this period" />
        ) : (
          <EChart
            kind="bar"
            stacked
            className="h-72"
            data={data.hours.map((hour) => ({ name: `${hour}:00`, value: 0 }))}
            series={data.hour_series.map((series) => ({
              name: series.source,
              values: series.values,
            }))}
          />
        )}
      </SectionCard>
    </>
  );
}

const providerNames: Record<string, string> = {
  meta: 'Meta (Facebook / Instagram)',
  google_ads: 'Google Ads',
  website: 'Website form',
  website_chat: 'Website chat',
  portal_inbox: 'Portal inbox (email)',
  justdial: 'Justdial',
  indiamart: 'IndiaMART',
  carwale: 'CarWale',
  cardekho: 'CarDekho',
  whatsapp_business: 'WhatsApp Business',
  whatsapp_cloud: 'WhatsApp Business',
};

type Connection = LeadAnalyticsAlerts['connections'][number];

/** A sign-in that was started and never finished is not a lead source yet; the admin still
 * sees it under Integrations. */
// A sign-in that was cancelled or never finished is not a broken connection; the Ads page
// hides the same rows.
const isUnfinished = (row: { status: string; last_error_code?: string | null }) =>
  row.status === 'AUTHORIZING' ||
  row.status === 'PENDING' ||
  (row.status === 'ERROR' && (row.last_error_code ?? '').startsWith('OAUTH_'));

/** The connection's health in words; problems name who can fix them. */
function health(row: Connection) {
  if (row.status === 'DISCONNECTED')
    return { ok: false, text: 'Disconnected. Ask your admin to reconnect it under Integrations.' };
  const code = row.last_error_code ?? '';
  if (row.status !== 'CONNECTED' && !code)
    return {
      ok: false,
      text: 'It stopped working. Ask your admin to reconnect it under Integrations.',
    };
  if (!code) return { ok: true, text: 'Working' };
  if (code.startsWith('IMAP_'))
    return {
      ok: false,
      text: 'The lead inbox refused its password. Ask your admin to update it under Integrations.',
    };
  if (code.includes('DECRYPT'))
    return {
      ok: false,
      text: 'Its saved login can no longer be read. Ask your admin to reconnect it.',
    };
  if (code.includes('CREDENTIAL') || code.includes('TOKEN') || code.includes('AUTH'))
    return { ok: false, text: 'Its login expired. Ask your admin to reconnect it.' };
  if (code.includes('MAPPING') || code.includes('FIELD'))
    return { ok: false, text: 'A form field did not match. Check the field mapping below.' };
  return { ok: false, text: 'The last read failed; it tries again on the next pass.' };
}

/** Finished connections, problems first, then by name, so what needs fixing is at the top. */
function connectionRows(data: LeadAnalyticsAlerts) {
  return data.connections
    .filter((row) => !isUnfinished(row))
    .sort(
      (left, right) =>
        Number(health(left).ok) - Number(health(right).ok) ||
        (left.name ?? '').localeCompare(right.name ?? ''),
    );
}

/** Names the source that stopped, so the line explains itself without opening Connections. */
function quietText(open: LeadAnalyticsAlerts['open']) {
  const [first] = open;
  if (open.length === 1 && first) {
    const place = first.branch ? ` for ${first.branch}` : '';
    const since = first.last_lead_at ? ` since ${dateTime(first.last_lead_at)}` : '';
    return `No ${first.source} leads${place}${since}. It usually sends about ${whole(Math.round(first.average_daily))} a day.`;
  }
  const names = [...new Set(open.map((row) => row.source))];
  const shown = names.slice(0, 3).join(', ');
  const more = names.length > 3 ? ` and ${whole(names.length - 3)} more` : '';
  return `No new leads lately from ${shown}${more}, which usually send${names.length === 1 ? 's' : ''} every day.`;
}

/** One line on the Sources tab: what is broken or quiet, with a way to the Connections tab. */
function ConnectionStrip({ data, onOpen }: { data: LeadAnalyticsAlerts; onOpen: () => void }) {
  const problems = connectionRows(data).filter((row) => !health(row).ok).length;
  const quiet = data.open.length;
  if (!problems && !quiet) return null;
  const parts = [
    problems
      ? `${whole(problems)} ${problems === 1 ? 'lead connection needs' : 'lead connections need'} attention`
      : null,
    quiet ? quietText(data.open) : null,
  ].filter(Boolean);
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-800">
      <TriangleAlert className="size-4 shrink-0" />
      <span>{parts.join(' · ')}</span>
      <Button size="sm" variant="outline" className="ml-auto h-8 bg-white" onClick={onOpen}>
        See connections
      </Button>
    </div>
  );
}

/** The Connections tab: where leads arrive from, which ones went quiet, and the field mapping. */
function Connections({ data, isLead }: { data: LeadAnalyticsAlerts; isLead: boolean }) {
  const rows = connectionRows(data);
  const problems = rows.filter((row) => !health(row).ok).length;
  const lastLead = rows
    .map((row) => row.last_lead_at)
    .filter((value): value is string => Boolean(value))
    .sort()
    .at(-1);
  const metrics: Metric[] = [
    {
      label: 'Connections working',
      value: whole(rows.length - problems),
      helper: `${whole(rows.length)} connections in all`,
      icon: PlugZap,
      tone: 'bg-emerald-50 text-emerald-700',
    },
    {
      label: 'Need attention',
      value: whole(problems),
      helper: problems ? 'See the reason in the list' : 'Nothing to fix',
      icon: TriangleAlert,
      tone: problems ? 'bg-amber-50 text-amber-700' : 'bg-slate-50 text-slate-600',
    },
    {
      label: 'Quiet sources now',
      value: whole(data.open.length),
      helper: data.open.length ? 'A usual source sent nothing' : 'Every source is sending',
      icon: BellOff,
      tone: data.open.length ? 'bg-rose-50 text-rose-700' : 'bg-slate-50 text-slate-600',
    },
    {
      label: 'Last lead from a connection',
      value: lastLead ? dateTime(lastLead) : '—',
      helper: lastLead ? 'Newest across all connections' : 'No lead through a connection yet',
      icon: Clock,
      tone: 'bg-blue-50 text-blue-700',
    },
  ];
  return (
    <>
      <KpiGrid metrics={metrics} />
      <SectionCard
        title="Lead connections"
        description="Each place leads arrive from. Your admin connects and reconnects them under Integrations."
        flush
      >
        {rows.length === 0 ? (
          <EmptyState
            bare
            title="No lead connection yet"
            description="Your admin connects Meta, Google Ads, the website and portal inboxes under Integrations."
          />
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className={cn(tableHead, 'pl-4')}>Connection</TableHead>
                  <TableHead className={tableHead}>Health</TableHead>
                  <TableHead className={tableHead}>Last read</TableHead>
                  <TableHead className={cn(tableHead, 'pr-4')}>Last lead</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((row) => {
                  const state = health(row);
                  return (
                    <TableRow key={row.id} className="hover:bg-slate-50/80">
                      <TableCell className="pl-4">
                        <span className="block font-medium text-heading">
                          {row.name ?? providerNames[row.provider] ?? row.provider}
                        </span>
                        <span className="block text-xs text-muted-foreground">
                          {providerNames[row.provider] ?? row.provider}
                        </span>
                      </TableCell>
                      <TableCell className="text-xs">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge
                            variant={state.ok ? 'success' : 'warning'}
                            className="rounded px-2 py-0 text-xs"
                          >
                            {state.ok ? 'Working' : 'Needs attention'}
                          </Badge>
                          {!state.ok ? <span className="text-amber-700">{state.text}</span> : null}
                        </div>
                      </TableCell>
                      <TableCell className="text-xs">
                        {row.last_sync_at ? dateTime(row.last_sync_at) : '—'}
                      </TableCell>
                      <TableCell className="pr-4 text-xs">
                        {row.last_lead_at ? dateTime(row.last_lead_at) : 'None yet'}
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
        title="Quiet sources"
        description="A source that usually sends leads has sent none for the hours set in Settings"
        flush
      >
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className={cn(tableHead, 'pl-4')}>Source</TableHead>
                <TableHead className={tableHead}>Showroom</TableHead>
                <TableHead className={cn(tableHead, 'text-right')}>Usually a day</TableHead>
                <TableHead className={tableHead}>Last lead</TableHead>
                <TableHead className={cn(tableHead, 'pr-4')}>Since</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.open.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={5}>
                    <EmptyState bare title="Every source is sending leads" />
                  </TableCell>
                </TableRow>
              ) : (
                data.open.map((row) => (
                  <TableRow key={row.id} className="hover:bg-slate-50/80">
                    <TableCell className="pl-4 font-medium text-heading">{row.source}</TableCell>
                    <TableCell className="text-xs">{row.branch ?? 'No branch'}</TableCell>
                    <TableCell className="text-right tabular-nums">{row.average_daily}</TableCell>
                    <TableCell className="text-xs">{dateTime(row.last_lead_at)}</TableCell>
                    <TableCell className="pr-4 text-xs text-rose-700">
                      {dateOnly(row.alert_date)}
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>
      </SectionCard>
      <SectionCard title="Quiet-source history" description="The last 30 days" flush>
        <ul className="divide-y divide-slate-100">
          {data.history.length === 0 ? (
            <li>
              <EmptyState bare title="No source went quiet in the last 30 days" />
            </li>
          ) : (
            data.history.map((row) => (
              <li
                key={row.id}
                className="flex items-center justify-between gap-3 px-4 py-2 text-sm"
              >
                <span>
                  <span className="font-medium text-heading">{row.source}</span>
                  <span className="text-xs text-muted-foreground">
                    {' '}
                    · {row.branch ?? 'No branch'}
                  </span>
                </span>
                <AlertWhen alertDate={row.alert_date} resolvedAt={row.resolved_at} />
              </li>
            ))
          )}
        </ul>
      </SectionCard>
      {isLead ? <MarketingAdFieldMapping /> : null}
    </>
  );
}

function AlertWhen({
  alertDate,
  resolvedAt,
}: {
  alertDate: string;
  resolvedAt: string | null;
}): ReactNode {
  return (
    <span className="text-xs text-heading-soft">
      {dateOnly(alertDate)} · {resolvedAt ? `leads again ${dateTime(resolvedAt)}` : 'still quiet'}
    </span>
  );
}
