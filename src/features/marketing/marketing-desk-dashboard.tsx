'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  BadgeCheck,
  BellOff,
  CalendarClock,
  CalendarDays,
  IndianRupee,
  Inbox,
  FileText,
  Undo2,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import { EChart } from '@/components/charts/e-chart';
import { KpiGrid, kpiGridColumns } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Badge } from '@/components/ui/badge';
import { Progress } from '@/components/ui/progress';
import { Skeleton } from '@/components/ui/skeleton';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import type { Metric, PageSpec } from '@/lib/domain';
import { formatDayMonth } from '@/lib/format';
import {
  DASHBOARD_QUERY_GC_TIME_MS,
  DASHBOARD_QUERY_STALE_TIME_MS,
} from '@/lib/query/cache-policy';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import {
  decideMarketingItem,
  fetchContentCalendar,
  fetchMarketingDashboard,
  planStatusLabels,
  type MarketingDashboard,
} from './marketing-desk-api';
import {
  dateTime,
  istDate,
  PostPicture,
  rupees,
  useMarketingAction,
  whole,
} from './marketing-desk-shared';
import { Button } from '@/components/ui/button';
import { useObjectImageUrls } from '@/lib/media-urls';

// The Digital Marketing dashboard (owner plan 2026-12-17): today's leads, what the ads cost,
// what waits for approval, which sources went quiet, and the leads by day and by source.

export function MarketingDeskDashboard({ spec, role }: { spec: PageSpec; role: string }) {
  const session = useWorkspaceSession();
  const router = useRouter();
  const dashboard = useQuery({
    queryKey: ['marketing-desk', 'dashboard', ...workspaceQueryScope(session)],
    queryFn: ({ signal }) => fetchMarketingDashboard(signal),
    placeholderData: keepPreviousData,
    staleTime: DASHBOARD_QUERY_STALE_TIME_MS,
    gcTime: DASHBOARD_QUERY_GC_TIME_MS,
    retry: retryRpcRead,
  });
  const decide = useMarketingAction(decideMarketingItem, 'Approved; it goes out as planned');
  const pictures = useObjectImageUrls(
    (dashboard.data?.attention ?? []).map((row) => row.picture_file_id ?? null),
  );
  const header = <PageHeader spec={{ ...spec, primaryAction: undefined }} />;
  if (dashboard.isPending)
    return (
      <PageShell>
        {header}
        <div className={cn('grid gap-2.5', kpiGridColumns(6))}>
          {Array.from({ length: 6 }, (_, index) => (
            <Skeleton key={index} className="h-[118px] rounded-xl" />
          ))}
        </div>
        <Skeleton className="h-36 rounded-xl" />
        <Skeleton className="h-80 rounded-xl" />
      </PageShell>
    );
  if (dashboard.isError || !dashboard.data)
    return (
      <PageShell>
        {header}
        <ErrorState
          title="The dashboard could not be loaded"
          description="Try again. If it keeps failing, your marketing permission or branch may have changed."
          reference="GDM-MARKETING-DASHBOARD"
          onRetry={() => void dashboard.refetch()}
          retrying={dashboard.isFetching}
        />
      </PageShell>
    );
  const data = dashboard.data;
  const k = data.kpis;
  const lead = data.is_lead;
  const leadsToday: Metric = {
    label: 'Leads today',
    value: whole(k.leads_today),
    helper: `${whole(k.leads_yesterday)} yesterday`,
    icon: Inbox,
    tone: 'bg-blue-50 text-blue-700',
    href: `/${role}/lead-analytics`,
  };
  const quietSources: Metric = {
    label: 'Quiet sources',
    value: whole(k.quiet_sources),
    helper: k.quiet_sources > 0 ? 'A source stopped sending leads' : 'Every source is sending',
    icon: BellOff,
    tone: k.quiet_sources > 0 ? 'bg-rose-50 text-rose-700' : 'bg-slate-50 text-slate-600',
    href: `/${role}/lead-analytics?tab=ALERTS`,
  };
  // The Manager watches cost and approvals; the Executive watches their own work.
  const metrics: Metric[] = lead
    ? [
        leadsToday,
        {
          label: 'Cost per lead · this month',
          value: rupees(k.cost_per_lead),
          helper:
            k.cost_per_lead === null
              ? 'No ad leads matched yet'
              : 'Ad spend ÷ leads from those ads',
          icon: IndianRupee,
          tone: 'bg-teal-50 text-teal-700',
          href: `/${role}/ads`,
        },
        {
          label: 'Ad spend · this month',
          value: rupees(k.ad_spend_month),
          helper: k.ad_spend_month === null ? 'No ad account read yet' : 'Meta and Google',
          icon: IndianRupee,
          tone: 'bg-emerald-50 text-emerald-700',
          href: `/${role}/ads`,
        },
        {
          label: 'Waiting for you',
          value: whole(k.approvals_waiting),
          helper: k.approvals_waiting ? 'Posts and sends to approve' : 'Nothing to approve',
          icon: BadgeCheck,
          tone: k.approvals_waiting ? 'bg-amber-50 text-amber-700' : 'bg-slate-50 text-slate-600',
          href: `/${role}/approvals`,
        },
        {
          label: 'Scheduled · next 7 days',
          value: whole(k.scheduled_this_week),
          helper: 'Posts on the calendar',
          icon: CalendarClock,
          tone: 'bg-violet-50 text-violet-700',
          href: `/${role}/content-planner`,
        },
        quietSources,
      ]
    : [
        {
          label: 'My drafts',
          value: whole(k.my_drafts),
          helper: 'Not sent for approval yet',
          icon: FileText,
          tone: 'bg-slate-50 text-slate-700',
          href: `/${role}/content-planner`,
        },
        {
          label: 'Waiting for the Manager',
          value: whole(k.my_waiting),
          helper: 'Your posts and sends',
          icon: BadgeCheck,
          tone: k.my_waiting ? 'bg-amber-50 text-amber-700' : 'bg-slate-50 text-slate-600',
          href: `/${role}/approvals?view=MINE`,
        },
        {
          label: 'Sent back to me',
          value: whole(k.sent_back),
          helper: k.sent_back ? 'Read the reason, edit, send again' : 'Nothing sent back',
          icon: Undo2,
          tone: k.sent_back ? 'bg-rose-50 text-rose-700' : 'bg-slate-50 text-slate-600',
          href: `/${role}/content-planner`,
        },
        {
          label: 'My posts · next 7 days',
          value: whole(k.my_next_7_days),
          helper: 'Approved or waiting',
          icon: CalendarClock,
          tone: 'bg-violet-50 text-violet-700',
          href: `/${role}/content-planner`,
        },
        leadsToday,
        quietSources,
      ];
  // The Executive's sent-back posts first; the Manager's approvals first (the read's order).
  const attention = lead
    ? data.attention
    : [...data.attention].sort(
        (a, b) => Number(b.kind === 'REJECTED') - Number(a.kind === 'REJECTED'),
      );
  const open = (row: MarketingDashboard['attention'][number]) => {
    if (row.kind === 'APPROVAL')
      router.push(
        row.resource_kind === 'POST_GROUP' && row.resource_id
          ? `/${role}/content-planner?group=${row.resource_id}`
          : row.resource_kind === 'BULK_CAMPAIGN' && row.resource_id
            ? `/${role}/bulk-campaigns?campaign=${row.resource_id}`
            : `/${role}/approvals`,
      );
    else if (row.kind === 'COMMENT') router.push(`/${role}/comments?comment=${row.id}`);
    else if (row.kind === 'QUIET_SOURCE') router.push(`/${role}/lead-analytics?tab=ALERTS`);
    else if (row.resource_id) router.push(`/${role}/content-planner?group=${row.resource_id}`);
  };
  const share = data.source_share.length ? data.source_share : data.source_share_30d;
  const shareTotal = share.reduce((sum, row) => sum + row.value, 0);
  const shareMax = Math.max(1, ...share.map((row) => row.value));
  const sourcePalette = [
    '#2563eb',
    '#0ea5e9',
    '#14b8a6',
    '#f59e0b',
    '#ef4444',
    '#8b5cf6',
    '#22c55e',
    '#ec4899',
  ];
  const sourceColors = share.map((_, index) => sourcePalette[index % sourcePalette.length]);
  const dates = data.leads_by_day.dates;
  const quiet = data.leads_by_day.series.every((series) =>
    series.values.every((value) => value === 0),
  );
  const totalAdSpend = data.spend_vs_leads.reduce((sum, row) => sum + row.value, 0);
  const totalAdLeads = data.spend_vs_leads.reduce((sum, row) => sum + (row.secondary ?? 0), 0);
  const attentionBadge: Record<
    MarketingDashboard['attention'][number]['kind'],
    { label: string; variant: 'warning' | 'rose' | 'secondary' | 'info' }
  > = {
    APPROVAL: { label: 'Approval', variant: 'warning' },
    QUIET_SOURCE: { label: 'Quiet source', variant: 'rose' },
    FAILED_POST: { label: 'Failed', variant: 'rose' },
    REJECTED: { label: 'Sent back', variant: 'rose' },
    COMMENT: { label: 'Negative', variant: 'rose' },
  };
  return (
    <PageShell>
      {header}
      <KpiGrid metrics={metrics} />
      <NextSevenDays role={role} />
      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title="Needs action now"
          description={
            lead
              ? 'Approvals and negative comments first, then quiet sources and failed posts'
              : 'Sent back to you first, then negative comments, quiet sources and failed posts'
          }
          className="min-w-0 xl:col-span-4"
          actionHref={`/${role}/approvals`}
          actionLabel="Approvals"
          flush
        >
          {attention.length === 0 ? (
            <EmptyState
              bare
              title="Nothing needs action"
              description="Every post and send is moving."
            />
          ) : (
            <ul className="max-h-80 divide-y divide-slate-100 overflow-y-auto">
              {attention.map((row) => (
                <li
                  key={`${row.kind}:${row.id}`}
                  className="flex items-center gap-3 px-4 py-2.5 hover:bg-slate-50/80"
                >
                  {row.kind === 'APPROVAL' ? (
                    <PostPicture
                      url={row.picture_file_id ? pictures.data?.[row.picture_file_id] : null}
                      size={40}
                      label={row.title}
                    />
                  ) : null}
                  <button
                    type="button"
                    onClick={() => open(row)}
                    className="min-w-0 flex-1 text-left"
                  >
                    <span className="flex items-center gap-2">
                      <span
                        className="truncate text-sm font-medium text-heading hover:underline"
                        title={row.title}
                      >
                        {row.title}
                      </span>
                      <Badge
                        variant={attentionBadge[row.kind].variant}
                        className="shrink-0 rounded px-1.5 py-0 text-[11px]"
                      >
                        {attentionBadge[row.kind].label}
                      </Badge>
                    </span>
                    <span
                      className={cn(
                        'mt-0.5 block truncate text-xs',
                        row.kind === 'APPROVAL'
                          ? 'text-amber-700'
                          : row.kind === 'QUIET_SOURCE' ||
                              row.kind === 'FAILED_POST' ||
                              row.kind === 'COMMENT' ||
                              row.kind === 'REJECTED'
                            ? 'text-rose-700'
                            : 'text-muted-foreground',
                      )}
                      title={row.label}
                    >
                      {row.label} · {dateTime(row.when)}
                    </span>
                  </button>
                  {row.kind === 'APPROVAL' && lead ? (
                    <Button
                      size="sm"
                      disabled={decide.isPending}
                      onClick={() =>
                        decide.mutate({ approvalId: row.id, approve: true, note: null })
                      }
                      aria-label={`Approve ${row.title}`}
                    >
                      Approve
                    </Button>
                  ) : (
                    <Button size="sm" variant="outline" onClick={() => open(row)}>
                      {row.kind === 'REJECTED' ? 'Edit' : 'Open'}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </SectionCard>
        <SectionCard
          title="Leads by source"
          description={
            data.source_share.length ? 'This month' : 'Last 30 days (none yet this month)'
          }
          className="min-w-0 xl:col-span-4"
          action={
            shareTotal > 0 ? (
              <span className="text-xs font-semibold tabular-nums text-heading">
                Total {whole(shareTotal)}
              </span>
            ) : undefined
          }
        >
          {share.length === 0 ? (
            <EmptyState
              bare
              title="No leads in the last 30 days"
              description="Shares appear with the first lead."
            />
          ) : (
            <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[150px_minmax(0,1fr)]">
              <EChart
                kind="donut"
                className="h-40"
                hideLegend
                colors={sourceColors}
                data={share.map((row) => ({ name: row.name, value: row.value }))}
              />
              <ul className="space-y-2 text-xs">
                {share.slice(0, 6).map((row, index) => (
                  <li key={row.name} className="space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex min-w-0 items-center gap-2 text-heading">
                        <span
                          className="size-2 shrink-0 rounded-full"
                          style={{ backgroundColor: sourceColors[index] }}
                        />
                        <span className="truncate font-medium" title={row.name}>
                          {row.name}
                        </span>
                      </span>
                      <span className="shrink-0 tabular-nums text-muted-foreground">
                        <span className="font-medium text-heading">{whole(row.value)}</span> ·{' '}
                        {shareTotal ? Math.round((row.value / shareTotal) * 100) : 0}%
                      </span>
                    </div>
                    <Progress
                      className="h-1 bg-slate-100"
                      value={Math.min(Math.round((row.value / shareMax) * 100), 100)}
                    />
                  </li>
                ))}
              </ul>
            </div>
          )}
        </SectionCard>
        <SectionCard
          title="Ad spend and leads"
          description="This month, by ad platform"
          className="min-w-0 xl:col-span-4"
          actionHref={`/${role}/ads`}
          actionLabel="Ads"
          flush
        >
          {data.spend_vs_leads.length === 0 ? (
            <EmptyState
              bare
              title="No ad spend read yet"
              description="Meta and Google spend shows here once an ad account is connected and read."
            />
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-100 bg-slate-50 text-[11px] uppercase tracking-wide text-heading-soft">
                  <th className="px-4 py-2 text-left font-semibold">Platform</th>
                  <th className="px-2 py-2 text-right font-semibold">Spend</th>
                  <th className="px-2 py-2 text-right font-semibold">CRM leads</th>
                  <th className="px-4 py-2 text-right font-semibold">Per lead</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {data.spend_vs_leads.map((row) => (
                  <tr key={row.name}>
                    <td className="px-4 py-2.5 font-medium text-heading">{row.name}</td>
                    <td className="px-2 py-2.5 text-right tabular-nums">{rupees(row.value)}</td>
                    <td className="px-2 py-2.5 text-right tabular-nums">
                      {whole(row.secondary ?? 0)}
                    </td>
                    <td className="px-4 py-2.5 text-right tabular-nums">
                      {row.secondary ? rupees(row.value / row.secondary) : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
              {data.spend_vs_leads.length > 1 ? (
                <tfoot>
                  <tr className="border-t border-slate-200 font-semibold text-heading">
                    <td className="px-4 py-2.5">Total</td>
                    <td className="px-2 py-2.5 text-right tabular-nums">{rupees(totalAdSpend)}</td>
                    <td className="px-2 py-2.5 text-right tabular-nums">{whole(totalAdLeads)}</td>
                    <td className="px-4 py-2.5 text-right tabular-nums">
                      {totalAdLeads ? rupees(totalAdSpend / totalAdLeads) : '—'}
                    </td>
                  </tr>
                </tfoot>
              ) : null}
            </table>
          )}
          {data.spend_vs_leads.length && !totalAdLeads ? (
            <p className="border-t border-slate-100 px-4 py-2.5 text-xs text-muted-foreground">
              No CRM lead named an ad campaign yet, so cost per lead can&apos;t be worked out.
            </p>
          ) : null}
        </SectionCard>
      </div>
      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title="Leads by day"
          description="Last 30 days, stacked by source (the six busiest; the rest as Other)"
          className="min-w-0 xl:col-span-12"
          actionHref={`/${role}/lead-analytics`}
          actionLabel="Lead Analytics"
        >
          {quiet ? (
            <EmptyState
              bare
              title="No leads in the last 30 days"
              description="New leads show here as they arrive."
            />
          ) : (
            <EChart
              kind="bar"
              stacked
              className="h-64"
              data={dates.map((date) => ({ name: formatDayMonth(date), value: 0 }))}
              series={data.leads_by_day.series.map((series) => ({
                name: series.source,
                values: series.values,
              }))}
            />
          )}
        </SectionCard>
      </div>
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <CalendarDays className="size-3.5" />
        Leads are counted in India time for your branches. Cost per lead divides ad spend by the
        leads those ads brought.
      </p>
    </PageShell>
  );
}

/** What goes out in the next seven days, as a strip of days (owner review 2026-12-17). */
function NextSevenDays({ role }: { role: string }) {
  const session = useWorkspaceSession();
  const router = useRouter();
  const from = istDate();
  const to = istDate(6);
  const calendar = useQuery({
    queryKey: ['marketing-desk', 'calendar', ...workspaceQueryScope(session), from, to],
    queryFn: ({ signal }) => fetchContentCalendar({ from, to }, signal),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const days = Array.from({ length: 7 }, (_, index) => istDate(index));
  const items = (calendar.data?.items ?? []).filter((item) => item.kind !== 'OCCASION');
  const dayOf = (at: string) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(at));
  return (
    <SectionCard
      title="Going out in the next 7 days"
      description="Posts and bulk sends on the calendar"
      actionHref={`/${role}/content-planner`}
      actionLabel="Content Planner"
    >
      {calendar.isPending ? (
        <Skeleton className="h-28 rounded-lg" />
      ) : (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-7">
          {days.map((day, index) => {
            const dayItems = items.filter((item) => dayOf(item.at) === day);
            const isToday = index === 0;
            return (
              <div
                key={day}
                className={cn(
                  'min-h-24 rounded-lg border p-2',
                  isToday ? 'border-blue-200 bg-blue-50/40' : 'border-slate-200/90 bg-slate-50/50',
                )}
              >
                <div className="mb-1.5 flex items-center justify-between gap-1">
                  <p className="text-xs font-semibold text-heading-soft">
                    {new Date(`${day}T00:00:00+05:30`).toLocaleDateString('en-IN', {
                      weekday: 'short',
                      day: 'numeric',
                      timeZone: 'Asia/Kolkata',
                    })}
                  </p>
                  {isToday ? (
                    <Badge variant="info" className="rounded px-1.5 py-0 text-[11px]">
                      Today
                    </Badge>
                  ) : null}
                </div>
                {dayItems.length === 0 ? (
                  <button
                    type="button"
                    onClick={() => router.push(`/${role}/content-planner?new=post&day=${day}`)}
                    className="text-xs text-slate-400 hover:text-blue-700"
                  >
                    + Plan a post
                  </button>
                ) : (
                  <ul className="space-y-1">
                    {dayItems.slice(0, 3).map((item) => (
                      <li key={`${item.kind}:${item.id}`}>
                        <button
                          type="button"
                          onClick={() =>
                            router.push(
                              item.kind === 'BULK'
                                ? `/${role}/bulk-campaigns?campaign=${item.id}`
                                : `/${role}/content-planner?group=${item.id}`,
                            )
                          }
                          className="block w-full truncate rounded border border-slate-200 bg-white px-1.5 py-1 text-left text-xs hover:bg-slate-50"
                          title={item.title}
                        >
                          <span className="block truncate font-medium text-heading">
                            {item.title}
                          </span>
                          <span className="block truncate text-muted-foreground">
                            {planStatusLabels[item.status ?? ''] ?? item.status}
                          </span>
                        </button>
                      </li>
                    ))}
                    {dayItems.length > 3 ? (
                      <li className="text-xs text-muted-foreground">+{dayItems.length - 3} more</li>
                    ) : null}
                  </ul>
                )}
              </div>
            );
          })}
        </div>
      )}
    </SectionCard>
  );
}
