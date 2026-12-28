'use client';

import { BadgeIndianRupee, CarFront, CircleX, HandCoins, Hourglass, Landmark } from 'lucide-react';
import { useMemo, useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { PageShell } from '@/components/shared/page-header';
import type { PageSpec } from '@/lib/domain';
import { formatCompactCurrency, formatDayMonth, formatNumber, humanizeEnum } from '@/lib/format';
import {
  useOwnerMoney,
  useOwnerOverview,
  useOwnerRealtime,
  type OwnerMoney,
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
  Switcher,
  TrendCard,
  useOpenRecords,
} from './owner-parts';
import { useOwnerView } from './owner-view-store';

const modeNames: Record<string, string> = {
  UPI: 'UPI',
  FINANCE_DISBURSEMENT: 'Bank loan',
  EXCHANGE: 'Old car',
};
const modeName = (mode: string) => modeNames[mode] ?? humanizeEnum(mode);
const cars = (count: number) => `${formatNumber(count)} ${count === 1 ? 'car' : 'cars'}`;

export function OwnerMoneyPage({ spec }: { spec: PageSpec }) {
  return (
    <OwnerRecordsProvider>
      <Money spec={spec} />
    </OwnerRecordsProvider>
  );
}

function Money({ spec }: { spec: PageSpec }) {
  const view = useOwnerView();
  const overview = useOwnerOverview(view.range, view.branchId);
  const money = useOwnerMoney(view.range, view.branchId);
  useOwnerRealtime();
  return (
    <PageShell>
      <OwnerPageHeader
        spec={spec}
        description="What came in, what is still to come, and from whom."
        branches={overview.data?.branches ?? []}
      />
      <OwnerBody query={money} what="Money" reference="GDM-OWNER-MONEY">
        {(data) => (
          <>
            <Numbers data={data} overview={overview.data} />
            <div className="grid gap-4 xl:grid-cols-12">
              <Collected overview={overview.data} />
              <Modes data={data} />
            </div>
            <Dues data={data} />
            <div className="grid gap-4 xl:grid-cols-3">
              <Loans data={data} />
              <Payouts data={data} />
              <Parties data={data} />
            </div>
            <Cancellations data={data} />
          </>
        )}
      </OwnerBody>
    </PageShell>
  );
}

function Numbers({ data, overview }: { data: OwnerMoney; overview: OwnerOverview | undefined }) {
  const open = useOpenRecords();
  const now = overview?.totals.current.collected ?? 0;
  return (
    <div className={cardGrid}>
      <TrendCard
        label="Money received"
        icon={BadgeIndianRupee}
        tone="emerald"
        color={ownerColors.good}
        value={formatCompactCurrency(now)}
        trend={overview?.daily.map((row) => row.collected)}
        change={overview ? changeOf(now, overview.totals.previous.collected) : null}
        against={overview ? `vs ${periodText(overview.periods.previous)}` : undefined}
        note="in this period"
        onOpen={() => open({ kind: 'collected', title: 'Money received' })}
      />
      <TrendCard
        label="Car given, money still due"
        icon={CarFront}
        tone="rose"
        value={formatCompactCurrency(data.due.delivered)}
        note={`${cars(data.due.delivered_cars)} already with the customer`}
        onOpen={() =>
          open({ kind: 'due', title: 'Car given, money still due', value: 'DELIVERED' })
        }
      />
      <TrendCard
        label="To come before delivery"
        icon={Hourglass}
        tone="amber"
        value={formatCompactCurrency(data.due.open)}
        note={`${cars(data.due.open_cars)} booked`}
        onOpen={() => open({ kind: 'due', title: 'To come before delivery', value: 'OPEN' })}
      />
      <TrendCard
        label="Loans approved, not paid"
        icon={Landmark}
        value={formatCompactCurrency(data.loans.amount)}
        note={`${formatNumber(data.loans.count)} waiting at the bank`}
        onOpen={() => open({ kind: 'loans', title: 'Loans approved, not paid out' })}
      />
      <TrendCard
        label="Payout not received"
        icon={HandCoins}
        tone="violet"
        value={formatCompactCurrency(data.payouts.pending)}
        note="from banks and insurers"
        onOpen={() => open({ kind: 'payouts', title: 'Payout not received' })}
      />
      <TrendCard
        label="Bookings cancelled"
        icon={CircleX}
        tone="orange"
        value={formatCompactCurrency(data.cancelled.value)}
        note={`${formatNumber(data.cancelled.count)} in this period`}
        onOpen={() => open({ kind: 'cancelled_on', title: 'Bookings cancelled' })}
      />
    </div>
  );
}

const receivedName: [string] = ['Received'];
function Collected({ overview }: { overview: OwnerOverview | undefined }) {
  const daily = overview?.daily;
  const byWeek = (daily?.length ?? 0) > 62;
  const points = useMemo(() => {
    const size = byWeek ? 7 : 1;
    const rows: Array<{ name: string; value: number }> = [];
    for (let index = 0; index < (daily?.length ?? 0); index += size)
      rows.push({
        name: formatDayMonth(daily![index]!.day),
        value: daily!.slice(index, index + size).reduce((sum, row) => sum + row.collected, 0),
      });
    return rows;
  }, [daily, byWeek]);
  return (
    <ChartCard
      title={`Money received by ${byWeek ? 'week' : 'day'}`}
      className="xl:col-span-8"
      empty={!points.some((point) => point.value)}
      emptyText="No money was recorded in this period"
    >
      <EChart kind="bar" money data={points} seriesNames={receivedName} className="h-[290px]" />
    </ChartCard>
  );
}

function Modes({ data }: { data: OwnerMoney }) {
  const open = useOpenRecords();
  const slices = useMemo(
    () => data.modes.map((row) => ({ name: modeName(row.name), value: row.amount })),
    [data.modes],
  );
  return (
    <ChartCard
      title="How customers paid"
      description="Press a slice to see the payments"
      className="xl:col-span-4"
      empty={!slices.length}
      emptyText="No money was recorded in this period"
    >
      <EChart
        kind="donut"
        money
        data={slices}
        className="h-[290px]"
        onSelectIndex={(index) => {
          const row = data.modes[index];
          if (row) open({ kind: 'mode', title: `Paid by ${modeName(row.name)}`, value: row.name });
        }}
      />
    </ChartCard>
  );
}

const dueColors = [ownerColors.act, ownerColors.watch];
function Dues({ data }: { data: OwnerMoney }) {
  const open = useOpenRecords();
  const { bands, branches } = data.due;
  const byAge = useMemo(
    () => ({
      data: bands.map((row) => ({ name: `${row.band} days`, value: 0 })),
      series: [
        { name: 'Car already given', values: bands.map((row) => row.delivered) },
        { name: 'Before delivery', values: bands.map((row) => row.open) },
      ],
    }),
    [bands],
  );
  const byBranch = useMemo(
    () => ({
      data: branches.map((row) => ({ name: row.name, value: 0 })),
      series: [
        { name: 'Car already given', values: branches.map((row) => row.delivered) },
        { name: 'Before delivery', values: branches.map((row) => row.open) },
      ],
    }),
    [branches],
  );
  return (
    <div className="grid gap-4 xl:grid-cols-2">
      <ChartCard
        title="Money due, by how long"
        description="Days since the booking, or since the car was given"
        empty={!branches.length}
        emptyText="Nothing is due"
      >
        <EChart
          kind="bar"
          stacked
          money
          data={byAge.data}
          series={byAge.series}
          colors={dueColors}
          className="h-[290px]"
          onSelectIndex={(index) => {
            const band = bands[index]?.band;
            if (band) open({ kind: 'due', title: `Due for ${band} days`, value: band });
          }}
        />
      </ChartCard>
      <ChartCard title="Money due, by showroom" empty={!branches.length} emptyText="Nothing is due">
        <EChart
          kind="bar"
          horizontal
          stacked
          money
          data={byBranch.data}
          series={byBranch.series}
          colors={dueColors}
          className="h-[290px]"
        />
      </ChartCard>
    </div>
  );
}

const loanName: [string] = ['Loan amount'];
function Loans({ data }: { data: OwnerMoney }) {
  const open = useOpenRecords();
  const rows = useMemo(
    () =>
      data.loans.bands.map((row, index) => ({
        name: `${row.band} days`,
        value: row.amount,
        color: index < 2 ? ownerColors.good : index === 2 ? ownerColors.watch : ownerColors.act,
      })),
    [data.loans.bands],
  );
  return (
    <ChartCard
      title="Loans waiting at the bank"
      description="Days since the bank said yes"
      empty={!data.loans.count}
      emptyText="No approved loan is waiting"
    >
      <EChart
        kind="bar"
        horizontal
        money
        data={rows}
        seriesNames={loanName}
        className="h-[270px]"
        onSelectIndex={(index) => {
          const band = data.loans.bands[index]?.band;
          if (band) open({ kind: 'loans', title: `Loans waiting ${band} days`, value: band });
        }}
      />
    </ChartCard>
  );
}

const payoutNames: [string, string] = ['Received', 'Expected'];
function Payouts({ data }: { data: OwnerMoney }) {
  const [by, setBy] = useState<'finance' | 'insurance'>('finance');
  const rows = useMemo(
    () =>
      data.payouts.months.map((row) => ({
        name: monthName(row.month),
        value: row[`${by}_received`],
        secondary: row[`${by}_expected`],
      })),
    [data.payouts.months, by],
  );
  return (
    <ChartCard
      title="Payout received"
      description="Against what was expected"
      empty={!data.payouts.months.some((row) => row.finance_expected || row.insurance_expected)}
      emptyText="No payout is recorded"
      action={
        <Switcher
          options={[
            ['finance', 'Finance'],
            ['insurance', 'Insurance'],
          ]}
          value={by}
          onChange={setBy}
        />
      }
    >
      <EChart kind="bar" money data={rows} seriesNames={payoutNames} className="h-[270px]" />
    </ChartCard>
  );
}

const partyName: [string] = ['Not received'];
function Parties({ data }: { data: OwnerMoney }) {
  const open = useOpenRecords();
  const rows = useMemo(
    () =>
      data.payouts.parties.map((row) => ({
        name: row.name,
        value: row.pending,
        color: '#7c3aed',
      })),
    [data.payouts.parties],
  );
  return (
    <ChartCard
      title="Who has not paid the payout"
      description="Press a bar to see the cases"
      empty={!rows.length}
      emptyText="Every payout has been received"
    >
      <EChart
        kind="bar"
        horizontal
        money
        data={rows}
        seriesNames={partyName}
        className="h-[270px]"
        onSelectIndex={(index) => {
          const name = rows[index]?.name;
          if (name) open({ kind: 'payouts', title: `Payout from ${name}`, value: name });
        }}
      />
    </ChartCard>
  );
}

const cancelNames: [string, string] = ['Value', 'Bookings'];
const reasonNames: [string] = ['Bookings'];
function Cancellations({ data }: { data: OwnerMoney }) {
  const open = useOpenRecords();
  const months = useMemo(
    () =>
      data.cancelled.months.map((row) => ({
        name: monthName(row.month),
        value: row.value,
        secondary: row.count,
      })),
    [data.cancelled.months],
  );
  const reasons = useMemo(
    () =>
      data.cancelled.reasons.map((row) => ({
        name: row.name,
        value: row.count,
        color: row.name === 'Not recorded' ? '#94a3b8' : ownerColors.act,
      })),
    [data.cancelled.reasons],
  );
  return (
    <div className="grid gap-4 xl:grid-cols-2">
      <ChartCard
        title="Bookings cancelled each month"
        description="Bars are the value, the line is how many"
        empty={!months.some((row) => row.secondary)}
        emptyText="No booking was cancelled"
      >
        <EChart
          kind="bar"
          secondaryAxis
          money
          data={months}
          seriesNames={cancelNames}
          className="h-[270px]"
        />
      </ChartCard>
      <ChartCard
        title="Why bookings are cancelled"
        description="Press a bar to see those bookings"
        empty={!reasons.length}
        emptyText="No booking was cancelled in this period"
      >
        <EChart
          kind="bar"
          horizontal
          data={reasons}
          seriesNames={reasonNames}
          className="h-[270px]"
          onSelectIndex={(index) => {
            const name = reasons[index]?.name;
            if (name) open({ kind: 'cancelled_on', title: `Cancelled: ${name}`, value: name });
          }}
        />
      </ChartCard>
    </div>
  );
}
