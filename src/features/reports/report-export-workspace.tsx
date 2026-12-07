'use client';

import { Badge } from '@/components/ui/badge';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { flexRender, getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table';
import {
  Activity,
  Bot,
  Building2,
  Cable,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Download,
  FileDown,
  History,
  Inbox,
  Layers,
  Loader2,
  Megaphone,
  Network,
  PhoneCall,
  PlugZap,
  Search,
  ShieldAlert,
  ShoppingCart,
  UsersRound,
  Warehouse,
  type LucideIcon,
} from 'lucide-react';
import { EChart } from '@/components/charts/e-chart';
import {
  hasWorkspacePermission,
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { ReportExportWorkspaceSkeleton } from '@/components/skeletons';
import { StatusBadge } from '@/components/shared/status-badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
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
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { Metric, PageSpec } from '@/lib/domain';
import {
  fetchReportExports,
  fetchReportPermissions,
  presignReportDownload,
  requestReportExport,
  type ReportFileFormat,
  type ReportExportRecord,
} from './report-export-api';
import {
  parseReportExportQuery,
  reportKinds,
  reportDescriptions,
  reportLabel,
  reportPageSizes,
  toReportExportQueryString,
  type ReportExportQuery,
  type ReportKind,
} from './report-export-query';

const exportsKey = ['report-exports'] as const;

function formatDate(value: string | null) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? '—'
    : new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

function metrics(page: Awaited<ReturnType<typeof fetchReportExports>>): Metric[] {
  return [
    { label: 'Ready exports', value: String(page.kpis.ready), helper: 'Available for 30 days' },
    { label: 'In progress', value: String(page.kpis.processing), helper: 'Queued or processing' },
    { label: 'Failed', value: String(page.kpis.failed), helper: 'Retry a new request' },
    {
      label: 'Last 30 days',
      value: String(page.kpis.requested_30d),
      helper: 'Authorized requests',
    },
  ];
}

/**
 * FULL is the one Reports page most roles have. A System Administrator also has
 * Backup & Data Management, so the two split the page: REQUEST asks for a
 * report, QUEUE watches the export queue's health.
 */
export type ReportExportPreset = 'FULL' | 'REQUEST' | 'QUEUE';

const reportIcons: Record<ReportKind, [LucideIcon, string]> = {
  LEADS: [Inbox, 'bg-blue-50 text-blue-600'],
  CALLS: [PhoneCall, 'bg-teal-50 text-teal-600'],
  APPOINTMENTS: [CalendarDays, 'bg-violet-50 text-violet-600'],
  SALES: [ShoppingCart, 'bg-emerald-50 text-emerald-600'],
  INVENTORY: [Warehouse, 'bg-amber-50 text-amber-600'],
  MARKETING: [Megaphone, 'bg-pink-50 text-pink-600'],
  USER_ACTIVITY: [Activity, 'bg-blue-50 text-blue-600'],
  USER_DISTRIBUTION: [UsersRound, 'bg-violet-50 text-violet-600'],
  LOGIN_SECURITY: [ShieldAlert, 'bg-rose-50 text-rose-600'],
  BRANCH_USAGE: [Building2, 'bg-teal-50 text-teal-600'],
  ASSIGNMENT_HEALTH: [Network, 'bg-amber-50 text-amber-600'],
  MODULE_USAGE: [Layers, 'bg-indigo-50 text-indigo-600'],
  INTEGRATION_HEALTH: [Cable, 'bg-emerald-50 text-emerald-600'],
  INTEGRATION_ERRORS: [PlugZap, 'bg-rose-50 text-rose-600'],
  AI_USAGE: [Bot, 'bg-violet-50 text-violet-600'],
  AUDIT_EXPORT: [History, 'bg-slate-100 text-slate-600'],
};

export function ReportExportWorkspace({
  spec,
  preset = 'FULL',
  kinds = reportKinds,
  intro,
}: {
  spec: PageSpec;
  preset?: ReportExportPreset;
  /** Shown under the page header, e.g. backup status on Backup & Data Management. */
  intro?: ReactNode;
  /** The reports this role can ask for; administrators get the administration set. */
  kinds?: readonly ReportKind[];
}) {
  const session = useWorkspaceSession();
  const useWorkspaceBootstrap = Boolean(session?.organizationId);
  const queryScope = useMemo(() => workspaceQueryScope(session), [session]);
  const bootstrapPermissions = useWorkspaceBootstrap
    ? {
        organizationId: session!.organizationId as string,
        canExport: hasWorkspacePermission(session, 'report.export'),
      }
    : undefined;
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const [searchInput, setSearchInput] = useState(() => parseReportExportQuery(searchParams).search);
  const debouncedSearch = useDebouncedValue(searchInput, 300);
  const query = useMemo(
    () => ({ ...parseReportExportQuery(searchParams), search: debouncedSearch }),
    [debouncedSearch, searchParams],
  );
  const setQuery = useCallback(
    (next: Partial<ReportExportQuery>) => {
      const result = { ...parseReportExportQuery(new URLSearchParams(searchParams)), ...next };
      replaceQueryString(pathname, toReportExportQueryString(result));
    },
    [pathname, searchParams],
  );
  const page = useQuery({
    queryKey: [...exportsKey, ...queryScope, query],
    queryFn: ({ signal }) => fetchReportExports(query, signal),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
    gcTime: 30 * 60_000,
    refetchOnWindowFocus: false,
    refetchInterval: (state) =>
      state.state.data?.records.some((row) =>
        ['QUEUED', 'PROCESSING', 'RETRY'].includes(row.status),
      )
        ? 15_000
        : false,
  });
  const legacyPermissions = useQuery({
    queryKey: ['report-permissions', ...queryScope],
    queryFn: fetchReportPermissions,
    enabled: !useWorkspaceBootstrap,
    staleTime: 60_000,
  });
  const permissions = bootstrapPermissions ?? legacyPermissions.data;
  const [fileFormat, setFileFormat] = useState<ReportFileFormat>('CSV');
  const requestExport = useMutation({
    mutationFn: (key: ReportKind) => requestReportExport(key, fileFormat),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: exportsKey }),
  });
  const download = useMutation({
    mutationFn: presignReportDownload,
    onSuccess: ({ download_url }) => window.open(download_url, '_blank', 'noopener,noreferrer'),
  });
  const columns = useMemo<ColumnDef<ReportExportRecord>[]>(
    () => [
      {
        accessorKey: 'report_key',
        header: 'Report',
        cell: ({ getValue }) => (
          <span className="font-medium">{reportLabel(String(getValue()))}</span>
        ),
      },
      {
        accessorKey: 'file_format',
        header: 'Format',
        cell: ({ getValue }) => (
          <Badge variant="outline">{getValue() === 'XLSX' ? 'Excel' : String(getValue())}</Badge>
        ),
      },
      {
        accessorKey: 'status',
        header: 'Status',
        cell: ({ getValue }) => <StatusBadge value={String(getValue())} />,
      },
      {
        accessorKey: 'requested_by_name',
        header: 'Requested by',
        cell: ({ getValue }) => String(getValue() ?? 'You'),
      },
      {
        accessorKey: 'created_at',
        header: 'Requested',
        cell: ({ getValue }) => formatDate(String(getValue())),
      },
      {
        accessorKey: 'expires_at',
        header: 'Expires',
        cell: ({ getValue }) => formatDate(getValue() as string | null),
      },
      {
        id: 'download',
        header: '',
        cell: ({ row }) =>
          row.original.status === 'READY' && row.original.object_file_id ? (
            <Button
              variant="outline"
              size="sm"
              disabled={download.isPending}
              onClick={() => download.mutate(row.original.object_file_id!)}
            >
              <Download className="size-4" />
              Download
            </Button>
          ) : (
            <span className="text-xs text-muted-foreground">
              {row.original.safe_error_code ? 'Could not generate' : '—'}
            </span>
          ),
      },
    ],
    [download],
  );
  // TanStack Table exposes an imperative row model; React Compiler intentionally skips it.
  // eslint-disable-next-line react-hooks/incompatible-library
  const table = useReactTable({
    data: page.data?.records ?? [],
    columns,
    getCoreRowModel: getCoreRowModel(),
    manualPagination: true,
    rowCount: page.data?.total ?? 0,
  });
  if (page.isLoading || (!useWorkspaceBootstrap && legacyPermissions.isLoading))
    return <ReportExportWorkspaceSkeleton />;
  if (
    page.isError ||
    (!useWorkspaceBootstrap && legacyPermissions.isError) ||
    !permissions ||
    !page.data
  )
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <ErrorState
          title="Reports are unavailable"
          description="Confirm your report permission and scope, then try again."
          onRetry={() => void page.refetch()}
        />
      </PageShell>
    );
  const pages = Math.max(1, Math.ceil(page.data.total / query.pageSize));
  // A ring with one slice says nothing the KPI tiles do not; show it only to compare statuses.
  // A donut with one slice says nothing; show it only when there is a split to see.
  const showChart =
    preset !== 'REQUEST' && page.data.status_chart.filter((slice) => slice.value > 0).length > 1;
  const wideCatalog = !showChart;
  return (
    <div className="space-y-6">
      <PageHeader
        spec={preset === 'QUEUE' ? { ...spec, primaryAction: undefined } : spec}
        primaryActionHref="#request-export"
      />
      {intro}
      {preset !== 'REQUEST' ? <KpiGrid metrics={metrics(page.data)} /> : null}
      <div
        className={
          showChart && preset === 'FULL'
            ? 'grid gap-4 xl:grid-cols-[minmax(0,1fr)_400px]'
            : 'grid gap-4'
        }
      >
        <Card className={showChart ? 'shadow-none' : 'hidden'}>
          <CardHeader>
            <CardTitle>Export activity</CardTitle>
            <CardDescription>
              Aggregate exports only; files are private and expire after 30 days.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {page.data.status_chart.some((slice) => slice.value > 0) ? (
              <EChart kind="donut" data={page.data.status_chart} className="h-64" />
            ) : (
              // An empty ring read as a chart that failed to load.
              <p className="grid h-64 place-items-center text-center text-sm text-muted-foreground">
                No exports in the last 30 days. Request one to see its status here.
              </p>
            )}
          </CardContent>
        </Card>
        <Card
          id="request-export"
          className={preset === 'QUEUE' ? 'hidden' : 'scroll-mt-24 shadow-none'}
        >
          <CardHeader>
            <CardTitle>Request an export</CardTitle>
            <CardDescription>
              Exports run in the background and never expose provider credentials or detailed
              customer data.
            </CardDescription>
          </CardHeader>
          <CardContent
            className={
              wideCatalog ? 'grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4' : 'grid gap-2'
            }
          >
            <div className="col-span-full flex items-center gap-2 text-sm">
              <span className="text-muted-foreground">File type</span>
              {(['CSV', 'XLSX', 'PDF'] as const).map((format) => (
                <Button
                  key={format}
                  size="sm"
                  type="button"
                  variant={fileFormat === format ? 'default' : 'outline'}
                  aria-pressed={fileFormat === format}
                  onClick={() => setFileFormat(format)}
                >
                  {format === 'XLSX' ? 'Excel' : format}
                </Button>
              ))}
            </div>
            {kinds.map((kind) => {
              const [Icon, tone] = reportIcons[kind] ?? [
                FileDown,
                'bg-muted text-muted-foreground',
              ];
              const pending = requestExport.isPending && requestExport.variables === kind;
              return (
                <button
                  key={kind}
                  type="button"
                  className="group flex items-start gap-3 rounded-lg border bg-background p-3 text-left transition-colors hover:border-primary/40 hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
                  disabled={!permissions.canExport || requestExport.isPending}
                  onClick={() => requestExport.mutate(kind)}
                >
                  <span className={`grid size-9 shrink-0 place-items-center rounded-lg ${tone}`}>
                    {pending ? (
                      <Loader2 className="size-4 animate-spin" />
                    ) : (
                      <Icon className="size-4" />
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium">{reportLabel(kind)}</span>
                    <span className="block text-xs text-muted-foreground">
                      {reportDescriptions[kind] ?? 'Export as a file'}
                    </span>
                  </span>
                  <FileDown className="mt-0.5 size-4 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
                </button>
              );
            })}
            {!permissions.canExport && (
              <p className="col-span-full text-xs text-muted-foreground">
                Your role can view report history but cannot request an export.
              </p>
            )}
          </CardContent>
        </Card>
      </div>
      <Card className="overflow-hidden shadow-none">
        <CardHeader className="border-b p-4">
          <div className="flex flex-col gap-3 sm:flex-row">
            <div className="relative min-w-0 flex-1">
              <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                className="pl-9"
                value={searchInput}
                maxLength={80}
                onChange={(event) => {
                  setSearchInput(event.target.value);
                  setQuery({ search: event.target.value, page: 1 });
                }}
                placeholder="Search report or status"
              />
            </div>
            <Select
              value={String(query.pageSize)}
              onValueChange={(value) =>
                setQuery({ pageSize: Number(value) as ReportExportQuery['pageSize'], page: 1 })
              }
            >
              <SelectTrigger className="sm:w-28">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {reportPageSizes.map((size) => (
                  <SelectItem key={size} value={String(size)}>
                    {size} rows
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </CardHeader>
        <CardContent className={`p-0 ${page.isFetching ? 'opacity-60' : ''}`}>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                {table.getHeaderGroups().map((group) => (
                  <TableRow key={group.id}>
                    {group.headers.map((header) => (
                      <TableHead key={header.id}>
                        {header.isPlaceholder
                          ? null
                          : flexRender(header.column.columnDef.header, header.getContext())}
                      </TableHead>
                    ))}
                  </TableRow>
                ))}
              </TableHeader>
              <TableBody>
                {table.getRowModel().rows.map((row) => (
                  <TableRow key={row.id}>
                    {row.getVisibleCells().map((cell) => (
                      <TableCell key={cell.id}>
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </TableCell>
                    ))}
                  </TableRow>
                ))}
                {table.getRowModel().rows.length === 0 && (
                  <TableRow>
                    <TableCell
                      colSpan={columns.length}
                      className="h-28 text-center text-muted-foreground"
                    >
                      No report exports in this scope.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>
          <div className="flex items-center justify-between border-t p-3 text-sm">
            <span>
              Page {query.page} of {pages}
            </span>
            <div className="flex gap-2">
              <Button
                size="icon"
                variant="outline"
                disabled={query.page <= 1}
                onClick={() => setQuery({ page: query.page - 1 })}
              >
                <ChevronLeft className="size-4" />
              </Button>
              <Button
                size="icon"
                variant="outline"
                disabled={query.page >= pages}
                onClick={() => setQuery({ page: query.page + 1 })}
              >
                <ChevronRight className="size-4" />
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
