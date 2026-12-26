'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { BadgeCheck, CircleHelp, IdCard, Inbox, Send, Timer, Wrench } from 'lucide-react';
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
import { fetchRtoPerformance } from './rto-api';

function days(value: number | null) {
  return value === null ? '—' : `${value} days`;
}

/** My Performance for the RTO desk; the RTO Manager can switch to any person. */
export function RtoPerformance({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const [range, setRange] = useState(() => performanceRangeForLastDays(30));
  const [person, setPerson] = useState<{ id: string; name: string } | null>(null);
  const [hoveredOffice, setHoveredOffice] = useState<number | null>(null);
  const query = useQuery({
    queryKey: [
      'rto-performance',
      ...workspaceQueryScope(session),
      range.from,
      range.to,
      person?.id ?? '',
    ],
    queryFn: ({ signal }) => fetchRtoPerformance({ ...range, userId: person?.id ?? '' }, signal),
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
                  if (found) setPerson({ id: found.user_id, name: found.name ?? 'Unknown' });
                }
              }}
            >
              <SelectTrigger
                className="h-9 w-56 gap-2 bg-white [&>span]:truncate"
                aria-label="RTO person"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="mine">My performance</SelectItem>
                {people.map((row) => (
                  <SelectItem key={row.user_id} value={row.user_id}>
                    {row.name ?? 'Unknown'}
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
          description="Your RTO permission or branch needs attention."
          reference="GDM-RTO-PERFORMANCE"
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
      label: 'Applied on Vahan',
      value: String(k.submitted),
      helper: `${k.temporary} temporary registrations`,
      icon: Send,
      tone: 'bg-indigo-50 text-indigo-600',
    },
    {
      label: 'Numbers allotted',
      value: String(k.registered),
      helper: `${k.completed} cases completed`,
      icon: BadgeCheck,
      tone: 'bg-emerald-50 text-emerald-600',
    },
    {
      label: 'Queries raised',
      value: String(k.queries),
      helper:
        k.queries_per_submission === null
          ? 'No submissions yet'
          : `${k.queries_per_submission} per submission`,
      icon: CircleHelp,
      tone: k.queries > 0 ? 'bg-rose-50 text-rose-600' : 'bg-slate-100 text-slate-600',
    },
    {
      label: 'Booking to number',
      value: days(k.avg_days_booking_to_number),
      helper: 'Average for numbers allotted',
      icon: Timer,
      tone: 'bg-amber-50 text-amber-600',
    },
    {
      label: 'Applied to number',
      value: days(k.avg_days_submit_to_number),
      helper: 'Average days on Vahan',
      icon: Timer,
      tone: 'bg-sky-50 text-sky-600',
    },
    {
      label: 'Plates fitted',
      value: String(k.plates_fitted),
      helper: `${k.fitments_uploaded} fitments uploaded on Vahan`,
      icon: Wrench,
      tone: 'bg-violet-50 text-violet-600',
    },
    {
      label: 'RC cards handed',
      value: String(k.rc_handed),
      helper: 'Given to the customer',
      icon: IdCard,
      tone: 'bg-teal-50 text-teal-600',
    },
  ];
  const quiet = data.daily.every(
    (row) => row.submitted === 0 && row.registered === 0 && row.handed === 0,
  );
  const offices = data.offices.slice(0, 8);
  const totalRegistered = offices.reduce((sum, row) => sum + row.registered, 0);
  const officeShown = hoveredOffice === null ? null : (offices[hoveredOffice] ?? null);
  const rateBars = [
    {
      label: 'Applied without a query',
      percent:
        k.submitted > 0
          ? Math.max(0, Math.round(((k.submitted - k.queries) / k.submitted) * 100))
          : 0,
      hasData: k.submitted > 0,
      detail: `${Math.max(k.submitted - k.queries, 0)} / ${k.submitted}`,
    },
    {
      label: 'Applied to number',
      percent: k.submitted > 0 ? Math.min(Math.round((k.registered / k.submitted) * 100), 100) : 0,
      hasData: k.submitted > 0,
      detail: `${k.registered} / ${k.submitted}`,
    },
    {
      label: 'Plate fitment uploaded',
      percent:
        k.plates_fitted > 0
          ? Math.min(Math.round((k.fitments_uploaded / k.plates_fitted) * 100), 100)
          : 0,
      hasData: k.plates_fitted > 0,
      detail: `${k.fitments_uploaded} / ${k.plates_fitted}`,
    },
    {
      label: 'Registered to complete',
      percent: k.registered > 0 ? Math.min(Math.round((k.completed / k.registered) * 100), 100) : 0,
      hasData: k.registered > 0,
      detail: `${k.completed} / ${k.registered}`,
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
            <EmptyState bare title="Nothing applied, registered or handed over in this period" />
          ) : (
            <EChart
              kind="line"
              data={data.daily.map((row) => ({
                name: formatDayMonth(row.day),
                value: row.submitted,
              }))}
              series={[
                { name: 'Applied', values: data.daily.map((row) => row.submitted) },
                { name: 'Registered', values: data.daily.map((row) => row.registered) },
                { name: 'RC handed', values: data.daily.map((row) => row.handed) },
              ]}
              className="h-[280px]"
            />
          )}
        </SectionCard>
        <SectionCard
          title="How cleanly work moves"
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
      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title="Numbers by RTO office"
          description={label}
          className="min-w-0 xl:col-span-7"
        >
          {offices.length === 0 ? (
            <EmptyState bare title="No numbers allotted in this period" />
          ) : (
            <>
              <EChart
                kind="bar"
                data={offices.map((row) => ({ name: row.office, value: row.registered }))}
                series={[{ name: 'Registered', values: offices.map((row) => row.registered) }]}
                colors={['#0d9488']}
                onHoverIndex={setHoveredOffice}
                className="h-[280px]"
              />
              <p className="mt-2 text-center text-xs text-muted-foreground">
                {officeShown
                  ? `${officeShown.office}: ${officeShown.registered} registered · ${days(officeShown.avg_days)} on Vahan`
                  : `${totalRegistered} numbers across ${offices.length} offices · point at a bar for its days on Vahan`}
              </p>
            </>
          )}
        </SectionCard>
        <SectionCard
          title="Days on Vahan by office"
          description={label}
          className="min-w-0 xl:col-span-5"
          flush
        >
          {offices.length === 0 ? (
            <EmptyState bare title="No numbers allotted in this period" />
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Office</TableHead>
                    <TableHead className="text-right">Registered</TableHead>
                    <TableHead className="text-right">Avg days on Vahan</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {offices.map((row, index) => (
                    <TableRow
                      key={row.office}
                      className={cn(
                        'hover:bg-slate-50/80',
                        hoveredOffice === index && 'bg-teal-50/60',
                      )}
                      onMouseEnter={() => setHoveredOffice(index)}
                      onMouseLeave={() => setHoveredOffice(null)}
                    >
                      <TableCell
                        className="max-w-44 truncate font-medium text-heading"
                        title={row.office}
                      >
                        {row.office}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{row.registered}</TableCell>
                      <TableCell className="text-right tabular-nums">
                        {row.avg_days === null ? '—' : row.avg_days}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </SectionCard>
      </div>
      {data.people ? (
        <SectionCard title="Each person" description="Every RTO person in your branches" flush>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Person</TableHead>
                  <TableHead className="text-right">Open now</TableHead>
                  <TableHead className="text-right">Applied</TableHead>
                  <TableHead className="text-right">Registered</TableHead>
                  <TableHead className="text-right">Queries</TableHead>
                  <TableHead className="text-right">RC handed</TableHead>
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
                      onClick={() => setPerson({ id: row.user_id, name: row.name ?? 'Unknown' })}
                    >
                      <TableCell className="font-medium text-heading">
                        {row.name ?? 'Unknown'}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{row.open_now}</TableCell>
                      <TableCell className="text-right tabular-nums">{row.submitted}</TableCell>
                      <TableCell className="text-right tabular-nums">{row.registered}</TableCell>
                      <TableCell className="text-right tabular-nums">{row.queries}</TableCell>
                      <TableCell className="text-right tabular-nums">{row.rc_handed}</TableCell>
                      <TableCell className="text-right">
                        <Button
                          variant={active ? 'secondary' : 'ghost'}
                          size="sm"
                          className="h-7"
                          onClick={(event) => {
                            event.stopPropagation();
                            setPerson(
                              active ? null : { id: row.user_id, name: row.name ?? 'Unknown' },
                            );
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
