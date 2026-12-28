'use client';

import { Car, Landmark, Package, ShieldCheck, ShoppingBag, Undo2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { PageShell } from '@/components/shared/page-header';
import type { PageSpec } from '@/lib/domain';
import { formatCompactCurrency, formatNumber, formatPercent } from '@/lib/format';
import {
  useOwnerAddons,
  useOwnerOverview,
  useOwnerRealtime,
  type OwnerAddons,
  type OwnerOverview,
} from './owner-api';
import {
  cardGrid,
  ChartCard,
  monthName,
  OwnerBody,
  OwnerPageHeader,
  OwnerRecordsProvider,
  periodText,
  Switcher,
  TrendCard,
  useOpenRecords,
} from './owner-parts';
import { useOwnerView } from './owner-view-store';

const addons = [
  { key: 'finance', label: 'Our loan', color: '#2563eb', icon: Landmark, tone: 'blue' },
  { key: 'insurance', label: 'Our insurance', color: '#14b8a6', icon: ShieldCheck, tone: 'cyan' },
  { key: 'accessories', label: 'Accessories', color: '#f59e0b', icon: Package, tone: 'amber' },
  { key: 'exchange', label: 'Old car taken', color: '#8b5cf6', icon: Undo2, tone: 'violet' },
] as const;
type AddonKey = (typeof addons)[number]['key'];
const colors = addons.map((item) => item.color);
const share = (part: number, whole: number) => (whole ? Math.round((part / whole) * 100) : 0);

export function OwnerAddonsPage({ spec }: { spec: PageSpec }) {
  return (
    <OwnerRecordsProvider>
      <Addons spec={spec} />
    </OwnerRecordsProvider>
  );
}

function Addons({ spec }: { spec: PageSpec }) {
  const view = useOwnerView();
  const overview = useOwnerOverview(view.range, view.branchId);
  const query = useOwnerAddons(view.range, view.branchId);
  useOwnerRealtime();
  return (
    <PageShell>
      <OwnerPageHeader
        spec={spec}
        description="What customers take with the car: loan, insurance, accessories, old car."
        branches={overview.data?.branches ?? []}
      />
      <OwnerBody query={query} what="Add-on sales" reference="GDM-OWNER-ADDONS">
        {(data) => (
          <>
            <Numbers data={data} overview={overview.data} />
            <div className="grid gap-4 xl:grid-cols-2">
              <Taken data={data} />
              <Months data={data} />
            </div>
            <div className="grid gap-4 xl:grid-cols-2">
              <ByShowroom data={data} />
              <ByPerson data={data} />
            </div>
          </>
        )}
      </OwnerBody>
    </PageShell>
  );
}

function Numbers({ data, overview }: { data: OwnerAddons; overview: OwnerOverview | undefined }) {
  const open = useOpenRecords();
  const { current, previous } = data.periods;
  return (
    <div className={cardGrid}>
      <TrendCard
        label="Cars delivered"
        icon={Car}
        value={formatNumber(current.cars)}
        note={overview ? periodText(overview.periods.current) : 'in this period'}
        onOpen={() => open({ kind: 'delivered', title: 'Cars delivered' })}
      />
      {addons.map((item) => {
        const now = share(current[item.key], current.cars);
        const points = previous.cars ? now - share(previous[item.key], previous.cars) : null;
        return (
          <TrendCard
            key={item.key}
            label={item.label}
            icon={item.icon}
            tone={item.tone}
            color={item.color}
            value={current.cars ? formatPercent(now, 0) : '—'}
            trend={data.months.map((row) => share(row[item.key], row.cars))}
            change={
              points === null || !current.cars
                ? null
                : {
                    text: `${points > 0 ? '+' : ''}${points} points`,
                    direction: Math.sign(points),
                    good: points === 0 ? null : points > 0,
                  }
            }
            against={overview ? `vs ${periodText(overview.periods.previous)}` : undefined}
            note={`${formatNumber(current[item.key])} of ${formatNumber(current.cars)} cars`}
            onOpen={() =>
              open({
                kind: 'addons',
                title: `Did not take: ${item.label.toLowerCase()}`,
                value: `no:${item.key}`,
              })
            }
          />
        );
      })}
      <TrendCard
        label="Accessories money"
        icon={ShoppingBag}
        tone="orange"
        value={formatCompactCurrency(current.accessory_value + data.counter.value)}
        note={`${formatCompactCurrency(data.counter.value)} from ${formatNumber(data.counter.sales)} counter sales`}
      />
    </div>
  );
}

function Taken({ data }: { data: OwnerAddons }) {
  const open = useOpenRecords();
  const { current } = data.periods;
  const chart = useMemo(
    () => ({
      data: addons.map((item) => ({ name: item.label, value: 0 })),
      series: [
        { name: 'Took it', values: addons.map((item) => current[item.key]) },
        { name: 'Did not', values: addons.map((item) => current.cars - current[item.key]) },
      ],
    }),
    [current],
  );
  return (
    <ChartCard
      title="Taken and missed"
      description="Press a bar to see the customers who did not take it"
      empty={!current.cars}
      emptyText="No car was delivered in this period"
    >
      <EChart
        kind="bar"
        horizontal
        stacked
        data={chart.data}
        series={chart.series}
        colors={takenColors}
        className="h-[280px]"
        onSelectIndex={(index) => {
          const item = addons[index];
          if (item)
            open({
              kind: 'addons',
              title: `Did not take: ${item.label.toLowerCase()}`,
              value: `no:${item.key}`,
            });
        }}
      />
    </ChartCard>
  );
}
const takenColors = ['#10b981', '#e2e8f0'];

function Months({ data }: { data: OwnerAddons }) {
  const chart = useMemo(() => {
    const rows = data.months.filter((row) => row.cars);
    return {
      data: rows.map((row) => ({ name: monthName(row.month), value: 0 })),
      series: addons.map((item) => ({
        name: item.label,
        values: rows.map((row) => share(row[item.key], row.cars)),
      })),
    };
  }, [data.months]);
  return (
    <ChartCard
      title="Share of cars with each add-on (%)"
      description="Month by month, out of 100 cars delivered"
      empty={!chart.data.length}
      emptyText="No car has been delivered yet"
    >
      <EChart
        kind="line"
        data={chart.data}
        series={chart.series}
        colors={colors}
        legendPosition="bottom"
        className="h-[280px]"
      />
    </ChartCard>
  );
}

const shareName: [string] = ['Share of cars (%)'];
function ByShowroom({ data }: { data: OwnerAddons }) {
  const [by, setBy] = useState<AddonKey>('finance');
  const rows = useMemo(
    () =>
      data.branches
        .map((row) => ({
          name: row.name,
          value: share(row[by], row.cars),
          color: addons.find((item) => item.key === by)!.color,
        }))
        .sort((a, b) => b.value - a.value),
    [data.branches, by],
  );
  return (
    <ChartCard
      title="Showrooms compared (%)"
      description="Out of 100 cars delivered"
      empty={!rows.length}
      emptyText="No car was delivered in this period"
      action={
        <Switcher
          options={[
            ['finance', 'Loan'],
            ['insurance', 'Insurance'],
            ['accessories', 'Accessories'],
            ['exchange', 'Old car'],
          ]}
          value={by}
          onChange={setBy}
        />
      }
    >
      <EChart kind="bar" horizontal data={rows} seriesNames={shareName} className="h-[280px]" />
    </ChartCard>
  );
}

const personName: [string] = ['Add-ons per car'];
function ByPerson({ data }: { data: OwnerAddons }) {
  const open = useOpenRecords();
  const people = useMemo(
    () =>
      data.people
        .map((row) => ({ ...row, average: Math.round((row.addons / row.cars) * 10) / 10 }))
        .slice(0, 10),
    [data.people],
  );
  const rows = useMemo(
    () => people.map((row) => ({ name: `${row.name} (${row.cars})`, value: row.average })),
    [people],
  );
  return (
    <ChartCard
      title="Add-ons sold per car, by person"
      description="Highest possible is 4. Cars delivered in brackets."
      empty={!rows.length}
      emptyText="No car was delivered in this period"
    >
      <EChart
        kind="bar"
        horizontal
        data={rows}
        seriesNames={personName}
        className="h-[280px]"
        onSelectIndex={(index) => {
          const person = people[index];
          if (person?.user_id)
            open({
              kind: 'addons',
              title: `Cars delivered by ${person.name}`,
              value: person.user_id,
            });
        }}
      />
    </ChartCard>
  );
}
