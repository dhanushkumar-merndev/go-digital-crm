'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  BadgeIndianRupee,
  CheckCircle2,
  FileCheck2,
  Hand,
  Inbox,
  MessageCircleQuestion,
  Percent,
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
import { fetchFinancePerformance, rupees } from './finance-api';

/** My Performance for the Finance desk; the Finance Manager can switch to any person. */
export function FinancePerformance({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const [range, setRange] = useState(() => performanceRangeForLastDays(30));
  const [person, setPerson] = useState<{ id: string; name: string } | null>(null);
  const query = useQuery({
    queryKey: [
      'finance-performance',
      ...workspaceQueryScope(session),
      range.from,
      range.to,
      person?.id ?? '',
    ],
    queryFn: ({ signal }) =>
      fetchFinancePerformance({ ...range, userId: person?.id ?? '' }, signal),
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
              <SelectTrigger className="h-9 w-48 bg-white" aria-label="Finance person">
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
          description="Your Finance permission or branch needs attention."
          reference="GDM-FINANCE-PERFORMANCE"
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
      label: 'Sent to lenders',
      value: String(k.applications_sent),
      helper: 'Applications recorded',
      icon: FileCheck2,
      tone: 'bg-indigo-50 text-indigo-600',
    },
    {
      label: 'Approved',
      value: String(k.approved),
      helper: `${k.rejected} rejected`,
      icon: CheckCircle2,
      tone: 'bg-emerald-50 text-emerald-600',
    },
    {
      label: 'Approval rate',
      value: k.approval_rate === null ? '—' : `${k.approval_rate}%`,
      helper: 'Of lender decisions',
      icon: Percent,
      tone: 'bg-cyan-50 text-cyan-600',
    },
    {
      label: 'Queries answered',
      value: String(k.queries_answered),
      helper: 'Lender questions cleared',
      icon: MessageCircleQuestion,
      tone: 'bg-amber-50 text-amber-600',
    },
    {
      label: 'DOs received',
      value: String(k.do_received),
      helper: 'Finance cleared for delivery',
      icon: Hand,
      tone: 'bg-violet-50 text-violet-600',
    },
    {
      label: 'Disbursed',
      value: rupees(k.disbursed_amount),
      helper: `${k.disbursed} loans`,
      icon: BadgeIndianRupee,
      tone: 'bg-emerald-50 text-emerald-600',
    },
    {
      label: 'Booking to disbursal',
      value:
        k.avg_days_booking_to_disbursal === null ? '—' : `${k.avg_days_booking_to_disbursal} days`,
      helper: 'Average for loans you paid out',
      icon: Timer,
      tone: 'bg-slate-100 text-slate-600',
    },
  ];
  const quiet = data.daily.every(
    (row) => row.sent === 0 && row.approved === 0 && row.disbursed === 0,
  );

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
      <KpiGrid metrics={metrics} />
      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard title="Work by day" description={label} className="xl:col-span-8">
          {quiet ? (
            <EmptyState bare title="Nothing sent, approved or disbursed in this period" />
          ) : (
            <EChart
              kind="line"
              data={data.daily.map((row) => ({ name: formatDayMonth(row.day), value: row.sent }))}
              series={[
                { name: 'Sent', values: data.daily.map((row) => row.sent) },
                { name: 'Approved', values: data.daily.map((row) => row.approved) },
                { name: 'Disbursed', values: data.daily.map((row) => row.disbursed) },
              ]}
              className="h-[300px]"
            />
          )}
        </SectionCard>
        <SectionCard title="By lender" description={label} className="xl:col-span-4" flush>
          {data.lenders.length === 0 ? (
            <EmptyState bare title="No applications in this period" />
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Lender</TableHead>
                    <TableHead className="text-right">Sent</TableHead>
                    <TableHead className="text-right">Yes</TableHead>
                    <TableHead className="text-right">No</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.lenders.map((row) => (
                    <TableRow key={row.lender}>
                      <TableCell className="font-medium text-heading">{row.lender}</TableCell>
                      <TableCell className="text-right tabular-nums">{row.sent}</TableCell>
                      <TableCell className="text-right tabular-nums">{row.approved}</TableCell>
                      <TableCell className="text-right tabular-nums">{row.rejected}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </SectionCard>
      </div>
      {data.people ? (
        <SectionCard title="Each person" description="Every Finance person in your branches" flush>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Person</TableHead>
                  <TableHead className="text-right">Open now</TableHead>
                  <TableHead className="text-right">Sent</TableHead>
                  <TableHead className="text-right">Approved</TableHead>
                  <TableHead className="text-right">Disbursed</TableHead>
                  <TableHead className="text-right">Amount</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.people.map((row) => (
                  <TableRow
                    key={row.user_id}
                    className={cn(person?.id === row.user_id && 'bg-blue-50/50')}
                  >
                    <TableCell className="font-medium text-heading">
                      {row.name ?? 'Unknown'}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{row.open_now}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {row.applications_sent}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{row.approved}</TableCell>
                    <TableCell className="text-right tabular-nums">{row.disbursed}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {rupees(row.disbursed_amount)}
                    </TableCell>
                    <TableCell className="text-right">
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7"
                        onClick={() => setPerson({ id: row.user_id, name: row.name ?? 'Unknown' })}
                      >
                        View
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </SectionCard>
      ) : null}
    </PageShell>
  );
}
