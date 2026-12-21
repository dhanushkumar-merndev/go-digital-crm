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
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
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
        <div className="grid grid-cols-2 gap-2.5 xl:grid-cols-4">
          {Array.from({ length: 8 }, (_, index) => (
            <Skeleton key={index} className="h-[118px] rounded-xl" />
          ))}
        </div>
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
    else if (row.kind === 'QUIET_SOURCE') router.push(`/${role}/lead-analytics?tab=ALERTS`);
    else if (row.resource_id) router.push(`/${role}/content-planner?group=${row.resource_id}`);
  };
  const share = data.source_share.length ? data.source_share : data.source_share_30d;
  const shareTotal = share.reduce((sum, row) => sum + row.value, 0);
  const dates = data.leads_by_day.dates;
  const quiet = data.leads_by_day.series.every((series) =>
    series.values.every((value) => value === 0),
  );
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
              ? 'Approvals first, then quiet sources and posts that did not go out'
              : 'Sent back to you first, then quiet sources and posts that did not go out'
          }
          className="xl:col-span-5"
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
            <ul className="divide-y divide-slate-100">
              {attention.map((row) => (
                <li key={`${row.kind}:${row.id}`} className="flex items-center gap-3 px-4 py-2.5">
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
                    className="min-w-0 flex-1 text-left hover:underline"
                  >
                    <span
                      className="block truncate text-sm font-medium text-heading"
                      title={row.title}
                    >
                      {row.title}
                    </span>
                    <span
                      className={cn(
                        'block truncate text-xs',
                        row.kind === 'APPROVAL'
                          ? 'text-amber-700'
                          : row.kind === 'QUIET_SOURCE' ||
                              row.kind === 'FAILED_POST' ||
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
          title="Leads by day"
          description="Last 30 days, the six busiest sources"
          className="xl:col-span-7"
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
              kind="line"
              className="h-72"
              data={dates.map((date) => ({ name: formatDayMonth(date), value: 0 }))}
              series={data.leads_by_day.series.map((series) => ({
                name: series.source,
                values: series.values,
              }))}
            />
          )}
        </SectionCard>
      </div>
      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title="Leads by source"
          description={
            data.source_share.length ? 'This month' : 'Last 30 days (none yet this month)'
          }
          className="xl:col-span-5"
        >
          {share.length === 0 ? (
            <EmptyState
              bare
              title="No leads in the last 30 days"
              description="Shares appear with the first lead."
            />
          ) : (
            <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-center gap-3">
              <EChart
                kind="donut"
                className="h-56"
                hideLegend
                data={share.map((row) => ({ name: row.name, value: row.value }))}
              />
              <ul className="space-y-1.5 text-xs">
                {share.slice(0, 8).map((row) => (
                  <li key={row.name} className="flex justify-between gap-2">
                    <span className="truncate text-heading-soft" title={row.name}>
                      {row.name}
                    </span>
                    <span className="shrink-0 tabular-nums text-heading">
                      {whole(row.value)} ·{' '}
                      {shareTotal ? Math.round((row.value / shareTotal) * 100) : 0}%
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </SectionCard>
        <SectionCard
          title="Ad spend and leads"
          description="This month, by ad platform"
          className="xl:col-span-7"
          actionHref={`/${role}/ads`}
          actionLabel="Ads"
        >
          {data.spend_vs_leads.length === 0 ? (
            <EmptyState
              bare
              title="No ad spend synced yet"
              description="Meta and Google spend shows here once an ad account is connected and read."
            />
          ) : (
            <EChart
              kind="bar"
              className="h-64"
              data={data.spend_vs_leads.map((row) => ({
                name: row.name,
                value: row.value,
                secondary: row.secondary ?? 0,
              }))}
              seriesNames={['Spend (₹)', 'CRM leads']}
              secondaryAxis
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
        <div className="grid grid-cols-7 gap-2">
          {days.map((day) => {
            const dayItems = items.filter((item) => dayOf(item.at) === day);
            return (
              <div
                key={day}
                className="min-h-24 rounded-lg border border-slate-200/90 bg-slate-50/50 p-2"
              >
                <p className="mb-1.5 text-xs font-semibold text-heading-soft">
                  {new Date(`${day}T00:00:00+05:30`).toLocaleDateString('en-IN', {
                    weekday: 'short',
                    day: 'numeric',
                    timeZone: 'Asia/Kolkata',
                  })}
                </p>
                {dayItems.length === 0 ? (
                  <p className="text-xs text-muted-foreground">Nothing</p>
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
