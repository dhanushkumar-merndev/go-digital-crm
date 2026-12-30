'use client';

import { useQuery } from '@tanstack/react-query';
import {
  Activity,
  Bell,
  Cable,
  Database,
  HardDrive,
  ListOrdered,
  Radio,
  ServerCog,
  Workflow,
} from 'lucide-react';
import { EChart } from '@/components/charts/e-chart';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { PlatformHealthSkeleton } from '@/components/skeletons';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { humanizeEnum } from '@/lib/format';
import { providerLabel } from './platform-provider-api';
import { Badge } from '@/components/ui/badge';
import { connectionProblem } from '@/features/integrations/connection-problem';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import type { Metric, PageSpec } from '@/lib/domain';
import {
  fetchPlatformHealth,
  fetchPlatformHealthSignals,
  fetchPlatformLiveMetrics,
  type PlatformHealth,
  type PlatformHealthSignals,
  type PlatformLiveMetrics,
} from './platform-health-workspace-api';

const dateTime = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
const when = (value: string | null) => (value ? dateTime.format(new Date(value)) : '—');
const number = (value: number) => Math.round(value).toLocaleString('en-IN');

function bytes(value: number) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size.toFixed(size >= 10 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function duration(seconds: number) {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  return `${(seconds / 3600).toFixed(1)} h`;
}

type Live = Extract<PlatformLiveMetrics, { available: true }>;
type ServiceState = 'Healthy' | 'Degraded' | 'Down' | 'No signal';

/**
 * The twelve services §54.10 lists. Each reads what the platform actually knows about it:
 * whether its process answers Prometheus, sanitized errors recorded in the last 24 hours,
 * and dealership connections to it that are failing. Nothing is claimed without a signal.
 */
const serviceCatalog: Array<{
  label: string;
  job?: string;
  match?: RegExp;
}> = [
  { label: 'Authentication', job: 'crm-api', match: /auth|login|mfa|password/ },
  { label: 'Database' },
  { label: 'Object storage (Tigris)', match: /storage|tigris|presign|object|upload/ },
  { label: 'Realtime', job: 'crm-api', match: /realtime/ },
  { label: 'Background jobs', job: 'crm-worker' },
  { label: 'Email (Brevo)', match: /brevo|email|mail/ },
  { label: 'WhatsApp', job: 'crm-whatsapp', match: /whatsapp|msg91/ },
  { label: 'IVR and voice', job: 'voice-server', match: /voice|ivr|plivo|sarvam|telecmi|piopiy/ },
  { label: 'AI providers', match: /openrouter|groq|llm|(^|[_-])ai([_-]|$)/ },
  { label: 'Maps', match: /maps|geocod/ },
  {
    label: 'Lead ingestion',
    match: /lead|meta|google_ads|website|cardekho|carwale|justdial|indiamart|facebook|instagram/,
  },
  { label: 'Scheduled jobs', job: 'crm-worker' },
];

function serviceRows(workspace: PlatformHealth, signals: PlatformHealthSignals, live: Live | null) {
  return serviceCatalog.map((service) => {
    const jobState = service.job
      ? live?.services.find((row) => row.job === service.job)?.state
      : undefined;
    const errors = service.match
      ? workspace.services
          .filter((row) => service.match?.test(row.service.toLowerCase()))
          .reduce((sum, row) => sum + row.errors_24h, 0)
      : 0;
    const failing = service.match
      ? workspace.provider_attention.filter((row) =>
          service.match?.test(row.provider_key.toLowerCase()),
        ).length
      : 0;
    const notes: string[] = [];
    let state: ServiceState = 'Healthy';
    if (service.label === 'Database') {
      const share = signals.database.connections / Math.max(signals.database.max_connections, 1);
      notes.push(
        `${number(signals.database.connections)} of ${number(signals.database.max_connections)} connections`,
      );
      if (signals.database.longest_query_seconds > 30)
        notes.push(`longest query ${duration(signals.database.longest_query_seconds)}`);
      if (share > 0.85 || signals.database.longest_query_seconds > 300) state = 'Degraded';
    } else if (service.label === 'Background jobs') {
      notes.push(`${number(signals.jobs.ready)} ready, ${number(signals.jobs.running)} running`);
      if (signals.jobs.oldest_ready_seconds > 300) {
        notes.push(`oldest waiting ${duration(signals.jobs.oldest_ready_seconds)}`);
        state = 'Degraded';
      }
    } else if (service.label === 'Scheduled jobs') {
      notes.push(`${number(signals.jobs.failed_24h)} failed in 24h`);
      if (signals.jobs.failed_24h) state = 'Degraded';
    } else if (service.label === 'Realtime' && live?.api.realtime_sockets != null) {
      notes.push(`${number(live.api.realtime_sockets)} open connections`);
    } else if (service.label === 'Object storage (Tigris)') {
      notes.push(`${number(signals.storage.files)} files, ${bytes(signals.storage.bytes)}`);
    }
    if (errors) notes.push(`${number(errors)} errors in 24h`);
    if (failing) notes.push(`${failing} failing connection${failing === 1 ? '' : 's'}`);
    if (errors || failing) state = 'Degraded';
    if (jobState === 'DOWN') state = 'Down';
    else if (!service.job && !service.match && service.label !== 'Database') state = 'No signal';
    return {
      label: service.label,
      state,
      process: jobState ?? (service.job ? 'NO_METRICS' : null),
      notes: notes.join(' · ') || 'No errors recorded',
    };
  });
}

const stateBadge: Record<ServiceState, 'success' | 'warning' | 'destructive' | 'outline'> = {
  Healthy: 'success',
  Degraded: 'warning',
  Down: 'destructive',
  'No signal': 'outline',
};

function metricsFor(signals: PlatformHealthSignals, live: Live | null): Metric[] {
  const downJobs = live?.services.filter((row) => row.state === 'DOWN') ?? [];
  const apiState = live?.services.find((row) => row.job === 'crm-api')?.state;
  const errorRate = live?.api.error_rate;
  return [
    {
      label: 'API',
      value: apiState === 'UP' ? 'Up' : apiState === 'DOWN' ? 'Down' : '—',
      icon: ServerCog,
      tone: apiState === 'DOWN' ? 'rose' : apiState === 'UP' ? 'emerald' : 'blue',
      helper:
        live && live.api.requests_per_second != null
          ? `${live.api.requests_per_second.toFixed(1)} req/s · p95 ${live.api.p95_ms ?? '—'} ms`
          : 'Live metrics unavailable',
    },
    {
      label: 'Database',
      value: `${number(signals.database.connections)} / ${number(signals.database.max_connections)}`,
      icon: Database,
      tone:
        signals.database.connections / Math.max(signals.database.max_connections, 1) > 0.85
          ? 'rose'
          : 'emerald',
      helper: `Connections · ${bytes(signals.database.size_bytes)} stored`,
    },
    {
      label: 'Realtime',
      value: live?.api.realtime_sockets != null ? number(live.api.realtime_sockets) : '—',
      icon: Radio,
      tone: 'cyan',
      helper: 'Open live-update connections',
    },
    {
      label: 'Storage',
      value: bytes(signals.storage.bytes),
      icon: HardDrive,
      tone: 'violet',
      helper: `${number(signals.storage.files)} files in object storage`,
    },
    {
      label: 'Failed jobs',
      value: number(signals.jobs.failed_24h),
      icon: Workflow,
      tone: signals.jobs.failed_24h ? 'rose' : 'emerald',
      helper: `${number(signals.jobs.succeeded_24h)} succeeded in 24h`,
    },
    {
      label: 'Integrations',
      value: `${number(signals.integrations.failing)} failing`,
      icon: Cable,
      tone: signals.integrations.failing ? 'rose' : 'emerald',
      helper: `${number(signals.integrations.connections)} dealership connections`,
      href: '/super-admin/integrations-providers',
    },
    {
      label: 'Error rate',
      value: errorRate != null ? `${(errorRate * 100).toFixed(2)}%` : '—',
      icon: Activity,
      tone: errorRate != null && errorRate > 0.01 ? 'rose' : 'emerald',
      helper: 'API 5xx share, last 5 minutes',
    },
    {
      label: 'Work waiting',
      value: number(signals.jobs.ready),
      icon: ListOrdered,
      tone: signals.jobs.oldest_ready_seconds > 300 ? 'amber' : 'blue',
      helper: signals.jobs.ready
        ? `Oldest waiting ${duration(signals.jobs.oldest_ready_seconds)}`
        : `${number(signals.jobs.scheduled)} scheduled for later`,
    },
    {
      label: 'Incidents',
      value: live ? number(live.alerts.length + downJobs.length) : '—',
      icon: Bell,
      tone: live && live.alerts.length + downJobs.length ? 'rose' : 'emerald',
      helper: live ? 'Firing alerts and services down' : 'Live metrics unavailable',
    },
  ];
}

export function PlatformHealthWorkspace({ spec }: { spec: PageSpec }) {
  const workspace = useQuery({
    queryKey: ['platform-health', 'workspace'],
    queryFn: ({ signal }) => fetchPlatformHealth(signal),
  });
  const signals = useQuery({
    queryKey: ['platform-health', 'signals'],
    queryFn: ({ signal }) => fetchPlatformHealthSignals(signal),
  });
  const metrics = useQuery({
    queryKey: ['platform-health', 'metrics'],
    queryFn: fetchPlatformLiveMetrics,
    retry: false,
  });
  if (workspace.isPending || signals.isPending) return <PlatformHealthSkeleton />;
  if (workspace.isError || signals.isError || !workspace.data || !signals.data)
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <ErrorState
          description="Platform health signals are unavailable. Try again. If it keeps failing, sign out and in again."
          onRetry={() => {
            void workspace.refetch();
            void signals.refetch();
          }}
        />
      </PageShell>
    );
  const live = metrics.data?.available ? metrics.data : null;
  const liveReason = metrics.data && !metrics.data.available ? metrics.data.reason : null;
  const services = serviceRows(workspace.data, signals.data, live);
  const errorBars = [
    ...(live?.provider_failures_24h ?? []),
    ...workspace.data.services
      .filter((row) => row.errors_24h > 0)
      .map((row) => ({ name: row.service, value: row.errors_24h })),
  ]
    .sort((a, b) => b.value - a.value)
    .slice(0, 10);

  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="Is everything running? Calls to the server, background work, storage and connections."
        meta={
          <span className="text-xs text-muted-foreground">
            Checked {when(signals.data.generated_at)}
          </span>
        }
      />
      {metrics.isError || liveReason ? (
        <Alert className="border-amber-200 bg-amber-50 text-amber-900">
          <AlertTitle>Live metrics unavailable</AlertTitle>
          <AlertDescription>
            The live numbers did not arrive ({liveReason ?? 'no answer'}). The numbers below are
            current; request rates, latency and alerts are not shown.
          </AlertDescription>
        </Alert>
      ) : null}
      {live?.alerts.length ? (
        <Alert variant="destructive">
          <AlertTitle>
            {live.alerts.length} alert{live.alerts.length === 1 ? '' : 's'} firing
          </AlertTitle>
          <AlertDescription>
            <ul className="mt-1 grid gap-1">
              {live.alerts.map((alert) => (
                <li key={`${alert.name}:${alert.since}`}>
                  <span className="font-medium">{alert.name}</span> ({alert.severity}){' '}
                  {alert.summary} {alert.since ? `· since ${when(alert.since)}` : ''}
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}
      <KpiGrid metrics={metricsFor(signals.data, live)} />
      <div className="grid gap-5 xl:grid-cols-2">
        <SectionCard title="API requests" description="Requests and 5xx errors per hour, 24 hours">
          {live ? (
            <EChart kind="line" data={live.requests_24h} seriesNames={['Requests', 'Errors']} />
          ) : (
            <EmptyState bare title="No live numbers" description="The monitor is not answering." />
          )}
        </SectionCard>
        <SectionCard
          title="Background jobs"
          description="Jobs succeeded and failed per hour, 24 hours"
        >
          {live ? (
            <EChart kind="line" data={live.jobs_24h} seriesNames={['Succeeded', 'Failed']} />
          ) : (
            <EmptyState bare title="No live numbers" description="The monitor is not answering." />
          )}
        </SectionCard>
      </div>
      <div className="grid gap-5 xl:grid-cols-12">
        <SectionCard
          className="min-w-0 xl:col-span-7"
          title="Services"
          description="Process state, recorded errors and failing connections, 24 hours"
          flush
        >
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Service</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Process</TableHead>
                <TableHead>Detail</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {services.map((service) => (
                <TableRow key={service.label}>
                  <TableCell className="font-medium">{service.label}</TableCell>
                  <TableCell>
                    <Badge variant={stateBadge[service.state]}>{service.state}</Badge>
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {service.process === 'UP'
                      ? 'Answering'
                      : service.process === 'DOWN'
                        ? 'Not answering'
                        : service.process === 'NOT_SCRAPED'
                          ? 'Not monitored here'
                          : service.process === 'NO_METRICS'
                            ? 'No live metrics'
                            : '—'}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">{service.notes}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </SectionCard>
        <SectionCard
          className="min-w-0 xl:col-span-5"
          title="Errors by service"
          description="Recorded errors and failed provider calls, 24 hours"
        >
          {errorBars.length ? (
            <EChart kind="bar" data={errorBars} seriesNames={['Errors', 'Errors']} />
          ) : (
            <EmptyState bare title="No errors in 24 hours" />
          )}
        </SectionCard>
      </div>
      <div className="grid gap-5 xl:grid-cols-2">
        <SectionCard title="Failing job types" description="Last 24 hours" flush>
          {signals.data.failing_tasks.length ? (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Task</TableHead>
                  <TableHead>Failures</TableHead>
                  <TableHead>Last failed</TableHead>
                  <TableHead>Last error</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {signals.data.failing_tasks.map((task) => (
                  <TableRow key={task.task}>
                    <TableCell className="font-medium" title={task.task}>
                      {humanizeEnum(task.task.replaceAll('-', '_').toUpperCase())}
                    </TableCell>
                    <TableCell>{number(task.failures)}</TableCell>
                    <TableCell className="text-xs">{when(task.last_failed_at)}</TableCell>
                    <TableCell
                      className="max-w-72 truncate text-xs text-muted-foreground"
                      title={task.last_error ?? undefined}
                    >
                      {/^[A-Z0-9_]+$/.test(task.last_error ?? '')
                        ? connectionProblem(task.last_error)
                        : (task.last_error ?? '—')}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : (
            <EmptyState bare title="No job failed in 24 hours" />
          )}
        </SectionCard>
        <SectionCard
          title="Connections needing attention"
          description="Only the status; keys stay hidden"
          actionLabel="All integrations"
          actionHref="/super-admin/integrations-providers"
          flush
        >
          {workspace.data.provider_attention.length ? (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Connection</TableHead>
                  <TableHead>Dealership</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Last sync</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {workspace.data.provider_attention.map((connection) => (
                  <TableRow key={connection.id}>
                    <TableCell>
                      <p className="font-medium">{connection.display_name}</p>
                      <p className="text-xs text-muted-foreground">
                        {providerLabel(connection.provider_key)}
                      </p>
                    </TableCell>
                    <TableCell>{connection.organization_name}</TableCell>
                    <TableCell>
                      <Badge variant="destructive">
                        <span title={connection.last_error_code ?? undefined}>
                          {connectionProblem(connection.last_error_code) ??
                            humanizeEnum(connection.status)}
                        </span>
                      </Badge>
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {when(connection.last_sync_at)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : (
            <EmptyState bare title="No connection needs attention" />
          )}
        </SectionCard>
      </div>
      <p className="text-xs text-muted-foreground">
        Last backup: {signals.data.backup.last_status ?? 'none yet'}
        {signals.data.backup.last_finished_at
          ? ` · ${when(signals.data.backup.last_finished_at)}`
          : ''}
        {signals.data.backup.last_success_at
          ? ` · last success ${when(signals.data.backup.last_success_at)}`
          : ''}
        . Detailed dashboards are in Grafana on the server.
      </p>
    </PageShell>
  );
}
