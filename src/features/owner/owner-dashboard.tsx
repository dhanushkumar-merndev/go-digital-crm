'use client';

import {
  BadgeCheck,
  BadgeIndianRupee,
  CalendarCheck2,
  CarFront,
  ChevronRight,
  CircleCheck,
  Coins,
  HandCoins,
  PackageCheck,
  PlugZap,
  UsersRound,
} from 'lucide-react';
import Link from 'next/link';
import { useMemo, useState, type ComponentType } from 'react';
import { EChart } from '@/components/charts/e-chart';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { ScoreRing } from '@/components/shared/meter';
import { PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import {
  businessOperationsKey,
  businessOperationsSchema,
  fetchBusinessOperationsOverview,
} from '@/features/dashboards/business-overview-api';
import { TargetProgressCard } from '@/features/dashboards/target-progress-card';
import type { PageSpec } from '@/lib/domain';
import { formatCompactCurrency, formatNumber, formatPercent, humanizeEnum } from '@/lib/format';
import {
  DASHBOARD_QUERY_GC_TIME_MS,
  DASHBOARD_QUERY_STALE_TIME_MS,
} from '@/lib/query/cache-policy';
import { usePersistedQuery } from '@/lib/query/persisted-query';
import { cn } from '@/lib/utils';
import {
  useOwnerAttention,
  useOwnerOverview,
  useOwnerRealtime,
  type OwnerAttention,
  type OwnerMeasure,
  type OwnerOverview,
  type OwnerRecordKind,
} from './owner-api';
import { OwnerFirstSteps } from './owner-first-steps';
import {
  changeOf,
  ChartCard,
  OwnerLoading,
  OwnerPageHeader,
  OwnerRecordsProvider,
  ownerColors,
  periodText,
  TrendCard,
  useOpenRecords,
} from './owner-parts';
import { DailyChart, SameLeadsFunnel } from './owner-shared-charts';
import { useOwnerView } from './owner-view-store';

/** The Business Owner home: what needs a decision, then how the month is going, in pictures. */
export function OwnerDashboard({ spec }: { spec: PageSpec }) {
  return (
    <OwnerRecordsProvider>
      <Dashboard spec={spec} />
    </OwnerRecordsProvider>
  );
}

function Dashboard({ spec }: { spec: PageSpec }) {
  const view = useOwnerView();
  const overview = useOwnerOverview(view.range, view.branchId);
  const attention = useOwnerAttention(view.branchId);
  useOwnerRealtime();
  const data = overview.data;
  return (
    <PageShell>
      <OwnerPageHeader
        spec={spec}
        description="What needs you today, and how the dealership is doing."
        branches={data?.branches ?? []}
      />
      {overview.data && !overview.data.branches.length ? <OwnerFirstSteps /> : null}
      <NeedsYou data={attention.data} failed={attention.isError} />
      {overview.isPending ? (
        <OwnerLoading />
      ) : overview.isError || !data ? (
        <ErrorState
          title="The overview could not be loaded"
          description="Try again. If it keeps failing, tell your Client Admin."
          reference="GDM-OWNER-DASHBOARD"
          onRetry={() => void overview.refetch()}
          retrying={overview.isFetching}
        />
      ) : (
        <div
          className={cn('space-y-5 transition-opacity', overview.isPlaceholderData && 'opacity-60')}
        >
          <Numbers data={data} />
          <div className="grid gap-4 xl:grid-cols-12">
            <MonthTarget data={data} className="xl:col-span-4" />
            <MonthBars data={data} className="xl:col-span-8" />
          </div>
          <TargetProgressCard role="business-owner" />
          <div className="grid gap-4 xl:grid-cols-2">
            <SameLeadsFunnel funnel={data.funnel} />
            <DailyChart daily={data.daily} />
          </div>
          <div className="grid gap-4 xl:grid-cols-2">
            <ShowroomRanking data={data} />
            <DepartmentLoad />
          </div>
        </div>
      )}
    </PageShell>
  );
}

type Need = {
  label: string;
  count: string;
  detail: string;
  urgent: boolean;
  icon?: ComponentType<{ className?: string }>;
  kind?: OwnerRecordKind;
  href?: string;
};

function needsOf(data: OwnerAttention): Need[] {
  const oldest = (days: number | null | undefined) =>
    days ? `oldest ${formatNumber(days)} ${days === 1 ? 'day' : 'days'}` : 'waiting now';
  const daily = data.credits.used_30_days / 30;
  const creditDays = daily > 0 ? Math.floor(data.credits.balance / daily) : null;
  const list: Array<Need | false> = [
    data.late_cars.count > 0 && {
      label: 'Cars past the promised date',
      count: formatNumber(data.late_cars.count),
      detail: `${formatCompactCurrency(data.late_cars.value ?? 0)} of bookings`,
      urgent: true,
      kind: 'late_cars',
    },
    data.complaints.count > 0 && {
      label: 'Complaints past deadline',
      count: formatNumber(data.complaints.count),
      detail: oldest(data.complaints.oldest_days),
      urgent: true,
      kind: 'complaints',
    },
    data.low_reviews.count > 0 && {
      label: 'Unhappy customers this week',
      count: formatNumber(data.low_reviews.count),
      detail: '1 or 2 stars',
      urgent: true,
      kind: 'low_reviews',
    },
    data.unanswered.count > 0 && {
      label: 'New leads nobody contacted',
      count: formatNumber(data.unanswered.count),
      detail: 'more than 24 hours',
      urgent: true,
      kind: 'unanswered',
    },
    data.credits.balance <= 0 || (creditDays !== null && creditDays < 7)
      ? {
          label: 'Credits running out',
          count: formatNumber(data.credits.balance),
          detail: creditDays === null ? 'none left' : `about ${creditDays} days left`,
          urgent: true,
          icon: Coins,
          href: '/business-owner/credits-usage',
        }
      : false,
    data.no_car.count > 0 && {
      label: 'Booked, no car given yet',
      count: formatNumber(data.no_car.count),
      detail: oldest(data.no_car.oldest_days),
      urgent: false,
      kind: 'no_car',
    },
    data.old_stock.count > 0 && {
      label: 'Cars in stock over 90 days',
      count: formatNumber(data.old_stock.count),
      detail: oldest(data.old_stock.oldest_days),
      urgent: false,
      kind: 'old_stock',
    },
    data.approvals.count > 0 && {
      label: 'Approvals waiting',
      count: formatNumber(data.approvals.count),
      detail: oldest(data.approvals.oldest_days),
      urgent: false,
      kind: 'approvals',
    },
    data.followups.count > 0 && {
      label: 'Follow-ups overdue',
      count: formatNumber(data.followups.count),
      detail: oldest(data.followups.oldest_days),
      urgent: false,
      kind: 'followups',
    },
  ];
  return list.filter((item): item is Need => Boolean(item));
}

function NeedsYou({ data, failed }: { data: OwnerAttention | undefined; failed: boolean }) {
  const open = useOpenRecords();
  const [all, setAll] = useState(false);
  if (failed) return null;
  if (!data) return <Skeleton className="h-[150px] rounded-xl" />;
  const needs = needsOf(data);
  const shown = all ? needs : needs.slice(0, 6);
  return (
    <SectionCard
      title="Needs you today"
      description={needs.length ? 'Press one to see the list' : undefined}
      action={
        needs.length > 6 ? (
          <button
            type="button"
            className="shrink-0 text-[11px] font-medium text-blue-600 hover:underline"
            onClick={() => setAll(!all)}
          >
            {all ? 'Show fewer' : `Show all ${needs.length}`}
          </button>
        ) : undefined
      }
    >
      {needs.length || data.incidents.length ? (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-3 xl:grid-cols-6">
            {shown.map((need) => {
              const style =
                'group flex h-full flex-col rounded-lg border bg-white p-3 text-left transition-colors hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary';
              const body = (
                <>
                  <span className="flex items-start justify-between gap-1">
                    <span
                      className={cn(
                        'text-2xl font-bold leading-none tabular-nums',
                        need.urgent ? 'text-rose-700' : 'text-amber-700',
                      )}
                    >
                      {need.count}
                    </span>
                    <ChevronRight className="size-4 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
                  </span>
                  <span className="mt-2 text-xs font-semibold text-heading">{need.label}</span>
                  <span className="mt-0.5 text-[11px] text-muted-foreground">{need.detail}</span>
                </>
              );
              return need.href ? (
                <Link key={need.label} href={need.href} className={style}>
                  {body}
                </Link>
              ) : (
                <button
                  key={need.label}
                  type="button"
                  className={style}
                  onClick={() => open({ kind: need.kind!, title: need.label })}
                >
                  {body}
                </button>
              );
            })}
          </div>
          {data.incidents.length ? (
            <p className="flex items-start gap-2 rounded-lg bg-slate-50 px-3 py-2 text-xs text-heading-soft">
              <PlugZap className="mt-0.5 size-3.5 shrink-0 text-amber-600" />
              <span>
                Not working: {data.incidents.map((item) => item.title).join(' · ')}. Your Client
                Admin has been told.
              </span>
            </p>
          ) : null}
        </div>
      ) : (
        <p className="flex items-center gap-2 text-sm text-emerald-700">
          <CircleCheck className="size-4" /> Nothing is waiting for you.
        </p>
      )}
    </SectionCard>
  );
}

/** A value card opens the list of the cars behind it. */
const listOf = (measure: OwnerMeasure): OwnerRecordKind =>
  measure === 'booking_value' ? 'bookings' : measure === 'retail_value' ? 'retailed' : measure;

function Numbers({ data }: { data: OwnerOverview }) {
  const open = useOpenRecords();
  const { current, previous } = data.totals;
  const against = `vs ${periodText(data.periods.previous)}`;
  const cards = [
    ['leads', 'Leads', UsersRound, 'blue', '#2563eb', formatNumber],
    ['test_drives', 'Test drives done', CarFront, 'cyan', '#0891b2', formatNumber],
    ['bookings', 'Bookings', CalendarCheck2, 'violet', '#7c3aed', formatNumber],
    [
      'booking_value',
      'Booking value',
      BadgeIndianRupee,
      'orange',
      '#ea580c',
      formatCompactCurrency,
    ],
    ['retailed', 'Retailed (paid in full)', BadgeCheck, 'cyan', '#0891b2', formatNumber],
    [
      'retail_value',
      'Retailed value',
      BadgeIndianRupee,
      'violet',
      '#7c3aed',
      formatCompactCurrency,
    ],
    ['collected', 'Money received', HandCoins, 'emerald', '#059669', formatCompactCurrency],
    ['delivered', 'Cars delivered', PackageCheck, 'emerald', '#059669', formatNumber],
  ] as const;
  return (
    <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
      {cards.map(([key, label, icon, tone, color, format]) => (
        <TrendCard
          key={key}
          label={label}
          icon={icon}
          tone={tone}
          color={color}
          value={format(current[key])}
          trend={data.daily.map((row) => row[key])}
          change={changeOf(current[key], previous[key])}
          against={against}
          note={previous[key] ? undefined : `none in ${periodText(data.periods.previous)}`}
          onOpen={() => open({ kind: listOf(key), title: label })}
        />
      ))}
    </div>
  );
}

/** Always this calendar month, whatever period is chosen: a target belongs to a month. */
function MonthTarget({ data, className }: { data: OwnerOverview; className?: string }) {
  const { month } = data;
  const forecast = month.day >= 3 ? Math.round((month.booked / month.day) * month.days) : null;
  const expected = Math.round((month.target_units * month.day) / month.days);
  const behind = expected - month.booked;
  return (
    <SectionCard
      title="This month against target"
      description={`Day ${month.day} of ${month.days}`}
      actionHref="/business-owner/showroom-performance?view=targets"
      actionLabel="Targets"
      className={className}
      contentClassName="flex flex-col items-center justify-center gap-4 text-center"
    >
      {month.target_units ? (
        <>
          <ScoreRing
            score={(month.booked / month.target_units) * 100}
            label="% of target"
            size={148}
          />
          <p className="text-sm font-semibold text-heading">
            {formatNumber(month.booked)} of {formatNumber(month.target_units)} cars booked
          </p>
          <p
            className={cn('text-xs font-medium', behind > 0 ? 'text-rose-600' : 'text-emerald-600')}
          >
            {behind > 0
              ? `${formatNumber(behind)} behind where today should be`
              : 'On track for today'}
          </p>
        </>
      ) : (
        <>
          <p className="text-5xl font-bold tabular-nums text-heading">
            {formatNumber(month.booked)}
          </p>
          <p className="text-sm font-medium text-heading-soft">cars booked so far</p>
          <p className="max-w-60 text-xs text-muted-foreground">
            No target is set for this month. Team Managers and Sales Managers set it for each
            consultant; until then your Client Admin can plan one for a showroom.
          </p>
        </>
      )}
      {forecast !== null ? (
        <p className="rounded-full bg-blue-50 px-3 py-1 text-xs font-medium text-blue-700">
          At this pace: about {formatNumber(forecast)} by month end
        </p>
      ) : null}
    </SectionCard>
  );
}

function MonthBars({ data, className }: { data: OwnerOverview; className?: string }) {
  const rows = useMemo(() => {
    const first = data.months.findIndex((row) => row.leads || row.bookings || row.delivered);
    return first < 0
      ? []
      : data.months.slice(first).map((row) => ({
          name: new Date(`${row.month}T00:00:00`).toLocaleDateString('en-IN', {
            month: 'short',
            year: '2-digit',
          }),
          value: row.bookings,
          secondary: row.delivered,
        }));
  }, [data.months]);
  return (
    <ChartCard
      title="Booked and delivered, month by month"
      description="Up to the last 13 months"
      empty={!rows.length}
      emptyText="No bookings yet"
      className={className}
    >
      <EChart kind="bar" data={rows} seriesNames={['Booked', 'Delivered']} className="h-[290px]" />
    </ChartCard>
  );
}

const rankings = {
  bookings: 'Bookings',
  booking_value: 'Booking value',
  retailed: 'Retailed',
  retail_value: 'Retailed value',
  delivered: 'Delivered',
  leads: 'Leads',
  conversion: 'Leads that booked (%)',
} as const;

function ShowroomRanking({ data }: { data: OwnerOverview }) {
  const view = useOwnerView();
  const [by, setBy] = useState<keyof typeof rankings>('bookings');
  const rows = useMemo(
    () =>
      data.branches
        .map((row) => ({
          id: row.branch_id,
          name: row.branch,
          value:
            by === 'conversion'
              ? row.cohort_leads
                ? Math.round((row.cohort_booked / row.cohort_leads) * 1000) / 10
                : 0
              : row.current[by],
        }))
        .sort((a, b) => b.value - a.value)
        .map((row, index, all) => ({
          ...row,
          color:
            index === 0 && row.value
              ? ownerColors.good
              : all.length > 2 && index === all.length - 1
                ? ownerColors.act
                : ownerColors.main,
        })),
    [data.branches, by],
  );
  return (
    <ChartCard
      title="Showroom ranking"
      description="Press a bar to see only that showroom"
      empty={!rows.some((row) => row.value)}
      action={
        <Select value={by} onValueChange={(value) => setBy(value as keyof typeof rankings)}>
          <SelectTrigger className="h-8 w-44 text-xs" aria-label="Rank by">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {Object.entries(rankings).map(([value, label]) => (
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
        money={by === 'booking_value' || by === 'retail_value'}
        data={rows}
        seriesNames={[rankings[by]]}
        className="h-[260px]"
        onSelectIndex={(index) => view.setBranch(rows[index]?.id ?? null)}
      />
    </ChartCard>
  );
}

const loadNames = ['Open', 'Closed'];
const loadColors = [ownerColors.watch, '#cbd5e1'];

function DepartmentLoad() {
  const scope = workspaceQueryScope(useWorkspaceSession());
  const operations = usePersistedQuery({
    queryKey: [...businessOperationsKey, ...scope],
    queryFn: ({ signal }) => fetchBusinessOperationsOverview(signal),
    staleTime: DASHBOARD_QUERY_STALE_TIME_MS,
    gcTime: DASHBOARD_QUERY_GC_TIME_MS,
    persist: { version: 1, schema: businessOperationsSchema },
  });
  const chart = useMemo(() => {
    const rows = [...(operations.data?.departments ?? [])].sort((a, b) => b.open - a.open);
    return {
      data: rows.map((row) => ({ name: humanizeEnum(row.department), value: row.open })),
      series: [
        { name: loadNames[0]!, values: rows.map((row) => row.open) },
        { name: loadNames[1]!, values: rows.map((row) => row.total - row.open) },
      ],
      open: rows.reduce((sum, row) => sum + row.open, 0),
      total: rows.reduce((sum, row) => sum + row.total, 0),
    };
  }, [operations.data]);
  return (
    <ChartCard
      title="Department work"
      description={
        chart.total
          ? `${formatNumber(chart.open)} open cases, all showrooms · ${formatPercent((chart.open / chart.total) * 100, 0)} of all`
          : 'Open and closed cases'
      }
      empty={!operations.isPending && !chart.total}
      emptyText={operations.isError ? 'This could not be loaded' : 'No department cases yet'}
      action={
        <Link
          href="/business-owner/operations-overview"
          className="px-2 text-[11px] font-medium text-blue-600 hover:underline"
        >
          Operations
        </Link>
      }
    >
      {operations.isPending ? (
        <Skeleton className="h-[260px]" />
      ) : (
        <EChart
          kind="bar"
          horizontal
          stacked
          data={chart.data}
          series={chart.series}
          colors={loadColors}
          className="h-[260px]"
        />
      )}
    </ChartCard>
  );
}
