'use client';

import {
  CalendarClock,
  CarFront,
  Hourglass,
  IndianRupee,
  TimerReset,
  UserRound,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { PageShell } from '@/components/shared/page-header';
import { SectionCard } from '@/components/shared/section-card';
import type { PageSpec } from '@/lib/domain';
import { formatCompactCurrency, formatNumber } from '@/lib/format';
import { useOwnerOverview, useOwnerRealtime, useOwnerStock, type OwnerStock } from './owner-api';
import {
  bandColors,
  cardGrid,
  ChartCard,
  OwnerBody,
  ownerColors,
  OwnerPageHeader,
  OwnerRecordsProvider,
  Switcher,
  TrendCard,
  useOpenRecords,
} from './owner-parts';
import { useOwnerView } from './owner-view-store';

const bands = ['0-30', '31-60', '61-90', 'over 90'];
/** How many days the cars last if they keep selling like the last 90 days. */
const daysLeft = (cars: number, sold: number) => (sold ? Math.round(cars / (sold / 90)) : null);

export function OwnerStockPage({ spec }: { spec: PageSpec }) {
  return (
    <OwnerRecordsProvider>
      <Stock spec={spec} />
    </OwnerRecordsProvider>
  );
}

function Stock({ spec }: { spec: PageSpec }) {
  const view = useOwnerView();
  const overview = useOwnerOverview(view.range, view.branchId);
  const stock = useOwnerStock(view.branchId);
  useOwnerRealtime();
  return (
    <PageShell>
      <OwnerPageHeader
        spec={spec}
        description="The cars standing with you today, and how fast they move."
        branches={overview.data?.branches ?? []}
        withoutDates
      />
      <OwnerBody query={stock} what="Stock" reference="GDM-OWNER-STOCK">
        {(data) => (
          <>
            <Numbers data={data} />
            <Advice data={data} />
            <div className="grid gap-4 xl:grid-cols-12">
              <AgeByShowroom data={data} />
              <AgeShare data={data} />
            </div>
            <div className="grid gap-4 xl:grid-cols-2">
              <Models data={data} />
              <Demand data={data} />
            </div>
          </>
        )}
      </OwnerBody>
    </PageShell>
  );
}

function Numbers({ data }: { data: OwnerStock }) {
  const open = useOpenRecords();
  const left = daysLeft(data.cars, data.sold_90);
  return (
    <div className={cardGrid}>
      <TrendCard
        label="Cars to sell"
        icon={CarFront}
        value={formatNumber(data.cars)}
        note="in the yard, not booked"
        onOpen={() => open({ kind: 'stock', title: 'Cars to sell' })}
      />
      <TrendCard
        label="Value of these cars"
        icon={IndianRupee}
        tone="violet"
        value={formatCompactCurrency(data.value)}
        note="at showroom price"
      />
      <TrendCard
        label="Average age"
        icon={CalendarClock}
        tone={data.average_days && data.average_days > 60 ? 'rose' : 'emerald'}
        value={data.average_days === null ? '—' : `${formatNumber(data.average_days)} days`}
        note="since the car came in"
      />
      <TrendCard
        label="Older than 60 days"
        icon={Hourglass}
        tone="amber"
        value={formatNumber(data.over_60)}
        note={`${formatCompactCurrency(data.over_60_value)} standing still`}
        onOpen={() => open({ kind: 'stock', title: 'Older than 60 days', value: 'over 60' })}
      />
      <TrendCard
        label="Stock will last"
        icon={TimerReset}
        tone="cyan"
        value={left === null ? '—' : `${formatNumber(left)} days`}
        note={`${formatNumber(data.sold_90)} booked in 90 days`}
      />
      <TrendCard
        label="Booked, no car yet"
        icon={UserRound}
        tone="rose"
        value={formatNumber(data.waiting)}
        note="customers waiting for a car"
        onOpen={() => open({ kind: 'pending_cars', title: 'Booked, no car yet', value: 'CAR' })}
      />
    </div>
  );
}

/** The two decisions the yard asks for, worked out from the bars below. */
function Advice({ data }: { data: OwnerStock }) {
  const open = useOpenRecords();
  const named = data.models.filter((row) => row.name !== 'Not specified');
  const short = named
    .filter((row) => row.waiting > row.cars)
    .sort((a, b) => b.waiting - b.cars - (a.waiting - a.cars))
    .slice(0, 5);
  const slow = named
    .filter((row) => row.old > 0)
    .sort((a, b) => b.old - a.old)
    .slice(0, 5);
  if (!short.length && !slow.length) return null;
  const chip =
    'inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary';
  return (
    <div className="grid gap-4 xl:grid-cols-2">
      <SectionCard title="Get more of these" description="More customers waiting than cars">
        <div className="flex flex-wrap gap-2">
          {short.length ? (
            short.map((row) => (
              <span key={row.name} className={`${chip} bg-blue-50 text-blue-700`}>
                {row.name}
                <b>{formatNumber(row.waiting - row.cars)} short</b>
              </span>
            ))
          ) : (
            <p className="text-sm text-muted-foreground">Every waiting customer can get a car.</p>
          )}
        </div>
      </SectionCard>
      <SectionCard title="Sell these first" description="Standing for more than 60 days">
        <div className="flex flex-wrap gap-2">
          {slow.length ? (
            slow.map((row) => (
              <button
                key={row.name}
                type="button"
                className={`${chip} bg-rose-50 text-rose-700`}
                onClick={() =>
                  open({ kind: 'stock', title: `${row.name} in stock`, value: row.name })
                }
              >
                {row.name}
                <b>{formatNumber(row.old)} old</b>
              </button>
            ))
          ) : (
            <p className="text-sm text-muted-foreground">No car is older than 60 days.</p>
          )}
        </div>
      </SectionCard>
    </div>
  );
}

function AgeByShowroom({ data }: { data: OwnerStock }) {
  const chart = useMemo(
    () => ({
      data: data.branches.map((row) => ({ name: row.name, value: 0 })),
      series: bands.map((band) => ({
        name: `${band} days`,
        values: data.branches.map((row) => row.bands[band] ?? 0),
      })),
    }),
    [data.branches],
  );
  return (
    <ChartCard
      title="How old the cars are, by showroom"
      description="Green is new, red is over 90 days"
      className="xl:col-span-8"
      empty={!data.cars}
      emptyText="No car is in stock"
    >
      <EChart
        kind="bar"
        horizontal
        stacked
        data={chart.data}
        series={chart.series}
        colors={bandColors}
        className="h-[290px]"
      />
    </ChartCard>
  );
}

function AgeShare({ data }: { data: OwnerStock }) {
  const open = useOpenRecords();
  const slices = useMemo(
    () =>
      bands.map((band) => ({
        name: `${band} days`,
        value: data.branches.reduce((sum, row) => sum + (row.bands[band] ?? 0), 0),
      })),
    [data.branches],
  );
  return (
    <ChartCard
      title="Age of all cars"
      description="Press a slice to see the cars"
      className="xl:col-span-4"
      empty={!data.cars}
      emptyText="No car is in stock"
    >
      <EChart
        kind="donut"
        data={slices}
        colors={bandColors}
        className="h-[290px]"
        onSelectIndex={(index) => {
          const band = bands[index];
          if (band) open({ kind: 'stock', title: `Cars ${band} days old`, value: band });
        }}
      />
    </ChartCard>
  );
}

const modelNames: Record<'age' | 'left', [string]> = {
  age: ['Average days in stock'],
  left: ['Days of stock left'],
};
function Models({ data }: { data: OwnerStock }) {
  const open = useOpenRecords();
  const [by, setBy] = useState<'age' | 'left'>('age');
  const rows = useMemo(
    () =>
      data.models
        .filter((row) => row.cars && (by === 'age' || row.sold))
        .map((row) => {
          const value = by === 'age' ? row.average_days : (daysLeft(row.cars, row.sold) ?? 0);
          return {
            name: row.name,
            value,
            color:
              by === 'age'
                ? value > 90
                  ? ownerColors.act
                  : value > 60
                    ? ownerColors.watch
                    : ownerColors.good
                : value < 15
                  ? ownerColors.act
                  : value > 90
                    ? ownerColors.watch
                    : ownerColors.good,
          };
        })
        .sort((a, b) => (by === 'age' ? b.value - a.value : a.value - b.value))
        .slice(0, 10),
    [data.models, by],
  );
  return (
    <ChartCard
      title={by === 'age' ? 'Slow models' : 'Days of stock left'}
      description={
        by === 'age'
          ? 'Average days each model has been standing'
          : 'At the speed of the last 90 days; models that did not sell are left out'
      }
      empty={!rows.length}
      emptyText="Nothing to compare yet"
      action={
        <Switcher
          options={[
            ['age', 'Age'],
            ['left', 'Days left'],
          ]}
          value={by}
          onChange={setBy}
        />
      }
    >
      <EChart
        kind="bar"
        horizontal
        data={rows}
        seriesNames={modelNames[by]}
        className="h-[320px]"
        onSelectIndex={(index) => {
          const name = rows[index]?.name;
          if (name) open({ kind: 'stock', title: `${name} in stock`, value: name });
        }}
      />
    </ChartCard>
  );
}

const demandColors = ['#2563eb', '#94a3b8', ownerColors.act];
function Demand({ data }: { data: OwnerStock }) {
  const chart = useMemo(() => {
    const rows = data.models
      .filter((row) => row.name !== 'Not specified')
      .sort((a, b) => b.sold + b.waiting - (a.sold + a.waiting))
      .slice(0, 8);
    return {
      data: rows.map((row) => ({ name: row.name, value: 0 })),
      series: [
        { name: 'Booked in 90 days', values: rows.map((row) => row.sold) },
        { name: 'In stock', values: rows.map((row) => row.cars) },
        { name: 'Waiting for a car', values: rows.map((row) => row.waiting) },
      ],
    };
  }, [data.models]);
  const missing = data.models.find((row) => row.name === 'Not specified');
  return (
    <ChartCard
      title="Wanted against in stock"
      description={
        missing?.sold
          ? `${formatNumber(missing.sold)} bookings have no model noted`
          : 'What customers book and what stands in the yard'
      }
      empty={!chart.data.length}
      emptyText="Nothing to compare yet"
    >
      <EChart
        kind="bar"
        data={chart.data}
        series={chart.series}
        colors={demandColors}
        legendPosition="bottom"
        className="h-[320px]"
      />
    </ChartCard>
  );
}
