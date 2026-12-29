'use client';

import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useMemo, useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { ModelTargetCard } from './model-target-card';
import { StaffTargetsSection } from '@/features/dashboards/staff-target-workspace';
import type { PageSpec } from '@/lib/domain';
import { formatCompactCurrency, formatNumber, formatPercent } from '@/lib/format';
import { cn } from '@/lib/utils';
import { useOwnerOverview, useOwnerRealtime, type OwnerOverview } from './owner-api';
import {
  changeOf,
  ChartCard,
  formatWait,
  OwnerLoading,
  OwnerPageHeader,
  ownerColors,
  periodText,
} from './owner-parts';
import { useOwnerView } from './owner-view-store';

const tabs = [
  { value: 'compare', label: 'Compare' },
  { value: 'speed', label: 'Speed & results' },
  { value: 'targets', label: 'Targets' },
  { value: 'team', label: 'Team' },
] as const;
type Tab = (typeof tabs)[number]['value'];

export function OwnerShowrooms({ spec }: { spec: PageSpec }) {
  const view = useOwnerView();
  const router = useRouter();
  const pathname = usePathname();
  const chosen = useSearchParams().get('view');
  const tab: Tab = tabs.find((item) => item.value === chosen)?.value ?? 'compare';
  // Always every showroom: the page compares them, the picker only highlights one.
  const overview = useOwnerOverview(view.range, null);
  useOwnerRealtime();
  const data = overview.data;
  return (
    <PageShell>
      <OwnerPageHeader
        spec={spec}
        description="Every showroom side by side."
        branches={data?.branches ?? []}
      />
      <UnderlineTabs
        tabs={tabs}
        value={tab}
        ariaLabel="Showroom view"
        onValueChange={(next) => router.replace(`${pathname}?view=${next}`, { scroll: false })}
      />
      {tab === 'team' ? (
        <StaffTargetsSection />
      ) : overview.isPending ? (
        <OwnerLoading />
      ) : overview.isError || !data ? (
        <ErrorState
          title="Showrooms could not be loaded"
          description="Try again. If it keeps failing, tell your Client Admin."
          reference="GDM-OWNER-SHOWROOMS"
          onRetry={() => void overview.refetch()}
          retrying={overview.isFetching}
        />
      ) : (
        <div
          className={cn('space-y-5 transition-opacity', overview.isPlaceholderData && 'opacity-60')}
        >
          {tab === 'compare' ? <Compare data={data} /> : null}
          {tab === 'speed' ? <Speed data={data} /> : null}
          {tab === 'targets' ? <Targets data={data} /> : null}
        </div>
      )}
    </PageShell>
  );
}

const measures = {
  bookings: 'Bookings',
  booking_value: 'Booking value',
  retailed: 'Retailed (paid in full)',
  retail_value: 'Retailed value',
  delivered: 'Cars delivered',
  collected: 'Money received',
  leads: 'Leads',
  test_drives: 'Test drives',
  lost: 'Leads lost',
} as const;

function Compare({ data }: { data: OwnerOverview }) {
  const [by, setBy] = useState<keyof typeof measures>('bookings');
  const view = useOwnerView();
  const money = by === 'booking_value' || by === 'retail_value' || by === 'collected';
  const chart = useMemo(
    () =>
      [...data.branches]
        .sort((a, b) => b.current[by] - a.current[by])
        .map((row) => ({
          name: row.branch,
          value: row.current[by],
          secondary: row.previous[by],
        })),
    [data.branches, by],
  );
  const now = periodText(data.periods.current);
  const before = periodText(data.periods.previous);
  const names = useMemo<[string, string]>(() => [now, before], [now, before]);
  return (
    <>
      <div className="grid gap-2.5 sm:grid-cols-2 xl:grid-cols-4">
        {[...data.branches]
          .sort((a, b) => b.current.bookings - a.current.bookings)
          .map((row, index) => (
            <Scorecard
              key={row.branch_id}
              row={row}
              rank={index + 1}
              selected={view.branchId === row.branch_id}
              onSelect={() =>
                view.setBranch(view.branchId === row.branch_id ? null : row.branch_id)
              }
            />
          ))}
      </div>
      <ChartCard
        title="Now against before"
        description="Each showroom beside its own earlier period"
        empty={!chart.some((row) => row.value || row.secondary)}
        action={
          <Select value={by} onValueChange={(value) => setBy(value as keyof typeof measures)}>
            <SelectTrigger className="h-8 w-40 text-xs" aria-label="Compare by">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.entries(measures).map(([value, label]) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      >
        <EChart
          kind="bar"
          horizontal
          money={money}
          data={chart}
          seriesNames={names}
          className="h-[320px]"
        />
      </ChartCard>
    </>
  );
}

function Scorecard({
  row,
  rank,
  selected,
  onSelect,
}: {
  row: OwnerOverview['branches'][number];
  rank: number;
  selected: boolean;
  onSelect: () => void;
}) {
  const change = changeOf(row.current.bookings, row.previous.bookings);
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      title={`Show only ${row.branch} on the other pages`}
      className={cn(
        'rounded-xl border bg-card p-4 text-left transition-colors hover:border-blue-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
        selected && 'border-primary ring-1 ring-primary',
      )}
    >
      <span className="flex items-center gap-2">
        <span
          className={cn(
            'grid size-6 shrink-0 place-items-center rounded-full text-[11px] font-bold',
            rank === 1 ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-heading-soft',
          )}
        >
          {rank}
        </span>
        <span className="truncate text-sm font-semibold text-heading">{row.branch}</span>
      </span>
      <span className="mt-3 flex items-baseline gap-2">
        <span className="text-3xl font-bold tabular-nums text-heading">
          {formatNumber(row.current.bookings)}
        </span>
        <span className="text-xs text-muted-foreground">bookings</span>
        {change ? (
          <span
            className={cn(
              'text-xs font-semibold',
              change.good === null
                ? 'text-muted-foreground'
                : change.good
                  ? 'text-emerald-600'
                  : 'text-rose-600',
            )}
          >
            {change.text}
          </span>
        ) : null}
      </span>
      <span className="mt-2 block text-xs text-muted-foreground">
        {formatCompactCurrency(row.current.booking_value)} · {formatNumber(row.current.retailed)}{' '}
        retailed · {formatNumber(row.current.delivered)} delivered ·{' '}
        {formatNumber(row.current.leads)} leads
      </span>
    </button>
  );
}

function Speed({ data }: { data: OwnerOverview }) {
  const share = useMemo(
    () =>
      data.branches
        .filter((row) => row.cohort_leads)
        .map((row) => ({
          name: row.branch,
          value: Math.round((row.cohort_booked / row.cohort_leads) * 1000) / 10,
          color: ownerColors.good,
        }))
        .sort((a, b) => b.value - a.value),
    [data.branches],
  );
  // Fastest first. An hour is good, a working day is a warning, longer loses customers.
  const reply = useMemo(
    () =>
      data.branches
        .filter((row) => row.response_minutes !== null)
        .map((row) => ({
          name: `${row.branch} · ${formatWait(row.response_minutes)}`,
          value: Math.round((row.response_minutes! / 60) * 10) / 10,
          color:
            row.response_minutes! <= 60
              ? ownerColors.good
              : row.response_minutes! <= 480
                ? ownerColors.watch
                : ownerColors.act,
        }))
        .sort((a, b) => a.value - b.value),
    [data.branches],
  );
  const lost = useMemo(
    () =>
      data.branches
        .filter((row) => row.current.leads || row.current.lost)
        .map((row) => ({
          name: row.branch,
          value: row.current.bookings,
          secondary: row.current.lost,
        })),
    [data.branches],
  );
  return (
    <>
      <div className="grid gap-4 xl:grid-cols-2">
        <ChartCard
          title="Leads that booked (%)"
          description="Out of 100 leads of this period"
          empty={!share.length}
          emptyText="No leads came in during this period"
        >
          <EChart
            kind="bar"
            horizontal
            data={share}
            seriesNames={shareName}
            className="h-[280px]"
          />
        </ChartCard>
        <ChartCard
          title="Hours to the first reply"
          description="Green within an hour, red after 8 hours. Typed-in leads are left out."
          empty={!reply.length}
          emptyText="No online lead was answered in this period"
        >
          <EChart
            kind="bar"
            horizontal
            data={reply}
            seriesNames={replyName}
            className="h-[280px]"
          />
        </ChartCard>
      </div>
      <ChartCard title="Booked against lost" empty={!lost.length}>
        <EChart kind="bar" data={lost} seriesNames={lostName} className="h-[300px]" />
      </ChartCard>
    </>
  );
}
const shareName: [string] = ['Booked %'];
const replyName: [string] = ['Hours'];
const lostName: [string, string] = ['Bookings', 'Leads lost'];
const targetNames: [string, string] = ['Booked', 'Target'];

function Targets({ data }: { data: OwnerOverview }) {
  const view = useOwnerView();
  const rows = useMemo(
    () =>
      data.branches
        .filter((row) => row.target_units || row.month_booked)
        .map((row) => ({
          name: row.branch,
          value: row.month_booked,
          secondary: row.target_units,
        })),
    [data.branches],
  );
  const { month } = data;
  const dueShare = month.day / month.days;
  return (
    <>
      <div className="grid gap-4 xl:grid-cols-2">
        <ChartCard
          title="Cars booked against target"
          description={`This month, day ${month.day} of ${month.days}`}
          empty={!rows.length}
          emptyText="No target or booking this month"
        >
          <EChart
            kind="bar"
            horizontal
            data={rows}
            seriesNames={targetNames}
            className="h-[300px]"
          />
        </ChartCard>
        <ChartCard
          title="Where each showroom should be today"
          description={`${formatPercent(dueShare * 100, 0)} of the month has passed`}
          picture={false}
          empty={!data.branches.some((row) => row.target_units)}
          emptyText="No target is set for this month"
        >
          <div className="space-y-4 py-2">
            {data.branches
              .filter((row) => row.target_units)
              .map((row) => {
                const done = Math.min(100, (row.month_booked / row.target_units) * 100);
                const late = done < dueShare * 100;
                return (
                  <div key={row.branch_id}>
                    <p className="flex justify-between text-xs">
                      <span className="font-medium text-heading">{row.branch}</span>
                      <span className={late ? 'text-rose-600' : 'text-emerald-600'}>
                        {formatNumber(row.month_booked)} of {formatNumber(row.target_units)}
                      </span>
                    </p>
                    <div className="relative mt-1.5 h-3 rounded-full bg-slate-100">
                      <div
                        className={cn(
                          'h-full rounded-full',
                          late ? 'bg-rose-500' : 'bg-emerald-500',
                        )}
                        style={{ width: `${done}%` }}
                      />
                      <div
                        className="absolute -top-1 h-5 w-0.5 bg-slate-700"
                        style={{ left: `${dueShare * 100}%` }}
                        title="Today"
                      />
                    </div>
                  </div>
                );
              })}
          </div>
        </ChartCard>
      </div>
      {view.branchId ? (
        <ModelTargetCard
          branchId={view.branchId}
          branchName={data.branches.find((row) => row.branch_id === view.branchId)?.branch}
          month={month.start}
        />
      ) : (
        <p className="rounded-lg border border-dashed p-4 text-center text-xs text-muted-foreground">
          Choose a showroom above to see its target for each model.
        </p>
      )}
    </>
  );
}
