'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { BadgeCheck, Clock, Heart, ImageIcon, Send, Users } from 'lucide-react';
import { useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { PerformanceDateRangeSelector } from '@/components/shared/performance-date-range-selector';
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
                <SelectTrigger className="h-9 w-56 bg-white text-xs" aria-label="Person">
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
        <Skeleton className="h-80 rounded-xl" />
      ) : (
        <>
          <KpiGrid
            className="xl:grid-cols-4"
            metrics={
              [
                {
                  label: 'Posts published',
                  value: whole(data.kpis.posts_published),
                  helper: `${whole(data.kpis.post_groups)} ${data.kpis.post_groups === 1 ? 'post' : 'posts'} written · ${label}`,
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
          <SectionCard title="Work by day" description={label}>
            {data.days.every((day) => day.posts === 0 && day.campaigns === 0) ? (
              <EmptyState bare title="No posts published or sends in this period" />
            ) : (
              <EChart
                kind="bar"
                className="h-64"
                data={data.days.map((day) => ({
                  name: formatDayMonth(day.date),
                  value: day.posts,
                  secondary: day.campaigns,
                }))}
                seriesNames={['Posts published', 'Bulk sends']}
              />
            )}
          </SectionCard>
          {data.is_lead ? (
            <SectionCard
              title="Each person"
              description="Everyone on the Digital Marketing desk in your branches"
              flush
            >
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className={cn(tableHead, 'pl-4')}>Person</TableHead>
                    <TableHead className={cn(tableHead, 'text-right')}>Posts written</TableHead>
                    <TableHead className={cn(tableHead, 'text-right')}>Published</TableHead>
                    <TableHead className={cn(tableHead, 'text-right')}>Sent back</TableHead>
                    <TableHead className={cn(tableHead, 'text-right')}>Waiting now</TableHead>
                    <TableHead className={cn(tableHead, 'text-right')}>Bulk sends</TableHead>
                    <TableHead className={cn(tableHead, 'pr-4 text-right')}>AI images</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.people.map((row) => (
                    <TableRow key={row.id}>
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
                        {whole(row.posts_published)}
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
                      <TableCell className="pr-4 text-right tabular-nums">
                        {whole(row.ai_images)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </SectionCard>
          ) : null}
        </>
      )}
    </PageShell>
  );
}
