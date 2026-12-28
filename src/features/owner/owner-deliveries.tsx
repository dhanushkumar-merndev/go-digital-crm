'use client';

import {
  CalendarCheck2,
  CarFront,
  CircleCheck,
  Hourglass,
  PackageCheck,
  TriangleAlert,
} from 'lucide-react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useMemo, useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { PageShell } from '@/components/shared/page-header';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { SalesDocumentWorkspace } from '@/features/sales/sales-document-workspace';
import type { PageSpec } from '@/lib/domain';
import { formatDayMonth, formatNumber, formatPercent } from '@/lib/format';
import {
  useOwnerDeliveries,
  useOwnerOverview,
  useOwnerRealtime,
  type OwnerDeliveries,
  type OwnerOverview,
} from './owner-api';
import {
  bandColors,
  cardGrid,
  changeOf,
  ChartCard,
  monthName,
  OwnerBody,
  ownerColors,
  OwnerPageHeader,
  OwnerRecordsProvider,
  periodText,
  TrendCard,
  useOpenRecords,
} from './owner-parts';
import { useOwnerView } from './owner-view-store';

const tabs = [
  { value: 'overview', label: 'Overview' },
  { value: 'list', label: 'All bookings' },
] as const;
type Tab = (typeof tabs)[number]['value'];

/** The first thing that holds a car back, as the Delivery desk checks it. */
const reasons: Record<string, string> = {
  CAR: 'No car given yet',
  FINANCE: 'Loan not cleared',
  INSURANCE: 'Not insured',
  REGISTRATION: 'Not registered',
  PAYMENT: 'Payment balance',
  ACCESSORIES: 'Accessories to fit',
  PDI: 'Car check (PDI)',
  PREPARATION: 'Car being prepared',
  DOCUMENTS: 'Papers not ready',
  SLOT: 'Ready, no time fixed',
  HANDOVER: 'Ready, time fixed',
};

export function OwnerDeliveriesPage({ spec }: { spec: PageSpec }) {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  // The list writes its own filters to the address, so a filtered link opens the list.
  const [tab, setTab] = useState<Tab>(() =>
    params.size && params.get('view') !== 'overview' ? 'list' : 'overview',
  );
  return (
    <OwnerRecordsProvider>
      <PageShell>
        <UnderlineTabs
          tabs={tabs}
          value={tab}
          ariaLabel="Bookings and delivery view"
          onValueChange={(next) => {
            setTab(next);
            router.replace(next === 'list' ? `${pathname}?view=list` : pathname, { scroll: false });
          }}
        />
        {tab === 'list' ? (
          <SalesDocumentWorkspace kind="bookings" spec={spec} role="business-owner" />
        ) : (
          <Overview spec={spec} />
        )}
      </PageShell>
    </OwnerRecordsProvider>
  );
}

function Overview({ spec }: { spec: PageSpec }) {
  const view = useOwnerView();
  const overview = useOwnerOverview(view.range, view.branchId);
  const deliveries = useOwnerDeliveries(view.range, view.branchId);
  useOwnerRealtime();
  return (
    <>
      <OwnerPageHeader
        spec={spec}
        description="Cars given, cars waiting, and what holds them back."
        branches={overview.data?.branches ?? []}
      />
      <OwnerBody query={deliveries} what="Deliveries" reference="GDM-OWNER-DELIVERIES">
        {(data) => (
          <>
            <Numbers data={data} overview={overview.data} />
            <div className="grid gap-4 xl:grid-cols-2">
              <Stuck data={data} />
              <NextDays data={data} />
            </div>
            <div className="grid gap-4 xl:grid-cols-2">
              <Months data={data} />
              <Backlog data={data} />
            </div>
            <div className="grid gap-4 xl:grid-cols-2">
              <WaitingByShowroom data={data} />
              <DaysByShowroom data={data} />
            </div>
          </>
        )}
      </OwnerBody>
    </>
  );
}

function Numbers({
  data,
  overview,
}: {
  data: OwnerDeliveries;
  overview: OwnerOverview | undefined;
}) {
  const open = useOpenRecords();
  const { current, previous } = data.periods;
  const against = overview ? `vs ${periodText(overview.periods.previous)}` : undefined;
  const ready = data.reasons
    .filter((row) => ['SLOT', 'HANDOVER'].includes(row.key))
    .reduce((sum, row) => sum + row.cars, 0);
  return (
    <div className={cardGrid}>
      <TrendCard
        label="Cars delivered"
        icon={PackageCheck}
        tone="emerald"
        color={ownerColors.good}
        value={formatNumber(current.cars)}
        trend={overview?.daily.map((row) => row.delivered)}
        change={changeOf(current.cars, previous.cars)}
        against={against}
        note="in this period"
        onOpen={() => open({ kind: 'delivered', title: 'Cars delivered' })}
      />
      <TrendCard
        label="Booking to delivery"
        icon={Hourglass}
        tone="cyan"
        value={current.days === null ? '—' : `${current.days} days`}
        change={
          current.days !== null && previous.days
            ? changeOf(current.days, previous.days, true)
            : null
        }
        against={against}
        note="on average"
      />
      <TrendCard
        label="Given on time"
        icon={CircleCheck}
        tone="emerald"
        value={
          current.promised ? formatPercent((current.on_time / current.promised) * 100, 0) : '—'
        }
        note={
          current.promised
            ? `${formatNumber(current.on_time)} of ${formatNumber(current.promised)} cars`
            : 'no car had a promised date'
        }
      />
      <TrendCard
        label="Customers waiting"
        icon={CarFront}
        value={formatNumber(data.waiting)}
        note="booked, car not given"
        onOpen={() => open({ kind: 'pending_cars', title: 'Customers waiting' })}
      />
      <TrendCard
        label="Past the promised date"
        icon={TriangleAlert}
        tone="rose"
        value={formatNumber(data.late)}
        note={data.no_date ? `${formatNumber(data.no_date)} more have no date` : 'of those waiting'}
        onOpen={() =>
          open({ kind: 'pending_cars', title: 'Past the promised date', value: 'late' })
        }
      />
      <TrendCard
        label="Ready to give"
        icon={CalendarCheck2}
        tone="violet"
        value={formatNumber(ready)}
        note="nothing holds these cars"
      />
    </div>
  );
}

const stuckColors = [ownerColors.watch, ownerColors.act];
function Stuck({ data }: { data: OwnerDeliveries }) {
  const open = useOpenRecords();
  const chart = useMemo(
    () => ({
      data: data.reasons.map((row) => ({ name: reasons[row.key] ?? row.key, value: 0 })),
      series: [
        { name: 'Still in time', values: data.reasons.map((row) => row.cars - row.late) },
        { name: 'Past the promised date', values: data.reasons.map((row) => row.late) },
      ],
    }),
    [data.reasons],
  );
  return (
    <ChartCard
      title="What holds the cars back"
      description="The first thing missing for each car. Press a bar to see them."
      empty={!data.reasons.length}
      emptyText="No customer is waiting"
    >
      <EChart
        kind="bar"
        horizontal
        stacked
        data={chart.data}
        series={chart.series}
        colors={stuckColors}
        className="h-[320px]"
        onSelectIndex={(index) => {
          const key = data.reasons[index]?.key;
          if (key) open({ kind: 'pending_cars', title: reasons[key] ?? key, value: key });
        }}
      />
    </ChartCard>
  );
}

const nextColors = [ownerColors.good, ownerColors.watch];
function NextDays({ data }: { data: OwnerDeliveries }) {
  const open = useOpenRecords();
  const chart = useMemo(
    () => ({
      data: data.next.map((row) => ({ name: formatDayMonth(row.day), value: 0 })),
      series: [
        { name: 'Ready', values: data.next.map((row) => row.ready) },
        { name: 'Something missing', values: data.next.map((row) => row.cars - row.ready) },
      ],
    }),
    [data.next],
  );
  return (
    <ChartCard
      title="Promised in the next 14 days"
      description="Orange cars will be late unless someone acts"
      empty={!data.next.some((row) => row.cars)}
      emptyText="No car is promised in the next 14 days"
    >
      <EChart
        kind="bar"
        stacked
        data={chart.data}
        series={chart.series}
        colors={nextColors}
        legendPosition="bottom"
        className="h-[320px]"
        onSelectIndex={(index) => {
          const day = data.next[index]?.day;
          if (day)
            open({ kind: 'pending_cars', title: `Promised on ${formatDayMonth(day)}`, value: day });
        }}
      />
    </ChartCard>
  );
}

const monthNames: [string, string] = ['Cars delivered', 'Days from booking'];
function Months({ data }: { data: OwnerDeliveries }) {
  const rows = useMemo(() => {
    const first = data.months.findIndex((row) => row.cars);
    return data.months.slice(Math.max(0, first)).map((row) => ({
      name: monthName(row.month),
      value: row.cars,
      secondary: row.days ?? 0,
    }));
  }, [data.months]);
  return (
    <ChartCard
      title="Deliveries each month"
      description="Bars are cars, the line is how many days a customer waited"
      empty={!rows.some((row) => row.value)}
      emptyText="No car has been delivered yet"
    >
      <EChart kind="bar" secondaryAxis data={rows} seriesNames={monthNames} className="h-[290px]" />
    </ChartCard>
  );
}

const backlogName: [string] = ['Customers'];
function Backlog({ data }: { data: OwnerDeliveries }) {
  const open = useOpenRecords();
  const rows = useMemo(
    () =>
      data.bands.map((row, index) => ({
        name: `${row.band} days`,
        value: row.cars,
        color: bandColors[index],
      })),
    [data.bands],
  );
  return (
    <ChartCard
      title="How long customers have waited"
      description="Days since they booked"
      empty={!data.waiting}
      emptyText="No customer is waiting"
    >
      <EChart
        kind="bar"
        horizontal
        data={rows}
        seriesNames={backlogName}
        className="h-[290px]"
        onSelectIndex={(index) => {
          const band = data.bands[index]?.band;
          if (band) open({ kind: 'pending_cars', title: `Waiting ${band} days`, value: band });
        }}
      />
    </ChartCard>
  );
}

function WaitingByShowroom({ data }: { data: OwnerDeliveries }) {
  const chart = useMemo(() => {
    const rows = data.branches.filter((row) => row.waiting);
    return {
      data: rows.map((row) => ({ name: row.name, value: 0 })),
      series: [
        { name: 'Still in time', values: rows.map((row) => row.waiting - row.late) },
        { name: 'Past the promised date', values: rows.map((row) => row.late) },
      ],
    };
  }, [data.branches]);
  return (
    <ChartCard
      title="Customers waiting by showroom"
      empty={!chart.data.length}
      emptyText="No customer is waiting"
    >
      <EChart
        kind="bar"
        horizontal
        stacked
        data={chart.data}
        series={chart.series}
        colors={stuckColors}
        className="h-[250px]"
      />
    </ChartCard>
  );
}

const daysName: [string] = ['Days'];
function DaysByShowroom({ data }: { data: OwnerDeliveries }) {
  const rows = useMemo(
    () =>
      data.branches
        .filter((row) => row.days !== null)
        .map((row) => ({
          name: row.name,
          value: row.days!,
          color:
            row.days! <= 15
              ? ownerColors.good
              : row.days! <= 30
                ? ownerColors.watch
                : ownerColors.act,
        }))
        .sort((a, b) => a.value - b.value),
    [data.branches],
  );
  return (
    <ChartCard
      title="Days from booking to delivery, by showroom"
      description="Green within 15 days, red after 30"
      empty={!rows.length}
      emptyText="No car was delivered in this period"
    >
      <EChart kind="bar" horizontal data={rows} seriesNames={daysName} className="h-[250px]" />
    </ChartCard>
  );
}
