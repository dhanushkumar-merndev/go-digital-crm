'use client';

import { useQuery } from '@tanstack/react-query';
import {
  ArrowRight,
  Building2,
  CalendarCheck,
  CircleAlert,
  ClipboardCheck,
  Clock3,
  DatabaseBackup,
  Headset,
  LifeBuoy,
  PauseCircle,
  PlugZap,
  ShieldAlert,
  Sparkles,
  UserRoundCheck,
  UsersRound,
  Workflow,
} from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { PlatformDashboardSkeleton } from '@/components/skeletons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import type { Metric, PageSpec } from '@/lib/domain';
import { usePlatformRealtimeInvalidation } from '@/lib/realtime/use-realtime-invalidation';
import {
  fetchPlatformDashboard,
  fetchPlatformDashboardHealth,
  type PlatformDashboardData,
  type PlatformDashboardHealth,
} from './platform-dashboard-api';

const number = (value: number) => value.toLocaleString('en-IN');
const dateTime = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' });

function tenantMetrics(kpis: PlatformDashboardData['kpis']): Metric[] {
  return [
    {
      label: 'Total dealerships',
      value: number(kpis.total_dealerships),
      icon: Building2,
      tone: 'blue',
      helper: 'Excluding soft deleted',
      href: '/super-admin/dealerships',
    },
    {
      label: 'Active dealerships',
      value: number(kpis.active_dealerships),
      helper: 'Approved tenant access',
      href: '/super-admin/dealerships?status=active',
    },
    {
      label: 'Under review',
      value: number(kpis.under_review),
      icon: ClipboardCheck,
      tone: 'amber',
      helper: `${number(kpis.onboarding)} in onboarding overall`,
      href: '/super-admin/onboarding-reviews',
    },
    {
      label: 'Suspended',
      value: number(kpis.suspended),
      icon: PauseCircle,
      tone: kpis.suspended ? 'rose' : 'blue',
      helper: 'Access blocked, data kept',
      href: '/super-admin/dealerships?status=suspended',
    },
    {
      label: 'Platform users',
      value: number(kpis.total_users),
      icon: UsersRound,
      tone: 'cyan',
      helper: 'Every dealership and platform profile',
      href: '/super-admin/users-access',
    },
    {
      label: 'Active users',
      value: number(kpis.active_users_30d),
      icon: UserRoundCheck,
      tone: 'emerald',
      helper: 'Signed in within 30 days',
    },
  ];
}

function operationMetrics(kpis: PlatformDashboardData['kpis']): Metric[] {
  return [
    {
      label: 'Leads today',
      value: number(kpis.leads_today),
      icon: Sparkles,
      tone: 'blue',
      helper: 'Created across every dealership',
    },
    {
      label: 'Bookings this month',
      value: number(kpis.bookings_this_month),
      icon: CalendarCheck,
      tone: 'emerald',
      helper: 'Since the 1st',
    },
    {
      label: 'Credits consumed',
      value: number(kpis.credits_used_30d),
      tone: 'violet',
      helper: 'Last 30 days, 1 Credit = ₹1',
      href: '/super-admin/credits-usage',
    },
    {
      label: 'Active integrations',
      value: number(kpis.active_integrations),
      icon: PlugZap,
      tone: 'emerald',
      helper: 'Connected tenant accounts',
      href: '/super-admin/integrations-providers',
    },
    {
      label: 'Provider errors',
      value: number(kpis.provider_attention),
      icon: CircleAlert,
      tone: kpis.provider_attention ? 'rose' : 'blue',
      helper: 'Connections in error',
      href: '/super-admin/integrations-providers',
    },
    {
      label: 'Support sessions',
      value: number(kpis.active_support_sessions),
      icon: Headset,
      tone: kpis.active_support_sessions ? 'amber' : 'blue',
      helper: `${number(kpis.pending_support)} awaiting a dealership decision`,
      href: '/super-admin/support-sessions',
    },
    {
      label: 'Security alerts',
      value: number(kpis.security_alerts),
      icon: ShieldAlert,
      tone: kpis.security_alerts ? 'rose' : 'blue',
      helper: 'Locked accounts and suspicious sign-ins',
      href: '/super-admin/security',
    },
    {
      label: 'Failed jobs',
      value: number(kpis.failed_jobs_24h),
      icon: Workflow,
      tone: kpis.failed_jobs_24h ? 'rose' : 'blue',
      helper: 'Background jobs, last 24 hours',
      href: '/super-admin/platform-health',
    },
  ];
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
      <KpiGrid metrics={tenantMetrics(data.kpis)} />
      <KpiGrid metrics={operationMetrics(data.kpis)} />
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
            <CardTitle className="text-base">Dealership status</CardTitle>
            <CardDescription>Current distribution, soft deleted excluded</CardDescription>
          </CardHeader>
          <CardContent>
            <EChart kind="donut" data={data.tenant_statuses} />
          </CardContent>
        </Card>
      </div>
      <div className="grid gap-6 xl:grid-cols-12">
        <Card className="shadow-none xl:col-span-7">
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
        <CardContent className="grid gap-3 md:grid-cols-2">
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
                    <span className="mt-1 block text-xs text-muted-foreground">{item.detail}</span>
                  </span>
                </Link>
              );
            })
          ) : (
            <div className="rounded-lg border border-dashed p-6 text-sm text-muted-foreground md:col-span-2">
              Nothing on the platform needs attention right now.
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
