'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  BadgeCheck,
  CarFront,
  ClipboardCheck,
  HandCoins,
  Inbox,
  Send,
  Stamp,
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
import { fetchExchangePerformance, rupees } from './exchange-api';
import { ExchangeSettingsCard } from './exchange-settings-card';

function days(value: number | null) {
  return value === null ? '—' : `${value} days`;
}

/** My Performance for the Exchange desk; the Exchange Manager can switch to any person. */
export function ExchangePerformance({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const [range, setRange] = useState(() => performanceRangeForLastDays(30));
  const [person, setPerson] = useState<{ id: string; name: string } | null>(null);
  const query = useQuery({
    queryKey: [
      'exchange-performance',
      ...workspaceQueryScope(session),
      range.from,
      range.to,
      person?.id ?? '',
    ],
    queryFn: ({ signal }) =>
      fetchExchangePerformance({ ...range, userId: person?.id ?? null }, signal),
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
                aria-label="Exchange person"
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
          description="Your Exchange permission or branch needs attention."
          reference="GDM-EXCHANGE-PERFORMANCE"
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      </PageShell>
    );
  const data = query.data;
  const k = data.kpis;
  const label = performanceRangeLabel(range);
  const answered = k.accepted + k.declined;
  const metrics: Metric[] = [
    {
      label: 'Open now',
      value: String(k.open_now),
      helper: `${k.taken} taken in the period`,
      icon: Inbox,
      tone: 'bg-blue-50 text-blue-600',
    },
    {
      label: 'Inspections',
      value: String(k.inspections),
      helper: `Cars inspected ${label}`,
      icon: ClipboardCheck,
      tone: 'bg-cyan-50 text-cyan-600',
    },
    {
      label: 'Offers made',
      value: String(k.offers),
      helper: `${k.sent_for_approval} sent for approval`,
      icon: Send,
      tone: 'bg-violet-50 text-violet-600',
    },
    {
      label: 'Accepted',
      value: String(k.accepted),
      helper:
        answered > 0
          ? `${Math.round((k.accepted / answered) * 100)}% of answers`
          : 'No answers yet',
      icon: BadgeCheck,
      tone: 'bg-emerald-50 text-emerald-600',
    },
    {
      label: 'Value accepted',
      value: k.accepted_value ? rupees(k.accepted_value) : '—',
      helper: 'Agreed prices for old cars',
      icon: HandCoins,
      tone: 'bg-teal-50 text-teal-600',
    },
    {
      label: 'Cars taken in',
      value: String(k.picked_up),
      helper: `${k.completed} RC transfers completed`,
      icon: CarFront,
      tone: 'bg-orange-50 text-orange-600',
    },
    {
      label: 'Request to offer',
      value: days(k.avg_days_request_to_offer),
      helper: 'Average, asked to offered',
      icon: Timer,
      tone: 'bg-amber-50 text-amber-600',
    },
    {
      label: 'Pickup to transfer',
      value: days(k.avg_days_pickup_to_transfer),
      helper: 'Average, taken in to RC in our name',
      icon: Stamp,
      tone: 'bg-indigo-50 text-indigo-600',
    },
  ];
  const quiet = data.daily.every(
    (row) => row.inspections === 0 && row.offers === 0 && row.picked_up === 0,
  );
  const teamMaxOpen = Math.max(1, ...(data.people ?? []).map((row) => row.open_now));
  const rateBars = [
    {
      label: 'Offers accepted',
      percent: answered > 0 ? Math.round((k.accepted / answered) * 100) : 0,
      hasData: answered > 0,
      detail: `${k.accepted} / ${answered}`,
    },
    {
      label: 'Inspected cars offered',
      percent: k.inspections > 0 ? Math.min(Math.round((k.offers / k.inspections) * 100), 100) : 0,
      hasData: k.inspections > 0,
      detail: `${k.offers} / ${k.inspections}`,
    },
    {
      label: 'Taken in cars transferred',
      percent: k.picked_up > 0 ? Math.min(Math.round((k.completed / k.picked_up) * 100), 100) : 0,
      hasData: k.picked_up > 0,
      detail: `${k.completed} / ${k.picked_up}`,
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
            <EmptyState bare title="No inspections, offers or pickups in this period" />
          ) : (
            <EChart
              kind="line"
              data={data.daily.map((row) => ({
                name: formatDayMonth(row.day),
                value: row.inspections,
              }))}
              series={[
                { name: 'Inspections', values: data.daily.map((row) => row.inspections) },
                { name: 'Offers', values: data.daily.map((row) => row.offers) },
                { name: 'Taken in', values: data.daily.map((row) => row.picked_up) },
              ]}
              className="h-[280px]"
            />
          )}
        </SectionCard>
        <SectionCard title="How exchanges go" description={label} className="min-w-0 xl:col-span-5">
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
        <SectionCard title="Each person" description="Every Exchange person in your branches" flush>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Person</TableHead>
                  <TableHead className="text-right">Open now</TableHead>
                  <TableHead className="text-right">Inspections</TableHead>
                  <TableHead className="text-right">Offers</TableHead>
                  <TableHead className="text-right">Taken in</TableHead>
                  <TableHead className="text-right">Completed</TableHead>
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
                      <TableCell className="text-right tabular-nums">
                        <div className="flex items-center justify-end gap-2">
                          <Progress
                            className="hidden h-1.5 w-14 bg-slate-100 sm:block"
                            value={Math.min(Math.round((row.open_now / teamMaxOpen) * 100), 100)}
                          />
                          <span>{row.open_now}</span>
                        </div>
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{row.inspections}</TableCell>
                      <TableCell className="text-right tabular-nums">{row.offers}</TableCell>
                      <TableCell className="text-right tabular-nums">{row.picked_up}</TableCell>
                      <TableCell className="text-right tabular-nums">{row.completed}</TableCell>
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
      {data.is_lead ? <ExchangeSettingsCard /> : null}
    </PageShell>
  );
}
