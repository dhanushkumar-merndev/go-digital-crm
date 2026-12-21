'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { BellOff, CalendarDays, CalendarRange, Inbox, PlugZap, TrendingUp } from 'lucide-react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useState, type ReactNode } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { PipelineFunnel } from '@/components/charts/pipeline-funnel';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { PerformanceDateRangeSelector } from '@/components/shared/performance-date-range-selector';
import { SectionCard } from '@/components/shared/section-card';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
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
import { dateOnly, dateTime, minutesText, percent, rupees, whole } from './marketing-desk-shared';

// Lead Analytics (owner plan 2026-12-17): how many leads each source sends by day, how good they
// are, which showroom and car they are for, how fast they are answered, and sources that went quiet.

const MAX_DAYS = 365;

/** The page reads at most a year at a time; "All time" becomes the last year. */
function clamp(range: PerformanceDateRange): PerformanceDateRange {
  const to = new Date(`${range.to}T00:00:00Z`);
  const earliest = new Date(to.getTime() - (MAX_DAYS - 1) * 86_400_000).toISOString().slice(0, 10);
  return { from: range.from < earliest ? earliest : range.from, to: range.to };
}

const tableHead = 'h-9 bg-slate-50 text-xs font-semibold uppercase tracking-wide text-heading-soft';

export function LeadAnalytics({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const initial = (searchParams.get('tab') ?? 'BY_DAY').toUpperCase() as AnalyticsTab;
  const [tab, setTab] = useState<AnalyticsTab>(
    analyticsTabs.includes(initial) ? initial : 'BY_DAY',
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
        actions={<PerformanceDateRangeSelector value={range} onChange={setRange} />}
      />
      <UnderlineTabs
        ariaLabel="Lead analytics"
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
          title="Lead analytics could not be loaded"
          description="Try again. If it keeps failing, your lead or marketing permission may have changed."
          reference="GDM-LEAD-ANALYTICS"
          onRetry={() => void analytics.refetch()}
          retrying={analytics.isFetching}
        />
      ) : !data ? (
        <div className="space-y-3">
          <Skeleton className="h-[118px] rounded-xl" />
          <Skeleton className="h-80 rounded-xl" />
        </div>
      ) : (
        <TabBody
          data={data}
          sources={sources}
          onSources={setSources}
          label={performanceRangeLabel(period)}
          previousLabel={previousRangeLabel(period.from, period.to)}
        />
      )}
    </PageShell>
  );
}

function TabBody({
  data,
  sources,
  onSources,
  label,
  previousLabel,
}: {
  data: LeadAnalytics;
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
  return <Alerts data={data} />;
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
                <TableRow key={row.source}>
                  <TableCell className="pl-4 font-medium text-heading">{row.source}</TableCell>
                  <TableCell className="text-right tabular-nums">{whole(row.today)}</TableCell>
                  <TableCell className="text-right tabular-nums">{whole(row.yesterday)}</TableCell>
                  <TableCell className="text-right tabular-nums">{whole(row.this_week)}</TableCell>
                  <TableCell className="text-right tabular-nums">{whole(row.this_month)}</TableCell>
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
      </SectionCard>
      <SectionCard
        title="Campaigns"
        description="The 25 campaigns that brought the most leads in the period"
        flush
      >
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
                <TableRow key={`${row.source}:${row.campaign}`}>
                  <TableCell
                    className="max-w-80 truncate pl-4 font-medium text-heading"
                    title={row.campaign}
                  >
                    {row.campaign}
                  </TableCell>
                  <TableCell className="text-xs">{row.source}</TableCell>
                  <TableCell className="text-right tabular-nums">{whole(row.leads)}</TableCell>
                  <TableCell className="text-right tabular-nums">{whole(row.qualified)}</TableCell>
                  <TableCell className="pr-4 text-right tabular-nums">
                    {whole(row.bookings)}
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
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
  return (
    <>
      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title={
            sources.length === 1
              ? `${sources[0]}: from lead to booking`
              : 'Every source: from lead to booking'
          }
          description={label}
          className="xl:col-span-5"
          action={
            <Select
              value={sources[0] ?? 'all'}
              onValueChange={(value) => onSources(value === 'all' ? [] : [String(value)])}
            >
              <SelectTrigger className="h-8 w-44 bg-white text-xs" aria-label="Funnel source">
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
            <PipelineFunnel stages={data.funnel} valueLabel="Leads" />
          ) : (
            <EmptyState bare title="No leads in this period" />
          )}
        </SectionCard>
        <SectionCard
          title="Conversion by source"
          description="Bookings out of every 100 leads"
          className="xl:col-span-7"
        >
          {data.sources.length === 0 ? (
            <EmptyState bare title="No leads in this period" />
          ) : (
            <EChart
              kind="bar"
              className="h-72"
              data={data.sources.slice(0, 10).map((row) => ({
                name: row.source,
                value: row.leads,
                secondary: row.bookings,
              }))}
              seriesNames={['Leads', 'Bookings']}
            />
          )}
        </SectionCard>
      </div>
      <SectionCard
        title="Quality by source"
        description="Leads that arrived in the period and what became of them"
        flush
      >
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className={cn(tableHead, 'pl-4')}>Source</TableHead>
              <TableHead className={cn(tableHead, 'text-right')}>Leads</TableHead>
              <TableHead className={cn(tableHead, 'text-right')}>Contacted</TableHead>
              <TableHead className={cn(tableHead, 'text-right')}>Qualified</TableHead>
              <TableHead className={cn(tableHead, 'text-right')}>Test drives</TableHead>
              <TableHead className={cn(tableHead, 'text-right')}>Bookings</TableHead>
              <TableHead className={cn(tableHead, 'text-right')}>Conversion</TableHead>
              <TableHead className={cn(tableHead, 'text-right')}>Duplicates</TableHead>
              <TableHead className={cn(tableHead, 'text-right')}>Cost / lead</TableHead>
              <TableHead className={cn(tableHead, 'pr-4')}>Why lost</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.sources.map((row) => (
              <TableRow key={row.source}>
                <TableCell className="pl-4 font-medium text-heading">{row.source}</TableCell>
                <TableCell className="text-right tabular-nums">{whole(row.leads)}</TableCell>
                <TableCell className="text-right tabular-nums">{whole(row.contacted)}</TableCell>
                <TableCell className="text-right tabular-nums">{whole(row.qualified)}</TableCell>
                <TableCell className="text-right tabular-nums">{whole(row.test_drives)}</TableCell>
                <TableCell className="text-right tabular-nums">{whole(row.bookings)}</TableCell>
                <TableCell className="text-right font-semibold tabular-nums text-heading">
                  {percent(row.conversion)}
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
                  <TableRow key={`${key}:${row.source}`}>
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
                <TableRow key={row.source}>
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
                    {percent(row.within_sla_pct)}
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
  website: 'Website',
  whatsapp_cloud: 'WhatsApp Business',
  cardekho: 'CarDekho',
  carwale: 'CarWale',
  justdial: 'Justdial',
  indiamart: 'IndiaMART',
};

function Alerts({ data }: { data: LeadAnalyticsAlerts }) {
  const failing = data.connections.filter(
    (row) => row.status !== 'CONNECTED' || row.last_error_code,
  );
  const metrics: Metric[] = [
    {
      label: 'Quiet sources now',
      value: whole(data.open.length),
      helper: 'No lead for longer than usual',
      icon: BellOff,
      tone: data.open.length > 0 ? 'bg-rose-50 text-rose-700' : 'bg-slate-50 text-slate-600',
    },
    {
      label: 'Lead connections with a problem',
      value: whole(failing.length),
      helper: `${whole(data.connections.length)} connections in all`,
      icon: PlugZap,
      tone: failing.length > 0 ? 'bg-amber-50 text-amber-700' : 'bg-emerald-50 text-emerald-700',
    },
  ];
  return (
    <>
      <KpiGrid metrics={metrics} className="xl:grid-cols-2" />
      <SectionCard
        title="Quiet sources"
        description="A source that usually sends leads has sent none for the hours set in Settings"
        flush
      >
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
                <TableRow key={row.id}>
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
      </SectionCard>
      <SectionCard
        title="Lead connections"
        description="Where leads come in from; your admin fixes a failing one"
        flush
      >
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className={cn(tableHead, 'pl-4')}>Connection</TableHead>
              <TableHead className={tableHead}>Status</TableHead>
              <TableHead className={tableHead}>Last lead</TableHead>
              <TableHead className={cn(tableHead, 'pr-4')}>Last read</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.connections.map((row) => (
              <TableRow key={row.id}>
                <TableCell className="pl-4">
                  <span className="block font-medium text-heading">
                    {providerNames[row.provider] ?? row.provider}
                  </span>
                  <span className="block text-xs text-muted-foreground">{row.name}</span>
                </TableCell>
                <TableCell>
                  <Badge
                    variant={
                      row.status === 'CONNECTED' && !row.last_error_code ? 'success' : 'warning'
                    }
                    className="rounded px-2 py-0 text-xs"
                  >
                    {row.status === 'CONNECTED'
                      ? row.last_error_code
                        ? 'Connected, last read failed'
                        : 'Working'
                      : 'Needs attention'}
                  </Badge>
                </TableCell>
                <TableCell className="text-xs">{dateTime(row.last_lead_at)}</TableCell>
                <TableCell className="pr-4 text-xs">{dateTime(row.last_sync_at)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </SectionCard>
      <SectionCard title="Alert history" description="The last 30 days" flush>
        <ul className="divide-y divide-slate-100">
          {data.history.length === 0 ? (
            <li>
              <EmptyState bare title="No alerts in the last 30 days" />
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
