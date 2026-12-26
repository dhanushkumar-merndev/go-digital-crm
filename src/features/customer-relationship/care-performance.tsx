'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  CheckCircle2,
  Gauge,
  Inbox,
  MessageSquareHeart,
  PhoneCall,
  PhoneForwarded,
  ThumbsDown,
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
import { fetchCustomerRelationshipPerformance, npsLabel } from './customer-relationship-api';
import { CareSettingsCard } from './care-settings-card';

const pct = (value: number | null) => (value == null ? '—' : `${value}%`);

/** My Performance for Customer Relationship; the Manager can switch to any person and edits Settings. */
export function CarePerformance({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const [range, setRange] = useState(() => performanceRangeForLastDays(30));
  const [person, setPerson] = useState<{ id: string; name: string } | null>(null);
  const query = useQuery({
    queryKey: [
      'care-performance',
      ...workspaceQueryScope(session),
      range.from,
      range.to,
      person?.id ?? '',
    ],
    queryFn: ({ signal }) =>
      fetchCustomerRelationshipPerformance({ ...range, userId: person?.id ?? null }, signal),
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
                aria-label="Person"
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
          description="Your Customer Relationship permission or branch needs attention."
          reference="GDM-CARE-PERFORMANCE"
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
      label: 'Calls made',
      value: String(k.calls_made),
      helper: `${k.calls_done} finished ${label}`,
      icon: PhoneCall,
      tone: 'bg-blue-50 text-blue-600',
    },
    {
      label: 'Reached',
      value: pct(k.reach_rate),
      helper: 'Finished calls where the customer spoke',
      icon: PhoneForwarded,
      tone: 'bg-cyan-50 text-cyan-600',
    },
    {
      label: 'Average score',
      value: k.average_score == null ? '—' : `${k.average_score} / 10`,
      helper:
        k.nps == null
          ? 'On the calls after delivery'
          : `NPS ${npsLabel(k.nps)} on the calls after delivery`,
      icon: Gauge,
      tone:
        k.average_score != null && k.average_score < 7
          ? 'bg-rose-50 text-rose-600'
          : 'bg-teal-50 text-teal-600',
    },
    {
      label: 'Not satisfied',
      value: String(k.unhappy),
      helper: 'Calls that opened a complaint',
      icon: ThumbsDown,
      tone: k.unhappy > 0 ? 'bg-amber-50 text-amber-600' : 'bg-slate-100 text-slate-600',
    },
    {
      label: 'Feedback links',
      value: String(k.feedback_sent),
      helper: 'Shared with customers',
      icon: MessageSquareHeart,
      tone: 'bg-violet-50 text-violet-600',
    },
    {
      label: 'Cases open now',
      value: String(k.cases_open_now),
      helper: `${k.sent_to_department} sent to a department ${label}`,
      icon: Inbox,
      tone: 'bg-indigo-50 text-indigo-600',
    },
    {
      label: 'Cases resolved',
      value: String(k.cases_resolved),
      helper: `${pct(k.resolved_on_time)} within the deadline`,
      icon: CheckCircle2,
      tone: 'bg-emerald-50 text-emerald-600',
    },
    {
      label: 'Time to resolve',
      value: k.average_hours_to_resolve == null ? '—' : `${k.average_hours_to_resolve} h`,
      helper: 'Average, opened to resolved',
      icon: Timer,
      tone: 'bg-orange-50 text-orange-600',
    },
  ];
  const quiet = data.daily.every((row) => row.calls === 0 && row.resolved === 0);
  const csiPct = k.average_score == null ? null : Math.min(Math.round(k.average_score * 10), 100);
  const rateBars = [
    {
      label: 'Calls reached',
      percent: k.reach_rate ?? 0,
      hasData: k.reach_rate != null,
      detail: `${k.calls_done} finished`,
    },
    {
      label: 'Average CSI score',
      percent: csiPct ?? 0,
      hasData: csiPct != null,
      detail: k.average_score == null ? 'No scored calls' : `${k.average_score} / 10`,
    },
    {
      label: 'Cases resolved on time',
      percent: k.resolved_on_time ?? 0,
      hasData: k.resolved_on_time != null,
      detail: `${k.cases_resolved} resolved`,
    },
  ];
  const teamMaxCalls = Math.max(1, ...(data.people ?? []).map((row) => row.calls_made));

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
            <EmptyState bare title="No calls or resolved cases in this period" />
          ) : (
            <EChart
              kind="line"
              data={data.daily.map((row) => ({ name: formatDayMonth(row.day), value: row.calls }))}
              series={[
                { name: 'Calls made', values: data.daily.map((row) => row.calls) },
                { name: 'Calls finished', values: data.daily.map((row) => row.done) },
                { name: 'Cases resolved', values: data.daily.map((row) => row.resolved) },
              ]}
              className="h-[280px]"
            />
          )}
        </SectionCard>
        <SectionCard
          title="How calls & cases go"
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
        <SectionCard
          title="Each person"
          description="Everyone on the Customer Relationship desk in your branches"
          flush
        >
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Person</TableHead>
                  <TableHead className="text-right">Calls due</TableHead>
                  <TableHead className="text-right">Calls made</TableHead>
                  <TableHead className="text-right">Finished</TableHead>
                  <TableHead className="text-right">Avg score</TableHead>
                  <TableHead className="text-right">NPS</TableHead>
                  <TableHead className="text-right">Open cases</TableHead>
                  <TableHead className="text-right">Resolved</TableHead>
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
                      <TableCell className="text-right tabular-nums">{row.calls_due}</TableCell>
                      <TableCell className="text-right tabular-nums">
                        <div className="flex items-center justify-end gap-2">
                          <Progress
                            className="hidden h-1.5 w-14 bg-slate-100 sm:block"
                            value={Math.min(Math.round((row.calls_made / teamMaxCalls) * 100), 100)}
                          />
                          <span>{row.calls_made}</span>
                        </div>
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{row.calls_done}</TableCell>
                      <TableCell className="text-right tabular-nums">
                        {row.average_score ?? '—'}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{npsLabel(row.nps)}</TableCell>
                      <TableCell className="text-right tabular-nums">{row.open_now}</TableCell>
                      <TableCell className="text-right tabular-nums">{row.resolved}</TableCell>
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
      {data.is_lead ? <CareSettingsCard /> : null}
    </PageShell>
  );
}
