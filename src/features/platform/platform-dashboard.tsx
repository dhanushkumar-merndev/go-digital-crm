'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  Activity,
  ArrowRight,
  Building2,
  CalendarCheck,
  CheckCircle2,
  ChevronRight,
  CircleAlert,
  Clock3,
  Coins,
  DatabaseBackup,
  Headset,
  KeyRound,
  LockKeyhole,
  Moon,
  PlugZap,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  UserRoundX,
  UsersRound,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { PipelineFunnel } from '@/components/charts/pipeline-funnel';
import { DashboardMoney } from './dashboard-money';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { Meter, ScoreRing, healthTone, type MeterTone } from '@/components/shared/meter';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { PageRefreshButton } from '@/components/shared/page-refresh-button';
import { PerformanceDateRangeSelector } from '@/components/shared/performance-date-range-selector';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { platformLoadError } from './platform-load-error';
import { SectionCard } from '@/components/shared/section-card';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { PlatformDashboardSkeleton } from '@/components/skeletons';
import { Badge } from '@/components/ui/badge';
import { Progress } from '@/components/ui/progress';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Skeleton } from '@/components/ui/skeleton';
import { formatCountdown, useCountdown } from '@/hooks/use-countdown';
import type { Metric, PageSpec } from '@/lib/domain';
import { formatBytes, formatDateTime, formatNumber, humanizeEnum } from '@/lib/format';
import {
  performanceRangeDays,
  performanceRangeForLastDays,
  performanceRangeLabel,
  type PerformanceDateRange,
} from '@/lib/performance-date-range';
import { usePlatformRealtimeInvalidation } from '@/lib/realtime/use-realtime-invalidation';
import { cn } from '@/lib/utils';
import {
  fetchPlatformDashboard,
  fetchPlatformDashboardHealth,
  fetchPlatformDashboardInsights,
  type PlatformDashboardData,
  type PlatformDashboardHealth,
  type PlatformDashboardInsights,
} from './platform-dashboard-api';
import { fetchPlatformLiveMetrics } from './platform-health-workspace-api';

const providerBrandWords: Record<string, string> = {
  brevo: 'Brevo',
  cardekho: 'CarDekho',
  carwale: 'CarWale',
  indiamart: 'IndiaMART',
  justdial: 'Justdial',
  meta: 'Meta',
  msg91: 'MSG91',
  telecmi: 'TeleCMI',
};

function formatProviderName(provider: string) {
  return provider
    .split(/[_\s]+/)
    .filter(Boolean)
    .map((word) => providerBrandWords[word.toLowerCase()] ?? humanizeEnum(word.toUpperCase()))
    .join(' ');
}

function formatPeriodText(range: PerformanceDateRange) {
  const days = performanceRangeDays(range);
  if (days > 3650) return 'All time';
  if (range.from === range.to) {
    return new Date(`${range.from}T00:00:00Z`).toLocaleDateString('en-IN', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC',
    });
  }
  return performanceRangeLabel(range);
}

const toneText: Record<MeterTone, string> = {
  good: 'text-emerald-700',
  warn: 'text-amber-700',
  bad: 'text-rose-700',
  info: 'text-blue-700',
  muted: 'text-muted-foreground',
};
const toneSurface: Record<MeterTone, string> = {
  good: 'bg-emerald-50 text-emerald-700',
  warn: 'bg-amber-50 text-amber-700',
  bad: 'bg-rose-50 text-rose-700',
  info: 'bg-blue-50 text-blue-700',
  muted: 'bg-slate-100 text-slate-600',
};
const toneCardBorder: Record<MeterTone, string> = {
  good: 'border-emerald-200/80 bg-emerald-50/20',
  warn: 'border-amber-200/90 bg-amber-50/30',
  bad: 'border-rose-200/90 bg-rose-50/30',
  info: 'border-blue-200/80 bg-blue-50/25',
  muted: 'border-slate-200/90 bg-slate-50/50',
};

const rankedRowClassName =
  'block rounded-lg px-2 py-1.5 -mx-2 transition-colors hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary';

function platformHeadlineMetrics(data: PlatformDashboardData): Metric[] {
  const { kpis } = data;
  return [
    {
      label: 'Active dealerships',
      value: formatNumber(kpis.active_dealerships),
      helper: `of ${formatNumber(kpis.total_dealerships)} total`,
      icon: Building2,
      tone: 'blue',
      href: '/super-admin/dealerships?status=active',
    },
    {
      label: 'Active users · 30d',
      value: formatNumber(kpis.active_users_30d),
      helper: `of ${formatNumber(kpis.total_users)} users`,
      icon: UsersRound,
      tone: 'violet',
      href: '/super-admin/users-access',
    },
    {
      label: 'Leads today',
      value: formatNumber(kpis.leads_today),
      helper: 'Across all dealerships',
      icon: Sparkles,
      tone: 'cyan',
    },
    {
      label: 'Bookings this month',
      value: formatNumber(kpis.bookings_this_month),
      helper: 'Across all dealerships',
      icon: CalendarCheck,
      tone: 'emerald',
    },
    {
      label: 'Credits used · 30d',
      value: formatNumber(kpis.credits_used_30d),
      helper: '₹1 per credit',
      icon: Coins,
      tone: 'amber',
      href: '/super-admin/credits-usage',
    },
    {
      label: 'Active connections',
      value: formatNumber(kpis.active_integrations),
      helper: kpis.provider_attention
        ? `${formatNumber(kpis.provider_attention)} need attention`
        : 'All connections healthy',
      icon: PlugZap,
      tone: kpis.provider_attention ? 'rose' : 'emerald',
      href: '/super-admin/integrations-providers',
    },
  ];
}

function hoursSince(value: string | null | undefined, now: number) {
  return value ? (now - new Date(value).getTime()) / 3_600_000 : null;
}

// ------------------------------------------------------------------ 1. health score

function PlatformScore({
  kpis,
  insights,
  health,
  now,
}: {
  kpis: PlatformDashboardData['kpis'];
  insights: PlatformDashboardInsights;
  health: PlatformDashboardHealth | undefined;
  now: number;
}) {
  const healthyConnections = Math.max(0, kpis.active_integrations - kpis.provider_attention);
  const jobsDone = insights.jobs_daily.reduce((sum, day) => sum + day.done, 0);
  const jobsFailed = insights.jobs_daily.reduce((sum, day) => sum + day.failed, 0);
  const backupHours = hoursSince(health?.last_backup?.finished_at, now);
  const backupFailed = health?.last_backup?.status.toUpperCase() === 'FAILED';
  const backupScore =
    backupHours === null
      ? 1
      : backupFailed
        ? 0
        : backupHours <= 26
          ? 1
          : backupHours <= 50
            ? 0.6
            : 0.2;
  const parts = [
    kpis.total_dealerships ? kpis.active_dealerships / kpis.total_dealerships : 1,
    kpis.total_users ? kpis.active_users_30d / kpis.total_users : 1,
    kpis.active_integrations ? healthyConnections / kpis.active_integrations : 1,
    jobsDone + jobsFailed ? jobsDone / (jobsDone + jobsFailed) : 1,
    backupScore,
    insights.security.privileged
      ? insights.security.privileged_mfa / insights.security.privileged
      : 1,
  ];
  const score = (parts.reduce((sum, part) => sum + part, 0) / parts.length) * 100;
  const passingChecks = parts.filter((part) => part >= 0.9).length;
  const roundedScore = Math.round(score);
  const scoreBadge =
    roundedScore >= 90
      ? { variant: 'success' as const, label: 'Healthy' }
      : roundedScore >= 60
        ? { variant: 'warning' as const, label: 'Needs attention' }
        : { variant: 'rose' as const, label: 'At risk' };
  return (
    <SectionCard
      title="Platform health"
      description="One score over everything that keeps the platform running. Click a bar to fix it."
      className="min-w-0 xl:col-span-5"
    >
      <div className="grid gap-4 sm:grid-cols-[172px_minmax(0,1fr)] sm:items-start">
        <div className="flex flex-col items-center justify-center gap-2.5 rounded-xl border border-slate-200/80 bg-slate-50/70 p-4 text-center">
          <ScoreRing score={score} label="Health score" size={120} />
          <Badge variant={scoreBadge.variant} className="px-2.5 py-0.5 text-[11px]">
            {scoreBadge.label}
          </Badge>
          <p className="text-[11px] leading-4 text-muted-foreground">
            {passingChecks} of {parts.length} checks at 90%+
          </p>
        </div>
        <div className="min-w-0 space-y-2.5">
          <Meter
            label="Dealerships live"
            part={kpis.active_dealerships}
            whole={kpis.total_dealerships}
            icon={Building2}
            tone={healthTone(kpis.active_dealerships, kpis.total_dealerships)}
            href="/super-admin/dealerships?status=active"
          />
          <Meter
            label="Users active · 30 days"
            part={kpis.active_users_30d}
            whole={kpis.total_users}
            icon={UsersRound}
            tone="info"
            href="/super-admin/users-access"
          />
          <Meter
            label="Connections healthy"
            part={healthyConnections}
            whole={kpis.active_integrations}
            icon={PlugZap}
            tone={healthTone(healthyConnections, kpis.active_integrations)}
            href="/super-admin/integrations-providers"
          />
          <Meter
            label={`Background jobs · ${insights.days > 3650 ? 'All time' : `${insights.days}d`}`}
            part={jobsDone}
            whole={jobsDone + jobsFailed}
            icon={Workflow}
            tone={jobsDone + jobsFailed ? healthTone(jobsDone, jobsDone + jobsFailed) : 'muted'}
            href="/super-admin/platform-health"
          />
          <Meter
            label="Admins with the code set up"
            part={insights.security.privileged_mfa}
            whole={insights.security.privileged}
            icon={ShieldCheck}
            tone={healthTone(insights.security.privileged_mfa, insights.security.privileged)}
            href="/super-admin/security"
          />
          <Link
            href="/super-admin/backups"
            className="flex items-center gap-2.5 rounded-lg border border-slate-200/90 bg-white px-3 py-2 text-xs font-medium text-heading-soft transition-colors hover:bg-slate-50"
          >
            <DatabaseBackup
              className={cn(
                'size-4 shrink-0',
                backupFailed || (backupHours ?? 0) > 50
                  ? 'text-rose-600'
                  : backupHours === null
                    ? 'text-muted-foreground'
                    : 'text-emerald-600',
              )}
            />
            <span className="min-w-0 flex-1 truncate">
              {health?.last_backup
                ? `Last backup ${health.last_backup.status.toLowerCase()} · ${
                    health.last_backup.finished_at
                      ? formatDateTime(health.last_backup.finished_at)
                      : 'running'
                  }`
                : 'No backup has run yet'}
            </span>
            <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
          </Link>
        </div>
      </div>
    </SectionCard>
  );
}

// ------------------------------------------------------------------ 2. needs you today

function NeedsYou({
  data,
  insights,
  health,
}: {
  data: PlatformDashboardData;
  insights: PlatformDashboardInsights;
  health: PlatformDashboardHealth | undefined;
}) {
  const backupFailed = health?.last_backup?.status.toUpperCase() === 'FAILED';
  const chips: { label: string; value: number; tone: MeterTone; icon: LucideIcon; href: string }[] =
    [
      {
        label: 'Reviews waiting',
        value: insights.lifecycle.under_review,
        tone: 'warn',
        icon: Clock3,
        href: '/super-admin/onboarding-reviews',
      },
      {
        label: 'Support requests',
        value: insights.support.pending,
        tone: 'warn',
        icon: Headset,
        href: '/super-admin/support-sessions',
      },
      {
        label: 'Live support',
        value: insights.support.live.length,
        tone: 'info',
        icon: Activity,
        href: '/super-admin/support-sessions',
      },
      {
        label: 'Failing connections',
        value: data.kpis.provider_attention,
        tone: 'bad',
        icon: PlugZap,
        href: '/super-admin/integrations-providers',
      },
      {
        label: 'Low on Credits',
        value: insights.credits.low_or_empty,
        tone: 'warn',
        icon: Coins,
        href: '/super-admin/credits-usage',
      },
      {
        label: 'Security alerts',
        value: data.kpis.security_alerts,
        tone: 'bad',
        icon: ShieldAlert,
        href: '/super-admin/security',
      },
      {
        label: 'Failed backup',
        value: backupFailed ? 1 : 0,
        tone: 'bad',
        icon: DatabaseBackup,
        href: '/super-admin/backups',
      },
      {
        label: 'Suspended',
        value: insights.lifecycle.suspended,
        tone: 'muted',
        icon: UserRoundX,
        href: '/super-admin/dealerships?status=suspended',
      },
    ];
  const open = chips.filter(
    (chip) => chip.value > 0 && chip.tone !== 'muted' && chip.tone !== 'info',
  );
  const items = [...data.attention].sort((a, b) =>
    a.severity === b.severity ? 0 : a.severity === 'high' ? -1 : 1,
  );
  return (
    <SectionCard
      title="Needs you today"
      description={
        open.length
          ? `${open.length} ${open.length === 1 ? 'area needs' : 'areas need'} attention. Urgent items first.`
          : 'Nothing is waiting for you.'
      }
      className="min-w-0 xl:col-span-7"
    >
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        {chips.map((chip) => (
          <Link
            key={chip.label}
            href={chip.href}
            className={cn(
              'group rounded-xl border p-2.5 transition-all hover:-translate-y-0.5 hover:shadow-xs',
              chip.value > 0
                ? toneCardBorder[chip.tone]
                : 'border-slate-200/80 bg-white opacity-75 hover:opacity-100',
            )}
          >
            <div className="flex items-center justify-between gap-2">
              <span
                className={cn(
                  'grid size-7 shrink-0 place-items-center rounded-lg',
                  chip.value ? toneSurface[chip.tone] : toneSurface.good,
                )}
              >
                {chip.value ? (
                  <chip.icon className="size-3.5" />
                ) : (
                  <CheckCircle2 className="size-3.5" />
                )}
              </span>
              <span
                className={cn(
                  'text-lg font-bold leading-none tabular-nums',
                  chip.value ? toneText[chip.tone] : 'text-emerald-700',
                )}
              >
                {chip.value}
              </span>
            </div>
            <p className="mt-2 text-[11px] font-medium leading-4 text-heading-soft">{chip.label}</p>
          </Link>
        ))}
      </div>
      <div className="mt-3.5">
        {items.length ? (
          <ScrollArea className="max-h-[248px] pr-1" aria-label="Platform attention queue">
            <div className="space-y-2 pr-1">
              {items.slice(0, 8).map((item, index) => {
                const high = item.severity === 'high';
                return (
                  <Link
                    key={`${index}:${item.href}`}
                    href={item.href}
                    className={cn(
                      'flex items-center gap-3 rounded-lg border border-slate-200/90 bg-white px-3 py-2.5 transition-colors',
                      high ? 'hover:bg-rose-50/40' : 'hover:bg-amber-50/40',
                    )}
                  >
                    <span
                      className={cn(
                        'grid size-7 shrink-0 place-items-center rounded-md',
                        high ? 'bg-rose-50 text-rose-600' : 'bg-amber-50 text-amber-600',
                      )}
                    >
                      <CircleAlert className="size-3.5" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs font-semibold text-heading">
                        {item.title}
                      </span>
                      <span className="block truncate text-[11px] text-muted-foreground">
                        {item.detail}
                      </span>
                    </span>
                    <Badge
                      variant={high ? 'rose' : 'warning'}
                      className="shrink-0 rounded px-1.5 py-0 text-[10px]"
                    >
                      {high ? 'Urgent' : 'Review'}
                    </Badge>
                    <ArrowRight className="size-3.5 shrink-0 text-muted-foreground" />
                  </Link>
                );
              })}
            </div>
          </ScrollArea>
        ) : (
          <div className="flex items-center gap-3 rounded-lg border border-dashed border-emerald-200 bg-emerald-50/30 p-4 text-xs font-medium text-emerald-700">
            <CheckCircle2 className="size-4 shrink-0" /> All clear. Nothing on the platform needs
            you.
          </div>
        )}
        {items.length > 8 ? (
          <p className="mt-2 text-[11px] text-muted-foreground">
            And {items.length - 8} more across the queues above.
          </p>
        ) : null}
      </div>
    </SectionCard>
  );
}

// ------------------------------------------------------------------ 3. lifecycle

function Lifecycle({
  insights,
  periodLabel,
}: {
  insights: PlatformDashboardInsights;
  periodLabel: string;
}) {
  const life = insights.lifecycle;
  const stages = [
    {
      label: 'Created',
      value: life.created,
      href: '/super-admin/dealerships',
    },
    {
      label: 'Onboarding',
      value: life.onboarding,
      href: '/super-admin/dealerships?status=onboarding',
    },
    {
      label: 'Under review',
      value: life.under_review,
      href: '/super-admin/onboarding-reviews',
    },
    {
      label: 'Active',
      value: life.active,
      href: '/super-admin/dealerships?status=active',
    },
  ];
  const exits = [
    {
      label: 'Suspended',
      value: life.suspended,
      dot: 'bg-amber-500',
      href: '/super-admin/dealerships?status=suspended',
    },
    {
      label: 'Rejected',
      value: life.rejected,
      dot: 'bg-rose-500',
      href: '/super-admin/dealerships?status=rejected',
    },
    {
      label: 'Soft deleted',
      value: life.soft_deleted,
      dot: 'bg-slate-400',
      href: '/super-admin/data-retention',
    },
  ];
  return (
    <SectionCard
      title="Dealership lifecycle"
      description="Count and share of created dealerships at each onboarding stage."
      actionHref="/super-admin/dealerships"
      actionLabel="All dealerships"
      className="min-w-0 xl:col-span-7"
    >
      <div className="flex h-full flex-col gap-4">
        <PipelineFunnel
          className="flex-1"
          stages={stages.map((stage) => ({
            name: stage.label,
            value: stage.value,
            href: stage.href,
          }))}
          valueLabel="Dealerships"
          shareLabel="share"
          chartClassName="h-[260px]"
        />
        <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3.5 text-xs">
          <span className="text-[11px] font-medium text-muted-foreground">Exited pipeline:</span>
          {exits.map((exit) => (
            <Link
              key={exit.label}
              href={exit.href}
              className="inline-flex items-center gap-1.5 rounded-full border border-slate-200/90 bg-white px-2.5 py-1 text-[11px] text-heading-soft transition-colors hover:bg-slate-50"
            >
              <span className={cn('size-1.5 rounded-full', exit.dot)} />
              <span>{exit.label}</span>
              <span className="font-semibold tabular-nums text-heading">
                {formatNumber(exit.value)}
              </span>
            </Link>
          ))}
          <span className="ml-auto text-[11px] text-muted-foreground">
            {life.approved_in_range
              ? `${formatNumber(life.approved_in_range)} approved (${periodLabel}) · avg ${
                  life.avg_review_days ?? 0
                }d in review`
              : `0 approved (${periodLabel})`}
          </span>
        </div>
      </div>
    </SectionCard>
  );
}

function GoingQuiet({ insights, now }: { insights: PlatformDashboardInsights; now: number }) {
  return (
    <SectionCard
      title="Going quiet"
      description="Live dealerships with no user sign-in for 7 days or more."
      actionHref="/super-admin/dealerships?view=quiet"
      actionLabel="View all"
      className="min-w-0 xl:col-span-5"
    >
      {insights.quiet.length ? (
        <div className="flex h-full flex-col justify-between gap-2">
          <ScrollArea className="max-h-[280px] pr-2" aria-label="Inactive dealerships">
            <ul className="space-y-2 pr-1">
              {insights.quiet.map((tenant) => {
                const days = tenant.last_sign_in_at
                  ? Math.floor((now - new Date(tenant.last_sign_in_at).getTime()) / 86_400_000)
                  : null;
                return (
                  <li key={tenant.id}>
                    <Link
                      href={`/super-admin/dealerships/${tenant.id}`}
                      className="flex items-center gap-3 rounded-lg border border-slate-200/90 bg-white px-3 py-2 transition-colors hover:bg-slate-50"
                    >
                      <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-slate-100 text-slate-600">
                        <Moon className="size-4" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs font-semibold text-heading">
                          {tenant.name}
                        </span>
                        <span className="block text-[11px] text-muted-foreground">
                          {formatNumber(tenant.users)} registered{' '}
                          {tenant.users === 1 ? 'user' : 'users'}
                        </span>
                      </span>
                      <Badge
                        variant={days === null || days > 30 ? 'rose' : 'warning'}
                        className="shrink-0 rounded px-1.5 py-0 text-[10px]"
                      >
                        {days === null ? 'Never signed in' : `${days}d inactive`}
                      </Badge>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </ScrollArea>
          {insights.quiet_total > insights.quiet.length ? (
            <p className="border-t border-slate-100 pt-2 text-[11px] text-muted-foreground">
              Showing {insights.quiet.length} of {formatNumber(insights.quiet_total)} inactive
              dealerships.
            </p>
          ) : null}
        </div>
      ) : (
        <EmptyState
          bare
          icon={CheckCircle2}
          title="Every live dealership is active"
          description="At least one user signed in at every live dealership in the last 7 days."
          className="h-full justify-center"
        />
      )}
    </SectionCard>
  );
}

// ------------------------------------------------------------------ 5. commercial

function CreditsWallet({
  insights,
  periodLabel,
}: {
  insights: PlatformDashboardInsights;
  periodLabel: string;
}) {
  const { credits } = insights;
  const left = Math.max(0, credits.remaining);
  const consumed = Math.max(0, credits.allocated - left);
  const share = credits.allocated ? Math.round((left / credits.allocated) * 100) : 0;
  const remainingColor = share >= 40 ? '#10b981' : share >= 15 ? '#f59e0b' : '#f43f5e';
  return (
    <SectionCard
      title="Credits wallet"
      description="Combined balance across all dealerships (1 Credit = ₹1)."
      actionHref="/super-admin/credits-usage"
      actionLabel="Credits"
      className="min-w-0 xl:col-span-4"
    >
      <div className="flex h-full flex-col justify-between gap-4">
        <div className="flex items-center gap-4">
          {credits.allocated > 0 ? (
            <EChart
              kind="donut"
              hideLegend
              data={[
                { name: 'Remaining', value: left },
                { name: 'Consumed', value: consumed },
              ]}
              colors={[remainingColor, '#e2e8f0']}
              className="size-28 shrink-0"
            />
          ) : null}
          <div className="min-w-0 flex-1">
            <p className="text-[26px] font-bold leading-none tracking-tight tabular-nums text-heading">
              {left.toLocaleString('en-IN')}
            </p>
            <p className="mt-1.5 text-[11px] text-muted-foreground">
              of {credits.allocated.toLocaleString('en-IN')} allocated ({share}% left)
            </p>
            <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-full" style={{ backgroundColor: remainingColor }} />
                Remaining
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-slate-200" />
                Consumed ({consumed.toLocaleString('en-IN')})
              </span>
            </div>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-2.5">
          <div className="rounded-lg border border-slate-200/90 bg-slate-50/50 p-3">
            <p className="text-lg font-bold leading-none tabular-nums text-heading">
              {credits.used.toLocaleString('en-IN')}
            </p>
            <p className="mt-1.5 text-[11px] text-muted-foreground">Used · {periodLabel}</p>
          </div>
          <Link
            href="/super-admin/credits-usage"
            className="rounded-lg border border-slate-200/90 bg-white p-3 transition-colors hover:bg-slate-50"
          >
            <p
              className={cn(
                'text-lg font-bold leading-none tabular-nums',
                credits.low_or_empty ? 'text-amber-700' : 'text-emerald-700',
              )}
            >
              {credits.low_or_empty}
            </p>
            <p className="mt-1.5 text-[11px] text-muted-foreground">Low or empty balance</p>
          </Link>
        </div>
      </div>
    </SectionCard>
  );
}

// ------------------------------------------------------------------ 7. security & support

function LiveSession({
  session,
}: {
  session: PlatformDashboardInsights['support']['live'][number];
}) {
  const seconds = useCountdown(session.expires_at);
  return (
    <Link
      href={`/super-admin/support-sessions/${session.id}`}
      className="flex items-center gap-3 rounded-lg border border-emerald-200/80 bg-emerald-50/30 px-3 py-2.5 transition-colors hover:bg-emerald-50/60"
    >
      <span className="relative flex size-2.5 shrink-0">
        <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-400 opacity-60" />
        <span className="relative inline-flex size-2.5 rounded-full bg-emerald-500" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-xs font-semibold text-heading">{session.name}</span>
        <span className="block truncate text-[11px] text-muted-foreground">
          {session.purpose ?? 'Active support session'}
        </span>
      </span>
      <span className="font-mono text-xs font-semibold tabular-nums text-emerald-700">
        {formatCountdown(seconds)} left
      </span>
    </Link>
  );
}

function SecuritySupport({ insights }: { insights: PlatformDashboardInsights }) {
  const { security, support } = insights;
  const missingMfa = Math.max(0, security.privileged - security.privileged_mfa);
  return (
    <SectionCard
      title="Security and support"
      description="Authenticator codes, sign-in problems in 24 hours, and open support."
      actionHref="/super-admin/security"
      actionLabel="Security"
      className="min-w-0 xl:col-span-5"
    >
      <div className="flex h-full flex-col gap-4">
        <Meter
          label="Admins with the code set up"
          part={security.privileged_mfa}
          whole={security.privileged}
          icon={KeyRound}
          tone={healthTone(security.privileged_mfa, security.privileged)}
          detail={
            missingMfa
              ? `${missingMfa} privileged ${missingMfa === 1 ? 'account lacks' : 'accounts lack'} authenticator MFA`
              : 'All privileged accounts have MFA enabled'
          }
          href="/super-admin/security"
        />
        <div className="grid grid-cols-3 gap-2.5">
          {[
            {
              label: 'Failed sign-ins (24h)',
              value: security.failed_logins_24h,
              icon: UserRoundX,
              tone:
                security.failed_logins_24h > 20
                  ? 'bad'
                  : security.failed_logins_24h
                    ? 'warn'
                    : 'good',
            },
            {
              label: 'Locked accounts',
              value: security.locked_now,
              icon: LockKeyhole,
              tone: security.locked_now ? 'bad' : 'good',
            },
            {
              label: 'Pending requests',
              value: support.pending,
              icon: Headset,
              tone: support.pending ? 'warn' : 'good',
            },
          ].map((tile) => (
            <Link
              key={tile.label}
              href={
                tile.label === 'Pending requests'
                  ? '/super-admin/support-sessions'
                  : '/super-admin/security'
              }
              className="rounded-xl border border-slate-200/90 bg-white p-3 transition-colors hover:bg-slate-50"
            >
              <div className="flex items-center justify-between gap-2">
                <span
                  className={cn(
                    'grid size-7 shrink-0 place-items-center rounded-lg',
                    toneSurface[tile.tone as MeterTone],
                  )}
                >
                  <tile.icon className="size-3.5" />
                </span>
                <span className="text-lg font-bold leading-none tabular-nums text-heading">
                  {tile.value}
                </span>
              </div>
              <p className="mt-2 text-[11px] font-medium leading-4 text-heading-soft">
                {tile.label}
              </p>
            </Link>
          ))}
        </div>
        <div className="flex flex-1 flex-col">
          <div className="mb-2 flex items-center justify-between gap-2">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
              Live support sessions ({support.live.length})
            </p>
            <Link
              href="/super-admin/support-sessions"
              className="text-[11px] font-medium text-blue-600 hover:underline"
            >
              Sessions
            </Link>
          </div>
          {support.live.length ? (
            <div className="space-y-2">
              {support.live.map((session) => (
                <LiveSession key={session.id} session={session} />
              ))}
            </div>
          ) : (
            <div className="flex flex-1 items-center justify-center gap-2 rounded-xl border border-dashed border-slate-200 bg-slate-50/40 p-4 text-center text-xs text-muted-foreground">
              <Headset className="size-4 shrink-0 text-slate-400" />
              <span>No support session is active right now.</span>
            </div>
          )}
        </div>
      </div>
    </SectionCard>
  );
}

// ------------------------------------------------------------------ 8. activity feed

const feedLabels: Record<string, string> = {
  'tenant.owner_provisioned': 'Dealership created',
  'tenant.onboarding_submitted': 'Onboarding submitted',
  'tenant.onboarding_approved': 'Onboarding approved',
  'tenant.onboarding_changes_requested': 'Changes requested',
  'tenant.onboarding_rejected': 'Onboarding rejected',
  'tenant.suspended': 'Dealership suspended',
  'tenant.reactivated': 'Dealership reactivated',
  'tenant.plan_assigned': 'Plan changed',
  'tenant.module_enabled': 'Module switched on',
  'tenant.module_disabled': 'Module switched off',
  'platform.ai_credits.allocated': 'Credits added',
  'platform.admin_created': 'Super Admin added',
  'platform.admin_disabled': 'Super Admin disabled',
  'platform.setting_changed': 'Platform setting changed',
  'platform.provider_connections_enabled': 'Provider opened to new connections',
  'platform.provider_connections_disabled': 'Provider closed to new connections',
  'support.requested': 'Support access requested',
  'support.approved': 'Support session started',
  'support.ended': 'Support session ended',
};

function sentence(action: string) {
  const words = action
    .replace(/^(tenant|platform)\./, '')
    .replace(/[._]+/g, ' ')
    .trim();
  return words ? words[0].toUpperCase() + words.slice(1) : 'Change';
}

function feedLook(action: string): { icon: LucideIcon; className: string } {
  if (action.startsWith('support.'))
    return { icon: Headset, className: 'bg-violet-50 text-violet-700' };
  if (action.includes('credit')) return { icon: Coins, className: 'bg-amber-50 text-amber-700' };
  if (action.includes('suspend') || action.includes('reject') || action.includes('disabled'))
    return { icon: CircleAlert, className: 'bg-rose-50 text-rose-700' };
  if (action.startsWith('tenant.'))
    return { icon: Building2, className: 'bg-blue-50 text-blue-700' };
  return { icon: Activity, className: 'bg-slate-100 text-slate-700' };
}

function ActivityFeed({ insights }: { insights: PlatformDashboardInsights }) {
  return (
    <SectionCard
      title="Recent platform activity"
      description="The latest changes across the platform."
      actionHref="/super-admin/audit-logs"
      actionLabel="Audit logs"
      className="min-w-0 xl:col-span-7"
    >
      {insights.feed.length ? (
        <ScrollArea className="max-h-[340px] pr-2" aria-label="Recent platform activity">
          <ol className="relative ml-3 space-y-3.5 border-l border-slate-200 pl-6">
            {insights.feed.map((event) => {
              const look = feedLook(event.action);
              return (
                <li key={event.id} className="relative">
                  <span
                    className={cn(
                      'absolute top-0.5 -left-[37px] grid size-6 place-items-center rounded-full ring-4 ring-card',
                      look.className,
                    )}
                  >
                    <look.icon className="size-3" />
                  </span>
                  <p className="text-xs font-semibold text-heading">
                    {feedLabels[event.action] ?? sentence(event.action)}
                    {event.organization_name ? (
                      <>
                        {' · '}
                        {event.organization_id ? (
                          <Link
                            href={`/super-admin/dealerships/${event.organization_id}`}
                            className="font-semibold text-blue-700 hover:underline"
                          >
                            {event.organization_name}
                          </Link>
                        ) : (
                          event.organization_name
                        )}
                      </>
                    ) : null}
                  </p>
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
                    By {event.actor_name ?? 'System'} · {formatDateTime(event.created_at)}
                  </p>
                </li>
              );
            })}
          </ol>
        </ScrollArea>
      ) : (
        <EmptyState
          bare
          title="No recent platform changes"
          description="Audit events from dealership, credit, and support actions appear here."
          className="h-full justify-center"
        />
      )}
    </SectionCard>
  );
}

// ------------------------------------------------------------------ page

/**
 * A ranked list with a bar per row: names never collide (they did on a bar chart's axis) and
 * the number beside each bar keeps small values readable next to one very large one.
 */
function RankedBars({
  items,
  barClassName,
  valueLabel,
}: {
  items: { id: string; name: string; value: number; href: string }[];
  barClassName: string;
  valueLabel: string;
}) {
  const top = Math.max(1, ...items.map((item) => item.value));
  return (
    <ol className="space-y-2.5">
      {items.map((item, index) => (
        <li key={item.id}>
          <Link
            href={item.href}
            className="grid grid-cols-[20px_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 rounded-md px-1 py-1 text-sm hover:bg-muted/50"
          >
            <span className="text-xs text-muted-foreground tabular-nums">{index + 1}</span>
            <span className="truncate" title={item.name}>
              {item.name}
            </span>
            <span className="text-xs font-semibold tabular-nums">
              {item.value.toLocaleString('en-IN')}
              <span className="ml-1 font-normal text-muted-foreground">{valueLabel}</span>
            </span>
            <span />
            <span className="col-span-2 h-1.5 overflow-hidden rounded-full bg-muted">
              <span
                className={cn('block h-full rounded-full', barClassName)}
                style={{ width: `${item.value ? Math.max(2, (item.value / top) * 100) : 0}%` }}
              />
            </span>
          </Link>
        </li>
      ))}
    </ol>
  );
}

export function PlatformDashboard({ spec }: { spec: PageSpec }) {
  usePlatformRealtimeInvalidation([
    { resource: 'dealerships', queryKeys: [['platform-dashboard']] },
    { resource: 'onboarding', queryKeys: [['platform-dashboard']] },
    { resource: 'integrations', queryKeys: [['platform-dashboard']] },
    { resource: 'support', queryKeys: [['platform-dashboard']] },
  ]);
  const [range, setRange] = useState<PerformanceDateRange>(() => performanceRangeForLastDays(30));
  const [sectionTab, setSectionTab] = useState<'growth' | 'commercial' | 'health'>('growth');
  const dashboard = useQuery({ queryKey: ['platform-dashboard'], queryFn: fetchPlatformDashboard });
  const health = useQuery({
    queryKey: ['platform-dashboard', 'health'],
    queryFn: fetchPlatformDashboardHealth,
  });
  const insights = useQuery({
    queryKey: ['platform-dashboard', 'insights', range.from, range.to],
    queryFn: ({ signal }) => fetchPlatformDashboardInsights(range, signal),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });
  const live = useQuery({
    queryKey: ['platform-dashboard', 'live-metrics'],
    queryFn: fetchPlatformLiveMetrics,
    staleTime: 60_000,
    retry: false,
  });

  if (dashboard.isPending || insights.isPending) return <PlatformDashboardSkeleton />;
  if (dashboard.isError || insights.isError || !dashboard.data || !insights.data) {
    const failed = dashboard.isError ? dashboard : insights;
    const loadError = platformLoadError(failed.error, failed.errorUpdatedAt);
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <ErrorState
          title="Platform dashboard is unavailable"
          description={loadError.description}
          reference={loadError.reference}
          onRetry={() => {
            void dashboard.refetch();
            void insights.refetch();
          }}
        />
      </PageShell>
    );
  }
  const data = dashboard.data;
  const info = insights.data;
  const now = insights.dataUpdatedAt;
  const rangeDays = performanceRangeDays(range);
  const periodLabel = formatPeriodText(range);
  const growth = rangeDays > 90 ? data.growth_12m : data.growth_30d;
  const metrics = live.data?.available ? live.data : null;

  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="Platform health, dealership onboarding, commercial usage, and items needing attention."
        actionsPlacement="top"
        refresh={false}
        actions={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <PerformanceDateRangeSelector
              value={range}
              onChange={setRange}
              includeAllTime
              className="bg-white"
            />
            <PageRefreshButton />
          </div>
        }
      />

      {/* Headline KPI strip */}
      <KpiGrid metrics={platformHeadlineMetrics(data)} />

      <DashboardMoney />

      {/* 1-2. Health and what needs you */}
      <div className="grid gap-4 xl:grid-cols-12">
        <PlatformScore kpis={data.kpis} insights={info} health={health.data} now={now} />
        <NeedsYou data={data} insights={info} health={health.data} />
      </div>

      <UnderlineTabs
        ariaLabel="Platform dashboard sections"
        value={sectionTab}
        onValueChange={(value) => setSectionTab(value as typeof sectionTab)}
        tabs={[
          { value: 'growth', label: 'Growth & Activity' },
          { value: 'commercial', label: 'Commercial & Plans' },
          { value: 'health', label: 'Health, Security & Logs' },
        ]}
      />

      {sectionTab === 'growth' ? (
        <div className="space-y-5">
          <div className="grid gap-4 xl:grid-cols-12">
            <Lifecycle insights={info} periodLabel={periodLabel} />
            <GoingQuiet insights={info} now={now} />
          </div>

          <div className="grid gap-4 xl:grid-cols-12">
            <SectionCard
              title="Dealership growth"
              description={`New sign-ups vs dealerships approved to go live · ${rangeDays > 90 ? '12 months' : '30 days'}`}
              className="min-w-0 xl:col-span-7"
            >
              <EChart
                kind="bar"
                data={growth}
                series={[
                  { name: 'New sign-ups', values: growth.map((point) => point.value) },
                  { name: 'Activated', values: growth.map((point) => point.secondary) },
                ]}
                colors={['#93c5fd', '#2563eb']}
                className="h-[260px]"
              />
            </SectionCard>
            <SectionCard
              title="Most active dealerships"
              description={`Top dealerships by leads created · ${periodLabel}`}
              actionHref="/super-admin/dealerships"
              actionLabel="View all"
              className="min-w-0 xl:col-span-5"
            >
              {info.active_tenants.some((tenant) => tenant.leads > 0) ? (
                <RankedBars
                  items={info.active_tenants.map((tenant) => ({
                    id: tenant.id,
                    name: tenant.name,
                    value: tenant.leads,
                    href: `/super-admin/dealerships/${tenant.id}`,
                  }))}
                  barClassName="bg-blue-500"
                  valueLabel="leads"
                />
              ) : (
                <EmptyState
                  bare
                  title="No leads in this period"
                  description="Lead volume across dealerships will appear here."
                  className="h-full justify-center"
                />
              )}
            </SectionCard>
          </div>

          <SectionCard
            title="Platform activity"
            description="Daily leads created and background jobs completed across all dealerships · 30 days"
          >
            <EChart
              kind="line"
              data={data.usage_30d}
              seriesNames={['Leads', 'Background jobs']}
              className="h-[240px]"
            />
          </SectionCard>
        </div>
      ) : null}

      {sectionTab === 'commercial' ? (
        <div className="space-y-5">
          <div className="grid gap-4 xl:grid-cols-12">
            <CreditsWallet insights={info} periodLabel={periodLabel} />
            <SectionCard
              title="Top Credit users"
              description={`Highest credit consumption by dealership · ${periodLabel}`}
              actionHref="/super-admin/credits-usage"
              actionLabel="All usage"
              className="min-w-0 xl:col-span-4"
            >
              {info.credits.top.length ? (
                <RankedBars
                  items={info.credits.top.map((tenant) => ({
                    id: tenant.id,
                    name: tenant.name,
                    value: tenant.value,
                    href: `/super-admin/credits-usage/${tenant.id}`,
                  }))}
                  barClassName="bg-violet-500"
                  valueLabel="Credits"
                />
              ) : (
                <EmptyState
                  bare
                  title="No Credits used in this period"
                  description="Dealership AI, email, and call credit usage appears here."
                  className="h-full justify-center"
                />
              )}
            </SectionCard>
            <SectionCard
              title="Plan mix"
              description="Distribution of dealerships across subscription plans."
              actionHref="/super-admin/plans-features"
              actionLabel="Plans"
              className="min-w-0 xl:col-span-4"
            >
              {info.plan_mix.length ? (
                (() => {
                  const planPalette = [
                    '#2563eb',
                    '#0ea5e9',
                    '#14b8a6',
                    '#f59e0b',
                    '#ef4444',
                    '#8b5cf6',
                  ];
                  const totalPlans = info.plan_mix.reduce((sum, item) => sum + item.value, 0);
                  return (
                    <div className="flex h-full flex-col items-center gap-4 sm:flex-row">
                      <EChart
                        kind="donut"
                        hideLegend
                        data={info.plan_mix}
                        colors={planPalette}
                        className="size-36 shrink-0"
                      />
                      <div className="w-full min-w-0 flex-1 text-xs">
                        <div className="flex items-center justify-between border-b border-slate-100 pb-1.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                          <span>Plan</span>
                          <span>Count · Share</span>
                        </div>
                        {info.plan_mix.map((slice, index) => {
                          const share = totalPlans
                            ? Math.round((slice.value / totalPlans) * 100)
                            : 0;
                          return (
                            <div
                              key={slice.name}
                              className="flex items-center justify-between gap-2 border-b border-slate-100 py-1.5 last:border-0"
                            >
                              <span className="flex min-w-0 items-center gap-2">
                                <span
                                  className="size-2 shrink-0 rounded-full"
                                  style={{
                                    backgroundColor: planPalette[index % planPalette.length],
                                  }}
                                />
                                <span
                                  className="truncate font-medium text-heading-soft"
                                  title={slice.name}
                                >
                                  {slice.name}
                                </span>
                              </span>
                              <span className="shrink-0 tabular-nums">
                                <span className="font-semibold text-heading">
                                  {formatNumber(slice.value)}
                                </span>
                                <span className="ml-1 text-[11px] text-muted-foreground">
                                  {share}%
                                </span>
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })()
              ) : (
                <EmptyState
                  bare
                  title="No dealerships yet"
                  description="Subscription plan distribution appears once dealerships are created."
                  className="h-full justify-center"
                />
              )}
            </SectionCard>
          </div>

          <SectionCard
            title="Module adoption"
            description="Share of live dealerships with each platform module enabled."
            actionHref="/super-admin/modules-entitlements"
            actionLabel="Modules"
          >
            <div className="grid gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
              {info.module_adoption.map((module) => (
                <Meter
                  key={module.key}
                  label={module.name}
                  part={module.enabled}
                  whole={module.total}
                  tone="info"
                />
              ))}
            </div>
          </SectionCard>
        </div>
      ) : null}

      {sectionTab === 'health' ? (
        <div className="space-y-5">
          <SectionCard
            title="Provider health"
            description="Connection status breakdown across all dealerships by provider."
            actionHref="/super-admin/integrations-providers"
            actionLabel="Providers"
          >
            {info.providers.length ? (
              (() => {
                const totals = info.providers.reduce(
                  (acc, provider) => ({
                    healthy: acc.healthy + provider.healthy,
                    warning: acc.warning + provider.warning,
                    failed: acc.failed + provider.failed,
                  }),
                  { healthy: 0, warning: 0, failed: 0 },
                );
                return (
                  <div className="flex h-full flex-col gap-3">
                    <EChart
                      kind="bar"
                      stacked
                      data={info.providers.map((provider) => ({
                        name: formatProviderName(provider.provider),
                        value: 0,
                      }))}
                      series={[
                        {
                          name: 'Healthy',
                          values: info.providers.map((provider) => provider.healthy),
                        },
                        {
                          name: 'Warning',
                          values: info.providers.map((provider) => provider.warning),
                        },
                        {
                          name: 'Failing',
                          values: info.providers.map((provider) => provider.failed),
                        },
                      ]}
                      colors={['#10b981', '#f59e0b', '#f43f5e']}
                      tooltipTotals={info.providers.map(
                        (provider) => provider.healthy + provider.warning + provider.failed,
                      )}
                      className="min-h-[260px] flex-1"
                    />
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3 text-[11px] text-muted-foreground">
                      <span>
                        {formatNumber(totals.healthy + totals.warning + totals.failed)} total
                        connections across {info.providers.length} providers
                      </span>
                      <div className="flex flex-wrap items-center gap-3 font-medium tabular-nums">
                        <span className="text-emerald-700">{totals.healthy} healthy</span>
                        <span className="text-amber-700">{totals.warning} warning</span>
                        <span className={totals.failed ? 'text-rose-700' : 'text-muted-foreground'}>
                          {totals.failed} failing
                        </span>
                      </div>
                    </div>
                  </div>
                );
              })()
            ) : (
              <EmptyState
                bare
                title="No dealership has connected a provider"
                description="Provider connection health appears once dealerships connect channels."
                className="h-full justify-center"
              />
            )}
          </SectionCard>

          <div className="grid gap-4 xl:grid-cols-12">
            <SectionCard
              title="API traffic · 24 hours"
              description={
                metrics
                  ? `${metrics.api.requests_per_second?.toFixed(1) ?? '—'} req/s · ${
                      metrics.api.error_rate != null
                        ? (metrics.api.error_rate * 100).toFixed(2)
                        : '—'
                    }% error rate`
                  : 'Live Prometheus request and error rate.'
              }
              actionHref="/super-admin/platform-health"
              actionLabel="Health"
              className="min-w-0 xl:col-span-4"
            >
              {live.isPending ? (
                <Skeleton className="h-[220px]" />
              ) : metrics && metrics.requests_24h.length ? (
                <EChart
                  kind="line"
                  data={metrics.requests_24h}
                  seriesNames={['Requests', 'Errors']}
                  className="h-[220px]"
                />
              ) : (
                <EmptyState
                  bare
                  icon={Activity}
                  title="Live metrics unavailable"
                  description="The monitor is not answering right now, so live traffic cannot be shown."
                  className="h-full justify-center"
                />
              )}
            </SectionCard>
            <SectionCard
              title="Background jobs"
              description={
                health.data?.failed_jobs_24h.length
                  ? `Failing (24h): ${health.data.failed_jobs_24h.map((job) => `${job.task} × ${job.count}`).join(', ')}`
                  : `Succeeded vs failed worker jobs · ${periodLabel}`
              }
              actionHref="/super-admin/platform-health"
              actionLabel="Queue"
              className="min-w-0 xl:col-span-4"
            >
              <EChart
                kind="bar"
                stacked
                data={info.jobs_daily.map((day) => ({ name: day.name, value: 0 }))}
                series={[
                  { name: 'Succeeded', values: info.jobs_daily.map((day) => day.done) },
                  { name: 'Failed', values: info.jobs_daily.map((day) => day.failed) },
                ]}
                colors={['#10b981', '#f43f5e']}
                tooltipTotals={info.jobs_daily.map((day) => day.done + day.failed)}
                className="h-[220px]"
              />
            </SectionCard>
            <SectionCard
              title="Storage"
              description={`${formatBytes(info.storage.bytes)} used across ${info.storage.files.toLocaleString('en-IN')} files`}
              actionHref="/super-admin/data-retention"
              actionLabel="Retention"
              className="min-w-0 xl:col-span-4"
            >
              {info.storage.top.length ? (
                <div className="space-y-1.5">
                  {info.storage.top.map((tenant) => (
                    <Link
                      key={tenant.id}
                      href={`/super-admin/dealerships/${tenant.id}`}
                      className={cn(rankedRowClassName, 'space-y-1.5')}
                    >
                      <div className="flex justify-between gap-2 text-xs">
                        <span className="truncate font-medium text-heading-soft">
                          {tenant.name}
                        </span>
                        <span className="shrink-0 font-semibold tabular-nums text-heading">
                          {formatBytes(tenant.bytes)}
                        </span>
                      </div>
                      <Progress
                        value={Math.max(
                          2,
                          (tenant.bytes / Math.max(1, info.storage.top[0].bytes)) * 100,
                        )}
                        indicatorClassName="bg-sky-500"
                      />
                    </Link>
                  ))}
                </div>
              ) : (
                <EmptyState
                  bare
                  title="Nothing stored yet"
                  description="Object storage usage by dealership appears once files are uploaded."
                  className="h-full justify-center"
                />
              )}
            </SectionCard>
          </div>

          <div className="grid gap-4 xl:grid-cols-12">
            <SecuritySupport insights={info} />
            <ActivityFeed insights={info} />
          </div>
        </div>
      ) : null}
    </PageShell>
  );
}
