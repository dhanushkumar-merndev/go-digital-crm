'use client';

import {
  CalendarOff,
  PhoneCall,
  TriangleAlert,
  Trophy,
  UserRoundX,
  UsersRound,
} from 'lucide-react';
import Link from 'next/link';
import { useMemo, useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { PageShell } from '@/components/shared/page-header';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import type { PageSpec } from '@/lib/domain';
import { formatCompactCurrency, formatDayMonth, formatNumber, formatPercent } from '@/lib/format';
import { useOwnerOverview, useOwnerPeople, useOwnerRealtime, type OwnerPeople } from './owner-api';
import {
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

type Person = OwnerPeople['people'][number];
const isSales = (person: Person) => person.role === 'sales_consultant';
const reached = (person: Person) =>
  person.calls ? Math.round((person.connected / person.calls) * 100) : 0;

export function OwnerPeoplePage({ spec }: { spec: PageSpec }) {
  return (
    <OwnerRecordsProvider>
      <People spec={spec} />
    </OwnerRecordsProvider>
  );
}

function People({ spec }: { spec: PageSpec }) {
  const view = useOwnerView();
  const overview = useOwnerOverview(view.range, view.branchId);
  const query = useOwnerPeople(view.range, view.branchId);
  useOwnerRealtime();
  return (
    <PageShell>
      <OwnerPageHeader
        spec={spec}
        description="Who sells most, who needs help, and who is away."
        branches={overview.data?.branches ?? []}
      />
      <OwnerBody query={query} what="People" reference="GDM-OWNER-PEOPLE">
        {(data) => (
          <>
            <Numbers data={data} />
            <div className="grid gap-4 xl:grid-cols-2">
              <Sellers people={data.people} />
              <NeedHelp people={data.people} />
            </div>
            <div className="grid gap-4 xl:grid-cols-2">
              <Callers people={data.people} />
              <Overdue people={data.people} />
            </div>
          </>
        )}
      </OwnerBody>
    </PageShell>
  );
}

function Numbers({ data }: { data: OwnerPeople }) {
  const open = useOpenRecords();
  const { people } = data;
  const sum = (key: 'calls' | 'connected' | 'overdue') =>
    people.reduce((total, row) => total + row[key], 0);
  const top = people.find((row) => isSales(row) && row.bookings);
  const consultants = people.filter(isSales).length;
  return (
    <div className={cardGrid}>
      <TrendCard
        label="Sales team"
        icon={UsersRound}
        value={formatNumber(people.length)}
        note={`${formatNumber(consultants)} consultants, ${formatNumber(people.length - consultants)} telecallers`}
      />
      <TrendCard
        label="Best seller"
        icon={Trophy}
        tone="emerald"
        value={top ? formatNumber(top.bookings) : '—'}
        note={top ? `bookings by ${top.name}` : 'no booking in this period'}
        onOpen={
          top
            ? () =>
                open({
                  kind: 'consultant',
                  title: `Bookings by ${top.name}`,
                  value: top.user_id,
                })
            : undefined
        }
      />
      <TrendCard
        label="Calls that got through"
        icon={PhoneCall}
        tone="cyan"
        value={sum('calls') ? formatPercent((sum('connected') / sum('calls')) * 100, 0) : '—'}
        note={`of ${formatNumber(sum('calls'))} calls`}
      />
      <TrendCard
        label="Follow-ups overdue"
        icon={TriangleAlert}
        tone="rose"
        value={formatNumber(sum('overdue'))}
        note="promised to customers, not done"
        onOpen={() => open({ kind: 'followups', title: 'Follow-ups overdue' })}
      />
      <TrendCard
        label="On leave today"
        icon={CalendarOff}
        tone="amber"
        value={formatNumber(data.away.length)}
        note={
          data.away.length
            ? data.away
                .slice(0, 2)
                .map((row) => `${row.name} till ${formatDayMonth(row.until)}`)
                .join(', ')
            : 'everyone is here'
        }
      />
      <TrendCard
        label="Leads with people who left"
        icon={UserRoundX}
        tone="orange"
        value={formatNumber(data.orphans)}
        note={data.orphans ? 'nobody is working on them' : 'none left behind'}
        onOpen={
          data.orphans
            ? () => open({ kind: 'orphans', title: 'Leads with people who left' })
            : undefined
        }
      />
    </div>
  );
}

const sellerNames: Record<'bookings' | 'value' | 'drives', [string]> = {
  bookings: ['Bookings'],
  value: ['Booking value'],
  drives: ['Test drives'],
};
function Sellers({ people }: { people: Person[] }) {
  const open = useOpenRecords();
  const [by, setBy] = useState<'bookings' | 'value' | 'drives'>('bookings');
  const ranked = useMemo(
    () =>
      people
        .filter((row) => isSales(row) && row[by])
        .sort((a, b) => b[by] - a[by])
        .slice(0, 10),
    [people, by],
  );
  const rows = useMemo(
    () => ranked.map((row) => ({ name: row.name, value: row[by] })),
    [ranked, by],
  );
  return (
    <ChartCard
      title="Consultants, best first"
      description="Press a bar to see that person's bookings"
      empty={!rows.length}
      emptyText="Nothing in this period"
      action={
        <Switcher
          options={[
            ['bookings', 'Bookings'],
            ['value', 'Value'],
            ['drives', 'Test drives'],
          ]}
          value={by}
          onChange={setBy}
        />
      }
    >
      <EChart
        kind="bar"
        horizontal
        money={by === 'value'}
        data={rows}
        seriesNames={sellerNames[by]}
        className="h-[330px]"
        onSelectIndex={(index) => {
          const person = ranked[index];
          if (person)
            open({
              kind: 'consultant',
              title: `Bookings by ${person.name}`,
              value: person.user_id,
            });
        }}
      />
    </ChartCard>
  );
}

/** Plain reasons a manager can act on, taken from the same numbers as the bars. */
function reasonsFor(person: Person) {
  const reasons: string[] = [];
  if (isSales(person)) {
    if (person.bookings_before >= 3 && person.bookings <= person.bookings_before / 2)
      reasons.push(`${person.bookings} bookings, was ${person.bookings_before}`);
    else if (!person.bookings && person.leads >= 5)
      reasons.push(`${formatNumber(person.leads)} leads, no booking`);
  } else if (person.calls >= 20 && reached(person) < 40)
    reasons.push(`only ${reached(person)}% of calls got through`);
  else if (!person.calls) reasons.push('no calls in this period');
  if (person.overdue >= 10) reasons.push(`${formatNumber(person.overdue)} follow-ups overdue`);
  return reasons;
}

function NeedHelp({ people }: { people: Person[] }) {
  const open = useOpenRecords();
  const rows = people
    .filter((row) => !row.away)
    .map((row) => ({ person: row, reasons: reasonsFor(row) }))
    .filter((row) => row.reasons.length)
    .sort((a, b) => b.reasons.length - a.reasons.length || b.person.overdue - a.person.overdue)
    .slice(0, 6);
  return (
    <ChartCard
      title="Who needs help"
      description="Fewer bookings than before, or customers left waiting"
      picture={false}
      empty={!rows.length}
      emptyText="Everyone is on track"
      action={
        <Button asChild variant="outline" size="sm" className="h-8 text-xs">
          <Link href="/business-owner/showroom-performance?view=team">Targets</Link>
        </Button>
      }
    >
      <ul className="divide-y">
        {rows.map(({ person, reasons }) => (
          <li key={person.user_id}>
            <button
              type="button"
              disabled={!person.overdue}
              onClick={() =>
                open({
                  kind: 'person_overdue',
                  title: `Overdue follow-ups of ${person.name}`,
                  value: person.user_id,
                })
              }
              className="flex w-full items-center gap-3 py-2.5 text-left transition-colors enabled:hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            >
              <span className="grid size-8 shrink-0 place-items-center rounded-full bg-rose-50 text-xs font-bold text-rose-700">
                {person.name
                  .split(' ')
                  .map((word) => word[0])
                  .slice(0, 2)
                  .join('')}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-semibold text-heading">
                  {person.name}
                </span>
                <span className="block text-[11px] text-muted-foreground">
                  {isSales(person)
                    ? `Consultant · ${formatCompactCurrency(person.value)} booked`
                    : `Telecaller · ${formatNumber(person.calls)} calls`}
                </span>
              </span>
              <span className="flex max-w-[55%] flex-wrap justify-end gap-1">
                {reasons.map((reason) => (
                  <Badge key={reason} variant="rose">
                    {reason}
                  </Badge>
                ))}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </ChartCard>
  );
}

const callColors = [ownerColors.good, '#cbd5e1'];
function Callers({ people }: { people: Person[] }) {
  const chart = useMemo(() => {
    const rows = [...people]
      .filter((row) => row.calls)
      .sort((a, b) => b.calls - a.calls)
      .slice(0, 12);
    return {
      data: rows.map((row) => ({ name: `${row.name} · ${reached(row)}%`, value: 0 })),
      series: [
        { name: 'Got through', values: rows.map((row) => row.connected) },
        { name: 'No answer', values: rows.map((row) => row.calls - row.connected) },
      ],
    };
  }, [people]);
  return (
    <ChartCard
      title="Calls made"
      description="The share that got through is beside each name"
      empty={!chart.data.length}
      emptyText="No call in this period"
    >
      <EChart
        kind="bar"
        horizontal
        stacked
        data={chart.data}
        series={chart.series}
        colors={callColors}
        className="h-[360px]"
      />
    </ChartCard>
  );
}

const followColors = [ownerColors.good, ownerColors.watch, ownerColors.act];
function Overdue({ people }: { people: Person[] }) {
  const open = useOpenRecords();
  const chart = useMemo(() => {
    const rows = [...people]
      .filter((row) => row.followups || row.overdue)
      .sort((a, b) => b.overdue - a.overdue)
      .slice(0, 12);
    return {
      rows,
      data: rows.map((row) => ({ name: row.name, value: 0 })),
      series: [
        { name: 'Done on time', values: rows.map((row) => row.on_time) },
        { name: 'Done late', values: rows.map((row) => row.followups - row.on_time) },
        { name: 'Overdue now', values: rows.map((row) => row.overdue) },
      ],
    };
  }, [people]);
  return (
    <ChartCard
      title="Follow-ups kept"
      description="Press a bar to see the customers still waiting"
      empty={!chart.rows.length}
      emptyText="No follow-up in this period"
    >
      <EChart
        kind="bar"
        horizontal
        stacked
        data={chart.data}
        series={chart.series}
        colors={followColors}
        className="h-[360px]"
        onSelectIndex={(index) => {
          const person = chart.rows[index];
          if (person)
            open({
              kind: 'person_overdue',
              title: `Overdue follow-ups of ${person.name}`,
              value: person.user_id,
            });
        }}
      />
    </ChartCard>
  );
}
