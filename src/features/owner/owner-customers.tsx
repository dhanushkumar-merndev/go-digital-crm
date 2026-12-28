'use client';

import {
  CalendarClock,
  Frown,
  MessageSquareWarning,
  Smile,
  Star,
  TriangleAlert,
} from 'lucide-react';
import { useMemo } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { PageShell } from '@/components/shared/page-header';
import type { PageSpec } from '@/lib/domain';
import { formatNumber, humanizeEnum } from '@/lib/format';
import {
  useOwnerCustomers,
  useOwnerOverview,
  useOwnerRealtime,
  type OwnerCustomers,
  type OwnerOverview,
} from './owner-api';
import {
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

const renewalNames: Record<string, string> = {
  DUE: 'To call',
  CONTACTED: 'Called',
  QUOTED: 'Price given',
  RENEWED: 'Renewed with us',
  LOST: 'Went elsewhere',
};
const renewalColors: Record<string, string> = {
  DUE: ownerColors.watch,
  CONTACTED: '#0ea5e9',
  QUOTED: '#2563eb',
  RENEWED: ownerColors.good,
  LOST: ownerColors.act,
};
const ratingColor = (value: number) =>
  value >= 4 ? ownerColors.good : value >= 3 ? ownerColors.watch : ownerColors.act;

export function OwnerCustomersPage({ spec }: { spec: PageSpec }) {
  return (
    <OwnerRecordsProvider>
      <Customers spec={spec} />
    </OwnerRecordsProvider>
  );
}

function Customers({ spec }: { spec: PageSpec }) {
  const view = useOwnerView();
  const overview = useOwnerOverview(view.range, view.branchId);
  const query = useOwnerCustomers(view.range, view.branchId);
  useOwnerRealtime();
  return (
    <PageShell>
      <OwnerPageHeader
        spec={spec}
        description="How customers feel after buying, and what they complain about."
        branches={overview.data?.branches ?? []}
      />
      <OwnerBody query={query} what="Customers" reference="GDM-OWNER-CUSTOMERS">
        {(data) => (
          <>
            <Numbers data={data} overview={overview.data} />
            <div className="grid gap-4 xl:grid-cols-3">
              <Feeling data={data} />
              <Stars data={data} />
              <RatingByShowroom data={data} />
            </div>
            <div className="grid gap-4 xl:grid-cols-3">
              <Flow data={data} />
              <About data={data} />
              <Causes data={data} />
            </div>
            <div className="grid gap-4 xl:grid-cols-2">
              <OpenByShowroom data={data} />
              <Renewals data={data} />
            </div>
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
  data: OwnerCustomers;
  overview: OwnerOverview | undefined;
}) {
  const open = useOpenRecords();
  const { current, previous } = data.periods;
  const against = overview ? `vs ${periodText(overview.periods.previous)}` : undefined;
  return (
    <div className={cardGrid}>
      <TrendCard
        label="Score after delivery"
        icon={Smile}
        tone="emerald"
        value={current.score === null ? '—' : `${current.score} / 10`}
        note={`${formatNumber(current.answered)} customers asked`}
        onOpen={() => open({ kind: 'scores', title: 'Scores after delivery' })}
      />
      <TrendCard
        label="Unhappy buyers"
        icon={Frown}
        tone="rose"
        value={formatNumber(current.unhappy)}
        note="gave 6 or less out of 10"
        onOpen={() => open({ kind: 'scores', title: 'Unhappy buyers', value: 'unhappy' })}
      />
      <TrendCard
        label="Review stars"
        icon={Star}
        tone="amber"
        value={current.rating === null ? '—' : `${current.rating} / 5`}
        note={`${formatNumber(current.reviews)} reviews, ${formatNumber(current.google)} opened Google`}
        onOpen={() => open({ kind: 'reviews', title: 'Reviews' })}
      />
      <TrendCard
        label="New complaints"
        icon={MessageSquareWarning}
        tone="orange"
        value={formatNumber(current.complaints)}
        change={changeOf(current.complaints, previous.complaints, true)}
        against={against}
        note="in this period"
      />
      <TrendCard
        label="Complaints not solved"
        icon={TriangleAlert}
        tone="rose"
        value={formatNumber(data.complaints.open)}
        note={`${formatNumber(data.complaints.late)} past the deadline`}
        onOpen={() => open({ kind: 'open_complaints', title: 'Complaints not solved' })}
      />
      <TrendCard
        label="Insurance to renew"
        icon={CalendarClock}
        tone="violet"
        value={formatNumber(
          data.renewals
            .filter((row) => !['RENEWED', 'LOST'].includes(row.status))
            .reduce((sum, row) => sum + row.cases, 0),
        )}
        note={`${formatNumber(data.renewals_late)} already past the date`}
        onOpen={() => open({ kind: 'renewals', title: 'Insurance to renew' })}
      />
    </div>
  );
}

const scoreName: [string] = ['Score out of 10'];
function Feeling({ data }: { data: OwnerCustomers }) {
  const rows = useMemo(
    () =>
      data.months
        .filter((row) => row.score !== null)
        .map((row) => ({
          name: monthName(row.month),
          value: row.score!,
          color:
            row.score! >= 8.5
              ? ownerColors.good
              : row.score! >= 7
                ? ownerColors.watch
                : ownerColors.act,
        })),
    [data.months],
  );
  return (
    <ChartCard
      title="Score after delivery, by month"
      description="Asked on the calls after the car is given"
      empty={!rows.length}
      emptyText="No customer has been asked yet"
    >
      <EChart kind="bar" horizontal data={rows} seriesNames={scoreName} className="h-[270px]" />
    </ChartCard>
  );
}

const reviewName: [string] = ['Reviews'];
function Stars({ data }: { data: OwnerCustomers }) {
  const open = useOpenRecords();
  const rows = useMemo(
    () =>
      data.stars.map((row) => ({
        name: `${row.stars} ${row.stars === 1 ? 'star' : 'stars'}`,
        value: row.reviews,
        color: ratingColor(row.stars),
      })),
    [data.stars],
  );
  return (
    <ChartCard
      title="Stars customers gave"
      description="Press a bar to read them"
      empty={!rows.some((row) => row.value)}
      emptyText="No review came in during this period"
    >
      <EChart
        kind="bar"
        horizontal
        data={rows}
        seriesNames={reviewName}
        className="h-[270px]"
        onSelectIndex={(index) => {
          const stars = data.stars[index]?.stars;
          if (stars)
            open({ kind: 'reviews', title: `${stars}-star reviews`, value: String(stars) });
        }}
      />
    </ChartCard>
  );
}

const starName: [string] = ['Average stars'];
function RatingByShowroom({ data }: { data: OwnerCustomers }) {
  const rows = useMemo(
    () =>
      data.branches
        .filter((row) => row.rating !== null)
        .map((row) => ({
          name: `${row.name} (${row.reviews})`,
          value: row.rating!,
          color: ratingColor(row.rating!),
        }))
        .sort((a, b) => b.value - a.value),
    [data.branches],
  );
  return (
    <ChartCard
      title="Stars by showroom"
      description="Number of reviews in brackets"
      empty={!rows.length}
      emptyText="No review came in during this period"
    >
      <EChart kind="bar" horizontal data={rows} seriesNames={starName} className="h-[270px]" />
    </ChartCard>
  );
}

const flowNames: [string, string] = ['Solved', 'New'];
function Flow({ data }: { data: OwnerCustomers }) {
  const rows = useMemo(
    () =>
      data.months.map((row) => ({
        name: monthName(row.month),
        value: row.solved,
        secondary: row.opened,
      })),
    [data.months],
  );
  return (
    <ChartCard
      title="Complaints solved against new"
      description={
        data.complaints.days === null
          ? undefined
          : `Solved in ${data.complaints.days} days on average`
      }
      empty={!rows.some((row) => row.value || row.secondary)}
      emptyText="No complaint in six months"
    >
      <EChart kind="bar" data={rows} seriesNames={flowNames} className="h-[270px]" />
    </ChartCard>
  );
}

const aboutColors = [ownerColors.act, '#e2e8f0'];
function About({ data }: { data: OwnerCustomers }) {
  const open = useOpenRecords();
  const { categories } = data.complaints;
  const chart = useMemo(
    () => ({
      data: categories.map((row) => ({ name: row.name, value: 0 })),
      series: [
        { name: 'Not solved', values: categories.map((row) => row.open) },
        { name: 'Solved', values: categories.map((row) => row.total - row.open) },
      ],
    }),
    [categories],
  );
  return (
    <ChartCard
      title="What they complain about"
      description="Press a bar to see the ones not solved"
      empty={!categories.length}
      emptyText="No complaint in this period"
    >
      <EChart
        kind="bar"
        horizontal
        stacked
        data={chart.data}
        series={chart.series}
        colors={aboutColors}
        className="h-[270px]"
        onSelectIndex={(index) => {
          const name = categories[index]?.name;
          if (name) open({ kind: 'open_complaints', title: name, value: name });
        }}
      />
    </ChartCard>
  );
}

const causeName: [string] = ['Complaints'];
function Causes({ data }: { data: OwnerCustomers }) {
  const rows = useMemo(
    () =>
      data.complaints.causes.map((row) => ({
        name: humanizeEnum(row.name),
        value: row.cases,
        color: '#ea580c',
      })),
    [data.complaints.causes],
  );
  return (
    <ChartCard
      title="The real cause"
      description="Noted when a complaint is solved"
      empty={!rows.length}
      emptyText="No cause has been noted yet"
    >
      <EChart kind="bar" horizontal data={rows} seriesNames={causeName} className="h-[270px]" />
    </ChartCard>
  );
}

const openColors = [ownerColors.watch, ownerColors.act];
function OpenByShowroom({ data }: { data: OwnerCustomers }) {
  const chart = useMemo(() => {
    const rows = data.branches.filter((row) => row.complaints);
    return {
      data: rows.map((row) => ({ name: row.name, value: 0 })),
      series: [
        { name: 'In time', values: rows.map((row) => row.complaints - row.late) },
        { name: 'Past the deadline', values: rows.map((row) => row.late) },
      ],
    };
  }, [data.branches]);
  return (
    <ChartCard
      title="Complaints not solved, by showroom"
      empty={!chart.data.length}
      emptyText="Every complaint is solved"
    >
      <EChart
        kind="bar"
        horizontal
        stacked
        data={chart.data}
        series={chart.series}
        colors={openColors}
        className="h-[250px]"
      />
    </ChartCard>
  );
}

function Renewals({ data }: { data: OwnerCustomers }) {
  const open = useOpenRecords();
  const slices = useMemo(
    () =>
      data.renewals.map((row) => ({
        name: renewalNames[row.status] ?? humanizeEnum(row.status),
        value: row.cases,
      })),
    [data.renewals],
  );
  const colors = useMemo(
    () => data.renewals.map((row) => renewalColors[row.status] ?? '#94a3b8'),
    [data.renewals],
  );
  return (
    <ChartCard
      title="Insurance renewals"
      description="Due from three months ago to two months ahead"
      empty={!slices.length}
      emptyText="No renewal is due"
    >
      <EChart
        kind="donut"
        data={slices}
        colors={colors}
        className="h-[250px]"
        onSelectIndex={(index) => {
          const row = data.renewals[index];
          if (row)
            open({
              kind: 'renewals',
              title: `Renewals: ${renewalNames[row.status] ?? humanizeEnum(row.status)}`,
              value: row.status,
            });
        }}
      />
    </ChartCard>
  );
}
