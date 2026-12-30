'use client';

import { useQuery } from '@tanstack/react-query';
import {
  Building2,
  CalendarCheck,
  Cable,
  Coins,
  Inbox,
  Network,
  ShieldCheck,
  UserCheck,
  UsersRound,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { EChart } from '@/components/charts/e-chart';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { AttentionList } from '@/components/shared/attention-list';
import { KpiGrid, kpiGridColumns } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Meter, ScoreRing } from '@/components/shared/meter';
import { Progress } from '@/components/ui/progress';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { roleHasNavigationSlug } from '@/config/navigation';
import type { RoleKey } from '@/config/navigation/types';
import type { Metric, PageSpec } from '@/lib/domain';
import { formatDayMonth, formatNumber } from '@/lib/format';
import {
  DASHBOARD_QUERY_GC_TIME_MS,
  DASHBOARD_QUERY_STALE_TIME_MS,
} from '@/lib/query/cache-policy';
import { cn } from '@/lib/utils';
import { fetchWorkWithoutOwner, workWithoutOwnerKey } from './users/handover-api';
import { SetupChecklistCard } from './setup-checklist-card';
import { adminOverviewKey, fetchAdminOverview, type AdminOverview } from './admin-overview-api';

function pageHref(role: RoleKey, slug: string, query = '') {
  return roleHasNavigationSlug(role, slug) ? `/${role}/${slug}${query}` : undefined;
}

/**
 * Five headline numbers. Everything that is a ratio (MFA, integrations, branches with a team)
 * is drawn as a meter in Setup health instead of another tile.
 */
function metrics(data: AdminOverview, role: RoleKey): Metric[] {
  const { kpis } = data;
  const branchesHref = pageHref(role, 'branches');
  const list: Metric[] = [
    {
      label: 'Branches',
      value: formatNumber(kpis.branches),
      helper: `${formatNumber(kpis.active_branches)} active`,
      icon: Building2,
      tone: 'bg-blue-50 text-blue-600',
      href: branchesHref,
    },
    {
      label: 'Users',
      value: formatNumber(kpis.users),
      helper: `${formatNumber(kpis.sales_users)} sales · ${formatNumber(kpis.operational_users)} operations`,
      icon: UsersRound,
      tone: 'bg-violet-50 text-violet-600',
      href: pageHref(role, 'users'),
    },
    {
      label: 'Leads today',
      value: formatNumber(kpis.leads_today),
      helper: 'Created since midnight',
      icon: Inbox,
      tone: 'bg-teal-50 text-teal-600',
    },
    {
      label: 'Bookings this month',
      value: formatNumber(kpis.bookings_this_month),
      helper: 'Across your branches',
      icon: CalendarCheck,
      tone: 'bg-emerald-50 text-emerald-600',
    },
  ];
  // The Credits wallet is tenant-wide, so a branch-scoped administrator has none to read.
  if (data.organization_wide && kpis.credits_remaining !== null)
    list.push({
      label: 'Credits remaining',
      value: formatNumber(kpis.credits_remaining),
      helper:
        kpis.credits_remaining < kpis.low_credit_threshold
          ? `Below the ${formatNumber(kpis.low_credit_threshold)} low-balance line`
          : 'AI, platform email and tracking',
      icon: Coins,
      tone:
        kpis.credits_remaining < kpis.low_credit_threshold
          ? 'bg-rose-50 text-rose-600'
          : 'bg-amber-50 text-amber-600',
      href: pageHref(role, 'ai-usage'),
    });
  return list;
}

type HealthMeter = {
  label: string;
  part: number;
  whole: number;
  icon: typeof ShieldCheck;
  href?: string;
  detail: string;
  /** A dealership must have at least one, so none at all counts as 0%, not as "nothing to check". */
  needed?: boolean;
};

/** Each meter is "how much of this is set up right"; the ring is their average. */
function healthMeters(data: AdminOverview, role: RoleKey): HealthMeter[] {
  const { kpis } = data;
  const mfaEnrolled = Math.max(0, kpis.mfa_required_users - kpis.mfa_not_enrolled);
  const meters: HealthMeter[] = [
    {
      label: 'Users active',
      part: kpis.active_users,
      whole: kpis.users,
      icon: UserCheck,
      href: pageHref(role, 'users'),
      detail: kpis.inactive_users
        ? `${plural(kpis.inactive_users, 'user')} disabled`
        : 'Nobody is disabled',
    },
    {
      label: 'MFA set up',
      part: mfaEnrolled,
      whole: kpis.mfa_required_users,
      icon: ShieldCheck,
      href: pageHref(role, 'users', '?status=mfa-not-enrolled'),
      detail: kpis.mfa_not_enrolled
        ? `${plural(kpis.mfa_not_enrolled, 'user')} still to scan the QR code`
        : 'Everyone who needs an authenticator has one',
    },
    {
      label: 'Branches with a team',
      part: Math.max(0, kpis.active_branches - kpis.branches_without_team),
      whole: kpis.active_branches,
      icon: Network,
      href: pageHref(role, 'teams'),
      needed: true,
      detail: kpis.branches_without_team
        ? 'Leads routed to a branch without a team wait unassigned'
        : kpis.active_branches
          ? 'Every active branch can receive leads'
          : 'No branch added yet',
    },
  ];
  if (data.organization_wide)
    meters.push({
      label: 'Integrations healthy',
      part: Math.max(0, kpis.integrations_connected - kpis.integration_issues),
      whole: kpis.integrations_connected,
      icon: Cable,
      href: pageHref(role, 'integrations'),
      needed: true,
      detail: kpis.integrations_connected
        ? kpis.integration_issues
          ? `${plural(kpis.integration_issues, 'connection')} reporting errors`
          : 'All connections are working'
        : 'No lead source connected yet',
    });
  return meters;
}

function plural(count: number, one: string, many = `${one}s`) {
  return `${formatNumber(count)} ${count === 1 ? one : many}`;
}

function attention(
  data: AdminOverview,
  role: RoleKey,
  withoutOwner: { leads: number; other: number; people: unknown[] } | undefined,
) {
  const { kpis } = data;
  const items = [];
  if (kpis.integration_issues)
    items.push({
      title: `${plural(kpis.integration_issues, 'integration')} need attention`,
      detail: 'A provider connection failed, disconnected or reported an error.',
      severity: 'high' as const,
      href: pageHref(role, 'integrations'),
    });
  if (withoutOwner?.people.length)
    items.push({
      title: `${plural(withoutOwner.leads + withoutOwner.other, 'open item')} without a working owner`,
      detail: `${plural(withoutOwner.people.length, 'person is', 'people are')} disabled or left the team. Hand their work over from Users.`,
      severity: 'high' as const,
      href: pageHref(role, 'users'),
    });
  if (kpis.lead_mapping_errors_7d)
    items.push({
      title: `${plural(kpis.lead_mapping_errors_7d, 'incoming event')} could not be mapped or failed`,
      detail:
        'Provider events from the last 7 days that did not become leads. Check field mapping.',
      severity: 'high' as const,
      href: pageHref(role, 'system-health'),
    });
  if (kpis.locked_users)
    items.push({
      title: `${plural(kpis.locked_users, 'user')} locked out`,
      detail: 'Repeated failed sign-ins locked these accounts. Clear the lock from Users.',
      severity: 'high' as const,
      href: pageHref(role, 'users', '?status=locked'),
    });
  if (kpis.mfa_not_enrolled)
    items.push({
      title: `${plural(kpis.mfa_not_enrolled, 'user')} must enable MFA`,
      detail: 'Their role requires TOTP and they have not enrolled an authenticator yet.',
      severity: 'medium' as const,
      href: pageHref(role, 'users', '?status=mfa-not-enrolled'),
    });
  if (kpis.credits_remaining !== null && kpis.credits_remaining < kpis.low_credit_threshold)
    items.push({
      title: `Credits are low (${formatNumber(kpis.credits_remaining)} left)`,
      detail:
        'AI features and platform email stop when the wallet is empty. Ask Go Digital Marketing to top up.',
      severity: kpis.credits_remaining <= 0 ? ('high' as const) : ('medium' as const),
      href: pageHref(role, 'ai-usage'),
    });
  if (kpis.stale_unassigned_leads)
    items.push({
      title: `${plural(kpis.stale_unassigned_leads, 'lead')} unassigned for over an hour`,
      detail: 'Check team assignment modes and that each team has eligible, active members.',
      severity: 'medium' as const,
      href: pageHref(role, 'lead-assignment-settings') ?? pageHref(role, 'teams'),
    });
  if (kpis.branches_without_team)
    items.push({
      title: `${plural(kpis.branches_without_team, 'active branch', 'active branches')} without a team`,
      detail: 'Leads routed to a branch with no team wait in the unassigned queue.',
      severity: 'medium' as const,
      href: pageHref(role, 'teams'),
    });
  if (kpis.branches > kpis.active_branches)
    items.push({
      title: `${plural(kpis.branches - kpis.active_branches, 'branch is', 'branches are')} inactive`,
      detail: 'Inactive branches receive no leads and their users cannot be assigned work.',
      severity: 'low' as const,
      href: pageHref(role, 'branches'),
    });
  if (data.organization_wide && kpis.integrations_connected === 0)
    items.push({
      title: 'No lead source is connected',
      detail: 'Connect Meta, the website form or a portal so leads arrive without manual entry.',
      severity: 'medium' as const,
      href: pageHref(role, 'integrations'),
    });
  return items;
}

/**
 * The Client Admin and System Administrator home (PRD 54.6 §7-11, 54.8 §6-9):
 * how the dealership is set up and what needs an administrator, read from
 * get_admin_overview within the caller's user.manage scope.
 */
// PRD 54.6 §8: the sales hierarchy by role, every department role as one
// "Operational users" slice. Twenty role slices read as slivers.
const salesRoleGroups: Array<[RegExp, string]> = [
  [/telecaller|bdc/i, 'Telecaller'],
  [/sales consultant/i, 'Sales Consultant'],
  [/team manager/i, 'Team Manager'],
  [/showroom manager|sales manager/i, 'Sales Manager'],
  [/\bgm\b|general manager/i, 'GM'],
  [/system admin/i, 'System Administrator'],
  [/client admin|business owner/i, 'Administration'],
];

function roleGroups(roles: Array<{ name: string; value: number }>) {
  const totals = new Map<string, number>();
  for (const role of roles) {
    const group =
      salesRoleGroups.find(([pattern]) => pattern.test(role.name))?.[1] ?? 'Operational users';
    totals.set(group, (totals.get(group) ?? 0) + role.value);
  }
  return [...totals].map(([name, value]) => ({ name, value })).sort((a, b) => b.value - a.value);
}

export function AdminDashboard({ spec, role }: { spec: PageSpec; role: RoleKey }) {
  const session = useWorkspaceSession();
  const query = useQuery({
    queryKey: [...adminOverviewKey, ...workspaceQueryScope(session)],
    queryFn: ({ signal }) => fetchAdminOverview(signal),
    staleTime: DASHBOARD_QUERY_STALE_TIME_MS,
    gcTime: DASHBOARD_QUERY_GC_TIME_MS,
  });
  const header = <PageHeader spec={{ ...spec, primaryAction: undefined }} />;

  if (query.isPending)
    return (
      <PageShell>
        {header}
        <div className={cn('grid gap-2.5', kpiGridColumns(5))}>
          {Array.from({ length: 5 }, (_, index) => (
            <Skeleton key={index} className="h-[104px] rounded-xl" />
          ))}
        </div>
        <div className="grid gap-4 xl:grid-cols-12">
          <Skeleton className="h-[320px] rounded-xl min-w-0 xl:col-span-5" />
          <Skeleton className="h-[320px] rounded-xl min-w-0 xl:col-span-7" />
        </div>
      </PageShell>
    );
  if (query.isError || !query.data)
    return (
      <PageShell>
        {header}
        <ErrorState
          title="The administration overview is unavailable"
          description="It needs an active Client Admin or System Administrator assignment with user management."
          reference="GDM-ADMIN-OVERVIEW"
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      </PageShell>
    );

  const data = query.data;
  return <AdminDashboardView data={data} role={role} header={header} />;
}

const activitySeries = [
  { key: 'leads', label: 'Leads', color: '#14b8a6' },
  { key: 'bookings', label: 'Bookings', color: '#22c55e' },
  { key: 'active_users', label: 'Active users', color: '#2563eb' },
  { key: 'integration_events', label: 'Integration events', color: '#8b5cf6' },
] as const;
type ActivityKey = (typeof activitySeries)[number]['key'];

function AdminDashboardView({
  data,
  role,
  header,
}: {
  data: AdminOverview;
  role: RoleKey;
  header: ReactNode;
}) {
  const [series, setSeries] = useState<ActivityKey>('leads');
  const session = useWorkspaceSession();
  const withoutOwner = useQuery({
    queryKey: [...workWithoutOwnerKey, ...workspaceQueryScope(session)],
    queryFn: ({ signal }) => fetchWorkWithoutOwner(signal),
    staleTime: 60_000,
  });
  const meters = healthMeters(data, role);
  const scored = meters.filter((meter) => meter.whole > 0 || meter.needed);
  const score = scored.length
    ? (scored.reduce((sum, meter) => sum + (meter.whole ? meter.part / meter.whole : 0), 0) /
        scored.length) *
      100
    : 100;
  const visibleSeries = activitySeries.filter(
    (entry) => data.organization_wide || entry.key !== 'integration_events',
  );
  const current = visibleSeries.find((entry) => entry.key === series) ?? visibleSeries[0]!;
  const total = (key: ActivityKey) => data.activity_30d.reduce((sum, day) => sum + day[key], 0);
  const branchRows = data.branches.map((branch) => {
    const overview = data.branch_overview.find((row) => row.name === branch.name);
    return {
      name: branch.name,
      users: branch.value,
      leads: overview?.leads ?? 0,
      bookings: overview?.bookings ?? 0,
    };
  });
  const most = {
    users: Math.max(1, ...branchRows.map((row) => row.users)),
    leads: Math.max(1, ...branchRows.map((row) => row.leads)),
    bookings: Math.max(1, ...branchRows.map((row) => row.bookings)),
  };

  return (
    <PageShell>
      {header}
      <SetupChecklistCard role={role} />
      <KpiGrid metrics={metrics(data, role)} />
      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title="Setup health"
          description="How much of the dealership is set up right. Open a bar to fix it."
          className="min-w-0 xl:col-span-5"
        >
          <div className="flex flex-col gap-5 sm:flex-row sm:items-center">
            <div className="flex justify-center sm:block">
              <ScoreRing score={score} label="Setup score" />
            </div>
            <div className="min-w-0 flex-1 space-y-1">
              {meters.map((meter) => (
                <Meter
                  key={meter.label}
                  label={meter.label}
                  part={meter.part}
                  whole={meter.whole}
                  icon={meter.icon}
                  href={meter.href}
                  detail={meter.detail}
                />
              ))}
            </div>
          </div>
        </SectionCard>
        <AttentionList
          items={attention(data, role, withoutOwner.data)}
          className="min-w-0 xl:col-span-7"
        />
      </div>
      <SectionCard
        title="Activity, last 30 days"
        description="Pick what to see. Each line has its own scale, so a busy day does not flatten the rest."
        action={
          <Tabs value={current.key} onValueChange={(value) => setSeries(value as ActivityKey)}>
            <TabsList className="h-auto flex-wrap">
              {visibleSeries.map((entry) => (
                <TabsTrigger key={entry.key} value={entry.key} className="gap-1.5">
                  <span className="size-2 rounded-full" style={{ background: entry.color }} />
                  {entry.label}
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {formatNumber(total(entry.key))}
                  </span>
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        }
      >
        <EChart
          kind="line"
          data={data.activity_30d.map((day) => ({ name: formatDayMonth(day.date), value: 0 }))}
          series={[
            { name: current.label, values: data.activity_30d.map((day) => day[current.key]) },
          ]}
          colors={[current.color]}
          className="h-[280px]"
        />
      </SectionCard>
      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title="Users by role"
          description="Active users, by their highest role"
          className="min-w-0 xl:col-span-5"
          actionHref={pageHref(role, 'users')}
          actionLabel="Users"
        >
          {(() => {
            const grouped = roleGroups(data.roles);
            if (!grouped.length) return <EmptyState bare title="No users in your scope yet" />;
            const rolePalette = [
              '#2563eb',
              '#0ea5e9',
              '#14b8a6',
              '#f59e0b',
              '#8b5cf6',
              '#ef4444',
              '#22c55e',
            ];
            const roleColors = grouped.map((_, index) => rolePalette[index % rolePalette.length]);
            const totalUsers = grouped.reduce((sum, item) => sum + item.value, 0);
            const maxGroup = Math.max(1, ...grouped.map((item) => item.value));
            return (
              <div>
                <EChart
                  kind="donut"
                  hideLegend
                  colors={roleColors}
                  data={roleGroups(data.roles)}
                  className="h-[195px]"
                />
                <ul className="mt-3 space-y-2 border-t border-slate-100 pt-3">
                  {grouped.map((item, index) => (
                    <li key={item.name} className="space-y-1 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex min-w-0 items-center gap-2 text-heading">
                          <span
                            className="size-2 shrink-0 rounded-full"
                            style={{ backgroundColor: roleColors[index] }}
                          />
                          <span className="truncate font-medium">{item.name}</span>
                        </span>
                        <span className="shrink-0 tabular-nums text-muted-foreground">
                          <span className="font-medium text-heading">
                            {formatNumber(item.value)}
                          </span>{' '}
                          · {totalUsers ? Math.round((item.value / totalUsers) * 100) : 0}%
                        </span>
                      </div>
                      <Progress
                        className="h-1 bg-slate-100"
                        value={Math.min(Math.round((item.value / maxGroup) * 100), 100)}
                      />
                    </li>
                  ))}
                </ul>
              </div>
            );
          })()}
        </SectionCard>
        <SectionCard
          title="Branches side by side"
          description="Users, and leads and bookings in the last 30 days. The longest bar is the busiest branch."
          className="min-w-0 xl:col-span-7"
          actionHref={pageHref(role, 'branches') ?? undefined}
          actionLabel="Branches"
        >
          {branchRows.length ? (
            <div className="divide-y">
              {branchRows.map((row) => (
                <div
                  key={row.name}
                  className="grid gap-2 py-3 first:pt-0 last:pb-0 sm:grid-cols-[11rem_1fr]"
                >
                  <p className="line-clamp-2 text-sm font-medium" title={row.name}>
                    {row.name}
                  </p>
                  <div className="space-y-1.5">
                    {(
                      [
                        ['Users', row.users, most.users, 'bg-blue-500'],
                        ['Leads', row.leads, most.leads, 'bg-teal-500'],
                        ['Bookings', row.bookings, most.bookings, 'bg-emerald-500'],
                      ] as const
                    ).map(([label, value, max, color]) => (
                      <div
                        key={label}
                        className="grid grid-cols-[4.5rem_1fr_4rem] items-center gap-2 text-xs"
                      >
                        <span className="text-muted-foreground">{label}</span>
                        <Progress
                          value={(value / max) * 100}
                          className="h-1.5"
                          indicatorClassName={color}
                          aria-label={`${row.name} ${label}`}
                        />
                        <span className="text-right font-medium tabular-nums">
                          {formatNumber(value)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <EmptyState bare title="No branches in your scope yet" />
          )}
        </SectionCard>
      </div>
    </PageShell>
  );
}
