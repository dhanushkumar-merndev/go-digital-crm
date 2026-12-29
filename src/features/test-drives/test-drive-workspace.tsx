'use client';

import { renderSortableHeader } from '@/components/shared/sort-header';
import { TablePagination } from '@/components/shared/table-pagination';
import { ErrorState } from '@/components/shared/page-states';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { getCoreRowModel, useReactTable, type Cell, type ColumnDef } from '@tanstack/react-table';
import {
  CalendarClock,
  CheckCircle2,
  CircleX,
  Flag,
  MapPin,
  MessageSquareText,
  MoreHorizontal,
  Play,
  Plus,
  Route,
  Search,
  TrendingUp,
  X,
} from 'lucide-react';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import {
  focusRowElementId,
  focusedRowClassName,
  readFocusParam,
  useFocusedRows,
} from '@/lib/navigation/focus-row';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { useCallback, useMemo, useState } from 'react';
import {
  hasWorkspacePermission,
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { CatalogThumbnail } from '@/components/shared/catalog-thumbnail';
import { DatePickerInput } from '@/components/ui/date-picker-input';
import { resolveEntityImageUrl, useCatalogCoverUrls, useObjectImageUrls } from '@/lib/media-urls';
import { fallbackVehicleImage } from '@/lib/vehicle-image';
import { overdueTableRowClassName } from '@/components/shared/table-row-styles';
import { RefreshFailedNotice } from '@/components/shared/refresh-failed-notice';
import { TestDrivesSkeleton } from '@/components/skeletons/sales-consultant-skeletons';
import { StatusBadge } from '@/components/shared/status-badge';
import { useSalesConsultantCache } from '@/features/sales-consultant/sales-consultant-cache';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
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
import { useTenantRealtimeInvalidation } from '@/lib/realtime/use-realtime-invalidation';
import {
  fetchTestDrivePermissions,
  fetchTestDriveWorkspace,
  type TestDriveAnchorKind,
  type TestDrivePermissions,
  type TestDriveRecord,
  type TestDriveWorkspaceResult,
} from './test-drive-workspace-api';
import {
  TestDriveAnchorDialog,
  TestDriveCancelDialog,
  TestDriveFeedbackDialog,
  TestDriveFinalizeDialog,
} from './test-drive-workspace-dialogs';
import { TestDriveActiveView } from './test-drive-active-view';
import { TestDriveCreateView } from './test-drive-create-view';
import {
  parseTestDriveQuery,
  testDriveViews,
  toTestDriveQueryString,
  type TestDriveQuery,
} from './test-drive-workspace-query';
import { recordDetailHref } from '@/lib/navigation/record-links';

function label(value: string) {
  return value
    .replaceAll('-', ' ')
    .replaceAll('_', ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function dateTime(value: string | null) {
  if (!value) return 'Not recorded';
  return new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Asia/Kolkata',
  }).format(new Date(value));
}

function expectedEnd(record: TestDriveRecord) {
  return dateTime(
    new Date(
      new Date(record.scheduled_at).getTime() + record.expected_duration_minutes * 60_000,
    ).toISOString(),
  );
}

/** Still Ready on a day that has already passed: the Today tab keeps these in
 * the queue so a missed drive is not hidden, and the row says so. */
function isOverdueDrive(record: TestDriveRecord) {
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  return record.status === 'READY' && new Date(record.scheduled_at) < startOfToday;
}

// The canonical Test drives set, in the same order on every role's page.
function testDriveMetrics(result: TestDriveWorkspaceResult): Metric[] {
  const conversion = result.kpis.completed
    ? Math.round((result.kpis.converted / result.kpis.completed) * 100)
    : 0;
  return [
    {
      label: 'Today',
      value: result.kpis.today.toLocaleString('en-IN'),
      helper: result.kpis.overdue
        ? `${result.kpis.overdue.toLocaleString('en-IN')} overdue from earlier days`
        : 'Scheduled for today',
      icon: Route,
      tone: 'bg-blue-50 text-blue-600',
    },
    {
      label: 'Upcoming',
      value: result.kpis.upcoming.toLocaleString('en-IN'),
      helper: 'Booked after today',
      icon: CalendarClock,
      tone: 'bg-indigo-50 text-indigo-600',
    },
    {
      label: 'Active',
      value: result.kpis.active.toLocaleString('en-IN'),
      helper: 'On the road right now',
      icon: Play,
      tone: 'bg-violet-50 text-violet-600',
    },
    {
      label: 'Completed',
      value: result.kpis.completed.toLocaleString('en-IN'),
      helper: `${result.kpis.completed_this_month.toLocaleString('en-IN')} completed this month`,
      icon: CheckCircle2,
      tone: 'bg-emerald-50 text-emerald-600',
    },
    {
      label: 'Cancelled',
      value: result.kpis.cancelled.toLocaleString('en-IN'),
      helper: `Of ${result.kpis.total.toLocaleString('en-IN')} booked`,
      icon: CircleX,
      tone: 'bg-rose-50 text-rose-600',
    },
    {
      label: 'Conversion after test drive',
      value: `${conversion}%`,
      helper: 'Completed drives with a quotation',
      icon: TrendingUp,
      tone: 'bg-cyan-50 text-cyan-600',
    },
  ];
}

type TestDriveActionState =
  | { kind: 'cancel'; record: TestDriveRecord }
  | { kind: 'anchor'; anchorKind: TestDriveAnchorKind; record: TestDriveRecord }
  | { kind: 'finalize'; record: TestDriveRecord }
  | { kind: 'feedback'; record: TestDriveRecord };

// flexRender mounts a function cell as a component; when `columns` is rebuilt on a
// refetch every cell remounts and an open row menu closes. The cells are hook-free,
// so they are called directly.
function renderTestDriveCell(cell: Cell<TestDriveRecord, unknown>) {
  const render = cell.column.columnDef.cell;
  return typeof render === 'function' ? render(cell.getContext()) : render;
}

function TestDriveTable({
  result,
  query,
  role,
  permissions,
  isFetching,
  onQueryChange,
  onAction,
  onOpen,
  focusedRowIds,
}: {
  result: TestDriveWorkspaceResult;
  query: TestDriveQuery;
  role: string;
  permissions: TestDrivePermissions;
  isFetching: boolean;
  onQueryChange: (next: Partial<TestDriveQuery>) => void;
  onAction: (action: TestDriveActionState) => void;
  onOpen: (record: TestDriveRecord) => void;
  focusedRowIds: ReadonlySet<string>;
}) {
  const coverUrls = useCatalogCoverUrls(result.records.map((r) => r.cover_image_id)).data;
  const objectUrls = useObjectImageUrls(result.records.map((r) => r.photo_object_file_id)).data;
  const columns = useMemo<ColumnDef<TestDriveRecord>[]>(
    () => [
      {
        id: 'customer',
        header: 'Customer',
        cell: ({ row }) => (
          <div className="flex min-w-40 items-center gap-2.5">
            <span className="grid size-8 shrink-0 place-items-center rounded-full bg-blue-50 text-xs font-semibold text-blue-600">
              {row.original.customer_name
                .split(' ')
                .filter(Boolean)
                .slice(0, 2)
                .map((part) => part[0]?.toUpperCase())
                .join('') || '—'}
            </span>
            <div>
              <Link
                href={recordDetailHref(role, row.original) ?? '#'}
                className="font-semibold hover:text-primary hover:underline"
              >
                {row.original.customer_name}
              </Link>
              <p className="text-xs text-muted-foreground">{row.original.phone ?? 'No phone'}</p>
            </div>
          </div>
        ),
      },
      {
        id: 'vehicle',
        header: 'Vehicle',
        cell: ({ row }) => {
          const item = row.original;
          const title =
            [item.brand_name, item.model_name].filter(Boolean).join(' ') || 'Vehicle not specified';
          const src = resolveEntityImageUrl({
            objectFileId: item.photo_object_file_id,
            coverImageId: item.cover_image_id,
            objectUrls,
            coverUrls,
            fallback: fallbackVehicleImage(item.model_name ?? ''),
          });
          return (
            <div className="flex min-w-52 items-center gap-2.5">
              <CatalogThumbnail src={src} alt={title} size="sm" />
              <div className="min-w-0">
                <p className="truncate font-medium text-heading">{title}</p>
                <p className="truncate text-xs text-muted-foreground">
                  {[item.variant_name, item.color].filter(Boolean).join(' · ') ||
                    'Variant not specified'}
                </p>
              </div>
            </div>
          );
        },
      },
      {
        id: 'registration',
        header: 'Test-drive unit',
        cell: ({ row }) => (
          <div>
            {row.original.stock_unit_id ? (
              <>
                <p className="font-medium">
                  {row.original.vehicle_registration ?? 'No registration'}
                </p>
                <p className="max-w-36 truncate text-xs text-muted-foreground">
                  {row.original.vin ?? row.original.chassis_number ?? 'No VIN'}
                </p>
              </>
            ) : (
              <>
                <p className="font-medium text-amber-700">Waiting for a car</p>
                <p className="text-xs text-muted-foreground">Inventory will assign one</p>
              </>
            )}
          </div>
        ),
      },
      {
        id: 'schedule',
        header: 'Schedule',
        meta: { sort: { desc: 'scheduled:desc', asc: 'scheduled:asc' } },
        cell: ({ row }) => (
          <div className="min-w-44">
            <p className="font-medium">{dateTime(row.original.scheduled_at)}</p>
            <p className="text-xs text-muted-foreground">
              Expected end {expectedEnd(row.original)}
            </p>
          </div>
        ),
      },
      // A consultant sees only their own drives, so the column would repeat
      // their name on every row.
      ...(role === 'sales-consultant'
        ? []
        : [
            {
              id: 'owner',
              header: 'Consultant / scope',
              cell: ({ row }: { row: { original: TestDriveRecord } }) => (
                <div className="min-w-36">
                  <p className="font-medium">{row.original.assigned_user_name}</p>
                  <p className="text-xs text-muted-foreground">
                    {row.original.team_name ?? row.original.branch_name}
                  </p>
                </div>
              ),
            },
          ]),
      {
        id: 'status',
        header: 'Status',
        cell: ({ row }) => (
          <div className="space-y-1">
            {/* Still Ready on a past day: the drive was missed, not ready. */}
            <StatusBadge value={isOverdueDrive(row.original) ? 'OVERDUE' : row.original.status} />
            {row.original.started_at && (
              <p className="text-xs text-muted-foreground">
                {row.original.completed_at ? 'Ended' : 'Started'}{' '}
                {dateTime(row.original.completed_at ?? row.original.started_at)}
              </p>
            )}
          </div>
        ),
      },
      {
        id: 'gps',
        header: 'GPS',
        cell: ({ row }) => (
          <Button
            variant="ghost"
            size="icon"
            className={row.original.start_anchor ? 'text-emerald-600' : 'text-muted-foreground'}
            onClick={() => onOpen(row.original)}
            aria-label="Open test-drive tracking"
          >
            <MapPin className="size-4" />
          </Button>
        ),
      },
      {
        id: 'outcome',
        header: 'Outcome',
        cell: ({ row }) => (
          <div className="space-y-1">
            <p className="text-sm font-medium">
              {row.original.feedback_id
                ? `${row.original.overall_rating ?? '—'} / 5 feedback`
                : 'Feedback pending'}
            </p>
            <p className="text-xs text-muted-foreground">
              {row.original.quotation_status
                ? `Quotation ${label(row.original.quotation_status).toLowerCase()}`
                : 'Quotation pending'}
            </p>
          </div>
        ),
      },
      {
        id: 'actions',
        header: '',
        cell: ({ row }) => {
          const record = row.original;
          const canProgress =
            permissions.canProgressOwn && record.assigned_user_id === permissions.userId;
          const canCancel =
            permissions.canManage &&
            (record.status === 'READY' || record.status === 'ACTIVE') &&
            (role !== 'sales-consultant' || record.assigned_user_id === permissions.userId);
          // A drive booked with "Inventory will assign the car" cannot start until it has one.
          const canStart =
            canProgress && record.status === 'READY' && Boolean(record.stock_unit_id);
          const canReach = canProgress && record.status === 'ACTIVE' && !record.reached_at;
          const canEnd = canProgress && record.status === 'ACTIVE';
          const canFinalize =
            canProgress &&
            record.status === 'COMPLETED' &&
            !record.route_finalized_at &&
            Boolean(record.start_anchor && record.end_anchor);
          const canFeedback =
            canProgress &&
            record.status === 'COMPLETED' &&
            Boolean(record.route_finalized_at) &&
            !record.feedback_id;
          if (!canCancel && !canStart && !canReach && !canEnd && !canFinalize && !canFeedback)
            return null;
          return (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" aria-label="Test-drive actions">
                  <MoreHorizontal className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {canStart && (
                  <DropdownMenuItem
                    onClick={() => onAction({ kind: 'anchor', anchorKind: 'start', record })}
                  >
                    <Play className="size-4" /> Start test drive
                  </DropdownMenuItem>
                )}
                {canReach && (
                  <DropdownMenuItem
                    onClick={() => onAction({ kind: 'anchor', anchorKind: 'reached', record })}
                  >
                    <MapPin className="size-4" /> Record destination reached
                  </DropdownMenuItem>
                )}
                {canEnd && (
                  <DropdownMenuItem
                    onClick={() => onAction({ kind: 'anchor', anchorKind: 'end', record })}
                  >
                    <Flag className="size-4" /> Complete test drive
                  </DropdownMenuItem>
                )}
                {canFinalize && (
                  <DropdownMenuItem onClick={() => onAction({ kind: 'finalize', record })}>
                    <CheckCircle2 className="size-4" /> Finalize route summary
                  </DropdownMenuItem>
                )}
                {canFeedback && (
                  <DropdownMenuItem onClick={() => onAction({ kind: 'feedback', record })}>
                    <MessageSquareText className="size-4" /> Add feedback
                  </DropdownMenuItem>
                )}
                {(canStart || canReach || canEnd || canFinalize || canFeedback) && canCancel && (
                  <DropdownMenuSeparator />
                )}
                {canCancel && (
                  <DropdownMenuItem
                    className="text-destructive focus:text-destructive"
                    onClick={() => onAction({ kind: 'cancel', record })}
                  >
                    <X className="size-4" /> Cancel test drive
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          );
        },
      },
    ],
    [onAction, onOpen, permissions, role, coverUrls, objectUrls],
  );
  // TanStack Table intentionally owns an imperative row model.
  // eslint-disable-next-line react-hooks/incompatible-library
  const table = useReactTable({
    data: result.records,
    columns,
    // Stable row identity keeps an open row menu mounted across refetches.
    getRowId: (record) => record.id,
    getCoreRowModel: getCoreRowModel(),
    manualPagination: true,
    rowCount: result.total,
  });
  return (
    <div className="space-y-4">
      <Card className="sales-consultant-list-card border-slate-200/90 shadow-none">
        <CardHeader className="p-4">
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-[minmax(240px,1.2fr)_minmax(180px,1fr)_minmax(190px,1fr)_190px_190px_120px]">
            <div className="relative">
              <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                className="bg-white pl-9"
                value={query.search}
                maxLength={160}
                placeholder="Search customer, mobile, registration…"
                onChange={(event) => onQueryChange({ search: event.target.value, page: 1 })}
              />
            </div>
            <Input
              className="bg-white"
              value={query.model}
              maxLength={120}
              placeholder="All models"
              onChange={(event) => onQueryChange({ model: event.target.value, page: 1 })}
            />
            <Select
              value={query.sort}
              onValueChange={(sort) =>
                onQueryChange({ sort: sort as TestDriveQuery['sort'], page: 1 })
              }
            >
              <SelectTrigger className="bg-white">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="scheduled:asc">Schedule earliest</SelectItem>
                <SelectItem value="scheduled:desc">Schedule latest</SelectItem>
                <SelectItem value="updated:desc">Recently updated</SelectItem>
                <SelectItem value="customer:asc">Customer A–Z</SelectItem>
              </SelectContent>
            </Select>
            <DatePickerInput
              aria-label="From date"
              placeholder="From date"
              value={query.fromDate}
              max={query.toDate || undefined}
              onChange={(fromDate) => onQueryChange({ fromDate, page: 1 })}
            />
            <DatePickerInput
              aria-label="To date"
              placeholder="To date"
              value={query.toDate}
              min={query.fromDate || undefined}
              onChange={(toDate) => onQueryChange({ toDate, page: 1 })}
            />
            <Select
              value={String(query.pageSize)}
              onValueChange={(value) =>
                onQueryChange({ pageSize: Number(value) as 25 | 50 | 100, page: 1 })
              }
            >
              <SelectTrigger className="w-full min-w-[120px] whitespace-nowrap bg-white">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="25">25 rows</SelectItem>
                <SelectItem value="50">50 rows</SelectItem>
                <SelectItem value="100">100 rows</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </CardHeader>
      </Card>
      <Card className="sales-consultant-list-card border-slate-200/90 shadow-none overflow-hidden">
        <CardContent className="p-0">
          <div className={isFetching ? 'overflow-x-auto opacity-60' : 'overflow-x-auto'}>
            <Table>
              <TableHeader className="bg-slate-50/80">
                {table.getHeaderGroups().map((group) => (
                  <TableRow key={group.id}>
                    {group.headers.map((header) => (
                      <TableHead key={header.id} className="whitespace-nowrap">
                        {header.isPlaceholder
                          ? null
                          : renderSortableHeader(header, query.sort, (sort) =>
                              onQueryChange({ sort, page: 1 }),
                            )}
                      </TableHead>
                    ))}
                  </TableRow>
                ))}
              </TableHeader>
              <TableBody>
                {table.getRowModel().rows.length ? (
                  table.getRowModel().rows.map((row) => (
                    <TableRow
                      key={row.id}
                      id={focusRowElementId('test-drives', row.original.id)}
                      className={
                        focusedRowIds.has(row.original.id)
                          ? focusedRowClassName
                          : isOverdueDrive(row.original)
                            ? overdueTableRowClassName
                            : 'hover:bg-slate-50/80'
                      }
                    >
                      {row.getVisibleCells().map((cell) => (
                        <TableCell key={cell.id} className="align-top">
                          {renderTestDriveCell(cell)}
                        </TableCell>
                      ))}
                    </TableRow>
                  ))
                ) : (
                  <TableRow>
                    <TableCell colSpan={columns.length} className="h-44 text-center">
                      <p className="font-medium">No matching test drives</p>
                      <p className="mt-1 text-xs text-muted-foreground">
                        Clear the page-local filters or select another status tab.
                      </p>
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>
          <TablePagination
            page={query.page}
            pageSize={query.pageSize}
            total={result.total}
            onPageChange={(page) => onQueryChange({ page })}
          />
        </CardContent>
      </Card>
    </div>
  );
}

export function TestDriveWorkspace({ spec, role }: { spec: PageSpec; role: string }) {
  void spec;
  const workspaceSession = useWorkspaceSession();
  const useWorkspaceBootstrap = Boolean(workspaceSession?.organizationId);
  const queryScope = useMemo(
    () =>
      useWorkspaceBootstrap ? workspaceQueryScope(workspaceSession) : (['legacy', role] as const),
    [role, useWorkspaceBootstrap, workspaceSession],
  );
  const bootstrapPermissions: TestDrivePermissions | undefined =
    useWorkspaceBootstrap &&
    hasWorkspacePermission(workspaceSession, 'test_drive.manage') &&
    hasWorkspacePermission(workspaceSession, 'customer.view')
      ? {
          organizationId: workspaceSession!.organizationId as string,
          userId: workspaceSession!.userId,
          roleKey: workspaceSession!.roleKey,
          scopeKey: workspaceSession!.scopeKey,
          canManage: true,
          canProgressOwn: workspaceSession!.roleKey === 'sales-consultant',
        }
      : undefined;
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const salesConsultantCache = useSalesConsultantCache();
  const [query, setQuery] = useState(() => parseTestDriveQuery(searchParams));
  const [screen, setScreen] = useState<'list' | 'create' | 'detail'>(() =>
    searchParams.get('action') === 'create' ? 'create' : 'list',
  );
  const initialLeadId = searchParams.get('lead') ?? undefined;
  const initialLeadSearch = searchParams.get('q') ?? undefined;
  const [selectedRecord, setSelectedRecord] = useState<TestDriveRecord | null>(null);
  const [actionState, setActionState] = useState<TestDriveActionState | null>(null);
  const debouncedSearch = useDebouncedValue(query.search, 300);
  const debouncedModel = useDebouncedValue(query.model, 300);
  const requestQuery = useMemo(
    () => ({ ...query, search: debouncedSearch, model: debouncedModel }),
    [debouncedModel, debouncedSearch, query],
  );
  const legacyPermissions = useQuery({
    queryKey: ['test-drive-permissions', ...queryScope, role],
    queryFn: fetchTestDrivePermissions,
    enabled: !useWorkspaceBootstrap,
    staleTime: 60_000,
  });
  const permissions = bootstrapPermissions ?? legacyPermissions.data;
  useTenantRealtimeInvalidation(permissions?.organizationId, [
    {
      resource: 'work',
      queryKeys: [['test-drive-workspace', ...queryScope]],
    },
    {
      resource: 'sales',
      queryKeys: [['test-drive-workspace', ...queryScope]],
    },
  ]);
  const workspace = useQuery({
    queryKey: ['test-drive-workspace', ...queryScope, requestQuery],
    queryFn: ({ signal }) => fetchTestDriveWorkspace(requestQuery, 'Asia/Kolkata', signal),
    enabled: Boolean(permissions) && screen !== 'create',
    placeholderData: keepPreviousData,
  });
  // Arrived from a lead's stage badge on My Leads.
  const focusId = readFocusParam(searchParams);
  const focusMatchedIds = useMemo(
    () =>
      focusId
        ? (workspace.data?.records ?? [])
            .filter((record) => record.lead_id === focusId)
            .map((record) => record.id)
        : [],
    [focusId, workspace.data],
  );
  const focusedRowIds = useFocusedRows({
    focusId,
    matchedIds: focusMatchedIds,
    scope: 'test-drives',
    pathname,
    searchParams,
  });

  const onQueryChange = (next: Partial<TestDriveQuery>) => {
    const updated = { ...query, ...next };
    setQuery(updated);
    replaceQueryString(pathname, toTestDriveQueryString(updated));
  };
  const invalidate = useCallback(() => {
    salesConsultantCache.invalidate('testdrive.changed');
  }, [salesConsultantCache]);

  if (!useWorkspaceBootstrap && legacyPermissions.isPending) return <TestDrivesSkeleton />;
  if (
    (!useWorkspaceBootstrap && legacyPermissions.isError) ||
    !permissions ||
    (screen === 'create' && !permissions.canManage)
  )
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <ErrorState
          title="Test drives are not available yet"
          description="Your access scope or the test-drive workspace migration needs attention."
          reference="GDM-TEST-DRIVES"
          onRetry={() => {
            if (!useWorkspaceBootstrap) void legacyPermissions.refetch();
            void workspace.refetch();
          }}
        />
      </PageShell>
    );

  if (screen === 'create' && permissions.canManage)
    return (
      <TestDriveCreateView
        initialLeadId={initialLeadId}
        initialLeadSearch={initialLeadSearch}
        onCancel={() => {
          replaceQueryString(pathname);
          setScreen('list');
        }}
        onSaved={() => {
          invalidate();
          replaceQueryString(pathname);
          setScreen('list');
        }}
      />
    );
  if (workspace.isPending) return <TestDrivesSkeleton />;
  // A failed background refresh keeps the rows on screen with a notice.
  if (!workspace.data)
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <ErrorState
          title="Test drives are not available yet"
          description="Your access scope or the test-drive workspace migration needs attention."
          reference="GDM-TEST-DRIVES"
          onRetry={() => void workspace.refetch()}
        />
      </PageShell>
    );
  if (screen === 'detail' && selectedRecord) {
    const current =
      workspace.data.records.find((item) => item.id === selectedRecord.id) ?? selectedRecord;
    return (
      <>
        <TestDriveActiveView
          record={current}
          onBack={() => setScreen('list')}
          onAnchor={(anchorKind) => setActionState({ kind: 'anchor', anchorKind, record: current })}
          onCancel={() => setActionState({ kind: 'cancel', record: current })}
        />
        {actionState?.kind === 'anchor' && (
          <TestDriveAnchorDialog
            key={`${actionState.record.id}:${actionState.record.version}:${actionState.anchorKind}`}
            kind={actionState.anchorKind}
            record={actionState.record}
            open
            onOpenChange={(open) => !open && setActionState(null)}
            onSaved={() => {
              setActionState(null);
              invalidate();
              setScreen('list');
            }}
          />
        )}
        {actionState?.kind === 'cancel' && (
          <TestDriveCancelDialog
            key={`${actionState.record.id}:${actionState.record.version}:cancel`}
            record={actionState.record}
            open
            onOpenChange={(open) => !open && setActionState(null)}
            onSaved={() => {
              setActionState(null);
              invalidate();
              setScreen('list');
            }}
          />
        )}
      </>
    );
  }

  return (
    <div className="mx-auto w-full space-y-5">
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="Every test drive booked with your customers, from scheduled to completed."
        actions={
          permissions.canManage ? (
            <Button onClick={() => setScreen('create')}>
              <Plus className="size-4" /> Book test drive
            </Button>
          ) : null
        }
      />
      <div className="space-y-5">
        <RefreshFailedNotice
          show={workspace.isError}
          retrying={workspace.isFetching}
          onRetry={() => void workspace.refetch()}
        />
        <KpiGrid metrics={testDriveMetrics(workspace.data)} />
        <div className="flex h-10 gap-2 overflow-x-auto border-b">
          {testDriveViews.map((view) => {
            const active = query.view === view;
            return (
              <button
                key={view}
                type="button"
                onClick={() => onQueryChange({ view, page: 1 })}
                className={`relative h-full shrink-0 px-3 text-xs font-semibold ${
                  active ? 'text-blue-700' : 'text-heading-soft hover:text-blue-700'
                }`}
                style={active ? { boxShadow: 'inset 0 -2px 0 #2563eb' } : undefined}
              >
                {label(view)}
              </button>
            );
          })}
        </div>
        <TestDriveTable
          result={workspace.data}
          query={query}
          role={role}
          permissions={permissions}
          isFetching={workspace.isFetching}
          onQueryChange={onQueryChange}
          onAction={setActionState}
          onOpen={(record) => {
            setSelectedRecord(record);
            setScreen('detail');
          }}
          focusedRowIds={focusedRowIds}
        />
      </div>
      {actionState?.kind === 'cancel' && (
        <TestDriveCancelDialog
          key={`${actionState.record.id}:${actionState.record.version}:cancel`}
          record={actionState.record}
          open
          onOpenChange={(open) => !open && setActionState(null)}
          onSaved={() => {
            setActionState(null);
            invalidate();
          }}
        />
      )}
      {actionState?.kind === 'anchor' && (
        <TestDriveAnchorDialog
          key={`${actionState.record.id}:${actionState.record.version}:${actionState.anchorKind}`}
          kind={actionState.anchorKind}
          record={actionState.record}
          open
          onOpenChange={(open) => !open && setActionState(null)}
          onSaved={() => {
            setActionState(null);
            invalidate();
          }}
        />
      )}
      {actionState?.kind === 'finalize' && (
        <TestDriveFinalizeDialog
          key={`${actionState.record.id}:${actionState.record.version}:finalize`}
          record={actionState.record}
          open
          onOpenChange={(open) => !open && setActionState(null)}
          onSaved={() => {
            setActionState(null);
            invalidate();
          }}
        />
      )}
      {actionState?.kind === 'feedback' && (
        <TestDriveFeedbackDialog
          key={`${actionState.record.id}:${actionState.record.version}:feedback`}
          record={actionState.record}
          open
          onOpenChange={(open) => !open && setActionState(null)}
          onSaved={() => {
            setActionState(null);
            invalidate();
          }}
        />
      )}
    </div>
  );
}
