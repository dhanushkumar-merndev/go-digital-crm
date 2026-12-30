'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Ban, CircleAlert, CircleCheck, PlugZap, RotateCcw, TriangleAlert } from 'lucide-react';
import { usePathname, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { TablePagination } from '@/components/shared/table-pagination';
import { PlatformIntegrationSkeleton } from '@/components/skeletons';
import { Badge } from '@/components/ui/badge';
import { failedEventName, failedEventReason } from '@/features/administration/failed-events-api';
import { connectionProblem } from '@/features/integrations/connection-problem';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { useCursorPages } from '@/hooks/use-cursor-pages';
import type { Metric, PageSpec } from '@/lib/domain';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { TenantConnectionsTab } from './platform-integration-workspace';
import {
  fetchPlatformProviderErrors,
  fetchPlatformProviderPage,
  providerCatalog,
  providerLabel,
  retryProviderEvent,
  setProviderNewConnections,
  type PlatformProvider,
  type PlatformProviderError,
  type ProviderErrorCursor,
} from './platform-provider-api';
import { platformErrorText, ReasonDialog } from './reason-dialog';

const dateTime = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
const when = (value: string | null) => (value ? dateTime.format(new Date(value)) : '—');
const statusVariant = {
  HEALTHY: 'success',
  WARNING: 'warning',
  FAILED: 'destructive',
  DISABLED: 'outline',
} as const;
const statusLabel = {
  HEALTHY: 'Healthy',
  WARNING: 'Warning',
  FAILED: 'Failed',
  DISABLED: 'Closed to new',
} as const;
const errorMessages = {
  INVALID_PROVIDER_SETTING: 'Give a reason of at least 5 characters.',
  REASON_REQUIRED: 'Give a reason of at least 5 characters.',
  PROVIDER_EVENT_NOT_FAILED: 'This event is no longer failed; it may already be retrying.',
  PLATFORM_ADMIN_REQUIRED: 'Super Admin MFA is required.',
};

type View = 'providers' | 'connections';

function ProviderErrors({ providers }: { providers: PlatformProvider[] }) {
  const queryClient = useQueryClient();
  const [providerKey, setProviderKey] = useState<string>('ALL');
  const [pageSize, setPageSize] = useState(25);
  const pages = useCursorPages<ProviderErrorCursor>();
  const [retrying, setRetrying] = useState<PlatformProviderError | null>(null);
  const [error, setError] = useState<string | null>(null);
  const query = useQuery({
    queryKey: ['platform-provider-errors', providerKey, pageSize, pages.cursor],
    queryFn: ({ signal }) =>
      fetchPlatformProviderErrors({
        providerKey: providerKey === 'ALL' ? null : providerKey,
        cursor: pages.cursor,
        pageSize,
        signal,
      }),
    placeholderData: keepPreviousData,
  });
  const retry = useMutation({
    mutationFn: retryProviderEvent,
    onSuccess: () => {
      setRetrying(null);
      void queryClient.invalidateQueries({ queryKey: ['platform-provider-errors'] });
      void queryClient.invalidateQueries({ queryKey: ['platform-provider-page'] });
    },
    onError: (failure) => setError(platformErrorText(failure, errorMessages)),
  });

  return (
    <SectionCard
      title="Failed provider events"
      description="Leads and messages that failed after every try. Customer details are never shown."
      action={
        <Select
          value={providerKey}
          onValueChange={(value) => {
            setProviderKey(value);
            pages.reset();
          }}
        >
          <SelectTrigger className="h-8 w-56" aria-label="Filter by provider">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="ALL">All providers</SelectItem>
            {providers.map((provider) => (
              <SelectItem key={provider.provider_key} value={provider.provider_key}>
                {providerLabel(provider.provider_key)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      }
      flush
    >
      {query.isError ? (
        <ErrorState onRetry={() => void query.refetch()} />
      ) : query.data?.rows.length ? (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Received</TableHead>
              <TableHead>Provider</TableHead>
              <TableHead>Dealership</TableHead>
              <TableHead>Connection</TableHead>
              <TableHead>Event</TableHead>
              <TableHead>Error</TableHead>
              <TableHead>Attempts</TableHead>
              <TableHead className="text-right">
                <span className="sr-only">Action</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {query.data.rows.map((row) => (
              <TableRow key={row.id}>
                <TableCell className="text-xs">{when(row.received_at)}</TableCell>
                <TableCell className="font-medium">{providerLabel(row.provider_key)}</TableCell>
                <TableCell>{row.organization_name}</TableCell>
                <TableCell className="text-xs text-muted-foreground">
                  {row.connection_name}
                </TableCell>
                <TableCell>{failedEventName(row.event_type)}</TableCell>
                <TableCell
                  className="min-w-64 max-w-md whitespace-normal text-xs"
                  title={row.safe_error_code ?? undefined}
                >
                  {failedEventReason(row.safe_error_code)}
                </TableCell>
                <TableCell>{row.attempt_count}</TableCell>
                <TableCell className="text-right">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setError(null);
                      setRetrying(row);
                    }}
                  >
                    <RotateCcw className="size-3.5" /> Retry
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : query.isPending ? null : (
        <EmptyState bare title="No failed events" description="Nothing has run out of retries." />
      )}
      <TablePagination
        page={pages.page}
        pageSize={pageSize}
        hasNextPage={Boolean(query.data?.nextCursor)}
        onPageChange={(next) =>
          next < pages.page ? pages.previous() : pages.next(query.data?.nextCursor ?? null)
        }
        onPageSizeChange={(size) => {
          setPageSize(size);
          pages.reset();
        }}
      />
      <ReasonDialog
        open={retrying !== null}
        onOpenChange={(open) => (open ? null : setRetrying(null))}
        title="Retry this event?"
        description={
          retrying
            ? `${providerLabel(retrying.provider_key)} · ${failedEventName(retrying.event_type)} for ${retrying.organization_name}. It is tried again within a minute.`
            : ''
        }
        confirmLabel="Retry event"
        pendingLabel="Queuing…"
        error={error}
        onConfirm={(reason) =>
          retrying ? retry.mutateAsync({ eventId: retrying.id, reason }).catch(() => null) : null
        }
      />
    </SectionCard>
  );
}

function ProvidersTab() {
  const queryClient = useQueryClient();
  const [toggling, setToggling] = useState<PlatformProvider | null>(null);
  const [error, setError] = useState<string | null>(null);
  const query = useQuery({
    queryKey: ['platform-provider-page'],
    queryFn: ({ signal }) => fetchPlatformProviderPage(signal),
  });
  const toggle = useMutation({
    mutationFn: setProviderNewConnections,
    onSuccess: () => {
      setToggling(null);
      void queryClient.invalidateQueries({ queryKey: ['platform-provider-page'] });
    },
    onError: (failure) => setError(platformErrorText(failure, errorMessages)),
  });
  if (query.isPending) return <PlatformIntegrationSkeleton />;
  if (query.isError || !query.data)
    return (
      <ErrorState
        title="Providers are unavailable"
        description="Try again. If it keeps failing, sign out and in again."
        onRetry={() => void query.refetch()}
      />
    );
  const { kpis, providers, events_14d } = query.data;
  const metrics: Metric[] = [
    { label: 'Active providers', value: String(kpis.providers), icon: PlugZap, tone: 'blue' },
    { label: 'Healthy', value: String(kpis.healthy), icon: CircleCheck, tone: 'emerald' },
    {
      label: 'Warning',
      value: String(kpis.warning),
      icon: TriangleAlert,
      tone: kpis.warning ? 'amber' : 'blue',
    },
    {
      label: 'Failed',
      value: String(kpis.failed),
      icon: CircleAlert,
      tone: kpis.failed ? 'rose' : 'blue',
    },
    {
      label: 'Closed to new connections',
      value: String(kpis.disabled),
      icon: Ban,
      tone: 'violet',
    },
    {
      label: 'Failed events today',
      value: String(kpis.failures_today),
      tone: kpis.failures_today ? 'rose' : 'emerald',
      helper: 'Out of retries',
    },
  ];
  const nextEnabled = toggling ? !toggling.new_connections_enabled : true;

  return (
    <>
      <KpiGrid metrics={metrics} />
      <div className="grid gap-5 xl:grid-cols-12">
        <SectionCard
          className="min-w-0 xl:col-span-5"
          title="Provider events"
          description="Processed and failed webhook events per day, 14 days"
        >
          <EChart kind="line" data={events_14d} seriesNames={['Processed', 'Failed']} />
        </SectionCard>
        <SectionCard
          className="min-w-0 xl:col-span-7"
          title="Provider health"
          description="Status across every dealership connection"
        >
          <EChart
            kind="donut"
            data={[
              { name: 'Healthy', value: kpis.healthy },
              { name: 'Warning', value: kpis.warning },
              { name: 'Failed', value: kpis.failed },
              {
                name: 'Closed to new',
                value: providers.filter((p) => p.status === 'DISABLED').length,
              },
            ].filter((slice) => slice.value > 0)}
          />
        </SectionCard>
      </div>
      <SectionCard
        title="Providers"
        description="Every service your dealerships connect to. Keys are never shown."
        flush
      >
        {providers.length ? (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Provider</TableHead>
                <TableHead>Type</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Dealerships</TableHead>
                <TableHead>Connections</TableHead>
                <TableHead>Events today</TableHead>
                <TableHead>Failed · 30d</TableHead>
                <TableHead>Last error</TableHead>
                <TableHead className="text-right">New connections</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {providers.map((provider) => (
                <TableRow key={provider.provider_key}>
                  <TableCell>
                    <p className="font-medium">{providerLabel(provider.provider_key)}</p>
                  </TableCell>
                  <TableCell className="text-xs">
                    {providerCatalog[provider.provider_key]?.type ?? '—'}
                  </TableCell>
                  <TableCell>
                    <Badge variant={statusVariant[provider.status]}>
                      {statusLabel[provider.status]}
                    </Badge>
                  </TableCell>
                  <TableCell>{provider.tenants}</TableCell>
                  <TableCell>
                    {provider.connections}
                    {provider.failing ? (
                      <span className="text-xs text-red-600"> · {provider.failing} failing</span>
                    ) : null}
                  </TableCell>
                  <TableCell>{provider.events_today}</TableCell>
                  <TableCell>{provider.failures_30d}</TableCell>
                  <TableCell className="text-xs">
                    {provider.last_error_code ? (
                      <>
                        <span title={provider.last_error_code}>
                          {connectionProblem(provider.last_error_code)}
                        </span>
                        <span className="block text-muted-foreground">
                          {when(provider.last_error_at)}
                        </span>
                      </>
                    ) : (
                      '—'
                    )}
                  </TableCell>
                  <TableCell className="text-right">
                    <Button
                      size="sm"
                      variant={provider.new_connections_enabled ? 'outline' : 'default'}
                      onClick={() => {
                        setError(null);
                        setToggling(provider);
                      }}
                      title={provider.disabled_reason ?? undefined}
                    >
                      {provider.new_connections_enabled ? 'Stop new' : 'Allow new'}
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : (
          <EmptyState bare title="No provider connections yet" />
        )}
      </SectionCard>
      <ProviderErrors providers={providers} />
      <ReasonDialog
        open={toggling !== null}
        onOpenChange={(open) => (open ? null : setToggling(null))}
        title={
          nextEnabled
            ? `Allow new ${toggling ? providerLabel(toggling.provider_key) : ''} connections?`
            : `Stop new ${toggling ? providerLabel(toggling.provider_key) : ''} connections?`
        }
        description={
          nextEnabled
            ? 'Dealerships can connect this provider again.'
            : 'Dealerships cannot add a new connection to this provider. Existing connections keep working and can still be reconnected.'
        }
        confirmLabel={nextEnabled ? 'Allow new connections' : 'Stop new connections'}
        destructive={!nextEnabled}
        error={error}
        onConfirm={(reason) =>
          toggling
            ? toggle
                .mutateAsync({ providerKey: toggling.provider_key, enabled: nextEnabled, reason })
                .catch(() => null)
            : null
        }
      />
    </>
  );
}

/**
 * `/super-admin/integrations-providers`: Providers (adapter level, across dealerships) and
 * Dealership connections (every tenant connection). `?view=connections` opens the second.
 */
export function PlatformIntegrationWorkspace({ spec }: { spec: PageSpec }) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [view, setView] = useState<View>(
    searchParams.get('view') === 'connections' ? 'connections' : 'providers',
  );
  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="Are the connections working? For every service and every dealership. Keys are never shown."
      />
      <UnderlineTabs
        ariaLabel="Provider views"
        value={view}
        onValueChange={(value) => {
          const next: View = value === 'connections' ? 'connections' : 'providers';
          setView(next);
          replaceQueryString(pathname, next === 'connections' ? 'view=connections' : '');
        }}
        tabs={[
          { value: 'providers', label: 'Providers' },
          { value: 'connections', label: 'Dealership connections' },
        ]}
      />
      {view === 'providers' ? <ProvidersTab /> : <TenantConnectionsTab />}
    </PageShell>
  );
}
