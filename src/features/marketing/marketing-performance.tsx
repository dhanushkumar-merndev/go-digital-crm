'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { BadgeCheck, Clock, Heart, ImageIcon, MessageCircle, Send, Users } from 'lucide-react';
import { useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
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
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import type { Metric, PageSpec } from '@/lib/domain';
import { formatDayMonth } from '@/lib/format';
import { performanceRangeForLastDays, performanceRangeLabel } from '@/lib/performance-date-range';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import { fetchMarketingPerformance } from './marketing-desk-api';
import { whole } from './marketing-desk-shared';

// My Performance (owner plan 2026-12-17): posts published, engagement, sends, approvals and AI
// use for one person. The Manager also gets Each person, the desk Settings and the dealership's own
// launch, event and offer dates for the Content Planner.

const tableHead =
  'h-9 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-heading-soft';
const roleNames: Record<string, string> = {
  digital_marketing_manager: 'Manager',
  digital_marketing_executive: 'Executive',
};

export function MarketingPerformance({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const [range, setRange] = useState(() => performanceRangeForLastDays(30));
  const [person, setPerson] = useState<string | null>(null);
  const from = range.from < '2020-01-01' ? '2020-01-01' : range.from;
  const performance = useQuery({
    queryKey: [
      'marketing-desk',
      'performance',
      ...workspaceQueryScope(session),
      from,
      range.to,
      person,
    ],
    queryFn: ({ signal }) =>
      fetchMarketingPerformance({ from, to: range.to, userId: person }, signal),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const data = performance.data;
  const label = performanceRangeLabel({ from, to: range.to });
  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        actions={
          <>
            {data?.is_lead && data.people.length > 0 ? (
              <Select
                value={person ?? 'me'}
                onValueChange={(value) => setPerson(value === 'me' ? null : String(value))}
              >
                <SelectTrigger
                  className="h-9 w-56 bg-white text-xs [&>span]:truncate"
                  aria-label="Person"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="me">My performance</SelectItem>
                  {data.people
                    .filter((row) => row.id !== session?.userId)
                    .map((row) => (
                      <SelectItem key={row.id} value={row.id}>
                        {row.name}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            ) : null}
            <PerformanceDateRangeSelector value={range} onChange={setRange} />
          </>
        }
      />
      {performance.isError ? (
        <ErrorState
          title="Performance could not be loaded"
          reference="GDM-MARKETING-PERFORMANCE"
          onRetry={() => void performance.refetch()}
          retrying={performance.isFetching}
        />
      ) : !data ? (
        <div className="space-y-4">
          <div className={cn('grid gap-2.5', kpiGridColumns(6))}>
            {Array.from({ length: 6 }, (_, index) => (
              <Skeleton key={index} className="h-[118px] rounded-xl" />
            ))}
          </div>
          <Skeleton className="h-72 rounded-xl" />
        </div>
      ) : (
        <>
          <KpiGrid
            metrics={
              [
                {
                  label: 'Posts published',
                  value: whole(data.kpis.posts_published),
                  helper: `${whole(data.kpis.platform_posts)} on platforms · ${whole(data.kpis.post_groups)} written`,
                  icon: Send,
                  tone: 'bg-blue-50 text-blue-700',
                },
                {
                  label: 'Engagement',
                  value: whole(data.kpis.engagement),
                  helper: `Likes, comments, shares · ${whole(data.kpis.views)} views`,
                  icon: Heart,
                  tone: 'bg-rose-50 text-rose-700',
                },
                {
                  label: 'Approved first time',
                  value: whole(data.kpis.first_time_approved),
                  helper: `${whole(data.kpis.rejected)} sent back`,
                  icon: BadgeCheck,
                  tone: 'bg-emerald-50 text-emerald-700',
                },
                {
                  label: 'Bulk sends',
                  value: whole(data.kpis.bulk_campaigns),
                  helper: `${whole(data.kpis.bulk_recipients)} people reached`,
                  icon: Users,
                  tone: 'bg-violet-50 text-violet-700',
                },
                {
                  label: 'AI images made',
                  value: whole(data.kpis.ai_images),
                  helper: 'In AI Studio',
                  icon: ImageIcon,
                  tone: 'bg-cyan-50 text-cyan-700',
                },
                {
                  label: 'Comments replied',
                  value: whole(data.kpis.comments_replied),
                  helper: 'Comments and reviews you answered',
                  icon: MessageCircle,
                  tone: 'bg-teal-50 text-teal-700',
                },
                data.is_lead
                  ? {
                      label: 'Approvals decided',
                      value: whole(data.kpis.approvals_decided),
                      helper:
                        data.kpis.average_approval_hours === null
                          ? 'None decided in the period'
                          : `${data.kpis.average_approval_hours} h on average`,
                      icon: Clock,
                      tone: 'bg-amber-50 text-amber-700',
                    }
                  : {
                      label: 'Waiting for the Manager',
                      value: whole(data.kpis.waiting_now),
                      helper: 'Your posts and sends not decided yet',
                      icon: Clock,
                      tone:
                        data.kpis.waiting_now > 0
                          ? 'bg-amber-50 text-amber-700'
                          : 'bg-slate-50 text-slate-600',
                    },
              ] satisfies Metric[]
            }
          />
          <div className="grid gap-4 xl:grid-cols-12">
            <SectionCard
              title={data.days.length > 14 ? 'Work by week' : 'Work by day'}
              description={label}
              className="min-w-0 xl:col-span-7"
            >
              {data.days.every((day) => day.posts === 0 && day.campaigns === 0) ? (
                <EmptyState bare title="No posts published or sends in this period" />
              ) : (
                <EChart
                  kind="bar"
                  className="h-64"
                  data={workBuckets(data.days)}
                  seriesNames={['Posts published', 'Bulk sends']}
                />
              )}
            </SectionCard>
            <SectionCard
              title="Output & approval quality"
              description="First-time approvals and publish rate"
              className="min-w-0 xl:col-span-5"
            >
              {(() => {
                const decided = data.kpis.first_time_approved + data.kpis.rejected;
                const approvalRate =
                  decided > 0 ? Math.round((data.kpis.first_time_approved / decided) * 100) : null;
                const publishRate =
                  data.kpis.post_groups > 0
                    ? Math.round((data.kpis.post_groups_published / data.kpis.post_groups) * 100)
                    : null;
                const perPostEngagement =
                  data.kpis.posts_published > 0
                    ? Math.round(data.kpis.engagement / data.kpis.posts_published)
                    : null;
                return (
                  <div className="space-y-4">
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-medium text-heading">Approved first time</span>
                        <span className="tabular-nums text-muted-foreground">
                          {approvalRate === null
                            ? 'No decisions yet'
                            : `${approvalRate}% (${whole(data.kpis.first_time_approved)} / ${whole(decided)})`}
                        </span>
                      </div>
                      <Progress className="h-2 bg-slate-100" value={approvalRate ?? 0} />
                    </div>
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-medium text-heading">Posts published</span>
                        <span className="tabular-nums text-muted-foreground">
                          {publishRate === null
                            ? 'No posts written yet'
                            : `${whole(data.kpis.post_groups_published)} of ${whole(data.kpis.post_groups)} written`}
                        </span>
                      </div>
                      <Progress
                        className="h-2 bg-slate-100"
                        value={Math.min(publishRate ?? 0, 100)}
                      />
                    </div>
                    <div className="grid grid-cols-2 gap-2.5 border-t border-slate-100 pt-3 text-xs">
                      <div className="rounded-lg border border-slate-100 bg-slate-50/70 p-2.5">
                        <span className="block text-[11px] text-muted-foreground">
                          Engagement / post
                        </span>
                        <span className="mt-0.5 block text-sm font-semibold tabular-nums text-heading">
                          {perPostEngagement === null ? '—' : whole(perPostEngagement)}
                        </span>
                      </div>
                      <div className="rounded-lg border border-slate-100 bg-slate-50/70 p-2.5">
                        <span className="block text-[11px] text-muted-foreground">Total views</span>
                        <span className="mt-0.5 block text-sm font-semibold tabular-nums text-heading">
                          {whole(data.kpis.views)}
                        </span>
                      </div>
                    </div>
                  </div>
                );
              })()}
            </SectionCard>
          </div>
          {data.is_lead ? (
            <SectionCard
              title="Each person"
              description="Everyone on the Digital Marketing desk in your branches"
              flush
            >
              {(() => {
                const maxPublished = Math.max(
                  1,
                  ...data.people.map((personRow) => personRow.posts_published),
                );
                return (
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead className={cn(tableHead, 'pl-4')}>Person</TableHead>
                          <TableHead className={cn(tableHead, 'text-right')}>
                            Posts written
                          </TableHead>
                          <TableHead className={cn(tableHead, 'text-right')}>Published</TableHead>
                          <TableHead className={cn(tableHead, 'text-right')}>Sent back</TableHead>
                          <TableHead className={cn(tableHead, 'text-right')}>Waiting now</TableHead>
                          <TableHead className={cn(tableHead, 'text-right')}>Bulk sends</TableHead>
                          <TableHead className={cn(tableHead, 'text-right')}>AI images</TableHead>
                          <TableHead className={cn(tableHead, 'pr-4 text-right')} />
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {data.people.map((row) => {
                          const viewing =
                            person === row.id || (!person && row.id === session?.userId);
                          return (
                            <TableRow key={row.id} className="hover:bg-slate-50/80">
                              <TableCell className="pl-4">
                                <span className="block font-medium text-heading">{row.name}</span>
                                <span className="block text-[11px] text-muted-foreground">
                                  {roleNames[row.role ?? ''] ?? '—'}
                                </span>
                              </TableCell>
                              <TableCell className="text-right tabular-nums">
                                {whole(row.post_groups)}
                              </TableCell>
                              <TableCell className="text-right tabular-nums">
                                <div className="flex items-center justify-end gap-2">
                                  <Progress
                                    className="hidden h-1.5 w-14 bg-slate-100 sm:block"
                                    value={Math.min(
                                      Math.round((row.posts_published / maxPublished) * 100),
                                      100,
                                    )}
                                  />
                                  <span>{whole(row.posts_published)}</span>
                                </div>
                              </TableCell>
                              <TableCell className="text-right tabular-nums">
                                {whole(row.rejected)}
                              </TableCell>
                              <TableCell
                                className={cn(
                                  'text-right tabular-nums',
                                  row.waiting > 0 && 'text-amber-700',
                                )}
                              >
                                {whole(row.waiting)}
                              </TableCell>
                              <TableCell className="text-right tabular-nums">
                                {whole(row.bulk_campaigns)}
                              </TableCell>
                              <TableCell className="text-right tabular-nums">
                                {whole(row.ai_images)}
                              </TableCell>
                              <TableCell className="pr-4 text-right">
                                <Button
                                  size="sm"
                                  variant={viewing ? 'secondary' : 'ghost'}
                                  className="h-7 text-xs"
                                  onClick={() =>
                                    setPerson(row.id === session?.userId ? null : row.id)
                                  }
                                >
                                  {viewing ? 'Viewing' : 'View'}
                                </Button>
                              </TableCell>
                            </TableRow>
                          );
                        })}
                      </TableBody>
                    </Table>
                  </div>
                );
              })()}
            </SectionCard>
          ) : null}
        </>
      )}
    </PageShell>
  );
}

/**
 * Days for a short range; runs of seven days from the start of the range for a long one, so a
 * month with a handful of posts reads as a few bars rather than 30 slivers on a 0–1 axis.
 */
function workBuckets(days: Array<{ date: string; posts: number; campaigns: number }>) {
  if (days.length <= 14)
    return days.map((day) => ({
      name: formatDayMonth(day.date),
      value: day.posts,
      secondary: day.campaigns,
    }));
  const weeks: Array<{ name: string; value: number; secondary: number }> = [];
  for (let index = 0; index < days.length; index += 7) {
    const slice = days.slice(index, index + 7);
    weeks.push({
      name: `From ${formatDayMonth(slice[0].date)}`,
      value: slice.reduce((sum, day) => sum + day.posts, 0),
      secondary: slice.reduce((sum, day) => sum + day.campaigns, 0),
    });
  }
  return weeks;
}
