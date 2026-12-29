'use client';

import { Badge } from '@/components/ui/badge';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { flexRender, getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table';
import {
  Activity,
  BadgeIndianRupee,
  Bot,
  Building2,
  Cable,
  CalendarDays,
  Download,
  FileCheck2,
  Eye,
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
  WalletCards,
  Warehouse,
  X,
  type LucideIcon,
} from 'lucide-react';
import {
  hasWorkspacePermission,
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { DateRangeField } from '@/components/shared/date-range-dialog';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { TablePagination } from '@/components/shared/table-pagination';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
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
  previewReport,
  type ReportRequestOptions,
  fetchReportBranches,
  fetchReportExports,
  fetchReportPermissions,
  presignReportDownload,
  reportRequestErrorText,
  requestReportExport,
  type ReportFileFormat,
  type ReportExportRecord,
} from './report-export-api';
import {
  parseReportExportQuery,
  reportKinds,
  reportDescriptions,
  reportLabel,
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
    {
      label: 'Ready exports',
      value: String(page.kpis.ready),
      icon: FileCheck2,
      tone: 'emerald',
      helper: 'Available for 30 days',
    },
    {
      label: 'In progress',
      value: String(page.kpis.processing),
      icon: Loader2,
      tone: 'blue',
      helper: 'Queued or processing',
    },
    {
      label: 'Failed',
      value: String(page.kpis.failed),
      icon: ShieldAlert,
      tone: page.kpis.failed > 0 ? 'rose' : 'bg-slate-100 text-slate-600',
      helper: 'Retry a new request',
    },
    {
      label: 'Last 30 days',
      value: String(page.kpis.requested_30d),
      icon: History,
      tone: 'violet',
      helper: 'Reports asked for',
    },
  ];
}

const cellText = (value: unknown) =>
  value === null || value === undefined || value === ''
    ? '—'
    : typeof value === 'number'
      ? value.toLocaleString('en-IN')
      : typeof value === 'object'
        ? JSON.stringify(value)
        : String(value);

/** The first rows on screen, so nobody makes a file to find out what is in it. */
function ReportPreview({
  kind,
  options,
  onClose,
  onCreate,
}: {
  kind: ReportKind;
  options: ReportRequestOptions;
  onClose: () => void;
  onCreate: () => void;
}) {
  const session = useWorkspaceSession();
  const query = useQuery({
    queryKey: ['report-preview', ...workspaceQueryScope(session), kind, options],
    queryFn: ({ signal }) => previewReport(kind, options, signal),
    staleTime: 60_000,
    retry: false,
  });
  const columns = query.data?.columns.length
    ? query.data.columns
    : Object.keys(query.data?.rows[0] ?? {});
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle>{reportLabel(kind)}</DialogTitle>
          <DialogDescription>
            {query.data
              ? query.data.total > query.data.rows.length
                ? `The first ${query.data.rows.length} of ${query.data.total.toLocaleString('en-IN')} rows.`
                : `${query.data.total} rows.`
              : 'The first rows of this report.'}
          </DialogDescription>
        </DialogHeader>
        {query.isPending ? (
          <div className="h-48 animate-pulse rounded-lg bg-muted" />
        ) : query.isError ? (
          <p className="text-sm text-destructive">{reportRequestErrorText(query.error)}</p>
        ) : query.data.rows.length ? (
          <div className="overflow-x-auto rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow>
                  {columns.map((name) => (
                    <TableHead key={name} className="whitespace-nowrap">
                      {(name.charAt(0).toUpperCase() + name.slice(1)).replaceAll('_', ' ')}
                    </TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {query.data.rows.map((row, index) => (
                  <TableRow key={index}>
                    {columns.map((name) => (
                      <TableCell key={name} className="max-w-60 truncate text-xs">
                        {cellText(row[name])}
                      </TableCell>
                    ))}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        ) : (
          <p className="py-8 text-center text-sm text-muted-foreground">Nothing in this period.</p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
          <Button disabled={!query.data?.rows.length} onClick={onCreate}>
            Make the file
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * FULL is the Reports page. QUEUE is the System Administrator's Backup & Data
 * Management, which watches the export queue's health.
 */
export type ReportExportPreset = 'FULL' | 'QUEUE';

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
  INVENTORY_STOCK_REGISTER: [Warehouse, 'bg-blue-50 text-blue-600'],
  INVENTORY_AGEING: [History, 'bg-rose-50 text-rose-600'],
  INVENTORY_REQUESTS: [Inbox, 'bg-amber-50 text-amber-600'],
  INVENTORY_REPLACEMENTS: [Activity, 'bg-violet-50 text-violet-600'],
  INVENTORY_TRANSFERS: [Network, 'bg-cyan-50 text-cyan-600'],
  INVENTORY_FLEET: [CalendarDays, 'bg-emerald-50 text-emerald-600'],
  INVENTORY_ACCESSORIES: [Layers, 'bg-indigo-50 text-indigo-600'],
  INVENTORY_TEAM: [UsersRound, 'bg-teal-50 text-teal-600'],
  FINANCE_CASE_REGISTER: [Inbox, 'bg-blue-50 text-blue-600'],
  FINANCE_LENDERS: [Building2, 'bg-violet-50 text-violet-600'],
  FINANCE_DISBURSEMENTS: [BadgeIndianRupee, 'bg-emerald-50 text-emerald-600'],
  FINANCE_PENDING_DOCUMENTS: [FileCheck2, 'bg-amber-50 text-amber-600'],
  FINANCE_TEAM: [UsersRound, 'bg-teal-50 text-teal-600'],
  FINANCE_PAYOUT: [WalletCards, 'bg-indigo-50 text-indigo-600'],
  INSURANCE_REGISTER: [Inbox, 'bg-blue-50 text-blue-600'],
  INSURANCE_INSURERS: [Building2, 'bg-violet-50 text-violet-600'],
  INSURANCE_POLICIES: [FileCheck2, 'bg-emerald-50 text-emerald-600'],
  INSURANCE_PENDING_DELIVERY: [CalendarDays, 'bg-rose-50 text-rose-600'],
  INSURANCE_RENEWALS: [History, 'bg-amber-50 text-amber-600'],
  INSURANCE_TEAM: [UsersRound, 'bg-teal-50 text-teal-600'],
  INSURANCE_PAYOUT: [WalletCards, 'bg-indigo-50 text-indigo-600'],
  RTO_REGISTER: [Inbox, 'bg-blue-50 text-blue-600'],
  RTO_PENDING: [CalendarDays, 'bg-rose-50 text-rose-600'],
  RTO_FEES: [WalletCards, 'bg-emerald-50 text-emerald-600'],
  RTO_PLATES_RC: [FileCheck2, 'bg-violet-50 text-violet-600'],
  RTO_TEMPORARY: [History, 'bg-amber-50 text-amber-600'],
  RTO_TEAM: [UsersRound, 'bg-teal-50 text-teal-600'],
  RTO_COLLECTED_VS_PAID: [Building2, 'bg-indigo-50 text-indigo-600'],
  DELIVERY_REGISTER: [Inbox, 'bg-blue-50 text-blue-600'],
  DELIVERY_PENDING: [CalendarDays, 'bg-amber-50 text-amber-600'],
  DELIVERY_DELAYED: [History, 'bg-rose-50 text-rose-600'],
  DELIVERY_BAYS: [Building2, 'bg-teal-50 text-teal-600'],
  DELIVERY_FEEDBACK: [UsersRound, 'bg-violet-50 text-violet-600'],
  DELIVERY_OVERRIDES: [WalletCards, 'bg-indigo-50 text-indigo-600'],
  EXCHANGE_REGISTER: [Inbox, 'bg-blue-50 text-blue-600'],
  EXCHANGE_PENDING: [CalendarDays, 'bg-amber-50 text-amber-600'],
  EXCHANGE_OFFERS: [BadgeIndianRupee, 'bg-violet-50 text-violet-600'],
  EXCHANGE_TRANSFERS: [FileCheck2, 'bg-teal-50 text-teal-600'],
  EXCHANGE_PAYOFFS: [WalletCards, 'bg-indigo-50 text-indigo-600'],
  EXCHANGE_APPROVALS: [ShieldAlert, 'bg-rose-50 text-rose-600'],
  CARE_CSI: [BadgeIndianRupee, 'bg-violet-50 text-violet-600'],
  CARE_CALLS: [CalendarDays, 'bg-blue-50 text-blue-600'],
  CARE_COMPLAINTS: [ShieldAlert, 'bg-rose-50 text-rose-600'],
  CARE_FEEDBACK: [FileCheck2, 'bg-emerald-50 text-emerald-600'],
  CARE_LIFE_CALLS: [History, 'bg-amber-50 text-amber-600'],
  CARE_TEAM: [UsersRound, 'bg-teal-50 text-teal-600'],
  ACCESSORY_SALES: [BadgeIndianRupee, 'bg-emerald-50 text-emerald-600'],
  ACCESSORY_PER_CAR: [Layers, 'bg-indigo-50 text-indigo-600'],
  ACCESSORY_FITTING: [History, 'bg-blue-50 text-blue-600'],
  ACCESSORY_STOCK: [Warehouse, 'bg-teal-50 text-teal-600'],
  ACCESSORY_ORDERS: [ShoppingCart, 'bg-violet-50 text-violet-600'],
  ACCESSORY_RETURNS: [ShieldAlert, 'bg-rose-50 text-rose-600'],
  ACCESSORY_TEAM: [UsersRound, 'bg-amber-50 text-amber-600'],
  MKT_LEADS_BY_DAY: [History, 'bg-blue-50 text-blue-600'],
  MKT_SOURCE_QUALITY: [Layers, 'bg-indigo-50 text-indigo-600'],
  MKT_AD_SPEND: [BadgeIndianRupee, 'bg-emerald-50 text-emerald-600'],
  MKT_POSTS: [FileCheck2, 'bg-violet-50 text-violet-600'],
  MKT_BULK: [ShoppingCart, 'bg-teal-50 text-teal-600'],
  MKT_APPROVALS: [UsersRound, 'bg-amber-50 text-amber-600'],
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
  const [sectionTab, setSectionTab] = useState<'exports' | 'email'>('exports');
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
        ? 3_000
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
  const [period, setPeriod] = useState({ from: '', to: '' });
  const [reportBranch, setReportBranch] = useState('');
  const [preview, setPreview] = useState<ReportKind | null>(null);
  const branches = useQuery({
    queryKey: ['report-branches', ...queryScope],
    queryFn: ({ signal }) => fetchReportBranches(signal),
    staleTime: 5 * 60_000,
  });
  const requestExport = useMutation({
    mutationFn: (key: ReportKind) =>
      requestReportExport(key, fileFormat, {
        branchId: reportBranch,
        from: period.from,
        to: period.to,
      }),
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
        id: 'period',
        header: 'Period',
        cell: ({ row }) =>
          row.original.period_from || row.original.period_to ? (
            <span className="text-xs">
              {row.original.period_from ?? '…'} → {row.original.period_to ?? 'today'}
            </span>
          ) : (
            <span className="text-xs text-muted-foreground">Default</span>
          ),
      },
      {
        id: 'branch',
        header: 'Branch',
        cell: ({ row }) => (
          <span className="text-xs">{row.original.branch_name ?? 'All my branches'}</span>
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
  const showEmailTab = preset === 'FULL' && Boolean(intro);
  return (
    <PageShell>
      {preview ? (
        <ReportPreview
          kind={preview}
          options={{ branchId: reportBranch, from: period.from, to: period.to }}
          onClose={() => setPreview(null)}
          onCreate={() => {
            requestExport.mutate(preview);
            setPreview(null);
          }}
        />
      ) : null}
      <PageHeader
        spec={
          preset === 'QUEUE' || sectionTab === 'email'
            ? { ...spec, primaryAction: undefined }
            : spec
        }
        primaryActionHref="#request-export"
      />
      {showEmailTab ? (
        <UnderlineTabs
          ariaLabel="Reports and scheduled email reports"
          value={sectionTab}
          onValueChange={(value) => setSectionTab(value as typeof sectionTab)}
          tabs={[
            { value: 'exports', label: 'Exports & Generator' },
            { value: 'email', label: 'Scheduled Email Reports' },
          ]}
        />
      ) : (
        intro
      )}
      {showEmailTab && sectionTab === 'email' ? (
        intro
      ) : (
        <>
          <KpiGrid metrics={metrics(page.data)} />
          <Card
            id="request-export"
            className={
              preset === 'QUEUE'
                ? 'hidden'
                : 'sales-consultant-list-card scroll-mt-24 overflow-hidden border-slate-200/90 shadow-none'
            }
          >
            <CardHeader className="border-b border-slate-100 p-4">
              <CardTitle className="text-sm">Request a report</CardTitle>
              <CardDescription className="text-xs">
                Pick the period, branch and file type, then the report. It is built in the
                background; the file appears in the list below and stays for 30 days.
              </CardDescription>
              <div className="mt-3 grid grid-cols-1 items-end gap-2.5 sm:grid-cols-[1.2fr_1fr_auto]">
                <div className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
                  Period
                  <DateRangeField
                    value={period}
                    pastOnly
                    title="Report period"
                    description="Rows from this period (IST). Leave empty for each report's default period."
                    placeholder="Default period"
                    className="h-8 px-2.5 text-[10px]"
                    aria-label="Report period"
                    onApply={setPeriod}
                  />
                </div>
                <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
                  Branch
                  <Select
                    value={reportBranch || 'all'}
                    onValueChange={(value) => setReportBranch(value === 'all' ? '' : value)}
                  >
                    <SelectTrigger className="h-8 w-full" aria-label="Report branch">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All my branches</SelectItem>
                      {(branches.data ?? []).map((branch) => (
                        <SelectItem key={branch.id} value={branch.id}>
                          {branch.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </label>
                <div className="grid gap-1 text-[10px] font-medium text-label">
                  File type
                  <div className="flex gap-1">
                    {(['CSV', 'XLSX', 'PDF'] as const).map((format) => (
                      <Button
                        key={format}
                        size="sm"
                        type="button"
                        className="h-8"
                        variant={fileFormat === format ? 'default' : 'outline'}
                        aria-pressed={fileFormat === format}
                        onClick={() => setFileFormat(format)}
                      >
                        {format === 'XLSX' ? 'Excel' : format}
                      </Button>
                    ))}
                  </div>
                </div>
              </div>
            </CardHeader>
            <CardContent className="grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {kinds.map((kind) => {
                const [Icon, tone] = reportIcons[kind] ?? [
                  FileDown,
                  'bg-muted text-muted-foreground',
                ];
                const pending = requestExport.isPending && requestExport.variables === kind;
                return (
                  <div key={kind} className="relative">
                    <button
                      type="button"
                      className="group flex h-full w-full pr-11 items-start gap-3 rounded-lg border bg-background p-3 text-left transition-colors hover:border-primary/40 hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
                      disabled={!permissions.canExport || requestExport.isPending}
                      onClick={() => requestExport.mutate(kind)}
                    >
                      <span
                        className={`grid size-9 shrink-0 place-items-center rounded-lg ${tone}`}
                      >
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
                    </button>
                    {permissions.canExport ? (
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        className="absolute right-1.5 top-1.5 size-8 text-muted-foreground"
                        aria-label={`See the first rows of ${reportLabel(kind)}`}
                        title="See the first rows"
                        onClick={() => setPreview(kind)}
                      >
                        <Eye className="size-4" />
                      </Button>
                    ) : null}
                  </div>
                );
              })}
              {requestExport.isError ? (
                <p className="col-span-full rounded-md bg-amber-50 p-2.5 text-xs text-amber-900">
                  {reportRequestErrorText(requestExport.error)}
                </p>
              ) : requestExport.isSuccess ? (
                <p className="col-span-full rounded-md bg-emerald-50 p-2.5 text-xs text-emerald-900">
                  Requested. It shows as Queued below and becomes Ready to download in a minute or
                  two.
                </p>
              ) : null}
              {!permissions.canExport && (
                <p className="col-span-full text-xs text-muted-foreground">
                  Your role can view report history but cannot request a report.
                </p>
              )}
            </CardContent>
          </Card>
          <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
            <CardContent className="p-0">
              <div className="flex flex-wrap items-end justify-between gap-3 border-b border-slate-100 px-4 py-3">
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-heading">Your reports</p>
                  <p className="text-xs text-muted-foreground">
                    Each file is kept until the date shown; Download fetches it again.
                  </p>
                </div>
                <div className="flex items-end gap-2">
                  <label className="grid w-72 min-w-0 gap-1 text-xs font-medium text-heading-soft">
                    Search
                    <span className="relative">
                      <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                      <Input
                        className="h-8 bg-white pl-8 pr-7 text-sm"
                        value={searchInput}
                        maxLength={80}
                        onChange={(event) => {
                          setSearchInput(event.target.value);
                          setQuery({ search: event.target.value, page: 1 });
                        }}
                        placeholder="Report or status"
                        aria-label="Search reports"
                      />
                      {searchInput ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="absolute right-1 top-1/2 size-6 -translate-y-1/2 text-muted-foreground"
                          onClick={() => {
                            setSearchInput('');
                            setQuery({ search: '', page: 1 });
                          }}
                          aria-label="Clear search"
                        >
                          <X className="size-3.5" />
                        </Button>
                      ) : null}
                    </span>
                  </label>
                  {searchInput ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-8"
                      onClick={() => {
                        setSearchInput('');
                        setQuery({ search: '', page: 1 });
                      }}
                    >
                      Clear
                    </Button>
                  ) : null}
                </div>
              </div>
              <div className={`overflow-x-auto ${page.isFetching ? 'opacity-60' : ''}`}>
                <Table>
                  <TableHeader>
                    {table.getHeaderGroups().map((group) => (
                      <TableRow key={group.id}>
                        {group.headers.map((header) => (
                          <TableHead key={header.id} className="uppercase">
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
                          {searchInput
                            ? 'No report matches the search.'
                            : 'No reports yet. Request one above.'}
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
              </div>
              <TablePagination
                page={query.page}
                pageSize={query.pageSize}
                total={page.data.total}
                hasNextPage={query.page * query.pageSize < page.data.total}
                onPageChange={(next) => setQuery({ page: next })}
                onPageSizeChange={(size) =>
                  setQuery({ pageSize: size as ReportExportQuery['pageSize'], page: 1 })
                }
              />
            </CardContent>
          </Card>
        </>
      )}
    </PageShell>
  );
}
