'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  CalendarClock,
  CarFront,
  ClipboardCheck,
  Inbox,
  PackageCheck,
  Repeat,
  Star,
  Timer,
} from 'lucide-react';
import { useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { KpiGrid, kpiGridColumns } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { PerformanceDateRangeSelector } from '@/components/shared/performance-date-range-selector';
import { SectionCard } from '@/components/shared/section-card';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import type { Metric, PageSpec } from '@/lib/domain';
import { formatDayMonth } from '@/lib/format';
import { performanceRangeForLastDays, performanceRangeLabel } from '@/lib/performance-date-range';
import {
  DASHBOARD_QUERY_GC_TIME_MS,
  DASHBOARD_QUERY_STALE_TIME_MS,
} from '@/lib/query/cache-policy';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import { fetchDeliveryPerformance } from './delivery-api';

function days(value: number | null) {
  return value === null ? '—' : `${value} days`;
}

/** My Performance for the Delivery desk; the Delivery Manager can switch to any person. */
export function DeliveryPerformance({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const [range, setRange] = useState(() => performanceRangeForLastDays(30));
  const [person, setPerson] = useState<{ id: string; name: string } | null>(null);
  const query = useQuery({
    queryKey: [
      'delivery-performance',
      ...workspaceQueryScope(session),
      range.from,
      range.to,
      person?.id ?? '',
    ],
    queryFn: ({ signal }) =>
      fetchDeliveryPerformance({ ...range, userId: person?.id ?? null }, signal),
    staleTime: DASHBOARD_QUERY_STALE_TIME_MS,
    gcTime: DASHBOARD_QUERY_GC_TIME_MS,
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const people = query.data?.people ?? null;
  const header = (
    <PageHeader
      spec={{ ...spec, primaryAction: undefined }}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          {people && people.length > 0 ? (
            <Select
              value={person?.id ?? 'mine'}
              onValueChange={(value) => {
                if (value === 'mine') setPerson(null);
                else {
                  const found = people.find((item) => item.user_id === value);
                  if (found) setPerson({ id: found.user_id, name: found.name });
                }
              }}
            >
              <SelectTrigger
                className="h-9 w-56 gap-2 bg-white [&>span]:truncate"
                aria-label="Delivery person"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="mine">My performance</SelectItem>
                {people.map((row) => (
                  <SelectItem key={row.user_id} value={row.user_id}>
                    {row.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}
          <PerformanceDateRangeSelector value={range} onChange={setRange} />
        </div>
      }
    />
  );
  if (query.isPending)
    return (
      <PageShell>
        {header}
        <div className={cn('grid gap-2.5', kpiGridColumns(4))}>
          {Array.from({ length: 8 }, (_, index) => (
            <Skeleton key={index} className="h-[118px] rounded-xl" />
          ))}
        </div>
        <Skeleton className="h-[320px] rounded-xl" />
      </PageShell>
    );
  if (query.isError || !query.data)
    return (
      <PageShell>
        {header}
        <ErrorState
          title="Performance is not available"
          description="Your Delivery permission or branch needs attention."
          reference="GDM-DELIVERY-PERFORMANCE"
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      </PageShell>
    );
  const data = query.data;
  const k = data.kpis;
  const label = performanceRangeLabel(range);
  const metrics: Metric[] = [
    {
      label: 'Open now',
      value: String(k.open_now),
      helper: `${k.taken} taken in the period`,
      icon: Inbox,
      tone: 'bg-blue-50 text-blue-600',
    },
    {
      label: 'Cars delivered',
      value: String(k.delivered),
      helper: `Handed over ${label}`,
      icon: PackageCheck,
      tone: 'bg-emerald-50 text-emerald-600',
    },
    {
      label: 'On time',
      value: k.on_time_pct === null ? '—' : `${k.on_time_pct}%`,
      helper: 'On or before the promised date',
      icon: CalendarClock,
      tone: 'bg-violet-50 text-violet-600',
    },
    {
      label: 'Booking to delivery',
      value: days(k.avg_days_booking_to_delivered),
      helper: `${days(k.avg_days_ready_to_delivered)} from ready to delivered`,
      icon: Timer,
      tone: 'bg-amber-50 text-amber-600',
    },
    {
      label: 'PDIs passed',
      value: String(k.pdi_passed),
      helper: `${k.pdi_defects} defects found and fixed`,
      icon: ClipboardCheck,
      tone: 'bg-indigo-50 text-indigo-600',
    },
    {
      label: 'Marked ready',
      value: String(k.ready),
      helper: `${k.slots_booked} slots booked`,
      icon: CarFront,
      tone: 'bg-teal-50 text-teal-600',
    },
    {
      label: 'Slots moved',
      value: String(k.reschedules),
      helper: 'Fewer moves means fewer let-downs',
      icon: Repeat,
      tone: k.reschedules > 0 ? 'bg-rose-50 text-rose-600' : 'bg-slate-100 text-slate-600',
    },
    {
      label: 'Customer rating',
      value: k.feedback_average === null ? '—' : `${k.feedback_average} / 5`,
      helper: `${k.feedback_count} answered`,
      icon: Star,
      tone: 'bg-yellow-50 text-yellow-700',
    },
  ];
  const quiet = data.daily.every((row) => row.delivered === 0 && row.ready === 0 && row.pdi === 0);
  const rateBars = [
    {
      label: 'Delivered on time',
      percent: k.on_time_pct ?? 0,
      hasData: k.on_time_pct !== null,
      detail: `${k.delivered} delivered`,
    },
    {
      label: 'Slots kept (not moved)',
      percent:
        k.slots_booked > 0
          ? Math.max(0, Math.round(((k.slots_booked - k.reschedules) / k.slots_booked) * 100))
          : 0,
      hasData: k.slots_booked > 0,
      detail: `${Math.max(k.slots_booked - k.reschedules, 0)} / ${k.slots_booked}`,
    },
    {
      label: 'Ready to delivered',
      percent: k.ready > 0 ? Math.min(Math.round((k.delivered / k.ready) * 100), 100) : 0,
      hasData: k.ready > 0,
      detail: `${k.delivered} / ${k.ready}`,
    },
  ];

  return (
    <PageShell>
      {header}
      {person ? (
        <div className="flex items-center justify-between rounded-lg border border-blue-200 bg-blue-50/60 px-3 py-2 text-sm text-blue-900">
          <span>
            Showing <span className="font-medium">{person.name}</span>
          </span>
          <Button variant="ghost" size="sm" onClick={() => setPerson(null)}>
            Back to mine
          </Button>
        </div>
      ) : null}
      <KpiGrid metrics={metrics} className="xl:grid-cols-4" />
      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard title="Work by day" description={label} className="min-w-0 xl:col-span-7">
          {quiet ? (
            <EmptyState bare title="No PDI, ready or delivered cars in this period" />
          ) : (
            <EChart
              kind="line"
              data={data.daily.map((row) => ({ name: formatDayMonth(row.day), value: row.pdi }))}
              series={[
                { name: 'PDI passed', values: data.daily.map((row) => row.pdi) },
                { name: 'Ready', values: data.daily.map((row) => row.ready) },
                { name: 'Delivered', values: data.daily.map((row) => row.delivered) },
              ]}
              className="h-[280px]"
            />
          )}
        </SectionCard>
        <SectionCard
          title="How deliveries go"
          description={label}
          className="min-w-0 xl:col-span-5"
        >
          <div className="flex h-full flex-col justify-center space-y-5 py-1">
            {rateBars.map((rate) => (
              <div key={rate.label} className="space-y-1.5">
                <div className="flex items-baseline justify-between gap-3 text-xs">
                  <span className="font-medium text-heading-soft">{rate.label}</span>
                  <span className="shrink-0 tabular-nums">
                    <span className="font-semibold text-heading">
                      {rate.hasData ? `${rate.percent}%` : '—'}
                    </span>
                    <span className="ml-1.5 text-[11px] text-muted-foreground">
                      ({rate.detail})
                    </span>
                  </span>
                </div>
                <Progress className="h-2 bg-slate-100" value={rate.hasData ? rate.percent : 0} />
              </div>
            ))}
          </div>
        </SectionCard>
      </div>
      {data.people ? (
        <SectionCard title="Each person" description="Every Delivery person in your branches" flush>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Person</TableHead>
                  <TableHead className="text-right">Open now</TableHead>
                  <TableHead className="text-right">PDI passed</TableHead>
                  <TableHead className="text-right">Ready</TableHead>
                  <TableHead className="text-right">Delivered</TableHead>
                  <TableHead className="text-right">Slots moved</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.people.map((row) => {
                  const active = person?.id === row.user_id;
                  return (
                    <TableRow
                      key={row.user_id}
                      className={cn(
                        'cursor-pointer hover:bg-slate-50/80',
                        active && 'bg-blue-50/50',
                      )}
                      onClick={() => setPerson({ id: row.user_id, name: row.name })}
                    >
                      <TableCell className="font-medium text-heading">{row.name}</TableCell>
                      <TableCell className="text-right tabular-nums">{row.open_now}</TableCell>
                      <TableCell className="text-right tabular-nums">{row.pdi_passed}</TableCell>
                      <TableCell className="text-right tabular-nums">{row.ready}</TableCell>
                      <TableCell className="text-right tabular-nums">{row.delivered}</TableCell>
                      <TableCell className="text-right tabular-nums">{row.reschedules}</TableCell>
                      <TableCell className="text-right">
                        <Button
                          variant={active ? 'secondary' : 'ghost'}
                          size="sm"
                          className="h-7"
                          onClick={(event) => {
                            event.stopPropagation();
                            setPerson(active ? null : { id: row.user_id, name: row.name });
                          }}
                        >
                          {active ? 'Viewing' : 'View'}
                        </Button>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        </SectionCard>
      ) : null}
    </PageShell>
  );
}
