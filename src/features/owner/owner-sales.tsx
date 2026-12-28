'use client';

import { BadgePercent, CalendarCheck2, CircleX, Clock3, Percent, UsersRound } from 'lucide-react';
import { useMemo, useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { Skeleton } from '@/components/ui/skeleton';
import type { PageSpec } from '@/lib/domain';
import { formatCompactCurrency, formatNumber, formatPercent } from '@/lib/format';
import { cn } from '@/lib/utils';
import {
  useOwnerOverview,
  useOwnerRealtime,
  useOwnerSales,
  type OwnerOverview,
  type OwnerSales,
} from './owner-api';
import {
  changeOf,
  ChartCard,
  formatWait,
  OwnerLoading,
  OwnerPageHeader,
  OwnerRecordsProvider,
  ownerColors,
  periodText,
  Switcher,
  TrendCard,
  useOpenRecords,
} from './owner-parts';
import { DailyChart, SameLeadsFunnel } from './owner-shared-charts';
import { useOwnerView } from './owner-view-store';

export function OwnerSalesPage({ spec }: { spec: PageSpec }) {
  return (
    <OwnerRecordsProvider>
      <Sales spec={spec} />
    </OwnerRecordsProvider>
  );
}

function Sales({ spec }: { spec: PageSpec }) {
  const view = useOwnerView();
  const overview = useOwnerOverview(view.range, view.branchId);
  const sales = useOwnerSales(view.range, view.branchId);
  useOwnerRealtime();
  const failed = overview.isError ? overview : sales.isError ? sales : null;
  return (
    <PageShell>
      <OwnerPageHeader
        spec={spec}
        description="Where leads come from, what they buy, and why some leave."
        branches={overview.data?.branches ?? []}
      />
      {failed ? (
        <ErrorState
          title="Sales could not be loaded"
          description="Try again. If it keeps failing, tell your Client Admin."
          reference="GDM-OWNER-SALES"
          onRetry={() => void failed.refetch()}
          retrying={failed.isFetching}
        />
      ) : !overview.data ? (
        <OwnerLoading />
      ) : (
        <div
          className={cn(
            'space-y-5 transition-opacity',
            (overview.isPlaceholderData || sales.isPlaceholderData) && 'opacity-60',
          )}
        >
          <Numbers overview={overview.data} sales={sales.data} />
          <div className="grid gap-4 xl:grid-cols-2">
            <SameLeadsFunnel funnel={overview.data.funnel} />
            <DailyChart daily={overview.data.daily} />
          </div>
          {sales.data ? <Details data={sales.data} /> : <Skeleton className="h-[330px]" />}
        </div>
      )}
    </PageShell>
  );
}

function Numbers({ overview, sales }: { overview: OwnerOverview; sales: OwnerSales | undefined }) {
  const open = useOpenRecords();
  const { current, previous } = overview.totals;
  const against = `vs ${periodText(overview.periods.previous)}`;
  const { funnel } = overview;
  const discount = sales?.discounts;
  return (
    <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-3 xl:grid-cols-6">
      <TrendCard
        label="Leads"
        icon={UsersRound}
        value={formatNumber(current.leads)}
        trend={overview.daily.map((row) => row.leads)}
        change={changeOf(current.leads, previous.leads)}
        against={against}
        onOpen={() => open({ kind: 'leads', title: 'Leads' })}
      />
      <TrendCard
        label="Bookings"
        icon={CalendarCheck2}
        tone="violet"
        color="#7c3aed"
        value={formatNumber(current.bookings)}
        trend={overview.daily.map((row) => row.bookings)}
        change={changeOf(current.bookings, previous.bookings)}
        against={against}
        onOpen={() => open({ kind: 'bookings', title: 'Bookings' })}
      />
      <TrendCard
        label="Leads that booked"
        icon={Percent}
        tone="emerald"
        value={funnel.leads ? formatPercent((funnel.booking / funnel.leads) * 100) : '—'}
        note={`${formatNumber(funnel.booking)} of ${formatNumber(funnel.leads)} leads`}
      />
      <TrendCard
        label="First reply takes"
        icon={Clock3}
        tone="cyan"
        value={formatWait(overview.response_minutes)}
        note="middle value; typed-in leads left out"
      />
      <TrendCard
        label="Average discount"
        icon={BadgePercent}
        tone="orange"
        value={discount?.cars ? formatCompactCurrency(discount.total / discount.cars) : '—'}
        note={
          discount?.cars
            ? `${formatCompactCurrency(discount.total)} on ${formatNumber(discount.cars)} cars`
            : 'no bookings in this period'
        }
      />
      <TrendCard
        label="Leads lost"
        icon={CircleX}
        tone="rose"
        color={ownerColors.act}
        value={formatNumber(current.lost)}
        trend={overview.daily.map((row) => row.lost)}
        change={changeOf(current.lost, previous.lost, true)}
        against={against}
        onOpen={() => open({ kind: 'lost', title: 'Leads lost' })}
      />
    </div>
  );
}

function Details({ data }: { data: OwnerSales }) {
  const open = useOpenRecords();
  const lostMonths = useMemo(() => {
    const months = [...new Set(data.lost_months.map((row) => row.month))];
    const totals = new Map<string, number>();
    for (const row of data.lost_months)
      totals.set(row.reason, (totals.get(row.reason) ?? 0) + row.leads);
    const top = [...totals].sort((a, b) => b[1] - a[1]).map(([reason]) => reason);
    const named = top.slice(0, 5);
    const value = (month: string, match: (reason: string) => boolean) =>
      data.lost_months
        .filter((row) => row.month === month && match(row.reason))
        .reduce((sum, row) => sum + row.leads, 0);
    return {
      data: months.map((month) => ({
        name: new Date(`${month}T00:00:00`).toLocaleDateString('en-IN', {
          month: 'short',
          year: '2-digit',
        }),
        value: 0,
      })),
      series: [
        ...named.map((reason) => ({
          name: reason,
          values: months.map((month) => value(month, (row) => row === reason)),
        })),
        ...(top.length > 5
          ? [
              {
                name: 'Other reasons',
                values: months.map((month) => value(month, (row) => !named.includes(row))),
              },
            ]
          : []),
      ],
    };
  }, [data.lost_months]);
  const lost = useMemo(
    () =>
      data.lost_reasons.map((row) => ({
        name: row.name,
        value: row.leads,
        color: row.name === 'Not recorded' ? '#94a3b8' : ownerColors.act,
      })),
    [data.lost_reasons],
  );
  const consultants = useMemo(
    () => data.consultants.map((row) => ({ name: row.name, value: row.bookings })),
    [data.consultants],
  );
  const overdue = useMemo(
    () =>
      data.overdue.people.map((row) => ({
        name: row.name,
        value: row.followups,
        color: ownerColors.watch,
      })),
    [data.overdue.people],
  );
  return (
    <>
      <div className="grid gap-4 xl:grid-cols-2">
        <ConversionChart
          title="Lead sources"
          rows={data.sources}
          onOpen={(name) => open({ kind: 'source', title: `Leads from ${name}`, value: name })}
        />
        <ConversionChart
          title="Models customers ask for"
          rows={data.models}
          note={
            data.models_missing
              ? `${formatNumber(data.models_missing)} leads have no model noted`
              : undefined
          }
          onOpen={(name) => open({ kind: 'model', title: `Leads for ${name}`, value: name })}
        />
      </div>
      <div className="grid gap-4 xl:grid-cols-2">
        <ChartCard
          title="Why leads are lost"
          description="Press a bar to see those customers"
          empty={!lost.length}
          emptyText="No leads were lost in this period"
        >
          <EChart
            kind="bar"
            horizontal
            data={lost}
            seriesNames={lostNames}
            className="h-[290px]"
            onSelectIndex={(index) => {
              const reason = lost[index]?.name;
              if (reason) open({ kind: 'lost', title: `Lost: ${reason}`, value: reason });
            }}
          />
        </ChartCard>
        <ChartCard
          title="Lost reasons, month by month"
          description="Which reason is growing"
          empty={!lostMonths.data.length}
          emptyText="No leads were lost"
        >
          <EChart
            kind="bar"
            stacked
            data={lostMonths.data}
            series={lostMonths.series}
            legendPosition="bottom"
            className="h-[290px]"
          />
        </ChartCard>
      </div>
      <div className="grid gap-4 xl:grid-cols-3">
        <ChartCard
          title="Top consultants"
          description="Bookings in this period"
          empty={!consultants.length}
          emptyText="No bookings in this period"
        >
          <EChart
            kind="bar"
            horizontal
            data={consultants}
            seriesNames={bookingNames}
            className="h-[290px]"
            onSelectIndex={(index) => {
              const person = data.consultants[index];
              if (person?.user_id)
                open({
                  kind: 'consultant',
                  title: `Bookings by ${person.name}`,
                  value: person.user_id,
                });
            }}
          />
        </ChartCard>
        <DiscountChart data={data.discounts} />
        <ChartCard
          title="Overdue follow-ups by person"
          description={`${formatNumber(data.overdue.total)} waiting now`}
          empty={!overdue.length}
          emptyText="No follow-up is overdue"
        >
          <EChart
            kind="bar"
            horizontal
            data={overdue}
            seriesNames={overdueNames}
            className="h-[290px]"
            onSelectIndex={() => open({ kind: 'followups', title: 'Follow-ups overdue' })}
          />
        </ChartCard>
      </div>
    </>
  );
}

const lostNames: [string] = ['Leads lost'];
const bookingNames: [string] = ['Bookings'];
const overdueNames: [string] = ['Overdue follow-ups'];
const discountNames: [string] = ['Average discount'];

/** Volume and result are different questions, so the owner switches between them. */
function ConversionChart({
  title,
  rows,
  note,
  onOpen,
}: {
  title: string;
  rows: OwnerSales['sources'];
  note?: string;
  onOpen: (name: string) => void;
}) {
  const [by, setBy] = useState<'leads' | 'bookings' | 'share'>('leads');
  const data = useMemo(
    () =>
      rows
        .map((row) => ({
          name: row.name,
          value:
            by === 'share'
              ? row.leads
                ? Math.round((row.bookings / row.leads) * 1000) / 10
                : 0
              : row[by],
          color: by === 'share' ? ownerColors.good : ownerColors.main,
        }))
        .sort((a, b) => b.value - a.value)
        .slice(0, 8),
    [rows, by],
  );
  return (
    <ChartCard
      title={title}
      description={
        by === 'share'
          ? 'Out of 100 leads, how many booked'
          : (note ?? 'Press a bar to see those customers')
      }
      empty={!rows.length}
      emptyText="No leads came in during this period"
      action={
        <Switcher
          options={[
            ['leads', 'Leads'],
            ['bookings', 'Booked'],
            ['share', 'Booked %'],
          ]}
          value={by}
          onChange={setBy}
        />
      }
    >
      <EChart
        kind="bar"
        horizontal
        data={data}
        seriesNames={shareNames[by]}
        className="h-[290px]"
        onSelectIndex={(index) => {
          const name = data[index]?.name;
          if (name) onOpen(name);
        }}
      />
    </ChartCard>
  );
}
const shareNames: Record<'leads' | 'bookings' | 'share', [string]> = {
  leads: ['Leads'],
  bookings: ['Leads that booked'],
  share: ['Booked %'],
};

function DiscountChart({ data }: { data: OwnerSales['discounts'] }) {
  const [by, setBy] = useState<'models' | 'people'>('models');
  const rows = useMemo(
    () =>
      data[by]
        .filter((row) => row.average > 0)
        .map((row) => ({
          name: `${row.name} (${row.cars})`,
          value: row.average,
          color: '#ea580c',
        })),
    [data, by],
  );
  return (
    <ChartCard
      title="Average discount per car"
      description="Number of cars in brackets"
      empty={!rows.length}
      emptyText="No discount was given in this period"
      action={
        <Switcher
          options={[
            ['models', 'Model'],
            ['people', 'Person'],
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
        seriesNames={discountNames}
        className="h-[290px]"
      />
    </ChartCard>
  );
}
