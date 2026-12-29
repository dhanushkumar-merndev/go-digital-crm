'use client';

import {
  BadgeIndianRupee,
  CalendarCheck2,
  HandCoins,
  MousePointerClick,
  Percent,
  UsersRound,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { PageShell } from '@/components/shared/page-header';
import { MetaLeadResults } from '@/features/marketing/meta-lead-results';
import type { PageSpec } from '@/lib/domain';
import { formatCompactCurrency, formatDayMonth, formatNumber, formatPercent } from '@/lib/format';
import {
  useOwnerMarketing,
  useOwnerOverview,
  useOwnerRealtime,
  type OwnerMarketing,
  type OwnerOverview,
} from './owner-api';
import {
  cardGrid,
  changeOf,
  ChartCard,
  OwnerBody,
  ownerColors,
  OwnerPageHeader,
  OwnerRecordsProvider,
  periodText,
  Switcher,
  TrendCard,
  useOpenRecords,
} from './owner-parts';
import { useOwnerView } from './owner-view-store';

/** A missing figure is shown as missing, never as ₹0. */
const money = (value: number | null) => (value === null ? '—' : formatCompactCurrency(value));

export function OwnerMarketingPage({ spec }: { spec: PageSpec }) {
  return (
    <OwnerRecordsProvider>
      <Marketing spec={spec} />
    </OwnerRecordsProvider>
  );
}

function Marketing({ spec }: { spec: PageSpec }) {
  const view = useOwnerView();
  const overview = useOwnerOverview(view.range, view.branchId);
  const query = useOwnerMarketing(view.range, view.branchId);
  useOwnerRealtime();
  return (
    <PageShell>
      <OwnerPageHeader
        spec={spec}
        description="What the ads cost and what they brought."
        branches={overview.data?.branches ?? []}
      />
      <OwnerBody query={query} what="Marketing" reference="GDM-OWNER-MARKETING">
        {(data) => (
          <>
            {data.connected ? null : (
              <p className="rounded-lg border border-dashed p-4 text-center text-xs text-muted-foreground">
                No ad account is connected, so the cost is not known. Your Client Admin can connect
                it in Integrations.
              </p>
            )}
            <Numbers data={data} overview={overview.data} />
            <SpendAndLeads data={data} />
            <div className="grid gap-4 xl:grid-cols-2">
              <Sources data={data} />
              <CostBySource data={data} />
            </div>
            <div className="grid gap-4 xl:grid-cols-2">
              <Campaigns data={data} />
              <Spenders data={data} oneShowroom={Boolean(view.branchId)} />
            </div>
            <MetaLeadResults range={view.range} branchId={view.branchId} />
          </>
        )}
      </OwnerBody>
    </PageShell>
  );
}

function Numbers({
  data,
  overview,
}: {
  data: OwnerMarketing;
  overview: OwnerOverview | undefined;
}) {
  const { current, previous } = data.periods;
  const against = overview ? `vs ${periodText(overview.periods.previous)}` : undefined;
  const per = (value: number | null, count: number) =>
    value === null || !count ? null : value / count;
  const costs = [
    per(current.spend, current.paid_leads),
    per(previous.spend, previous.paid_leads),
  ] as const;
  return (
    <div className={cardGrid}>
      <TrendCard
        label="Spent on ads"
        icon={BadgeIndianRupee}
        value={money(current.spend)}
        trend={data.daily.map((row) => row.spend ?? 0)}
        change={
          current.spend !== null && previous.spend
            ? { ...changeOf(current.spend, previous.spend)!, good: null }
            : null
        }
        against={against}
        note={current.spend === null ? 'not reported by the ad account' : 'in this period'}
      />
      <TrendCard
        label="Online leads"
        icon={UsersRound}
        tone="cyan"
        value={formatNumber(current.leads)}
        trend={data.daily.map((row) => row.leads)}
        change={changeOf(current.leads, previous.leads)}
        against={against}
        note="typed-in leads left out"
      />
      <TrendCard
        label="Cost of one lead"
        icon={MousePointerClick}
        tone="amber"
        value={money(costs[0])}
        change={costs[0] !== null && costs[1] ? changeOf(costs[0], costs[1], true) : null}
        against={against}
        note={
          costs[0] === null
            ? 'no lead from the paid ads'
            : `${formatNumber(current.paid_leads)} leads from paid ads`
        }
      />
      <TrendCard
        label="Booked from online"
        icon={CalendarCheck2}
        tone="emerald"
        value={formatNumber(current.bookings)}
        change={changeOf(current.bookings, previous.bookings)}
        against={against}
        note="of these leads"
      />
      <TrendCard
        label="Online leads that booked"
        icon={Percent}
        tone="violet"
        value={current.leads ? formatPercent((current.bookings / current.leads) * 100) : '—'}
        note="out of 100 leads"
      />
      <TrendCard
        label="Cost of one booking"
        icon={HandCoins}
        tone="orange"
        value={money(per(current.spend, current.paid_bookings))}
        note={
          current.paid_bookings
            ? `${formatNumber(current.paid_bookings)} booked from paid ads`
            : 'no booking from paid ads yet'
        }
      />
    </div>
  );
}

const spendNames: [string, string] = ['Spent', 'Leads'];
function SpendAndLeads({ data }: { data: OwnerMarketing }) {
  const byWeek = data.daily.length > 62;
  const rows = useMemo(() => {
    const size = byWeek ? 7 : 1;
    const grouped: Array<{ name: string; value: number; secondary: number }> = [];
    for (let index = 0; index < data.daily.length; index += size) {
      const part = data.daily.slice(index, index + size);
      grouped.push({
        name: formatDayMonth(part[0]!.day),
        value: part.reduce((sum, row) => sum + (row.spend ?? 0), 0),
        secondary: part.reduce((sum, row) => sum + row.leads, 0),
      });
    }
    return grouped;
  }, [data.daily, byWeek]);
  return (
    <ChartCard
      title={`Money spent and leads, by ${byWeek ? 'week' : 'day'}`}
      description="Bars are the ad cost, the line is the leads that came"
      empty={!rows.some((row) => row.value || row.secondary)}
      emptyText="No ad cost and no online lead in this period"
    >
      <EChart
        kind="bar"
        secondaryAxis
        money
        data={rows}
        seriesNames={spendNames}
        className="h-[290px]"
      />
    </ChartCard>
  );
}

const resultNames: [string, string] = ['Booked', 'Leads'];
function Sources({ data }: { data: OwnerMarketing }) {
  const open = useOpenRecords();
  const rows = useMemo(
    () =>
      data.sources
        .filter((row) => row.leads)
        .map((row) => ({ name: row.name, value: row.bookings, secondary: row.leads })),
    [data.sources],
  );
  return (
    <ChartCard
      title="Leads and bookings by source"
      description="Press a bar to see those leads"
      empty={!rows.length}
      emptyText="No online lead in this period"
    >
      <EChart
        kind="bar"
        horizontal
        data={rows}
        seriesNames={resultNames}
        className="h-[310px]"
        onSelectIndex={(index) => {
          const name = rows[index]?.name;
          if (name) open({ kind: 'source', title: `Leads from ${name}`, value: name });
        }}
      />
    </ChartCard>
  );
}

const costNames: Record<'spend' | 'lead' | 'booking', [string]> = {
  spend: ['Spent'],
  lead: ['Cost of one lead'],
  booking: ['Cost of one booking'],
};
function CostBySource({ data }: { data: OwnerMarketing }) {
  const [by, setBy] = useState<'spend' | 'lead' | 'booking'>('spend');
  const paid = data.sources.filter((row) => row.spend);
  const rows = useMemo(
    () =>
      data.sources
        .filter((row) => row.spend && (by === 'spend' || row[by === 'lead' ? 'leads' : 'bookings']))
        .map((row) => ({
          name: row.leads ? row.name : `${row.name} (no leads)`,
          value: Math.round(
            by === 'spend' ? row.spend! : row.spend! / row[by === 'lead' ? 'leads' : 'bookings'],
          ),
          color: row.leads ? ownerColors.main : ownerColors.act,
        }))
        .sort((a, b) => b.value - a.value),
    [data.sources, by],
  );
  return (
    <ChartCard
      title="Cost by source"
      description="Red: money spent, no lead came into the CRM"
      empty={!rows.length}
      emptyText={paid.length ? 'Nothing to divide the cost by yet' : 'No source reported its cost'}
      action={
        <Switcher
          options={[
            ['spend', 'Spent'],
            ['lead', 'Per lead'],
            ['booking', 'Per booking'],
          ]}
          value={by}
          onChange={setBy}
        />
      }
    >
      <EChart
        kind="bar"
        horizontal
        money
        data={rows}
        seriesNames={costNames[by]}
        className="h-[310px]"
      />
    </ChartCard>
  );
}

function Campaigns({ data }: { data: OwnerMarketing }) {
  const open = useOpenRecords();
  const rows = useMemo(
    () =>
      data.campaigns.map((row) => ({ name: row.name, value: row.bookings, secondary: row.leads })),
    [data.campaigns],
  );
  return (
    <ChartCard
      title="Campaigns that brought bookings"
      description="Press a bar to see those leads"
      empty={!rows.length}
      emptyText="No lead named its campaign in this period"
    >
      <EChart
        kind="bar"
        horizontal
        data={rows}
        seriesNames={resultNames}
        className="h-[330px]"
        onSelectIndex={(index) => {
          const name = rows[index]?.name;
          if (name) open({ kind: 'campaign', title: `Leads from ${name}`, value: name });
        }}
      />
    </ChartCard>
  );
}

const spentName: [string] = ['Spent'];
function Spenders({ data, oneShowroom }: { data: OwnerMarketing; oneShowroom: boolean }) {
  const rows = useMemo(
    () => data.spenders.map((row) => ({ name: row.name, value: row.spend, color: '#8b5cf6' })),
    [data.spenders],
  );
  return (
    <ChartCard
      title="Where the ad money went"
      description={
        oneShowroom
          ? "Only this showroom's own campaigns; shared ones are left out"
          : 'Campaigns that cost most'
      }
      empty={!rows.length}
      emptyText="No campaign cost is reported for this period"
    >
      <EChart
        kind="bar"
        horizontal
        money
        data={rows}
        seriesNames={spentName}
        className="h-[330px]"
      />
    </ChartCard>
  );
}
