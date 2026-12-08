'use client';

import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import {
  ArrowLeftRight,
  CarFront,
  CheckCircle2,
  Clock3,
  PackagePlus,
  Repeat2,
  Timer,
  Wrench,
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
import { TablePagination } from '@/components/shared/table-pagination';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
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
import { formatDayMonth, formatNumber } from '@/lib/format';
import {
  performanceRangeDays,
  performanceRangeForLastDays,
  performanceRangeLabel,
} from '@/lib/performance-date-range';
import {
  DASHBOARD_QUERY_GC_TIME_MS,
  DASHBOARD_QUERY_STALE_TIME_MS,
} from '@/lib/query/cache-policy';
import { createClient } from '@/lib/supabase/client';
import { readRpc } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';

// My Performance for the stock desk (AGENTS.md §54.7): the viewer's own request work; the
// Inventory Manager also sees every inventory person and the team total.

const count = z.coerce.number().int().nonnegative();
const totalsShape = {
  taken: count,
  done: count,
  on_time: count,
  failed: count,
  open_now: count,
  avg_hours: z.coerce.number().nullable(),
  replacements: count,
  releases: count,
  allocations: count,
  cars_received: count,
  transfers_sent: count,
  transfers_received: count,
  accessories_fitted: count,
  fleet_assigned: count,
  orders_placed: count,
};
const performanceSchema = z.object({
  is_lead: z.boolean(),
  people: z.array(
    z.object({
      user_id: z.uuid(),
      name: z.string(),
      role_name: z.string().nullable(),
      ...totalsShape,
    }),
  ),
  team: z.object(totalsShape),
  daily: z.array(z.object({ day: z.string(), done: count, taken: count })),
  by_kind: z.array(z.object({ kind: z.string(), done: count })),
});

const workLogSchema = z.object({
  total: count,
  rows: z.array(
    z.object({
      id: z.uuid(),
      kind: z.string(),
      status: z.string(),
      booking_number: z.string().nullable(),
      customer_name: z.string().nullable(),
      vehicle: z.string().nullable(),
      vin: z.string().nullable(),
      raised_at: z.string(),
      taken_at: z.string().nullable(),
      closed_at: z.string(),
      due: z.string().nullable(),
      hours: z.coerce.number().nullable(),
      on_time: z.boolean(),
      note: z.string().nullable(),
      closed_by_name: z.string().nullable(),
    }),
  ),
  by_kind: z.array(
    z.object({
      kind: z.string(),
      taken: count,
      done: count,
      failed: count,
      late: count,
      avg_hours: z.coerce.number().nullable(),
    }),
  ),
});

/** The same number of days immediately before the chosen range. */
function previousRange(range: { from: string; to: string }) {
  const days = performanceRangeDays(range);
  const end = new Date(`${range.from}T00:00:00Z`);
  end.setUTCDate(end.getUTCDate() - 1);
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - (days - 1));
  return { from: start.toISOString().slice(0, 10), to: end.toISOString().slice(0, 10) };
}

/** "▲ 3 vs previous period" style change text. */
function change(now: number, before: number | undefined, lowerIsBetter = false) {
  if (before === undefined) return '';
  const diff = now - before;
  if (diff === 0) return ' · same as before';
  const better = lowerIsBetter ? diff < 0 : diff > 0;
  return ` · ${better ? '▲' : '▼'} ${Math.abs(diff)} vs previous period`;
}

const kindLabels: Record<string, string> = {
  BOOKING_CAR: 'Booking cars',
  TEST_DRIVE_CAR: 'Test-drive cars',
  REPLACE_CAR: 'Replacements',
  RELEASE_CAR: 'Releases',
};

function percent(part: number, whole: number) {
  return whole > 0 ? `${Math.round((part / whole) * 100)}%` : '—';
}

export function InventoryPerformance({ spec }: { spec: PageSpec; role: string }) {
  const session = useWorkspaceSession();
  const [range, setRange] = useState(() => performanceRangeForLastDays(30));
  const query = useQuery({
    queryKey: ['inventory-work-performance', ...workspaceQueryScope(session), range.from, range.to],
    queryFn: async ({ signal }) =>
      performanceSchema.parse(
        await readRpc(
          createClient().rpc('get_inventory_work_performance', {
            target_from: range.from,
            target_to: range.to,
          }),
          signal,
        ),
      ),
    staleTime: DASHBOARD_QUERY_STALE_TIME_MS,
    gcTime: DASHBOARD_QUERY_GC_TIME_MS,
    placeholderData: (previous) => previous,
  });
  const [person, setPerson] = useState<{ id: string; name: string } | null>(null);
  const [logPage, setLogPage] = useState(1);
  const [logSize, setLogSize] = useState<25 | 50 | 100>(25);
  const previous = previousRange(range);
  const before = useQuery({
    queryKey: [
      'inventory-work-performance',
      ...workspaceQueryScope(session),
      previous.from,
      previous.to,
    ],
    queryFn: async ({ signal }) =>
      performanceSchema.parse(
        await readRpc(
          createClient().rpc('get_inventory_work_performance', {
            target_from: previous.from,
            target_to: previous.to,
          }),
          signal,
        ),
      ),
    staleTime: DASHBOARD_QUERY_STALE_TIME_MS,
  });
  const workLog = useQuery({
    queryKey: [
      'inventory-work-log',
      ...workspaceQueryScope(session),
      range.from,
      range.to,
      person?.id ?? '',
      logPage,
      logSize,
    ],
    queryFn: async ({ signal }) =>
      workLogSchema.parse(
        await readRpc(
          createClient().rpc('get_inventory_work_log', {
            target_from: range.from,
            target_to: range.to,
            target_user_id: person?.id ?? null,
            page_number: logPage,
            page_size: logSize,
          }),
          signal,
        ),
      ),
    placeholderData: (previousData) => previousData,
  });
  const header = (
    <PageHeader
      spec={{ ...spec, primaryAction: undefined }}
      actions={
        <PerformanceDateRangeSelector
          value={range}
          onChange={(next) => {
            setRange(next);
            setLogPage(1);
          }}
        />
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
        <Skeleton className="h-[360px] rounded-xl" />
      </PageShell>
    );
  if (query.isError || !query.data)
    return (
      <PageShell>
        {header}
        <ErrorState
          title="Performance is not available"
          description="Your inventory permission or scope needs attention."
          reference="GDM-INVENTORY-PERFORMANCE"
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      </PageShell>
    );

  const data = query.data;
  const totals = data.team;
  const prior = before.data?.team;
  const label = performanceRangeLabel(range);
  const metrics: Metric[] = [
    {
      label: 'Requests done',
      value: formatNumber(totals.done),
      helper: `${formatNumber(totals.taken)} taken · ${formatNumber(totals.open_now)} open now${change(totals.done, prior?.done)}`,
      icon: CheckCircle2,
      tone: 'bg-emerald-50 text-emerald-600',
    },
    {
      label: 'On time',
      value: percent(totals.on_time, totals.done),
      helper: 'Done by the delivery or drive date',
      icon: Clock3,
      tone: 'bg-blue-50 text-blue-600',
    },
    {
      label: 'Average take-to-done',
      value: totals.avg_hours === null ? '—' : `${totals.avg_hours} h`,
      helper: 'From taking a request to closing it',
      icon: Timer,
      tone: 'bg-cyan-50 text-cyan-600',
    },
    {
      label: 'Failed',
      value: formatNumber(totals.failed),
      helper: `Could not be met${change(totals.failed, prior?.failed, true)}`,
      icon: Repeat2,
      tone: 'bg-rose-50 text-rose-600',
    },
    {
      label: 'Cars allocated',
      value: formatNumber(totals.allocations),
      helper: `${totals.replacements} replaced · ${totals.releases} released${change(totals.allocations, prior?.allocations)}`,
      icon: CarFront,
      tone: 'bg-violet-50 text-violet-600',
    },
    {
      label: 'Cars received',
      value: formatNumber(totals.cars_received),
      helper: `${totals.orders_placed} stock orders placed`,
      icon: PackagePlus,
      tone: 'bg-amber-50 text-amber-600',
    },
    {
      label: 'Transfers',
      value: formatNumber(totals.transfers_sent + totals.transfers_received),
      helper: `${totals.transfers_sent} sent · ${totals.transfers_received} received`,
      icon: ArrowLeftRight,
      tone: 'bg-orange-50 text-orange-600',
    },
    {
      label: 'Fitted and assigned',
      value: formatNumber(totals.accessories_fitted + totals.fleet_assigned),
      helper: `${totals.accessories_fitted} accessories · ${totals.fleet_assigned} demo cars`,
      icon: Wrench,
      tone: 'bg-slate-100 text-slate-600',
    },
  ];
  const quiet = data.daily.every((row) => row.done === 0 && row.taken === 0);

  return (
    <PageShell>
      {header}
      <KpiGrid metrics={metrics} />
      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title={data.is_lead ? 'Team requests by day' : 'Your requests by day'}
          description={`Taken and done, ${label}`}
          className="xl:col-span-8"
        >
          {quiet ? (
            <EmptyState
              bare
              title="No requests taken or closed in this period"
              description="Take requests from Stock Allocation; your work shows here."
            />
          ) : (
            <EChart
              kind="line"
              data={data.daily.map((row) => ({
                name: formatDayMonth(row.day),
                value: row.done,
                secondary: row.taken,
              }))}
              seriesNames={['Done', 'Taken']}
              className="h-[300px]"
            />
          )}
        </SectionCard>
        <SectionCard
          title="By kind of request"
          description={person ? `${person.name}, ${label}` : `Taken and closed, ${label}`}
          className="xl:col-span-4"
          flush
        >
          {workLog.data?.by_kind.length ? (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="uppercase">Kind</TableHead>
                  <TableHead className="text-right uppercase">Taken</TableHead>
                  <TableHead className="text-right uppercase">Done</TableHead>
                  <TableHead className="text-right uppercase">Late</TableHead>
                  <TableHead className="text-right uppercase">Failed</TableHead>
                  <TableHead className="text-right uppercase">Avg h</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {workLog.data.by_kind.map((row) => (
                  <TableRow key={row.kind}>
                    <TableCell className="font-medium text-heading">
                      {kindLabels[row.kind] ?? row.kind}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{row.taken}</TableCell>
                    <TableCell className="text-right tabular-nums">{row.done}</TableCell>
                    <TableCell
                      className={cn('text-right tabular-nums', row.late > 0 && 'text-amber-700')}
                    >
                      {row.late}
                    </TableCell>
                    <TableCell
                      className={cn('text-right tabular-nums', row.failed > 0 && 'text-rose-700')}
                    >
                      {row.failed}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {row.avg_hours ?? '—'}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : (
            <EmptyState bare title="Nothing taken or closed in this period" />
          )}
        </SectionCard>
      </div>
      {data.is_lead ? (
        <SectionCard
          title="Each person"
          description="Every inventory person in your branches for the selected dates"
          flush
        >
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Person</TableHead>
                  <TableHead className="text-right">Taken</TableHead>
                  <TableHead className="text-right">Done</TableHead>
                  <TableHead className="text-right">On time</TableHead>
                  <TableHead className="text-right">Avg hours</TableHead>
                  <TableHead className="text-right">Failed</TableHead>
                  <TableHead className="text-right">Open now</TableHead>
                  <TableHead className="text-right">Allocated</TableHead>
                  <TableHead className="text-right">Received</TableHead>
                  <TableHead className="text-right">Transfers</TableHead>
                  <TableHead className="text-right">Accessories</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.people.map((person) => (
                  <TableRow
                    key={person.user_id}
                    className="cursor-pointer"
                    onClick={() => {
                      setPerson({ id: person.user_id, name: person.name });
                      setLogPage(1);
                    }}
                  >
                    <TableCell>
                      <span className="block font-medium text-heading">{person.name}</span>
                      <span className="text-xs text-muted-foreground">
                        {person.role_name ?? ''}
                      </span>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{person.taken}</TableCell>
                    <TableCell className="text-right tabular-nums">{person.done}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {percent(person.on_time, person.done)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {person.avg_hours ?? '—'}
                    </TableCell>
                    <TableCell
                      className={cn(
                        'text-right tabular-nums',
                        person.failed > 0 && 'text-rose-700',
                      )}
                    >
                      {person.failed}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{person.open_now}</TableCell>
                    <TableCell className="text-right tabular-nums">{person.allocations}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {person.cars_received}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {person.transfers_sent + person.transfers_received}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {person.accessories_fitted}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </SectionCard>
      ) : null}
      <SectionCard
        title={
          person ? `${person.name}'s closed requests` : data.is_lead ? 'Closed requests' : 'My work'
        }
        description={`Every request closed ${label}, with the time it took and whether it was on time.`}
        flush
        action={
          person ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setPerson(null);
                setLogPage(1);
              }}
            >
              Show everyone
            </Button>
          ) : data.is_lead ? (
            <span className="text-xs text-muted-foreground">
              Click a person above to see theirs
            </span>
          ) : undefined
        }
      >
        {workLog.data?.rows.length ? (
          <div className={cn('overflow-x-auto', workLog.isFetching && 'opacity-70')}>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="uppercase">Request</TableHead>
                  <TableHead className="uppercase">Car</TableHead>
                  <TableHead className="uppercase">Closed</TableHead>
                  <TableHead className="text-right uppercase">Time taken</TableHead>
                  <TableHead className="uppercase">Result</TableHead>
                  {data.is_lead ? <TableHead className="uppercase">By</TableHead> : null}
                </TableRow>
              </TableHeader>
              <TableBody>
                {workLog.data.rows.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell>
                      <span className="block font-medium text-heading">
                        {row.booking_number ?? kindLabels[row.kind] ?? row.kind}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {kindLabels[row.kind] ?? row.kind}
                        {row.customer_name ? ` · ${row.customer_name}` : ''}
                      </span>
                    </TableCell>
                    <TableCell>
                      <span className="block text-sm">{row.vehicle ?? '—'}</span>
                      <span className="font-mono text-xs text-muted-foreground">
                        {row.vin ?? ''}
                      </span>
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-xs">
                      {new Date(row.closed_at).toLocaleString('en-IN', {
                        day: '2-digit',
                        month: 'short',
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {row.hours === null ? '—' : `${row.hours} h`}
                    </TableCell>
                    <TableCell>
                      {row.status === 'DONE' ? (
                        <Badge variant={row.on_time ? 'success' : 'warning'}>
                          {row.on_time ? 'Done on time' : 'Done late'}
                        </Badge>
                      ) : (
                        <div className="space-y-0.5">
                          <Badge variant={row.status === 'FAILED' ? 'destructive' : 'secondary'}>
                            {row.status === 'FAILED' ? 'Failed' : 'Cancelled'}
                          </Badge>
                          {row.note ? (
                            <p
                              className="max-w-56 truncate text-xs text-muted-foreground"
                              title={row.note}
                            >
                              {row.note}
                            </p>
                          ) : null}
                        </div>
                      )}
                    </TableCell>
                    {data.is_lead ? (
                      <TableCell className="text-xs">{row.closed_by_name ?? '—'}</TableCell>
                    ) : null}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            <div className="border-t px-4 py-3">
              <TablePagination
                page={logPage}
                pageSize={logSize}
                total={workLog.data.total}
                hasNextPage={logPage * logSize < workLog.data.total}
                onPageChange={setLogPage}
                onPageSizeChange={(size) => {
                  setLogSize(size as 25 | 50 | 100);
                  setLogPage(1);
                }}
              />
            </div>
          </div>
        ) : (
          <EmptyState
            bare
            title={workLog.isPending ? 'Loading…' : 'No requests closed in this period'}
            description="Requests you finish in Stock Allocation show here."
          />
        )}
      </SectionCard>
    </PageShell>
  );
}
