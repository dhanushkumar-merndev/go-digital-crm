'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { MessageSquareWarning, Send, Star, StarHalf } from 'lucide-react';
import { useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { KpiGrid, kpiGridColumns } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { PerformanceDateRangeSelector } from '@/components/shared/performance-date-range-selector';
import { SectionCard } from '@/components/shared/section-card';
import { Badge } from '@/components/ui/badge';
import { Progress } from '@/components/ui/progress';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import type { Metric, PageSpec } from '@/lib/domain';
import { performanceRangeForLastDays } from '@/lib/performance-date-range';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import { fetchReviewResults } from './marketing-desk-api';
import { dateTime, whole } from './marketing-desk-shared';

// Review Results (owner review 2026-12-17): what customers rated and who was handed on to Google,
// by showroom and month. Read-only: the Customer Relationship desk and Sales ask for reviews
// (AGENTS §25); the marketing desk watches the results.

const tableHead = 'h-9 bg-slate-50 text-xs font-semibold uppercase tracking-wide text-heading-soft';

function monthLabel(key: string) {
  return new Date(`${key}-01T00:00:00Z`).toLocaleDateString('en-IN', {
    month: 'short',
    year: '2-digit',
    timeZone: 'UTC',
  });
}

export function ReviewResults({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const [range, setRange] = useState(() => performanceRangeForLastDays(90));
  const from = range.from < '2020-01-01' ? '2020-01-01' : range.from;
  const results = useQuery({
    queryKey: ['marketing-desk', 'review-results', ...workspaceQueryScope(session), from, range.to],
    queryFn: ({ signal }) => fetchReviewResults({ from, to: range.to }, signal),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const data = results.data;
  const metrics: Metric[] = data
    ? [
        {
          label: 'Average stars',
          value: data.kpis.average === null ? '—' : `${data.kpis.average.toFixed(1)} / 5`,
          helper: `${whole(data.kpis.reviews)} ratings in the period`,
          icon: Star,
          tone: 'bg-amber-50 text-amber-700',
        },
        {
          label: 'Five-star ratings',
          value: whole(data.kpis.five_star),
          helper: data.kpis.reviews
            ? `${Math.round((data.kpis.five_star / data.kpis.reviews) * 100)}% of ratings`
            : 'No ratings yet',
          icon: StarHalf,
          tone: 'bg-emerald-50 text-emerald-700',
        },
        {
          label: 'Sent to Google',
          value: whole(data.kpis.sent_to_google),
          helper: 'Opened the Google review page',
          icon: Send,
          tone: 'bg-blue-50 text-blue-700',
        },
        {
          label: 'Three stars or fewer',
          value: whole(data.kpis.low),
          helper: data.kpis.low ? 'Customer care follows these up' : 'None in the period',
          icon: MessageSquareWarning,
          tone: data.kpis.low ? 'bg-rose-50 text-rose-700' : 'bg-slate-50 text-slate-600',
        },
      ]
    : [];
  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        actions={<PerformanceDateRangeSelector value={range} onChange={setRange} />}
      />
      {results.isError ? (
        <ErrorState
          title="Review results could not be loaded"
          reference="GDM-MARKETING-REVIEWS"
          onRetry={() => void results.refetch()}
          retrying={results.isFetching}
        />
      ) : !data ? (
        <div className="space-y-4">
          <div className={cn('grid gap-2.5', kpiGridColumns(4))}>
            {Array.from({ length: 4 }, (_, index) => (
              <Skeleton key={index} className="h-[118px] rounded-xl" />
            ))}
          </div>
          <Skeleton className="h-72 rounded-xl" />
        </div>
      ) : (
        <>
          <KpiGrid metrics={metrics} />
          {data.kpis.reviews === 0 ? (
            <SectionCard title="Ratings">
              <EmptyState
                bare
                title="No ratings in this period"
                description="Ratings arrive when customers fill the feedback form after delivery or a visit."
              />
            </SectionCard>
          ) : (
            <>
              <div className="grid gap-4 xl:grid-cols-12">
                <SectionCard
                  title="Stars by showroom"
                  description="Average stars, best first, with how many rated"
                  className="min-w-0 xl:col-span-6"
                  flush
                >
                  <ul className="divide-y divide-slate-100">
                    {[...data.by_branch]
                      .sort((a, b) => (b.average ?? 0) - (a.average ?? 0) || b.reviews - a.reviews)
                      .map((row) => (
                        <li
                          key={row.name}
                          className="grid grid-cols-[minmax(0,12rem)_minmax(0,1fr)_6.5rem] items-center gap-3 px-4 py-3"
                        >
                          <span
                            className="truncate text-sm font-medium text-heading"
                            title={row.name}
                          >
                            {row.name}
                          </span>
                          <Progress
                            className="h-2 bg-slate-100"
                            value={Math.round(((row.average ?? 0) / 5) * 100)}
                          />
                          <span className="text-right text-xs tabular-nums text-muted-foreground">
                            <span className="text-sm font-semibold text-heading">
                              {row.average === null ? '—' : `${row.average.toFixed(1)} ★`}
                            </span>
                            <span className="block">
                              {row.reviews} rating{row.reviews === 1 ? '' : 's'}
                            </span>
                          </span>
                        </li>
                      ))}
                  </ul>
                </SectionCard>
                <SectionCard
                  title="Ratings by month"
                  description="How many rated and the average"
                  className="min-w-0 xl:col-span-6"
                >
                  <EChart
                    kind="bar"
                    className="h-64"
                    data={data.by_month.map((row) => ({
                      name: monthLabel(row.month),
                      value: row.reviews,
                      secondary: row.average ?? 0,
                    }))}
                    seriesNames={['Ratings', 'Average stars']}
                    secondaryAxis
                  />
                </SectionCard>
              </div>
              <div className="sales-consultant-list-card overflow-hidden rounded-xl border border-slate-200/90 bg-white">
                <div className="border-b px-4 py-3">
                  <p className="text-sm font-semibold text-heading">Latest ratings</p>
                  <p className="text-xs text-muted-foreground">
                    The 50 most recent in the period, newest first.
                  </p>
                </div>
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className={cn(tableHead, 'pl-4')}>Customer</TableHead>
                        <TableHead className={tableHead}>Stars</TableHead>
                        <TableHead className={tableHead}>What they said</TableHead>
                        <TableHead className={tableHead}>Google</TableHead>
                        <TableHead className={cn(tableHead, 'pr-4')}>When</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {data.latest.map((row) => (
                        <TableRow key={row.id} className="hover:bg-slate-50/80">
                          <TableCell className="pl-4">
                            <span className="block font-medium text-heading">
                              {row.customer ?? 'Customer'}
                            </span>
                            <span className="block text-xs text-muted-foreground">
                              {row.branch ?? '—'}
                            </span>
                          </TableCell>
                          <TableCell>
                            <Badge
                              variant={
                                row.rating >= 4
                                  ? 'success'
                                  : row.rating === 3
                                    ? 'warning'
                                    : 'destructive'
                              }
                              className="rounded px-2 py-0 text-xs"
                            >
                              {row.rating} ★
                            </Badge>
                          </TableCell>
                          <TableCell
                            className="max-w-96 truncate text-xs text-heading-soft"
                            title={row.comments ?? undefined}
                          >
                            {row.comments || '—'}
                          </TableCell>
                          <TableCell className="text-xs">
                            {row.sent_to_google ? 'Opened Google' : '—'}
                          </TableCell>
                          <TableCell className="pr-4 text-xs">{dateTime(row.rated_at)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              </div>
            </>
          )}
        </>
      )}
      <p className="text-xs text-muted-foreground">
        Read-only. Review requests are sent by the Customer Relationship desk and Sales; the CRM
        cannot see whether a customer finished posting on Google.
      </p>
    </PageShell>
  );
}
