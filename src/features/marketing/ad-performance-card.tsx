'use client';

import { useQuery } from '@tanstack/react-query';
import { Megaphone, Wallet } from 'lucide-react';
import { useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { Badge } from '@/components/ui/badge';
import { adSyncText } from '@/features/marketing/marketing-desk-api';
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
import { formatDate, formatDateTime } from '@/lib/format';
import {
  fetchAdPerformance,
  type AdPerformance,
  type AdPerformanceDays,
} from './ad-performance-api';

const ranges: Array<{ value: AdPerformanceDays; label: string }> = [
  { value: 7, label: 'Last 7 days' },
  { value: 30, label: 'Last 30 days' },
  { value: 90, label: 'Last 90 days' },
];

function moneyFormatter(currency: string, compact = false) {
  const code = /^[A-Z]{3}$/.test(currency) ? currency : 'INR';
  const format = new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: code,
    maximumFractionDigits: compact ? 1 : 2,
    ...(compact ? { notation: 'compact' as const } : {}),
  });
  return (value: number | null | undefined) => (value == null ? '—' : format.format(value));
}

const count = (value: number | null | undefined) =>
  value == null ? '—' : new Intl.NumberFormat('en-IN').format(value);
const ratio = (part: number, whole: number, scale = 1) =>
  whole > 0 ? (part / whole) * scale : null;
const percent = (value: number | null) => (value == null ? '—' : `${value.toFixed(2)}%`);

const objectiveLabels: Record<string, string> = {
  OUTCOME_LEADS: 'Leads',
  OUTCOME_AWARENESS: 'Awareness',
  OUTCOME_TRAFFIC: 'Traffic',
  OUTCOME_ENGAGEMENT: 'Engagement',
  OUTCOME_SALES: 'Sales',
  OUTCOME_APP_PROMOTION: 'App promotion',
  LEAD_GENERATION: 'Leads',
  MESSAGES: 'Messages',
};

function statusBadge(status: string) {
  const tone =
    status === 'ACTIVE'
      ? 'bg-emerald-50 text-emerald-700'
      : status === 'PAUSED'
        ? 'bg-amber-50 text-amber-800'
        : 'bg-secondary text-muted-foreground';
  const label = status === 'ACTIVE' ? 'Active' : status === 'PAUSED' ? 'Paused' : 'Ended';
  return <Badge className={`h-5 px-1.5 text-[11px] font-medium ${tone}`}>{label}</Badge>;
}

const accountStatusLabels: Record<number, string> = {
  1: 'Active',
  2: 'Disabled',
  3: 'Unsettled payment',
  7: 'Under risk review',
  8: 'Pending settlement',
  9: 'In grace period',
  100: 'Closing',
  101: 'Closed',
};

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-lg border bg-white px-3 py-2.5">
      <p className="text-[11px] font-medium text-muted-foreground">{label}</p>
      <p className="mt-0.5 text-lg font-semibold tabular-nums text-heading">{value}</p>
      {hint ? <p className="text-[11px] text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

function Funds({ account }: { account: AdPerformance['accounts'][number] }) {
  const money = moneyFormatter(account.currency);
  const status =
    account.account_status != null
      ? (accountStatusLabels[account.account_status] ?? `Status ${account.account_status}`)
      : null;
  return (
    <div className="rounded-lg border bg-slate-50/60 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="flex items-center gap-1.5 text-sm font-semibold text-heading">
          <Wallet className="size-4 text-muted-foreground" /> {account.name}
        </p>
        <div className="flex items-center gap-1.5">
          {status ? (
            <Badge
              className={
                account.account_status === 1
                  ? 'bg-emerald-50 text-emerald-700'
                  : 'bg-rose-50 text-rose-700'
              }
            >
              {status}
            </Badge>
          ) : null}
          {account.is_prepay_account != null ? (
            <Badge variant="outline">{account.is_prepay_account ? 'Prepaid' : 'Post-paid'}</Badge>
          ) : null}
        </div>
      </div>
      <div className="mt-2 grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
        <Stat label="Spent so far (all time)" value={money(account.amount_spent)} />
        <Stat
          label="Spending limit"
          value={account.spend_cap ? money(account.spend_cap) : 'No limit'}
          hint={
            account.remaining_to_cap != null
              ? `${money(account.remaining_to_cap)} left before the limit`
              : undefined
          }
        />
        <Stat
          label={account.is_prepay_account ? 'Amount due' : 'Bill amount due'}
          value={money(account.balance)}
        />
        <Stat
          label="Payment method"
          value={account.funding_display ?? '—'}
          hint={
            account.funding_display
              ? 'As Meta shows it. A prepaid account lists its available balance here.'
              : 'Meta did not share the payment method with this token.'
          }
        />
      </div>
      <p className="mt-2 text-[11px] text-muted-foreground">
        {account.last_error_code
          ? `${adSyncText(account.last_error_code)} `
          : account.last_synced_at
            ? `Synced ${formatDateTime(account.last_synced_at)} · every 3 hours. `
            : 'Waiting for the first sync. '}
        {account.reach_30d != null
          ? `Unique reach, last 30 days: ${count(account.reach_30d)}.`
          : null}
      </p>
    </div>
  );
}

/**
 * Read-only ad spend and results for GM, Sales Manager and Business Owner, from the Meta ad
 * accounts the dealership has connected. Limited to the campaigns the viewer's branches can see.
 */
export function AdPerformanceCard({ className }: { className?: string }) {
  const session = useWorkspaceSession();
  const queryScope = workspaceQueryScope(session);
  const [days, setDays] = useState<AdPerformanceDays>(30);
  const query = useQuery({
    queryKey: ['ad-performance', ...queryScope, days],
    queryFn: ({ signal }) => fetchAdPerformance(days, signal),
    enabled: Boolean(session?.organizationId),
  });
  const data = query.data;
  const money = moneyFormatter(data?.currency ?? 'INR');
  const t = data?.totals;
  const rangeSelect = (
    <Select
      value={String(days)}
      onValueChange={(value) => setDays(Number(value) as AdPerformanceDays)}
    >
      <SelectTrigger className="h-8 w-36 text-xs" aria-label="Ad performance range">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {ranges.map((range) => (
          <SelectItem key={range.value} value={String(range.value)}>
            {range.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );

  return (
    <SectionCard
      title="Ad performance"
      description="Meta ad spend and results, read-only. Synced every 3 hours."
      action={rangeSelect}
      className={className}
    >
      {query.isPending ? (
        <div className="space-y-3">
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-48 w-full" />
        </div>
      ) : query.isError ? (
        <ErrorState
          title="Ad performance could not be loaded"
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      ) : !data || (!data.connected && data.campaigns.length === 0) ? (
        <EmptyState
          bare
          icon={Megaphone}
          title="No ad account connected"
          description="A Client Admin can connect a Meta ad account in Integrations → Meta Ads."
        />
      ) : (
        <div className="space-y-4">
          {data.accounts.map((account) => (
            <Funds key={account.id} account={account} />
          ))}
          {t ? (
            <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
              <Stat
                label="Amount spent"
                value={money(t.spend)}
                hint={`${count(t.active_campaigns)} active of ${count(t.campaigns)} campaigns`}
              />
              <Stat
                label="Results (Meta leads)"
                value={count(t.provider_leads)}
                hint={`Cost per lead: ${money(ratio(t.spend, t.provider_leads))}`}
              />
              <Stat
                label="Impressions"
                value={count(t.impressions)}
                hint={`CPM: ${money(ratio(t.spend, t.impressions, 1000))}`}
              />
              <Stat
                label="Clicks"
                value={count(t.clicks)}
                hint={`CTR: ${percent(ratio(t.clicks, t.impressions, 100))}`}
              />
              <Stat
                label="Cost per click"
                value={money(ratio(t.spend, t.clicks))}
                hint={`Link clicks: ${count(t.link_clicks)}`}
              />
              <Stat
                label="Leads in the CRM"
                value={count(t.crm_leads)}
                hint={`${count(t.qualified)} qualified`}
              />
              <Stat
                label="Bookings"
                value={count(t.bookings)}
                hint={`Cost per booking: ${money(ratio(t.spend, t.bookings))}`}
              />
              <Stat
                label="Lead to booking"
                value={percent(ratio(t.bookings, t.crm_leads, 100))}
                hint="Of leads from these campaigns"
              />
            </div>
          ) : null}
          {data.daily.length > 1 ? (
            // Two charts: a day's leads (tens) would flatten against its spend (thousands).
            <div className="grid gap-4 lg:grid-cols-2">
              <div>
                <p className="text-xs font-medium text-muted-foreground">Amount spent per day</p>
                <EChart
                  kind="line"
                  className="h-52"
                  data={data.daily.map((day) => ({ name: formatDate(day.date), value: day.spend }))}
                  seriesNames={['Amount spent', '']}
                />
              </div>
              <div>
                <p className="text-xs font-medium text-muted-foreground">Meta leads per day</p>
                <EChart
                  kind="bar"
                  className="h-52"
                  data={data.daily.map((day) => ({ name: formatDate(day.date), value: day.leads }))}
                  seriesNames={['Meta leads', '']}
                />
              </div>
            </div>
          ) : null}
          {data.campaigns.length ? (
            <div className="overflow-x-auto rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="min-w-56">Campaign</TableHead>
                    <TableHead className="text-right">Spent</TableHead>
                    <TableHead className="text-right">Results</TableHead>
                    <TableHead className="text-right">Cost / result</TableHead>
                    <TableHead className="text-right">Impressions</TableHead>
                    <TableHead className="text-right">CTR</TableHead>
                    <TableHead className="text-right">CRM leads</TableHead>
                    <TableHead className="text-right">Bookings</TableHead>
                    <TableHead>Last active</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.campaigns.map((campaign) => (
                    <TableRow key={campaign.id}>
                      <TableCell>
                        <p className="font-medium text-heading">{campaign.name}</p>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                          {statusBadge(campaign.status)}
                          {campaign.objective ? (
                            <span>{objectiveLabels[campaign.objective] ?? campaign.objective}</span>
                          ) : null}
                          {campaign.created_time ? (
                            <span>· Launched {formatDate(campaign.created_time)}</span>
                          ) : null}
                          {campaign.daily_budget ? (
                            <span>· {money(campaign.daily_budget)}/day</span>
                          ) : campaign.lifetime_budget ? (
                            <span>· {money(campaign.lifetime_budget)} lifetime</span>
                          ) : null}
                        </div>
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {money(campaign.spend)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {count(campaign.provider_leads)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {money(ratio(campaign.spend, campaign.provider_leads))}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {count(campaign.impressions)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {percent(ratio(campaign.clicks, campaign.impressions, 100))}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {count(campaign.crm_leads)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {count(campaign.bookings)}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {campaign.last_active ? formatDate(campaign.last_active) : '—'}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          ) : (
            <EmptyState
              bare
              icon={Megaphone}
              title="No ad spend in this period"
              description={
                data.last_synced_at
                  ? 'No campaign spent money in the selected days.'
                  : 'The first sync runs within a few minutes of connecting.'
              }
            />
          )}
        </div>
      )}
    </SectionCard>
  );
}
