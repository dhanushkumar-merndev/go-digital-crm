'use client';

import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import {
  CarFront,
  Coins,
  ExternalLink,
  Eye,
  ImageOff,
  IndianRupee,
  MousePointerClick,
  Radio,
  RefreshCw,
  Search,
  Target,
  Users,
} from 'lucide-react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { KpiGrid, kpiGridColumns } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { PerformanceDateRangeSelector } from '@/components/shared/performance-date-range-selector';
import { SectionCard } from '@/components/shared/section-card';
import { TablePagination } from '@/components/shared/table-pagination';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/toast';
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
import { performanceRangeForLastDays, performanceRangeLabel } from '@/lib/performance-date-range';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import {
  adActivities,
  adObjectiveLabel,
  adPlatformLabels,
  adPlatforms,
  adSorts,
  adStatusText,
  adSyncPending,
  adSyncText,
  fetchAdCampaignDetail,
  fetchAdCampaignList,
  fetchAdCampaigns,
  marketingErrorText,
  requestAdSync,
  type AdActivity,
  type AdCampaign,
  type AdCampaignDetail,
  type AdPlatform,
  type AdSort,
  type AdsPage,
} from './marketing-desk-api';
import {
  dateOnly,
  dateTime,
  percent,
  rupees,
  useInvalidateMarketing,
  whole,
} from './marketing-desk-shared';

// Ads (owner plan 2026-12-17): Meta and Google campaigns side by side, read from the ad accounts
// (read-only), joined with the CRM's own leads and bookings, so cost per lead and per booking are
// real numbers. A figure the provider has not sent shows "—", never ₹0.

const tableHead = 'h-9 bg-slate-50 text-xs font-semibold uppercase tracking-wide text-heading-soft';
const MAX_DAYS = 400;

const platformNames: Record<string, string> = { META: 'Meta', GOOGLE_ADS: 'Google' };

export function AdsWorkspace({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const initial = (searchParams.get('platform') ?? 'ALL').toUpperCase() as AdPlatform;
  const [platform, setPlatform] = useState<AdPlatform>(
    adPlatforms.includes(initial) ? initial : 'ALL',
  );
  const [range, setRange] = useState(() => performanceRangeForLastDays(30));
  const [openCampaign, setOpenCampaign] = useState<string | null>(null);
  const to = range.to;
  const earliest = new Date(new Date(`${to}T00:00:00Z`).getTime() - (MAX_DAYS - 1) * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const from = range.from < earliest ? earliest : range.from;
  const ads = useQuery({
    queryKey: ['marketing-desk', 'ads', ...workspaceQueryScope(session), platform, from, to],
    queryFn: ({ signal }) => fetchAdCampaigns({ platform, from, to }, signal),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
    // While a read someone asked for is running, look for its end.
    refetchInterval: (query) =>
      query.state.data?.connections.some((row) => adSyncPending(row)) ? 4_000 : false,
  });
  // No toast on the press: the row shows "Reading now", and the toast comes with the result.
  const sync = useMutation({
    meta: { toast: false },
    mutationFn: requestAdSync,
    onSuccess: () => void ads.refetch(),
    onError: (error) =>
      toast.add({
        type: 'error',
        title: 'Could not ask for a read',
        description: marketingErrorText(error),
      }),
  });
  useSyncResults(ads.data?.connections);
  const changePlatform = (next: AdPlatform) => {
    setPlatform(next);
    const params = new URLSearchParams(searchParams.toString());
    params.set('platform', next);
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  };
  const data = ads.data;
  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        actions={<PerformanceDateRangeSelector value={range} onChange={setRange} />}
      />
      <UnderlineTabs
        ariaLabel="Ad platforms"
        tabs={adPlatforms.map((value) => ({ value, label: adPlatformLabels[value] }))}
        value={platform}
        onValueChange={changePlatform}
      />
      {ads.isError ? (
        <ErrorState
          title="Ads could not be loaded"
          description="Try again. If it keeps failing, your marketing permission may have changed."
          reference="GDM-MARKETING-ADS"
          onRetry={() => void ads.refetch()}
          retrying={ads.isFetching}
        />
      ) : !data ? (
        <div className="space-y-4">
          <div className={cn('grid gap-2.5', kpiGridColumns(8))}>
            {Array.from({ length: 8 }, (_, index) => (
              <Skeleton key={index} className="h-[118px] rounded-xl" />
            ))}
          </div>
          <Skeleton className="h-72 rounded-xl" />
        </div>
      ) : (
        <>
          <Connections
            data={data}
            asking={sync.isPending ? sync.variables : null}
            onSync={(id) => sync.mutate(id)}
          />
          <AdsOverview
            data={data}
            label={performanceRangeLabel({ from, to })}
            onOpen={setOpenCampaign}
          />
          <CampaignList
            key={`${platform}:${from}:${to}`}
            platform={platform}
            from={from}
            to={to}
            onOpen={setOpenCampaign}
          />
        </>
      )}
      {openCampaign ? (
        <CampaignSheet
          campaignId={openCampaign}
          from={from}
          to={to}
          connections={data?.connections ?? []}
          onClose={() => setOpenCampaign(null)}
        />
      ) : null}
    </PageShell>
  );
}

type AdConnection = AdsPage['connections'][number];

function connectionTitle(row: AdConnection) {
  const kind = row.provider === 'google_ads' ? 'Google Ads' : 'Meta ads';
  if (row.account_ids.length) return `${kind} · ${row.account_ids.map(adAccountId).join(', ')}`;
  return row.name && !/^(google|meta) ads$/i.test(row.name) ? `${kind} · ${row.name}` : kind;
}

function connectionProblem(row: AdConnection) {
  return row.status === 'CONNECTED'
    ? adSyncText(row.last_error_code)
    : 'This connection needs your admin: reconnect it under Integrations.';
}

/** Tells the person how each read they were waiting for ended, and refreshes the numbers. */
function useSyncResults(connections: AdConnection[] | undefined) {
  const invalidate = useInvalidateMarketing();
  const waiting = useRef(new Set<string>());
  const [, setChecked] = useState(0);
  const reading = connections?.some((row) => adSyncPending(row)) ?? false;
  // Unchanged answers do not redraw the page, so the ten-minute limit is checked on a timer.
  useEffect(() => {
    if (!reading) return;
    const timer = setInterval(() => setChecked((count) => count + 1), 30_000);
    return () => clearInterval(timer);
  }, [reading]);
  useEffect(() => {
    for (const row of connections ?? []) {
      if (adSyncPending(row)) {
        waiting.current.add(row.id);
        continue;
      }
      if (!waiting.current.delete(row.id)) continue;
      const title = connectionTitle(row);
      const ended =
        row.last_finished_at !== null &&
        row.sync_requested_at !== null &&
        new Date(row.last_finished_at) >= new Date(row.sync_requested_at);
      const problem = connectionProblem(row);
      if (!ended)
        toast.add({
          type: 'error',
          title: `${title}: no answer yet`,
          description: 'The read is taking longer than usual. Try again in a few minutes.',
        });
      else if (problem)
        toast.add({ type: 'error', title: `${title}: not read`, description: problem });
      else
        toast.add({
          type: 'success',
          title: `${title}: up to date`,
          description: row.last_campaign_count
            ? `${whole(row.last_campaign_count)} campaign${row.last_campaign_count === 1 ? '' : 's'} read.`
            : 'The account answered, but it has no campaigns in the last 30 days.',
        });
      invalidate();
    }
  }, [connections, invalidate, reading]);
}

function Connections({
  data,
  asking,
  onSync,
}: {
  data: AdsPage;
  asking: string | null;
  onSync: (id: string) => void;
}) {
  if (data.connections.length === 0)
    return (
      <p className="rounded-lg border border-dashed border-slate-200 bg-white px-4 py-3 text-xs text-heading-soft">
        No ad account is connected for this view. Your admin connects Meta and Google Ads under
        Integrations; spend then shows here.
      </p>
    );
  const rows = data.connections.map((row) => ({
    row,
    broken: row.status !== 'CONNECTED',
    reading: asking === row.id || adSyncPending(row),
    problem: connectionProblem(row),
  }));
  const reading = rows.filter((item) => item.reading).length;
  const lastRead = data.connections
    .map((row) => row.last_synced_at)
    .filter((value): value is string => Boolean(value))
    .sort()
    .at(-1);
  const working = rows.filter((item) => !item.problem).length;
  const needAdmin = rows.length - working;
  // One line for the accounts; details and Sync now in a popover (owner review 2026-12-17).
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-200/90 bg-white px-4 py-2.5 text-sm">
      <span className="font-medium text-heading">Ad accounts</span>
      <span className="text-heading-soft">
        {working} connected
        {needAdmin ? (
          <span className="font-medium text-amber-700"> · {needAdmin} need attention</span>
        ) : null}
        {lastRead ? ` · last read ${dateTime(lastRead)}` : ''}
      </span>
      {reading ? (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-700">
          <RefreshCw className="size-3.5 animate-spin" /> Reading now…
        </span>
      ) : null}
      <Popover>
        <PopoverTrigger asChild>
          <Button size="sm" variant="outline" className="ml-auto h-8">
            Details and Sync now
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-[26rem] p-0">
          <ul className="max-h-80 divide-y divide-slate-100 overflow-y-auto">
            {rows.map(({ row, broken, reading: readingNow, problem }) => (
              <li key={row.id} className="flex items-start justify-between gap-3 px-4 py-2.5">
                <span className="min-w-0">
                  <span className="block truncate text-sm font-medium text-heading">
                    {connectionTitle(row)}
                  </span>
                  <span
                    className={cn(
                      'block text-xs',
                      readingNow
                        ? 'text-blue-700'
                        : problem
                          ? 'text-amber-700'
                          : 'text-muted-foreground',
                    )}
                  >
                    {readingNow
                      ? 'Reading now, usually a minute or two. You can keep working.'
                      : (problem ??
                        (row.last_synced_at
                          ? `Read ${dateTime(row.last_synced_at)}`
                          : 'Not read yet; the first read runs within the day.'))}
                  </span>
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={readingNow || broken}
                  onClick={() => onSync(row.id)}
                  aria-label={`Sync ${row.name ?? 'account'} now`}
                >
                  <RefreshCw className={cn('size-3.5', readingNow && 'animate-spin')} />
                  {readingNow ? 'Reading…' : 'Sync now'}
                </Button>
              </li>
            ))}
          </ul>
        </PopoverContent>
      </Popover>
    </div>
  );
}

// Google shows customer ids as 123-456-7890; Meta's as act_123.
function adAccountId(id: string) {
  return /^\d{10}$/.test(id) ? `${id.slice(0, 3)}-${id.slice(3, 6)}-${id.slice(6)}` : id;
}

const ACTIVE_BADGE = 'bg-emerald-50 text-emerald-700';
const adTone = (status: string) => {
  const text = adStatusText(status);
  if (text === 'Running') return ACTIVE_BADGE;
  if (['Not approved', 'Has a problem', 'Needs billing details'].includes(text))
    return 'bg-rose-50 text-rose-700';
  if (text === 'Paused') return 'bg-amber-50 text-amber-700';
  return 'bg-slate-100 text-slate-600';
};

function StatusPill({ status }: { status: string }) {
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center rounded px-1.5 py-0.5 text-[11px] font-medium',
        adTone(status),
      )}
    >
      {adStatusText(status)}
    </span>
  );
}

function AdsOverview({
  data,
  label,
  onOpen,
}: {
  data: AdsPage;
  label: string;
  onOpen: (id: string) => void;
}) {
  // A figure is missing only when no account in view has been read. Once Google or Meta has
  // answered and named no spend, it is ₹0, not a dash (owner review 2026-12-21).
  const read = data.connections.some((row) => row.status === 'CONNECTED' && row.last_synced_at);
  const known = (value: number | null) => value ?? (read ? 0 : null);
  const k = data.kpis;
  const metrics: Metric[] = [
    {
      label: 'Amount spent',
      value: rupees(known(k.spend)),
      helper: `${whole(k.active_campaigns)} running of ${whole(k.total_campaigns)} campaigns`,
      icon: IndianRupee,
      tone: 'bg-emerald-50 text-emerald-700',
    },
    {
      label: 'Results',
      value: whole(known(k.results)),
      helper: `Leads the platform counted · ${rupees(k.cost_per_result)} each`,
      icon: Target,
      tone: 'bg-teal-50 text-teal-700',
    },
    {
      label: 'Impressions',
      value: whole(known(k.impressions)),
      helper: `${rupees(k.cpm, 2)} per 1,000`,
      icon: Eye,
      tone: 'bg-blue-50 text-blue-700',
    },
    {
      label: 'Reach',
      value: whole(k.reach),
      helper: 'Each day’s people, added up (Meta)',
      icon: Radio,
      tone: 'bg-cyan-50 text-cyan-700',
    },
    {
      label: 'Clicks',
      value: whole(known(k.clicks)),
      helper: `${percent(k.ctr)} of impressions`,
      icon: MousePointerClick,
      tone: 'bg-indigo-50 text-indigo-700',
    },
    {
      label: 'Cost per click',
      value: rupees(k.cpc, 2),
      helper: label,
      icon: Coins,
      tone: 'bg-amber-50 text-amber-700',
    },
    {
      label: 'Leads in the CRM',
      value: whole(k.crm_leads),
      helper: `Naming a campaign · ${rupees(k.cost_per_lead)} each`,
      icon: Users,
      tone: 'bg-violet-50 text-violet-700',
    },
    {
      label: 'Bookings',
      value: whole(k.bookings),
      helper: `${rupees(k.cost_per_booking)} per booking`,
      icon: CarFront,
      tone: 'bg-emerald-50 text-emerald-700',
    },
  ];
  const spent = data.daily.spend.some((value) => value !== null && value > 0);
  const hasLeads = data.daily.leads.some((value) => value > 0);
  const results = (row: AdCampaign) => row.provider_leads ?? row.conversions ?? 0;
  return (
    <>
      <KpiGrid metrics={metrics.slice(0, 4)} />
      <KpiGrid metrics={metrics.slice(4)} />
      <div className="grid gap-4 xl:grid-cols-2">
        <SectionCard title="Spent per day" description={label}>
          {spent ? (
            <EChart
              kind="line"
              className="h-60"
              data={data.dates.map((date, index) => ({
                name: formatDayMonth(date),
                value: data.daily.spend[index] ?? 0,
              }))}
              seriesNames={['Spent (₹)', '']}
              hideLegend
            />
          ) : (
            <EmptyState bare title="No spend in this period" description="Pick a longer period." />
          )}
        </SectionCard>
        <SectionCard title="CRM leads per day" description="Leads that name one of these campaigns">
          {hasLeads ? (
            <EChart
              kind="line"
              className="h-60"
              data={data.dates.map((date, index) => ({
                name: formatDayMonth(date),
                value: data.daily.leads[index] ?? 0,
              }))}
              seriesNames={['Leads', '']}
              colors={['#14b8a6']}
              hideLegend
            />
          ) : (
            <EmptyState bare title="No CRM lead named a campaign in this period" />
          )}
        </SectionCard>
        <RankedCampaigns
          title="Spent per campaign"
          rows={data.campaigns.map((row) => ({
            id: row.id,
            name: row.name,
            value: row.spend ?? 0,
          }))}
          format={(value) => rupees(value)}
          onOpen={onOpen}
        />
        <RankedCampaigns
          title="Results per campaign"
          rows={data.campaigns.map((row) => ({ id: row.id, name: row.name, value: results(row) }))}
          format={(value) => whole(value)}
          bar="bg-teal-500"
          onOpen={onOpen}
        />
      </div>
    </>
  );
}

const TOP_CAMPAIGNS = 6;

// Names are long, so each gets its own line above its bar; an axis would cut them.
function RankedCampaigns({
  title,
  rows,
  format,
  bar = 'bg-primary',
  onOpen,
}: {
  title: string;
  rows: { id: string; name: string; value: number }[];
  format: (value: number) => string;
  bar?: string;
  onOpen: (id: string) => void;
}) {
  const [all, setAll] = useState(false);
  const ranked = rows
    .filter((row) => row.value > 0)
    .sort((left, right) => right.value - left.value);
  const shown = all ? ranked : ranked.slice(0, TOP_CAMPAIGNS);
  const top = ranked[0]?.value ?? 0;
  return (
    <SectionCard
      title={title}
      action={
        ranked.length > TOP_CAMPAIGNS ? (
          <Button size="sm" variant="ghost" className="h-7" onClick={() => setAll(!all)}>
            {all ? `Top ${TOP_CAMPAIGNS}` : `Show all ${ranked.length}`}
          </Button>
        ) : undefined
      }
    >
      {shown.length === 0 ? (
        <EmptyState bare title="Nothing in this period" />
      ) : (
        <ul className="max-h-72 space-y-1 overflow-y-auto">
          {shown.map((row) => (
            <li key={row.id}>
              <button
                type="button"
                onClick={() => onOpen(row.id)}
                className="w-full rounded-md px-1.5 py-1 text-left hover:bg-slate-50"
              >
                <span className="flex items-baseline justify-between gap-3 text-xs">
                  <span className="truncate text-heading-soft" title={row.name}>
                    {row.name}
                  </span>
                  <span className="shrink-0 font-semibold tabular-nums text-heading">
                    {format(row.value)}
                  </span>
                </span>
                <span className="mt-1 block h-1.5 overflow-hidden rounded-full bg-slate-100">
                  <span
                    className={cn('block h-full rounded-full', bar)}
                    style={{ width: `${Math.max((row.value / top) * 100, 1)}%` }}
                  />
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
}

function CampaignList({
  platform,
  from,
  to,
  onOpen,
}: {
  platform: AdPlatform;
  from: string;
  to: string;
  onOpen: (id: string) => void;
}) {
  const session = useWorkspaceSession();
  const [searchInput, setSearchInput] = useState('');
  // Null until someone picks: running campaigns, or all of them when none runs.
  const [activity, setActivity] = useState<AdActivity | null>(null);
  const [sort, setSort] = useState<AdSort>('SPENT');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const search = useDebouncedValue(searchInput, 300);
  const input = { platform, from, to, search, activity, sort, page, pageSize };
  const list = useQuery({
    queryKey: ['marketing-desk', 'ad-campaign-list', ...workspaceQueryScope(session), input],
    queryFn: ({ signal }) => fetchAdCampaignList(input, signal),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const data = list.data;
  const filtered = Boolean(searchInput) || activity !== null || sort !== 'SPENT';
  return (
    <div className="sales-consultant-list-card overflow-hidden rounded-xl border border-slate-200/90 bg-white">
      <div className="flex flex-wrap items-end gap-3 border-b p-4">
        <label className="grid min-w-56 flex-1 gap-1 text-xs font-medium text-[var(--label)]">
          Search
          <span className="relative">
            <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              className="h-8 bg-white pl-9"
              value={searchInput}
              maxLength={100}
              onChange={(event) => {
                setPage(1);
                setSearchInput(event.target.value);
              }}
              placeholder="Campaign name"
            />
          </span>
        </label>
        <label className="grid w-52 gap-1 text-xs font-medium text-[var(--label)]">
          Status
          <Select
            value={activity ?? data?.activity ?? 'RUNNING'}
            onValueChange={(value) => {
              setPage(1);
              setActivity(value as AdActivity);
            }}
          >
            <SelectTrigger className="h-8 bg-white" aria-label="Campaign status">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.entries(adActivities).map(([value, name]) => (
                <SelectItem key={value} value={value}>
                  {name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
        <label className="grid w-52 gap-1 text-xs font-medium text-[var(--label)]">
          Sort by
          <Select
            value={sort}
            onValueChange={(value) => {
              setPage(1);
              setSort(value as AdSort);
            }}
          >
            <SelectTrigger className="h-8 bg-white" aria-label="Sort campaigns">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.entries(adSorts).map(([value, name]) => (
                <SelectItem key={value} value={value}>
                  {name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
        {filtered ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-8"
            onClick={() => {
              setSearchInput('');
              setActivity(null);
              setSort('SPENT');
              setPage(1);
            }}
          >
            Clear filters
          </Button>
        ) : null}
      </div>
      {list.isError ? (
        <div className="p-4">
          <ErrorState
            title="Campaigns could not be loaded"
            reference="GDM-MARKETING-AD-LIST"
            onRetry={() => void list.refetch()}
            retrying={list.isFetching}
          />
        </div>
      ) : !data ? (
        <Skeleton className="m-4 h-56 rounded-xl" />
      ) : (
        <>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className={cn(tableHead, 'pl-4')}>Campaign</TableHead>
                  <TableHead className={cn(tableHead, 'text-right')}>Spent</TableHead>
                  <TableHead className={cn(tableHead, 'text-right')}>Results</TableHead>
                  <TableHead className={cn(tableHead, 'text-right')}>Cost / result</TableHead>
                  <TableHead className={cn(tableHead, 'text-right')}>Impressions</TableHead>
                  <TableHead className={cn(tableHead, 'text-right')}>CTR</TableHead>
                  <TableHead className={cn(tableHead, 'text-right')}>CRM leads</TableHead>
                  <TableHead className={cn(tableHead, 'text-right')}>Bookings</TableHead>
                  <TableHead className={cn(tableHead, 'pr-4')}>Last active</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.records.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={9}>
                      <EmptyState
                        bare
                        title={filtered ? 'No campaign matches' : 'No campaigns here yet'}
                        description={
                          filtered
                            ? 'Clear the filters to see every campaign.'
                            : 'Campaigns appear after the ad account is read.'
                        }
                      />
                    </TableCell>
                  </TableRow>
                ) : (
                  data.records.map((row) => (
                    <TableRow
                      key={row.id}
                      className="cursor-pointer hover:bg-slate-50/80"
                      tabIndex={0}
                      onClick={() => onOpen(row.id)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') onOpen(row.id);
                      }}
                    >
                      <TableCell className="max-w-96 pl-4">
                        <span className="block truncate font-medium text-heading" title={row.name}>
                          {row.name}
                        </span>
                        <span className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                          <StatusPill status={row.status} />
                          {[
                            platformNames[row.platform] ?? row.platform,
                            adObjectiveLabel(row.objective),
                            row.branch,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </span>
                      </TableCell>
                      <TableCell className="text-right font-semibold tabular-nums text-heading">
                        {rupees(row.spend)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {whole(row.results)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {rupees(row.cost_per_result)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {whole(row.impressions)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{percent(row.ctr)}</TableCell>
                      <TableCell className="text-right tabular-nums">
                        {whole(row.crm_leads)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {whole(row.bookings)}
                      </TableCell>
                      <TableCell className="pr-4 text-xs text-heading-soft">
                        {row.last_active ? dateOnly(row.last_active) : 'No spend read'}
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
          <TablePagination
            page={page}
            pageSize={pageSize}
            total={data.total}
            onPageChange={setPage}
            onPageSizeChange={(size) => {
              setPageSize(size);
              setPage(1);
            }}
          />
        </>
      )}
    </div>
  );
}

/** Meta's picture links are signed and expire; a dead one shows an icon until the next read. */
function AdPicture({ url }: { url: string | null }) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  if (!url || failedUrl === url)
    return (
      <span className="grid aspect-square w-full place-items-center border-b border-slate-200 bg-slate-50 text-slate-400">
        <span className="grid place-items-center gap-1 text-xs">
          <ImageOff className="size-6" /> No picture
        </span>
      </span>
    );
  return (
    // eslint-disable-next-line @next/next/no-img-element -- short-lived signed link from Meta
    <img
      src={url}
      alt=""
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailedUrl(url)}
      className="aspect-square w-full border-b border-slate-200 bg-slate-50 object-contain"
    />
  );
}

/** One ad the way an ad library shows it: picture, words, then what it did in the period. */
function AdCard({ ad, platform }: { ad: AdCampaignDetail['ads'][number]; platform: string }) {
  return (
    <li className="flex flex-col overflow-hidden rounded-xl border border-slate-200/90 bg-white">
      <AdPicture url={ad.thumbnail_url} />
      <div className="flex flex-1 flex-col gap-2 p-3 text-sm">
        <div className="flex items-start justify-between gap-2">
          <span className="min-w-0 break-words font-medium text-heading">{ad.name}</span>
          <StatusPill status={ad.status} />
        </div>
        {ad.text ? (
          <p className="line-clamp-3 whitespace-pre-line text-xs text-heading-soft">{ad.text}</p>
        ) : null}
        {ad.spend === null ? (
          <p className="text-xs text-muted-foreground">Not shown in this period</p>
        ) : (
          <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs tabular-nums">
            {(
              [
                ['Spent', rupees(ad.spend)],
                ['Results', whole(ad.results)],
                ['Impressions', whole(ad.impressions)],
                ['Clicks', whole(ad.clicks)],
              ] as const
            ).map(([name, value]) => (
              <div key={name} className="flex justify-between gap-2">
                <dt className="text-muted-foreground">{name}</dt>
                <dd className="font-medium text-heading">{value}</dd>
              </div>
            ))}
          </dl>
        )}
        <div className="mt-auto flex flex-wrap items-center justify-between gap-2 pt-1 text-xs">
          <span className="text-muted-foreground">
            {ad.created_at ? `Since ${dateOnly(ad.created_at)}` : ''}
          </span>
          {ad.preview_url ? (
            <a
              href={ad.preview_url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 font-medium text-blue-600 hover:underline"
            >
              {platform === 'META' ? 'Preview on Facebook' : 'Open its page'}
              <ExternalLink className="size-3" />
            </a>
          ) : null}
        </div>
      </div>
    </li>
  );
}

function CampaignSheet({
  campaignId,
  from,
  to,
  connections,
  onClose,
}: {
  campaignId: string;
  from: string;
  to: string;
  connections: AdConnection[];
  onClose: () => void;
}) {
  const [showDays, setShowDays] = useState(false);
  const detail = useQuery({
    queryKey: ['marketing-desk', 'ad-campaign', campaignId, from, to],
    queryFn: ({ signal }) => fetchAdCampaignDetail({ campaignId, from, to }, signal),
    retry: retryRpcRead,
  });
  const data = detail.data;
  const figures = data?.figures;
  // Every account of this platform failing explains why its ads are missing.
  const accounts = connections.filter(
    (row) => (row.provider === 'google_ads' ? 'GOOGLE_ADS' : 'META') === data?.platform,
  );
  const accountProblem =
    accounts.length && accounts.every((row) => connectionProblem(row))
      ? connectionProblem(accounts[0]!)
      : null;
  const label = performanceRangeLabel({ from, to });
  const each = (part: number | null | undefined, count: number | null | undefined) =>
    part !== null && part !== undefined && count ? rupees(part / count) : '—';
  const facts = data
    ? [
        platformNames[data.platform] ?? data.platform,
        adObjectiveLabel(data.objective),
        data.launched_at ? `launched ${dateOnly(data.launched_at)}` : null,
        data.daily_budget !== null
          ? `${rupees(data.daily_budget)} a day`
          : data.lifetime_budget !== null
            ? `${rupees(data.lifetime_budget)} in total`
            : data.budget !== null
              ? `budget ${rupees(data.budget)}`
              : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : 'Loading…';
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="flex w-full flex-col gap-0 p-0 sm:max-w-2xl">
        <SheetHeader className="border-b px-6 py-4 pr-12">
          <SheetTitle className="flex flex-wrap items-center gap-2">
            {data?.name ?? 'Campaign'}
            {data ? <StatusPill status={data.effective_status ?? data.status} /> : null}
          </SheetTitle>
          <SheetDescription>{facts}</SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto bg-slate-50/40 px-6 py-5">
          {detail.isError ? (
            <ErrorState
              title="This campaign could not be opened"
              reference="GDM-MARKETING-AD-CAMPAIGN"
              onRetry={() => void detail.refetch()}
              retrying={detail.isFetching}
            />
          ) : !data ? (
            <Skeleton className="h-64 rounded-xl" />
          ) : (
            <>
              <dl className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                {(
                  [
                    ['Spent', rupees(figures?.spend), label],
                    [
                      'Results',
                      whole(figures?.results),
                      `${each(figures?.spend, figures?.results)} each`,
                    ],
                    [
                      'Impressions',
                      whole(figures?.impressions),
                      figures?.reach ? `Reach ${whole(figures.reach)}` : 'Times it was shown',
                    ],
                    [
                      'Clicks',
                      whole(figures?.clicks),
                      figures?.impressions
                        ? `${percent(((figures.clicks ?? 0) * 100) / figures.impressions)} CTR`
                        : 'No impressions read',
                    ],
                    [
                      'CRM leads',
                      whole(figures?.crm_leads),
                      `${whole(figures?.qualified)} qualified · ${each(figures?.spend, figures?.crm_leads)} each`,
                    ],
                    [
                      'Bookings',
                      whole(figures?.bookings),
                      `${each(figures?.spend, figures?.bookings)} each`,
                    ],
                  ] as const
                ).map(([name, value, note]) => (
                  <div key={name} className="rounded-xl border border-slate-200/90 bg-white p-3">
                    <dt className="text-xs text-muted-foreground">{name}</dt>
                    <dd className="mt-0.5 text-lg font-semibold tabular-nums text-heading">
                      {value}
                    </dd>
                    <dd className="truncate text-[11px] text-muted-foreground" title={note}>
                      {note}
                    </dd>
                  </div>
                ))}
              </dl>
              <SectionCard className="h-auto" title="Spent per day" description={label}>
                {data.days.some((day) => day.spend) ? (
                  <EChart
                    kind="line"
                    className="h-48"
                    data={[...data.days]
                      .reverse()
                      .map((day) => ({ name: formatDayMonth(day.date), value: day.spend ?? 0 }))}
                    seriesNames={['Spent (₹)', '']}
                    hideLegend
                  />
                ) : (
                  <EmptyState bare title="No spend in this period" />
                )}
              </SectionCard>
              <SectionCard
                className="h-auto"
                title={`Ads (${whole(data.ads_total)})`}
                description={
                  data.ads_total > data.ads.length
                    ? `Newest first, the latest ${data.ads.length}`
                    : 'Newest first'
                }
                flush
              >
                {data.ads.length === 0 ? (
                  <EmptyState
                    bare
                    title="No ads read yet"
                    description={
                      data.objective === 'PERFORMANCE_MAX'
                        ? 'Google builds Performance Max ads itself and does not list them.'
                        : (accountProblem ??
                          'They appear after the next read. Press Sync now on the Ads page to read it now.')
                    }
                  />
                ) : (
                  <ul className="grid gap-3 p-4 sm:grid-cols-2">
                    {data.ads.map((ad) => (
                      <AdCard key={ad.id} ad={ad} platform={data.platform} />
                    ))}
                  </ul>
                )}
              </SectionCard>
              <SectionCard
                className="h-auto"
                title="Leads it brought"
                description="Newest first, up to 50"
                flush
              >
                <ul className="divide-y divide-slate-100">
                  {data.leads.length === 0 ? (
                    <li>
                      <EmptyState
                        bare
                        title="None of its leads are in the CRM"
                        description={
                          figures?.results
                            ? `${platformNames[data.platform] ?? 'The platform'} counted ${whole(figures.results)} results, but no CRM lead carries this campaign's name. Ask your admin to connect the lead form under Integrations.`
                            : 'Leads that arrive with this campaign name show here.'
                        }
                      />
                    </li>
                  ) : (
                    data.leads.map((lead) => (
                      <li
                        key={lead.id}
                        className="flex items-center justify-between gap-3 px-4 py-2 text-sm"
                      >
                        <span className="min-w-0">
                          <span className="block truncate font-medium text-heading">
                            {lead.customer_name ?? 'Lead'}
                          </span>
                          <span className="block text-xs text-muted-foreground">
                            {[lead.model, lead.branch].filter(Boolean).join(' · ')}
                          </span>
                        </span>
                        <span className="shrink-0 text-right text-xs">
                          <span className="block text-heading-soft">{lead.stage}</span>
                          <span className="block text-muted-foreground">
                            {dateTime(lead.created_at)}
                          </span>
                        </span>
                      </li>
                    ))
                  )}
                </ul>
              </SectionCard>
              <SectionCard
                className="h-auto"
                title="By day"
                flush
                action={
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7"
                    aria-expanded={showDays}
                    onClick={() => setShowDays(!showDays)}
                  >
                    {showDays ? 'Hide' : `Show ${data.days.length} days`}
                  </Button>
                }
              >
                {showDays ? <DaysTable days={data.days} /> : null}
              </SectionCard>
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

function DaysTable({ days }: { days: AdCampaignDetail['days'] }) {
  return (
    <div className="overflow-x-auto">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className={cn(tableHead, 'pl-4')}>Day</TableHead>
            <TableHead className={cn(tableHead, 'text-right')}>Spent</TableHead>
            <TableHead className={cn(tableHead, 'text-right')}>Impressions</TableHead>
            <TableHead className={cn(tableHead, 'text-right')}>Clicks</TableHead>
            <TableHead className={cn(tableHead, 'pr-4 text-right')}>Results</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {days.length === 0 ? (
            <TableRow>
              <TableCell colSpan={5}>
                <EmptyState bare title="No days read in this period" />
              </TableCell>
            </TableRow>
          ) : (
            days.map((day) => (
              <TableRow key={day.date}>
                <TableCell className="pl-4 text-xs">{dateOnly(day.date)}</TableCell>
                <TableCell className="text-right tabular-nums">{rupees(day.spend)}</TableCell>
                <TableCell className="text-right tabular-nums">{whole(day.impressions)}</TableCell>
                <TableCell className="text-right tabular-nums">{whole(day.clicks)}</TableCell>
                <TableCell className="pr-4 text-right tabular-nums">
                  {whole(day.provider_leads ?? day.conversions)}
                </TableCell>
              </TableRow>
            ))
          )}
        </TableBody>
      </Table>
    </div>
  );
}
