'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { IndianRupee, Megaphone, MousePointerClick, RefreshCw, Target, Users } from 'lucide-react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { PerformanceDateRangeSelector } from '@/components/shared/performance-date-range-selector';
import { SectionCard } from '@/components/shared/section-card';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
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
import { performanceRangeForLastDays, performanceRangeLabel } from '@/lib/performance-date-range';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import {
  adPlatformLabels,
  adPlatforms,
  adSyncText,
  fetchAdCampaignDetail,
  fetchAdCampaigns,
  requestAdSync,
  type AdPlatform,
  type AdsPage,
} from './marketing-desk-api';
import {
  dateOnly,
  dateTime,
  percent,
  rupees,
  useMarketingAction,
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
  });
  const sync = useMarketingAction(
    requestAdSync,
    'Asked to read the ad account again; numbers update within a few minutes.',
  );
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
        <div className="space-y-3">
          <Skeleton className="h-[118px] rounded-xl" />
          <Skeleton className="h-80 rounded-xl" />
        </div>
      ) : (
        <>
          <Connections data={data} pending={sync.isPending} onSync={(id) => sync.mutate(id)} />
          <AdsBody
            data={data}
            label={performanceRangeLabel({ from, to })}
            onOpen={setOpenCampaign}
          />
        </>
      )}
      {openCampaign ? (
        <CampaignSheet
          campaignId={openCampaign}
          from={from}
          to={to}
          onClose={() => setOpenCampaign(null)}
        />
      ) : null}
    </PageShell>
  );
}

function Connections({
  data,
  pending,
  onSync,
}: {
  data: AdsPage;
  pending: boolean;
  onSync: (id: string) => void;
}) {
  if (data.connections.length === 0)
    return (
      <p className="rounded-lg border border-dashed border-slate-200 bg-white px-4 py-3 text-xs text-heading-soft">
        No ad account is connected for this view. Your admin connects Meta and Google Ads under
        Integrations; spend then shows here.
      </p>
    );
  const rows = data.connections.map((row) => {
    const broken = row.status !== 'CONNECTED';
    return {
      row,
      broken,
      problem: broken
        ? 'This connection needs your admin: reconnect it under Integrations.'
        : adSyncText(row.last_error_code),
    };
  });
  const working = rows.filter((item) => !item.problem).length;
  const needAdmin = rows.length - working;
  // One line for the accounts; details and Sync now in a popover (owner review 2026-12-17).
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-200/90 bg-white px-4 py-2.5 text-sm">
      <span className="font-medium text-heading">Ad accounts</span>
      <span className="text-heading-soft">
        {working} reading
        {needAdmin ? (
          <span className="font-medium text-amber-700"> · {needAdmin} need attention</span>
        ) : null}
      </span>
      <Popover>
        <PopoverTrigger asChild>
          <Button size="sm" variant="outline" className="ml-auto h-8">
            Details and Sync now
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-[26rem] p-0">
          <ul className="max-h-80 divide-y divide-slate-100 overflow-y-auto">
            {rows.map(({ row, broken, problem }) => (
              <li key={row.id} className="flex items-start justify-between gap-3 px-4 py-2.5">
                <span className="min-w-0">
                  <span className="block truncate text-sm font-medium text-heading">
                    {row.provider === 'google_ads' ? 'Google Ads' : 'Meta ads'} ·{' '}
                    {row.name ?? 'Account'}
                  </span>
                  <span
                    className={cn(
                      'block text-xs',
                      problem ? 'text-amber-700' : 'text-muted-foreground',
                    )}
                  >
                    {problem ??
                      (row.last_synced_at
                        ? `Read ${dateTime(row.last_synced_at)}`
                        : 'Not read yet; the first read runs within the day.')}
                  </span>
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={pending || broken}
                  onClick={() => onSync(row.id)}
                  aria-label={`Sync ${row.name ?? 'account'} now`}
                >
                  <RefreshCw className="size-3.5" />
                  Sync now
                </Button>
              </li>
            ))}
          </ul>
        </PopoverContent>
      </Popover>
    </div>
  );
}

function AdsBody({
  data,
  label,
  onOpen,
}: {
  data: AdsPage;
  label: string;
  onOpen: (id: string) => void;
}) {
  const k = data.kpis;
  const metrics: Metric[] = [
    {
      label: 'Ad spend',
      value: rupees(k.spend),
      helper: label,
      icon: IndianRupee,
      tone: 'bg-emerald-50 text-emerald-700',
    },
    {
      label: 'Clicks',
      value: whole(k.clicks),
      helper: `CTR ${percent(k.ctr)} · CPC ${rupees(k.cpc, 2)}`,
      icon: MousePointerClick,
      tone: 'bg-blue-50 text-blue-700',
    },
    {
      label: 'Leads in the CRM',
      value: whole(k.crm_leads),
      helper:
        k.provider_leads === null
          ? 'From these campaigns'
          : `${whole(k.provider_leads)} counted by the ad platform`,
      icon: Users,
      tone: 'bg-indigo-50 text-indigo-700',
    },
    {
      label: 'Cost per lead',
      value: rupees(k.cost_per_lead),
      helper: 'Spend ÷ CRM leads',
      icon: Target,
      tone: 'bg-teal-50 text-teal-700',
    },
    {
      label: 'Bookings',
      value: whole(k.bookings),
      helper: `Cost per booking ${rupees(k.cost_per_booking)}`,
      icon: Megaphone,
      tone: 'bg-violet-50 text-violet-700',
    },
    {
      label: 'Active campaigns',
      value: whole(k.active_campaigns),
      helper: 'Running now',
      icon: Megaphone,
      tone: 'bg-cyan-50 text-cyan-700',
    },
  ];
  const hasDaily =
    data.daily.spend.some((value) => value !== null) || data.daily.leads.some((value) => value > 0);
  return (
    <>
      <KpiGrid metrics={metrics} className="xl:grid-cols-6" />
      <SectionCard title="Spend and leads by day" description={label}>
        {hasDaily ? (
          <EChart
            kind="bar"
            className="h-72"
            data={data.dates.map((date, index) => ({
              name: formatDayMonth(date),
              value: data.daily.spend[index] ?? 0,
              secondary: data.daily.leads[index] ?? 0,
            }))}
            seriesNames={['Spend (₹)', 'CRM leads']}
          />
        ) : (
          <EmptyState
            bare
            title="No spend or campaign leads in this period"
            description="Pick a longer period, or wait for the first read."
          />
        )}
      </SectionCard>
      <SectionCard
        title="Campaigns"
        description="Click a campaign for its days and the leads it brought"
        flush
      >
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className={cn(tableHead, 'pl-4')}>Campaign</TableHead>
              <TableHead className={cn(tableHead, 'text-right')}>Spend</TableHead>
              <TableHead className={cn(tableHead, 'text-right')}>Clicks · CTR</TableHead>
              <TableHead className={cn(tableHead, 'text-right')}>Leads</TableHead>
              <TableHead className={cn(tableHead, 'text-right')}>Bookings</TableHead>
              <TableHead className={cn(tableHead, 'text-right')}>Cost / lead</TableHead>
              <TableHead className={cn(tableHead, 'pr-4 text-right')}>Budget used</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.campaigns.length === 0 ? (
              <TableRow>
                <TableCell colSpan={7}>
                  <EmptyState
                    bare
                    title="No campaigns here yet"
                    description="Campaigns appear after the ad account is read."
                  />
                </TableCell>
              </TableRow>
            ) : (
              data.campaigns.map((row) => (
                <TableRow
                  key={row.id}
                  className="cursor-pointer hover:bg-slate-50/80"
                  onClick={() => onOpen(row.id)}
                >
                  <TableCell className="max-w-96 pl-4">
                    <span className="block truncate font-medium text-heading" title={row.name}>
                      {row.name}
                    </span>
                    <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <Badge variant="secondary" className="rounded px-1.5 py-0 text-[10px]">
                        {platformNames[row.platform] ?? row.platform}
                      </Badge>
                      {row.status === 'ACTIVE' ? 'Running' : row.status.toLowerCase()}
                      {row.branch ? ` · ${row.branch}` : ''}
                    </span>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{rupees(row.spend)}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {whole(row.clicks)}
                    <span className="block text-xs text-muted-foreground">{percent(row.ctr)}</span>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {whole(row.crm_leads)}
                    {row.provider_leads !== null ? (
                      <span className="block text-xs text-muted-foreground">
                        {whole(row.provider_leads)} by the platform
                      </span>
                    ) : null}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{whole(row.bookings)}</TableCell>
                  <TableCell className="text-right font-semibold tabular-nums text-heading">
                    {rupees(row.cost_per_lead)}
                    {row.cost_per_lead === null ? (
                      <span className="block text-xs font-normal text-muted-foreground">
                        {row.spend === null
                          ? 'No spend read'
                          : row.crm_leads === 0
                            ? 'No CRM lead names this campaign'
                            : ''}
                      </span>
                    ) : null}
                  </TableCell>
                  <TableCell className="pr-4 text-right tabular-nums">
                    {row.budget_used_pct === null ? '—' : percent(row.budget_used_pct)}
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

function CampaignSheet({
  campaignId,
  from,
  to,
  onClose,
}: {
  campaignId: string;
  from: string;
  to: string;
  onClose: () => void;
}) {
  const detail = useQuery({
    queryKey: ['marketing-desk', 'ad-campaign', campaignId, from, to],
    queryFn: ({ signal }) => fetchAdCampaignDetail({ campaignId, from, to }, signal),
    retry: retryRpcRead,
  });
  const data = detail.data;
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="flex w-full flex-col gap-0 p-0 sm:max-w-2xl">
        <SheetHeader className="border-b px-6 py-4 pr-12">
          <SheetTitle>{data?.name ?? 'Campaign'}</SheetTitle>
          <SheetDescription>
            {data
              ? `${platformNames[data.platform] ?? data.platform}${data.external_campaign_id ? ` · ID ${data.external_campaign_id}` : ''}${data.budget !== null ? ` · budget ${rupees(data.budget)}` : ''}`
              : 'Loading…'}
          </SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto bg-slate-50/40 px-6 py-5">
          {detail.isError ? (
            <ErrorState
              title="This campaign could not be opened"
              reference="GDM-MARKETING-AD-CAMPAIGN"
              onRetry={() => void detail.refetch()}
            />
          ) : !data ? (
            <Skeleton className="h-64 rounded-xl" />
          ) : (
            <>
              <SectionCard title="By day" flush>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className={cn(tableHead, 'pl-4')}>Day</TableHead>
                      <TableHead className={cn(tableHead, 'text-right')}>Spend</TableHead>
                      <TableHead className={cn(tableHead, 'text-right')}>Impressions</TableHead>
                      <TableHead className={cn(tableHead, 'text-right')}>Clicks</TableHead>
                      <TableHead className={cn(tableHead, 'pr-4 text-right')}>
                        Leads / conversions
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.days.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={5}>
                          <EmptyState bare title="No days read in this period" />
                        </TableCell>
                      </TableRow>
                    ) : (
                      data.days.map((day) => (
                        <TableRow key={day.date}>
                          <TableCell className="pl-4 text-xs">{dateOnly(day.date)}</TableCell>
                          <TableCell className="text-right tabular-nums">
                            {rupees(day.spend)}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">
                            {whole(day.impressions)}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">
                            {whole(day.clicks)}
                          </TableCell>
                          <TableCell className="pr-4 text-right tabular-nums">
                            {day.provider_leads !== null
                              ? whole(day.provider_leads)
                              : whole(day.conversions)}
                          </TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              </SectionCard>
              <SectionCard title="Leads it brought" description="Newest first, up to 50" flush>
                <ul className="divide-y divide-slate-100">
                  {data.leads.length === 0 ? (
                    <li>
                      <EmptyState bare title="No CRM lead names this campaign in the period" />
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
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
