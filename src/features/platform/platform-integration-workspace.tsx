'use client';

import { TablePagination } from '@/components/shared/table-pagination';
import { useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Cable, CircleAlert, RadioTower, RefreshCw, Search, Workflow, X } from 'lucide-react';
import { EChart } from '@/components/charts/e-chart';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { PlatformIntegrationSkeleton } from '@/components/skeletons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { Metric } from '@/lib/domain';
import {
  fetchPlatformIntegrationWorkspace,
  type PlatformIntegrationStatus,
} from './platform-integration-workspace-api';

function pretty(value: string) {
  return value.replaceAll('_', ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function formatDate(value: string | null) {
  if (!value) return 'Never';
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? 'Unavailable'
    : new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

/** Every dealership's connections, one row each. The Dealership connections tab. */
const linkStatuses = ['ALL', 'CONNECTED', 'ATTENTION', 'PENDING'] as const;

export function TenantConnectionsTab() {
  // `?q=` and `?status=` let other pages open this list already filtered, e.g. a dealership's
  // failing connections from the Dealerships peek panel.
  const searchParams = useSearchParams();
  const linkedStatus = searchParams.get('status');
  const [searchInput, setSearchInput] = useState(() => (searchParams.get('q') ?? '').slice(0, 80));
  const search = useDebouncedValue(searchInput, 300);
  const [status, setStatus] = useState<PlatformIntegrationStatus>(() =>
    linkStatuses.includes(linkedStatus as PlatformIntegrationStatus)
      ? (linkedStatus as PlatformIntegrationStatus)
      : 'ALL',
  );
  const [page, setPage] = useState(1);
  const query = useQuery({
    queryKey: ['platform-integration-workspace', page, search, status],
    queryFn: ({ signal }) => fetchPlatformIntegrationWorkspace({ page, search, status, signal }),
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });
  const result = query.data;
  const metrics: Metric[] = result
    ? [
        {
          label: 'Connections',
          value: result.kpis.total_connections.toLocaleString('en-IN'),
          icon: Cable,
          tone: 'blue',
        },
        {
          label: 'Healthy',
          value: result.kpis.healthy_connections.toLocaleString('en-IN'),
          icon: RadioTower,
          tone: 'emerald',
        },
        {
          label: 'Needs attention',
          value: result.kpis.attention_connections.toLocaleString('en-IN'),
          icon: CircleAlert,
          tone: result.kpis.attention_connections > 0 ? 'rose' : 'emerald',
        },
        {
          label: 'Provider events · 7d',
          value: result.kpis.events_last_7_days.toLocaleString('en-IN'),
          icon: Workflow,
          tone: 'violet',
        },
        {
          label: 'Sync runs · 7d',
          value: result.kpis.sync_runs_last_7_days.toLocaleString('en-IN'),
          icon: RefreshCw,
          tone: 'cyan',
        },
      ]
    : [];

  return (
    <div className="space-y-5">
      {query.isPending ? <PlatformIntegrationSkeleton /> : null}
      {result ? <KpiGrid metrics={metrics} /> : null}
      <UnderlineTabs
        ariaLabel="Filter dealership connections by status"
        value={status}
        onValueChange={(value) => {
          setStatus(value as PlatformIntegrationStatus);
          setPage(1);
        }}
        tabs={[
          {
            value: 'ALL',
            label: result
              ? `All (${result.kpis.total_connections.toLocaleString('en-IN')})`
              : 'All connections',
          },
          {
            value: 'CONNECTED',
            label: result
              ? `Healthy (${result.status_overview.healthy.toLocaleString('en-IN')})`
              : 'Healthy',
          },
          {
            value: 'ATTENTION',
            label: result
              ? `Needs attention (${result.status_overview.attention.toLocaleString('en-IN')})`
              : 'Needs attention',
          },
          {
            value: 'PENDING',
            label: result
              ? `Pending (${result.status_overview.pending.toLocaleString('en-IN')})`
              : 'Pending setup',
          },
        ]}
      />
      {query.isError ? (
        <ErrorState
          title="Dealership connections unavailable"
          description="Confirm Super Admin MFA access and try again."
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      ) : null}
      {result ? (
        <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_300px]">
          <SectionCard
            title="Dealership connections"
            description="Server-side filters · newest connection activity first"
            flush
            action={
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative w-64 max-w-full">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    value={searchInput}
                    onChange={(event) => {
                      setSearchInput(event.target.value);
                      setPage(1);
                    }}
                    className="h-8 pl-8 pr-7 text-xs"
                    placeholder="Search provider or dealership…"
                    aria-label="Search platform integrations"
                  />
                  {searchInput ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="absolute right-1 top-1/2 size-6 -translate-y-1/2 text-muted-foreground"
                      onClick={() => {
                        setSearchInput('');
                        setPage(1);
                      }}
                      aria-label="Clear connection search"
                    >
                      <X className="size-3.5" />
                    </Button>
                  ) : null}
                </div>
                {searchInput || status !== 'ALL' ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-8 px-2 text-xs"
                    onClick={() => {
                      setSearchInput('');
                      setStatus('ALL');
                      setPage(1);
                    }}
                  >
                    Clear filters
                  </Button>
                ) : null}
              </div>
            }
          >
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Provider</TableHead>
                    <TableHead>Dealership</TableHead>
                    <TableHead>Scope</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Last sync</TableHead>
                    <TableHead className="text-right">Events · 30d</TableHead>
                    <TableHead className="text-right">Sync runs · 30d</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {result.records.map((connection) => (
                    <TableRow key={connection.id} className="hover:bg-slate-50/70">
                      <TableCell>
                        <p className="font-medium text-heading">{connection.display_name}</p>
                        <p className="text-xs text-muted-foreground">
                          {pretty(connection.provider_key)}
                          {connection.external_account_hint
                            ? ` · ${connection.external_account_hint}`
                            : ''}
                        </p>
                      </TableCell>
                      <TableCell className="font-medium">{connection.organization_name}</TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {pretty(connection.scope_mode)}
                      </TableCell>
                      <TableCell>
                        <Badge
                          variant={
                            connection.has_attention
                              ? 'destructive'
                              : connection.status === 'CONNECTED'
                                ? 'success'
                                : 'outline'
                          }
                        >
                          {connection.has_attention ? 'Attention' : pretty(connection.status)}
                        </Badge>
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                        {formatDate(connection.last_sync_at)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {connection.events_last_30_days.toLocaleString('en-IN')}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {connection.sync_runs_last_30_days.toLocaleString('en-IN')}
                      </TableCell>
                    </TableRow>
                  ))}
                  {!result.records.length ? (
                    <TableRow>
                      <TableCell colSpan={7} className="p-6">
                        <EmptyState
                          bare
                          title="No provider connections match"
                          description="Clear the search or switch status tab to inspect all connections."
                          action={
                            searchInput || status !== 'ALL' ? (
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => {
                                  setSearchInput('');
                                  setStatus('ALL');
                                  setPage(1);
                                }}
                              >
                                Clear filters
                              </Button>
                            ) : undefined
                          }
                        />
                      </TableCell>
                    </TableRow>
                  ) : null}
                </TableBody>
              </Table>
            </div>
            <TablePagination
              page={page}
              pageSize={25}
              total={result.total}
              onPageChange={setPage}
            />
          </SectionCard>
          <SectionCard
            title="Connection status"
            description="Current platform-visible connection health"
            className="h-fit"
          >
            <EChart
              kind="donut"
              data={[
                { name: 'Healthy', value: result.status_overview.healthy },
                { name: 'Attention', value: result.status_overview.attention },
                { name: 'Pending', value: result.status_overview.pending },
              ]}
              className="h-60"
            />
          </SectionCard>
        </div>
      ) : null}
    </div>
  );
}
