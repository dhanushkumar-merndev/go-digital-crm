'use client';

import { useQuery } from '@tanstack/react-query';
import {
  ArrowRight,
  Building2,
  CalendarCheck,
  CircleAlert,
  Clock3,
  DatabaseBackup,
  Headset,
  LifeBuoy,
  PlugZap,
  ShieldAlert,
  Sparkles,
  UsersRound,
  Workflow,
} from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import {
  Meter,
  ScoreRing,
  SegmentBar,
  healthTone,
  type MeterTone,
  type Segment,
} from '@/components/shared/meter';
import { PageHeader } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { PlatformDashboardSkeleton } from '@/components/skeletons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import type { PageSpec } from '@/lib/domain';
import { cn } from '@/lib/utils';
import { usePlatformRealtimeInvalidation } from '@/lib/realtime/use-realtime-invalidation';
import {
  fetchPlatformDashboard,
  fetchPlatformDashboardHealth,
  type PlatformDashboardData,
  type PlatformDashboardHealth,
} from './platform-dashboard-api';

const dateTime = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' });

type Kpis = PlatformDashboardData['kpis'];

const statusTone: Record<string, MeterTone> = {
  active: 'good',
  onboarding: 'info',
  'changes-required': 'info',
  'under-review': 'warn',
  'support-maintenance': 'info',
  suspended: 'bad',
  rejected: 'muted',
};

function statusSlug(name: string) {
  return name
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-');
}

/** One score over the platform's moving parts, with the bars behind it (§54.10 §5). */
function PlatformGlance({
  kpis,
  statuses,
}: {
  kpis: Kpis;
  statuses: PlatformDashboardData['tenant_statuses'];
}) {
  const healthyConnections = Math.max(0, kpis.active_integrations - kpis.provider_attention);
  const meters = [
    { part: kpis.active_dealerships, whole: kpis.total_dealerships },
    { part: kpis.active_users_30d, whole: kpis.total_users },
    { part: healthyConnections, whole: kpis.active_integrations },
  ];
  const score =
    (meters.reduce((sum, meter) => sum + (meter.whole ? meter.part / meter.whole : 1), 0) /
      meters.length) *
    100;
  const segments: Segment[] = statuses
    .filter((status) => status.value > 0)
    .map((status) => {
      const slug = statusSlug(status.name);
      return {
        label: status.name,
        value: status.value,
        tone: statusTone[slug] ?? 'muted',
        href: `/super-admin/dealerships?status=${slug}`,
      };
    });
  return (
    <Card className="shadow-none xl:col-span-5">
      <CardHeader>
        <CardTitle className="text-base">Platform at a glance</CardTitle>
        <CardDescription>Click a bar or colour to open the list behind it.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="flex flex-col gap-5 sm:flex-row sm:items-center">
          <ScoreRing score={score} label="Platform score" />
          <div className="min-w-0 flex-1 space-y-4">
            <Meter
              label="Dealerships live"
              part={kpis.active_dealerships}
              whole={kpis.total_dealerships}
              icon={Building2}
              tone={healthTone(kpis.active_dealerships, kpis.total_dealerships)}
              detail={`${kpis.under_review} waiting for review · ${kpis.suspended} suspended`}
              href="/super-admin/dealerships?status=active"
            />
            <Meter
              label="Users active · 30 days"
              part={kpis.active_users_30d}
              whole={kpis.total_users}
              icon={UsersRound}
              tone="info"
              detail="Signed in at least once in 30 days"
              href="/super-admin/users-access"
            />
            <Meter
              label="Connections healthy"
              part={healthyConnections}
              whole={kpis.active_integrations}
              icon={PlugZap}
              tone={healthTone(healthyConnections, kpis.active_integrations)}
              detail={
                kpis.provider_attention
                  ? `${kpis.provider_attention} reporting an error`
                  : 'No connection reports an error'
              }
              href="/super-admin/integrations-providers"
            />
          </div>
        </div>
        {segments.length ? (
          <div>
            <p className="mb-2 text-xs font-medium text-muted-foreground">Dealerships by status</p>
            <SegmentBar segments={segments} />
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

/** The day-to-day numbers as one row of small tiles; each opens its page. */
function PulseTiles({ kpis }: { kpis: Kpis }) {
  const tiles = [
    {
      label: 'Leads today',
      value: kpis.leads_today,
      icon: Sparkles,
      tone: 'bg-blue-50 text-blue-700',
    },
    {
      label: 'Bookings this month',
      value: kpis.bookings_this_month,
      icon: CalendarCheck,
      tone: 'bg-emerald-50 text-emerald-700',
    },
    {
      label: 'Credits used · 30 days',
      value: kpis.credits_used_30d,
      icon: Workflow,
      tone: 'bg-violet-50 text-violet-700',
      href: '/super-admin/credits-usage',
    },
    {
      label: kpis.pending_support
        ? `Support · ${kpis.pending_support} waiting`
        : 'Support sessions',
      value: kpis.active_support_sessions,
      icon: Headset,
      tone: kpis.pending_support ? 'bg-amber-50 text-amber-700' : 'bg-slate-100 text-slate-700',
      href: '/super-admin/support-sessions',
    },
    {
      label: 'Security alerts',
      value: kpis.security_alerts,
      icon: ShieldAlert,
      tone: kpis.security_alerts ? 'bg-rose-50 text-rose-700' : 'bg-emerald-50 text-emerald-700',
      href: '/super-admin/security',
    },
    {
      label: 'Failed jobs · 24h',
      value: kpis.failed_jobs_24h,
      icon: LifeBuoy,
      tone: kpis.failed_jobs_24h ? 'bg-rose-50 text-rose-700' : 'bg-emerald-50 text-emerald-700',
      href: '/super-admin/platform-health',
    },
  ];
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
      {tiles.map((tile) => {
        const body = (
          <>
            <span className={cn('grid size-9 shrink-0 place-items-center rounded-lg', tile.tone)}>
              <tile.icon className="size-4" />
            </span>
            <span className="min-w-0">
              <span className="block text-xl font-semibold tabular-nums">
                {tile.value.toLocaleString('en-IN')}
              </span>
              <span className="block truncate text-xs text-muted-foreground">{tile.label}</span>
            </span>
          </>
        );
        return tile.href ? (
          <Link
            key={tile.label}
            href={tile.href}
            className="flex items-center gap-3 rounded-xl border bg-card p-3 transition-colors hover:bg-muted/50"
          >
            {body}
          </Link>
        ) : (
          <div key={tile.label} className="flex items-center gap-3 rounded-xl border bg-card p-3">
            {body}
          </div>
        );
      })}
    </div>
  );
}

function HealthStrip({ health }: { health: PlatformDashboardHealth | undefined }) {
  if (!health) return null;
  const backup = health.last_backup;
  const backupFailed = backup ? backup.status.toUpperCase() === 'FAILED' : false;
  return (
    <Card className="shadow-none">
      <CardContent className="flex flex-wrap items-center gap-x-6 gap-y-3 p-4 text-sm">
        <span className="flex items-center gap-2">
          <DatabaseBackup
            className={backupFailed ? 'size-4 text-red-600' : 'size-4 text-emerald-600'}
          />
          {backup ? (
            <>
              Last backup{' '}
              <Badge variant={backupFailed ? 'destructive' : 'outline'}>{backup.status}</Badge>
              <span className="text-muted-foreground">
                {backup.finished_at ? dateTime.format(new Date(backup.finished_at)) : 'running'}
              </span>
            </>
          ) : (
            <span className="text-muted-foreground">No backup has run yet</span>
          )}
        </span>
        <span className="flex flex-wrap items-center gap-2">
          <LifeBuoy className="size-4 text-muted-foreground" />
          {health.failed_jobs_24h.length ? (
            <>
              Failing job types:
              {health.failed_jobs_24h.map((job) => (
                <Badge key={job.task} variant="outline" className="font-mono">
                  {job.task} × {job.count}
                </Badge>
              ))}
            </>
          ) : (
            <span className="text-muted-foreground">No background job failed in 24 hours</span>
          )}
        </span>
        <Button asChild size="sm" variant="ghost" className="ml-auto">
          <Link href="/super-admin/platform-health">
            Platform health <ArrowRight className="size-4" />
          </Link>
        </Button>
      </CardContent>
    </Card>
  );
}

export function PlatformDashboard({ spec }: { spec: PageSpec }) {
  usePlatformRealtimeInvalidation([
    { resource: 'dealerships', queryKeys: [['platform-dashboard']] },
    { resource: 'onboarding', queryKeys: [['platform-dashboard']] },
    { resource: 'integrations', queryKeys: [['platform-dashboard']] },
    { resource: 'support', queryKeys: [['platform-dashboard']] },
  ]);
  const [growthRange, setGrowthRange] = useState<'30d' | '12m'>('30d');
  const dashboard = useQuery({
    queryKey: ['platform-dashboard'],
    queryFn: fetchPlatformDashboard,
  });
  const health = useQuery({
    queryKey: ['platform-dashboard', 'health'],
    queryFn: fetchPlatformDashboardHealth,
  });
  if (dashboard.isPending) return <PlatformDashboardSkeleton />;
  if (dashboard.isError || !dashboard.data)
    return (
      <div className="space-y-6">
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <ErrorState
          title="Platform dashboard is unavailable"
          description="A Super Admin session with MFA is required. Try again in a moment."
          onRetry={() => void dashboard.refetch()}
        />
      </div>
    );
  const data = dashboard.data;

  return (
    <div className="mx-auto w-full space-y-5">
      <PageHeader spec={{ ...spec, primaryAction: undefined }} />
      <div className="grid gap-5 xl:grid-cols-12">
        <PlatformGlance kpis={data.kpis} statuses={data.tenant_statuses} />
        <Card className="shadow-none xl:col-span-7">
          <CardHeader className="flex-row items-center justify-between">
            <div>
              <CardTitle className="text-base">Requires attention</CardTitle>
              <CardDescription>
                Reviews, support requests, low Credits, failing connections and purges due soon
              </CardDescription>
            </div>
            <Button asChild size="sm" variant="ghost">
              <Link href="/super-admin/onboarding-reviews">
                Review queue <ArrowRight className="size-4" />
              </Link>
            </Button>
          </CardHeader>
          <CardContent className="grid gap-3">
            {data.attention.length ? (
              data.attention.map((item, index) => {
                const Icon = item.severity === 'high' ? CircleAlert : Clock3;
                return (
                  <Link
                    key={`${index}:${item.href}`}
                    href={item.href}
                    className="flex items-start gap-3 rounded-lg border p-4 transition-colors hover:bg-muted/50"
                  >
                    <span
                      className={`grid size-9 shrink-0 place-items-center rounded-lg ${
                        item.severity === 'high'
                          ? 'bg-red-50 text-red-600'
                          : 'bg-amber-50 text-amber-600'
                      }`}
                    >
                      <Icon className="size-4" />
                    </span>
                    <span>
                      <span className="block text-sm font-semibold">{item.title}</span>
                      <span className="mt-1 block text-xs text-muted-foreground">
                        {item.detail}
                      </span>
                    </span>
                  </Link>
                );
              })
            ) : (
              <div className="rounded-lg border border-dashed p-6 text-sm text-muted-foreground ">
                Nothing on the platform needs attention right now.
              </div>
            )}
          </CardContent>
        </Card>
      </div>
      <PulseTiles kpis={data.kpis} />
      <HealthStrip health={health.data} />
      <div className="grid gap-6 xl:grid-cols-12">
        <Card className="shadow-none xl:col-span-7">
          <CardHeader className="flex-row items-start justify-between gap-3">
            <div>
              <CardTitle className="text-base">Dealership growth</CardTitle>
              <CardDescription>New dealerships and dealerships approved to go live</CardDescription>
            </div>
            <Tabs
              value={growthRange}
              onValueChange={(value) => setGrowthRange(value === '12m' ? '12m' : '30d')}
            >
              <TabsList>
                <TabsTrigger value="30d">30 days</TabsTrigger>
                <TabsTrigger value="12m">12 months</TabsTrigger>
              </TabsList>
            </Tabs>
          </CardHeader>
          <CardContent>
            <EChart
              kind={growthRange === '12m' ? 'bar' : 'line'}
              data={growthRange === '12m' ? data.growth_12m : data.growth_30d}
              seriesNames={['New', 'Activated']}
            />
          </CardContent>
        </Card>
        <Card className="shadow-none xl:col-span-5">
          <CardHeader>
            <CardTitle className="text-base">Onboarding activity</CardTitle>
            <CardDescription>New tenants and submitted reviews, 14 days</CardDescription>
          </CardHeader>
          <CardContent>
            <EChart
              kind="bar"
              data={data.activity}
              seriesNames={['New tenants', 'Onboarding submissions']}
            />
          </CardContent>
        </Card>
      </div>
      <Card className="shadow-none">
        <CardHeader>
          <CardTitle className="text-base">Platform usage</CardTitle>
          <CardDescription>
            Leads created and background jobs finished per day, last 30 days
          </CardDescription>
        </CardHeader>
        <CardContent>
          <EChart kind="line" data={data.usage_30d} seriesNames={['Leads', 'Background jobs']} />
        </CardContent>
      </Card>
    </div>
  );
}
