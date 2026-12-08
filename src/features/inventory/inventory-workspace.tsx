'use client';

import { RecordImportDialog } from '@/features/imports/record-import-dialog';
import { TablePagination } from '@/components/shared/table-pagination';
import { ErrorState } from '@/components/shared/page-states';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { flexRender, getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table';
import {
  BadgeCheck,
  Bookmark,
  CalendarDays,
  CarFront,
  Hourglass,
  PauseCircle,
  Warehouse,
  ListFilter,
  Package,
  PackageSearch,
  Send,
  Plus,
  Upload,
  Search,
  TriangleAlert,
} from 'lucide-react';
import { usePathname, useSearchParams } from 'next/navigation';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { useCallback, useMemo, useRef, useState } from 'react';
import { DashboardRefreshControl } from '@/features/dashboards/dashboard-refresh-control';
import { ManualDashboardRefreshLimitError } from '@/lib/query/cached-dashboard-api';
import {
  hasWorkspacePermission,
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { CatalogThumbnail } from '@/components/shared/catalog-thumbnail';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { RefreshFailedNotice } from '@/components/shared/refresh-failed-notice';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import {
  InventoryDashboardSkeleton,
  InventoryWorkspaceSkeleton,
  StockCheckSkeleton,
} from '@/components/skeletons';
import { StatusBadge } from '@/components/shared/status-badge';
import { Badge } from '@/components/ui/badge';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { humanizeEnum } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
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
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { resolveEntityImageUrl, useCatalogCoverUrls, useObjectImageUrls } from '@/lib/media-urls';
import { fallbackVehicleImage } from '@/lib/vehicle-image';
import {
  fetchAllocationPage,
  fetchInventoryBranches,
  fetchInventoryDashboardSnapshot,
  fetchInventoryPermissions,
  fetchMovementPage,
  fetchStockCheckFilterOptions,
  fetchStockCheckPage,
  fetchStockUnitPage,
  type AllocationPage,
  type AllocationRow,
  type InventoryBranch,
  type InventoryPermissions,
  type MovementPage,
  type MovementRow,
  type StockCheckPage,
  type StockCheckFilterOptions,
  type StockUnit,
  type StockUnitPage,
} from './inventory-api';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { DateRangeField } from '@/components/shared/date-range-dialog';
import { InventoryDashboardView } from './inventory-dashboard';
import { StockOrdersWorkspace } from './inventory-orders-workspace';
import { StockTransfersWorkspace, transferViewLabels } from './inventory-transfers-workspace';
import { transferViews, type TransferView } from './inventory-transfers-api';
import { StockAgeingSummary } from './inventory-ageing-summary';
import { InventoryModelSummary } from './inventory-model-summary';
import { InventoryArrivalChecks } from './inventory-arrival-checks';
import { InventoryStockCount } from './inventory-stock-count';
import {
  InventoryRequestsWorkspace,
  requestKindFromParams,
  requestKindLabels,
} from './inventory-requests-workspace';
import { requestKinds, type RequestKindTab } from './inventory-requests-api';
import { StockIntakeDialog, StockUnitDetailSheet } from './inventory-dialogs';
import {
  defaultInventoryFilter,
  inventoryViewForRoute,
  parseInventoryQuery,
  toInventoryQueryString,
  type InventoryFilter,
  type InventoryQuery,
  type InventorySort,
  type InventoryView,
} from './inventory-query';

type StockCheckRow = StockCheckPage['records'][number];
type InventoryPage = StockUnitPage | StockCheckPage | AllocationPage | MovementPage;

const filterOptions: Record<
  Exclude<InventoryView, 'dashboard'>,
  Array<[InventoryFilter, string]>
> = {
  units: [
    ['in-stock', 'In stock (not delivered)'],
    ['all', 'All, including delivered'],
    ['incoming', 'Incoming'],
    ['available', 'Available'],
    ['reserved', 'Reserved'],
    ['allocated', 'Allocated'],
    ['in-transit', 'In transit'],
    ['hold', 'On hold'],
    ['ready-for-delivery', 'Ready for delivery'],
    ['delivered', 'Delivered'],
  ],
  ageing: [
    ['unsold', 'Unsold (not allocated)'],
    ['all', 'All in stock'],
    ['incoming', 'Incoming'],
    ['available', 'Available'],
    ['reserved', 'Reserved'],
    ['allocated', 'Allocated'],
    ['in-transit', 'In transit'],
    ['hold', 'On hold'],
    ['ready-for-delivery', 'Ready for delivery'],
  ],
  'stock-check': [
    ['all', 'All availability'],
    ['available', 'Available'],
    ['limited', 'Limited'],
    ['incoming', 'Incoming'],
    ['unavailable', 'Unavailable'],
  ],
  allocations: [
    ['all', 'All allocations'],
    ['allocated', 'Allocated (not ready yet)'],
    ['ready-for-delivery', 'Ready for delivery'],
    ['delivered', 'Delivered'],
    ['released', 'Released'],
    ['cancelled', 'Cancelled'],
  ],
  movements: [
    ['all', 'All movements'],
    ['intake', 'Intake'],
    ['detail-update', 'Detail update'],
    ['status-change', 'Status change'],
    ['branch-transfer', 'Branch transfer'],
    ['allocation', 'Allocation'],
    ['allocation-release', 'Allocation release'],
  ],
};

const sortOptions: Record<Exclude<InventoryView, 'dashboard'>, Array<[InventorySort, string]>> = {
  units: [
    ['received:desc', 'Received: newest'],
    ['received:asc', 'Received: oldest'],
    ['age:desc', 'Age: oldest stock'],
    ['vin:asc', 'VIN: A–Z'],
    ['model:asc', 'Model: A–Z'],
    ['status:asc', 'Status: A–Z'],
    ['updated:desc', 'Updated: newest'],
  ],
  ageing: [
    ['age:desc', 'Age: oldest stock'],
    ['received:desc', 'Received: newest'],
    ['received:asc', 'Received: oldest'],
    ['vin:asc', 'VIN: A–Z'],
    ['model:asc', 'Model: A–Z'],
    ['status:asc', 'Status: A–Z'],
    ['updated:desc', 'Updated: newest'],
  ],
  'stock-check': [
    ['model:asc', 'Model: A–Z'],
    ['available:desc', 'Available: high to low'],
    ['incoming:desc', 'Incoming: high to low'],
    ['branch:asc', 'Branch: A–Z'],
  ],
  allocations: [
    ['allocated:desc', 'Allocated: newest'],
    ['allocated:asc', 'Allocated: oldest'],
    ['booking:asc', 'Booking: A–Z'],
    ['vin:asc', 'VIN: A–Z'],
  ],
  movements: [
    ['moved:desc', 'Moved: newest'],
    ['moved:asc', 'Moved: oldest'],
    ['vin:asc', 'VIN: A–Z'],
    ['type:asc', 'Type: A–Z'],
  ],
};

const stockStatusWords =
  /\b(AVAILABLE|RESERVED|ALLOCATED|INCOMING|IN_TRANSIT|HOLD|READY_FOR_DELIVERY|DELIVERED)\b/g;

/** Status changes store "(ALLOCATED to READY_FOR_DELIVERY)" in the reason; show words instead. */
function readableReason(reason: string | null) {
  if (!reason) return '—';
  return reason.replace(stockStatusWords, (code) => humanizeEnum(code).toLowerCase());
}

function formatDate(value: string | null) {
  if (!value) return '—';
  return new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(value));
}

function pageMetrics(page: InventoryPage): Metric[] {
  if ('total_stock' in page.kpis)
    return [
      {
        label: 'In stock',
        value: page.kpis.total_stock.toLocaleString('en-IN'),
        helper: 'Sales cars in the yard',
        icon: Warehouse,
        tone: 'bg-blue-50 text-blue-600',
      },
      {
        label: 'Available',
        value: page.kpis.available.toLocaleString('en-IN'),
        helper: 'Free to allocate',
        icon: CarFront,
        tone: 'bg-emerald-50 text-emerald-600',
      },
      {
        label: 'Reserved',
        value: page.kpis.reserved.toLocaleString('en-IN'),
        helper: 'Held for a customer',
        icon: Bookmark,
        tone: 'bg-violet-50 text-violet-600',
      },
      {
        label: 'Allocated',
        value: page.kpis.allocated.toLocaleString('en-IN'),
        helper: 'VIN given to a booking',
        icon: BadgeCheck,
        tone: 'bg-cyan-50 text-cyan-600',
      },
      {
        label: 'Ageing >60 days',
        value: page.kpis.ageing_60_plus.toLocaleString('en-IN'),
        helper: 'In the yard over 60 days',
        icon: Hourglass,
        tone: 'bg-rose-50 text-rose-600',
      },
      {
        label: 'On hold',
        value: page.kpis.on_hold.toLocaleString('en-IN'),
        helper: 'Blocked from sale',
        icon: PauseCircle,
        tone: 'bg-amber-50 text-amber-600',
      },
    ];
  if ('available_units' in page.kpis)
    return [
      {
        label: 'Available vehicles',
        value: page.kpis.available_units.toLocaleString('en-IN'),
        helper: 'Ready to sell now',
        icon: CarFront,
        tone: 'bg-emerald-50 text-emerald-600',
      },
      {
        label: 'Limited stock',
        value: page.kpis.limited_groups.toLocaleString('en-IN'),
        helper: 'Choices with only 1–2 available',
        icon: CarFront,
        tone: 'bg-orange-50 text-orange-600',
      },
      {
        label: 'Incoming vehicles',
        value: page.kpis.incoming_units.toLocaleString('en-IN'),
        helper: 'Incoming or in transit',
        icon: CalendarDays,
        tone: 'bg-violet-50 text-violet-600',
      },
      {
        label: 'Unavailable',
        value: page.kpis.unavailable_groups.toLocaleString('en-IN'),
        helper: 'Choices without available stock',
        icon: CarFront,
        tone: 'bg-red-50 text-red-600',
      },
    ];
  if ('movements_today' in page.kpis)
    return [
      { label: 'Movements today', value: page.kpis.movements_today.toLocaleString('en-IN') },
      { label: 'Branch transfers', value: page.kpis.transfers.toLocaleString('en-IN') },
      { label: 'Stock intakes', value: page.kpis.intakes.toLocaleString('en-IN') },
      { label: 'Status changes', value: page.kpis.status_changes.toLocaleString('en-IN') },
    ];
  return [
    { label: 'Allocated, not ready', value: page.kpis.held.toLocaleString('en-IN') },
    { label: 'Ready for delivery', value: page.kpis.ready.toLocaleString('en-IN') },
    { label: 'Delivered', value: page.kpis.delivered.toLocaleString('en-IN') },
    { label: 'Released or cancelled', value: page.kpis.undone.toLocaleString('en-IN') },
  ];
}

function Filters({
  view,
  query,
  branches,
  stockOptions,
  onQueryChange,
}: {
  view: Exclude<InventoryView, 'dashboard'>;
  query: InventoryQuery;
  branches: InventoryBranch[];
  stockOptions?: StockCheckFilterOptions;
  onQueryChange: (next: Partial<InventoryQuery>) => void;
}) {
  if (view === 'stock-check') {
    const selectFilter = (
      label: string,
      value: string,
      options: string[],
      key: 'brand' | 'model' | 'variant' | 'fuel' | 'transmission' | 'color',
    ) => (
      <label className="min-w-0 space-y-1.5">
        <span className="block text-[10px] font-medium text-label">{label}</span>
        <Select
          value={value || 'all'}
          onValueChange={(next) => onQueryChange({ [key]: next === 'all' ? '' : next, page: 1 })}
        >
          <SelectTrigger className="w-full">
            <SelectValue placeholder={`All ${label.toLowerCase()}s`} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All {label.toLowerCase()}s</SelectItem>
            {options.map((option) => (
              <SelectItem key={option} value={option}>
                {option}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
    );
    const hasFilters = Boolean(
      query.search ||
      query.filter !== defaultInventoryFilter(view) ||
      query.branchId ||
      query.brand ||
      query.model ||
      query.variant ||
      query.fuel ||
      query.transmission ||
      query.color,
    );
    return (
      <div className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-8">
          {selectFilter('Brand', query.brand, stockOptions?.brands ?? [], 'brand')}
          {selectFilter('Model', query.model, stockOptions?.models ?? [], 'model')}
          {selectFilter('Variant', query.variant, stockOptions?.variants ?? [], 'variant')}
          {selectFilter('Fuel', query.fuel, stockOptions?.fuels ?? [], 'fuel')}
          {selectFilter(
            'Transmission',
            query.transmission,
            stockOptions?.transmissions ?? [],
            'transmission',
          )}
          {selectFilter('Colour', query.color, stockOptions?.colors ?? [], 'color')}
          <label className="min-w-0 space-y-1.5">
            <span className="block text-[10px] font-medium text-label">Branch</span>
            {branches.length === 1 ? (
              <div className="flex h-9 items-center truncate rounded-md border bg-muted/30 px-3 text-sm">
                {branches[0]?.name}
              </div>
            ) : (
              <Select
                value={query.branchId || 'all'}
                onValueChange={(branchId) =>
                  onQueryChange({ branchId: branchId === 'all' ? '' : branchId, page: 1 })
                }
              >
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="All authorized branches" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All authorized branches</SelectItem>
                  {branches.map((branch) => (
                    <SelectItem key={branch.id} value={branch.id}>
                      {branch.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </label>
          <label className="min-w-0 space-y-1.5">
            <span className="block text-[10px] font-medium text-label">Stock status</span>
            <Select
              value={query.filter}
              onValueChange={(filter) =>
                onQueryChange({ filter: filter as InventoryFilter, page: 1 })
              }
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {filterOptions[view].map(([value, label]) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
        </div>
        <div className="flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between">
          <div className="relative w-full lg:max-w-sm">
            <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query.search}
              onChange={(event) => onQueryChange({ search: event.target.value, page: 1 })}
              className="pl-9"
              maxLength={100}
              placeholder="Search stock availability…"
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Select
              value={query.sort}
              onValueChange={(sort) => onQueryChange({ sort: sort as InventorySort, page: 1 })}
            >
              <SelectTrigger className="w-[185px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {sortOptions[view].map(([value, label]) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select
              value={String(query.pageSize)}
              onValueChange={(value) =>
                onQueryChange({ pageSize: Number(value) as InventoryQuery['pageSize'], page: 1 })
              }
            >
              <SelectTrigger className="w-[105px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="25">25 rows</SelectItem>
                <SelectItem value="50">50 rows</SelectItem>
                <SelectItem value="100">100 rows</SelectItem>
              </SelectContent>
            </Select>
            <Button
              variant="outline"
              disabled={!hasFilters}
              onClick={() =>
                onQueryChange({
                  page: 1,
                  search: '',
                  filter: 'all',
                  branchId: '',
                  brand: '',
                  model: '',
                  variant: '',
                  fuel: '',
                  transmission: '',
                  color: '',
                })
              }
            >
              <ListFilter className="size-4" /> Clear filters
            </Button>
          </div>
        </div>
      </div>
    );
  }
  const labelClass = 'grid min-w-0 gap-1 text-[10px] font-medium text-label';
  const triggerClass = 'h-8 w-full bg-white text-[10px]';
  const showAge = view === 'units' || view === 'ageing';
  const dateLabel =
    view === 'allocations' ? 'Allocated' : view === 'movements' ? 'Moved on' : 'Received';
  return (
    <div
      className={cn(
        'grid grid-cols-2 items-end gap-2.5 sm:grid-cols-3',
        showAge
          ? 'xl:grid-cols-[1.7fr_1fr_1fr_.9fr_1.1fr_1fr_.6fr_auto]'
          : 'xl:grid-cols-[1.8fr_1fr_1fr_1.1fr_1fr_.6fr_auto]',
      )}
    >
      <label className={cn(labelClass, 'col-span-2 sm:col-span-3 xl:col-span-1')}>
        Search
        <div className="relative">
          <Search className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query.search}
            onChange={(event) => onQueryChange({ search: event.target.value, page: 1 })}
            className="h-8 bg-white pl-8 text-[10px]"
            maxLength={100}
            placeholder={
              view === 'movements'
                ? 'VIN, model, reason or person…'
                : view === 'allocations'
                  ? 'VIN, booking, model or variant…'
                  : 'VIN, chassis, engine, model or colour…'
            }
          />
        </div>
      </label>
      <label className={labelClass}>
        Status
        <Select
          value={query.filter}
          onValueChange={(filter) => onQueryChange({ filter: filter as InventoryFilter, page: 1 })}
        >
          <SelectTrigger className={triggerClass} aria-label="Status">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {filterOptions[view].map(([value, label]) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
      <label className={labelClass}>
        Branch
        <Select
          value={query.branchId || 'all'}
          onValueChange={(branchId) =>
            onQueryChange({ branchId: branchId === 'all' ? '' : branchId, page: 1 })
          }
        >
          <SelectTrigger className={triggerClass} aria-label="Branch">
            <SelectValue placeholder="All my branches" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All my branches</SelectItem>
            {branches.map((branch) => (
              <SelectItem key={branch.id} value={branch.id}>
                {branch.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
      {showAge ? (
        <label className={labelClass}>
          Stock age
          <Select
            value={query.age}
            onValueChange={(age) => onQueryChange({ age: age as InventoryQuery['age'], page: 1 })}
          >
            <SelectTrigger className={triggerClass} aria-label="Stock age">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Any age</SelectItem>
              <SelectItem value="0-30">0–30 days</SelectItem>
              <SelectItem value="31-60">31–60 days</SelectItem>
              <SelectItem value="61-90">61–90 days</SelectItem>
              <SelectItem value="90-plus">Over 90 days</SelectItem>
            </SelectContent>
          </Select>
        </label>
      ) : null}
      <div className={labelClass}>
        {dateLabel}
        <DateRangeField
          value={{ from: query.receivedFrom, to: query.receivedTo }}
          pastOnly
          title={`${dateLabel} date range`}
          description={
            view === 'allocations'
              ? 'Show cars allocated to a booking in this period (IST).'
              : view === 'movements'
                ? 'Show stock movements in this period (IST).'
                : 'Show cars received into stock in this period (IST).'
          }
          placeholder="Any date"
          className="h-8 px-2.5 text-[10px]"
          aria-label={`${dateLabel} date range`}
          onApply={(range) =>
            onQueryChange({ receivedFrom: range.from, receivedTo: range.to, page: 1 })
          }
        />
      </div>
      <label className={labelClass}>
        Sort by
        <Select
          value={query.sort}
          onValueChange={(sort) => onQueryChange({ sort: sort as InventorySort, page: 1 })}
        >
          <SelectTrigger className={triggerClass} aria-label="Sort by">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {sortOptions[view].map(([value, label]) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
      <label className={labelClass}>
        Rows
        <Select
          value={String(query.pageSize)}
          onValueChange={(value) =>
            onQueryChange({ pageSize: Number(value) as InventoryQuery['pageSize'], page: 1 })
          }
        >
          <SelectTrigger className={triggerClass} aria-label="Rows per page">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="25">25</SelectItem>
            <SelectItem value="50">50</SelectItem>
            <SelectItem value="100">100</SelectItem>
          </SelectContent>
        </Select>
      </label>
      <Button
        variant="ghost"
        size="sm"
        className="h-8 text-xs"
        disabled={
          !query.search &&
          query.filter === defaultInventoryFilter(view) &&
          !query.branchId &&
          query.age === 'all' &&
          !query.receivedFrom &&
          !query.receivedTo
        }
        onClick={() =>
          onQueryChange({
            page: 1,
            search: '',
            filter: defaultInventoryFilter(view),
            branchId: '',
            age: 'all',
            receivedFrom: '',
            receivedTo: '',
          })
        }
      >
        Clear
      </Button>
    </div>
  );
}

function ServerTable<T>({
  data,
  columns,
  total,
  query,
  isFetching,
  emptyTitle,
  emptyDescription,
  onQueryChange,
}: {
  data: T[];
  columns: ColumnDef<T>[];
  total: number;
  query: InventoryQuery;
  isFetching: boolean;
  emptyTitle: string;
  emptyDescription: string;
  onQueryChange: (next: Partial<InventoryQuery>) => void;
}) {
  // TanStack Table returns an imperative model; React Compiler intentionally skips this hook.
  // eslint-disable-next-line react-hooks/incompatible-library
  const table = useReactTable({
    data,
    columns,
    getCoreRowModel: getCoreRowModel(),
    manualPagination: true,
    manualSorting: true,
    rowCount: total,
  });
  return (
    <Card className="sales-consultant-list-card overflow-hidden shadow-none">
      <CardContent className="p-0">
        <div className={`overflow-x-auto transition-opacity ${isFetching ? 'opacity-65' : ''}`}>
          <Table>
            <TableHeader>
              {table.getHeaderGroups().map((group) => (
                <TableRow key={group.id}>
                  {group.headers.map((header) => (
                    <TableHead key={header.id} className="whitespace-nowrap">
                      {header.isPlaceholder
                        ? null
                        : flexRender(header.column.columnDef.header, header.getContext())}
                    </TableHead>
                  ))}
                </TableRow>
              ))}
            </TableHeader>
            <TableBody>
              {table.getRowModel().rows.length ? (
                table.getRowModel().rows.map((row) => (
                  <TableRow key={row.id}>
                    {row.getVisibleCells().map((cell) => (
                      <TableCell key={cell.id} className="whitespace-nowrap align-top">
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </TableCell>
                    ))}
                  </TableRow>
                ))
              ) : (
                <TableRow>
                  <TableCell colSpan={columns.length} className="h-44 text-center">
                    <Package className="mx-auto size-6 text-muted-foreground" />
                    <p className="mt-2 font-medium">{emptyTitle}</p>
                    <p className="mt-1 text-xs text-muted-foreground">{emptyDescription}</p>
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
        <TablePagination
          page={query.page}
          pageSize={query.pageSize}
          total={total}
          onPageChange={(page) => onQueryChange({ page })}
        />
      </CardContent>
    </Card>
  );
}

function StockUnitTable({
  page,
  query,
  isFetching,
  onQueryChange,
  onOpen,
}: {
  page: StockUnitPage;
  query: InventoryQuery;
  isFetching: boolean;
  onQueryChange: (next: Partial<InventoryQuery>) => void;
  onOpen: (stockUnitId: string) => void;
}) {
  const coverUrls = useCatalogCoverUrls(page.records.map((r) => r.cover_image_id)).data;
  const objectUrls = useObjectImageUrls(page.records.map((r) => r.photo_object_file_id)).data;
  const columns = useMemo<ColumnDef<StockUnit>[]>(
    () => [
      {
        id: 'identity',
        header: 'VIN / chassis',
        cell: ({ row }) => (
          <div>
            <p className="font-medium">{row.original.vin}</p>
            <p className="mt-0.5 text-xs text-muted-foreground">{row.original.chassis_number}</p>
          </div>
        ),
      },
      {
        id: 'vehicle',
        header: 'Model & variant',
        cell: ({ row }) => {
          const item = row.original;
          const src = resolveEntityImageUrl({
            objectFileId: item.photo_object_file_id,
            coverImageId: item.cover_image_id,
            objectUrls,
            coverUrls,
            fallback: fallbackVehicleImage(item.model_name),
          });
          return (
            <div className="flex items-center gap-2.5">
              <CatalogThumbnail src={src} alt={`${item.brand_name} ${item.model_name}`} size="sm" />
              <div>
                <p className="font-medium text-heading">
                  {item.brand_name} {item.model_name}
                </p>
                <p className="mt-0.5 text-xs text-muted-foreground">{item.variant_name}</p>
              </div>
            </div>
          );
        },
      },
      {
        id: 'details',
        header: 'Colour / engine',
        cell: ({ row }) => (
          <div>
            <p>{row.original.color ?? '—'}</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {row.original.engine_number ?? 'No engine number'}
            </p>
          </div>
        ),
      },
      {
        accessorKey: 'branch_name',
        header: 'Branch / yard',
        cell: ({ row }) => (
          <div>
            <p>{row.original.branch_name}</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {row.original.yard_location ?? 'Yard not set'}
              {row.original.key_location ? ` · Key: ${row.original.key_location}` : ''}
            </p>
          </div>
        ),
      },
      {
        id: 'age',
        header: 'Stock age',
        cell: ({ row }) => (
          <div>
            <p className="font-medium">{row.original.days_in_stock} days</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {formatDate(row.original.received_at)}
            </p>
          </div>
        ),
      },
      {
        id: 'allocation',
        header: 'Allocation',
        cell: ({ row }) =>
          row.original.allocation_status ? (
            <div>
              <StatusBadge value={row.original.allocation_status} />
              <p className="mt-1 text-xs text-muted-foreground">
                {row.original.booking_number ?? 'No booking reference'}
              </p>
            </div>
          ) : (
            <span className="text-muted-foreground">Unallocated</span>
          ),
      },
      {
        accessorKey: 'status',
        header: 'Status',
        cell: ({ row }) => (
          <div className="flex flex-col items-start gap-1">
            <StatusBadge value={row.original.status} />
            {row.original.status === 'HOLD' && row.original.hold_reason ? (
              <span className="max-w-48 truncate text-xs text-muted-foreground">
                {row.original.hold_reason}
              </span>
            ) : null}
            {row.original.stock_order_id ? (
              <span className="text-xs text-muted-foreground">From an order</span>
            ) : null}
          </div>
        ),
      },
      {
        id: 'action',
        header: '',
        cell: ({ row }) => (
          <Button size="sm" variant="outline" onClick={() => onOpen(row.original.id)}>
            Open
          </Button>
        ),
      },
    ],
    [onOpen, coverUrls, objectUrls],
  );
  return (
    <ServerTable
      data={page.records}
      columns={columns}
      total={page.total}
      query={query}
      isFetching={isFetching}
      emptyTitle="No stock units match this view"
      emptyDescription="Try another status, branch, stock age or page-local search."
      onQueryChange={onQueryChange}
    />
  );
}

function StockCheckTable({
  page,
  query,
  isFetching,
  onQueryChange,
}: {
  page: StockCheckPage;
  query: InventoryQuery;
  isFetching: boolean;
  onQueryChange: (next: Partial<InventoryQuery>) => void;
}) {
  const coverUrls = useCatalogCoverUrls(page.records.map((r) => r.cover_image_id)).data;
  const colourSwatch = (colour: string | null) => {
    const normalized = colour?.toLowerCase() ?? '';
    if (normalized.includes('white')) return '#e5e7eb';
    if (normalized.includes('black')) return '#111827';
    if (normalized.includes('red')) return '#dc2626';
    if (normalized.includes('blue')) return '#2563eb';
    if (normalized.includes('green')) return '#16a34a';
    if (normalized.includes('orange')) return '#f97316';
    if (normalized.includes('silver') || normalized.includes('grey')) return '#9ca3af';
    return '#cbd5e1';
  };
  const columns = useMemo<ColumnDef<StockCheckRow>[]>(
    () => [
      {
        id: 'model',
        header: 'Model',
        cell: ({ row }) => {
          const item = row.original;
          const src = resolveEntityImageUrl({
            coverImageId: item.cover_image_id,
            coverUrls,
            fallback: fallbackVehicleImage(item.model_name),
          });
          return (
            <div className="flex items-center gap-3">
              <CatalogThumbnail src={src} alt={`${item.model_name} vehicle`} size="sm" />
              <div>
                <p className="font-medium">{item.model_name}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">{item.brand_name}</p>
              </div>
            </div>
          );
        },
      },
      {
        id: 'variant',
        header: 'Variant',
        cell: ({ row }) => (
          <div>
            <p>{row.original.variant_name}</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {[row.original.fuel, row.original.transmission].filter(Boolean).join(' · ') || '—'}
            </p>
          </div>
        ),
      },
      {
        accessorKey: 'color',
        header: 'Colour',
        cell: ({ getValue }) => {
          const colour = getValue<string | null>();
          return (
            <span className="inline-flex items-center gap-2">
              <span
                className="size-2.5 rounded-full border"
                style={{ backgroundColor: colourSwatch(colour) }}
              />
              {colour ?? 'Unspecified'}
            </span>
          );
        },
      },
      {
        accessorKey: 'available',
        header: 'Available qty',
        cell: ({ getValue }) => (
          <span
            className={cn(
              'font-semibold',
              getValue<number>() > 0 ? 'text-emerald-600' : 'text-muted-foreground',
            )}
          >
            {getValue<number>()}
          </span>
        ),
      },
      { accessorKey: 'reserved', header: 'Reserved' },
      { accessorKey: 'incoming', header: 'Incoming' },
      { accessorKey: 'allocated', header: 'Allocated' },
      { accessorKey: 'branch_name', header: 'Branch' },
      {
        accessorKey: 'availability',
        header: 'Stock status',
        cell: ({ getValue }) => <StatusBadge value={getValue<string>()} />,
      },
    ],
    [coverUrls],
  );
  return (
    <ServerTable
      data={page.records}
      columns={columns}
      total={page.total}
      query={query}
      isFetching={isFetching}
      emptyTitle="No matching stock availability"
      emptyDescription="This view intentionally returns aggregate availability without VIN details."
      onQueryChange={onQueryChange}
    />
  );
}

function AllocationTable({
  page,
  query,
  isFetching,
  onQueryChange,
  onOpen,
}: {
  page: AllocationPage;
  query: InventoryQuery;
  isFetching: boolean;
  onQueryChange: (next: Partial<InventoryQuery>) => void;
  onOpen: (stockUnitId: string) => void;
}) {
  const coverUrls = useCatalogCoverUrls(page.records.map((r) => r.cover_image_id)).data;
  const objectUrls = useObjectImageUrls(page.records.map((r) => r.photo_object_file_id)).data;
  const columns = useMemo<ColumnDef<AllocationRow>[]>(
    () => [
      {
        id: 'booking',
        header: 'Booking',
        cell: ({ row }) => (
          <div>
            <p className="font-medium">{row.original.booking_number ?? 'No booking'}</p>
            <p className="mt-0.5 text-xs text-muted-foreground">{row.original.allocation_method}</p>
          </div>
        ),
      },
      {
        id: 'vehicle',
        header: 'VIN / vehicle',
        cell: ({ row }) => {
          const item = row.original;
          const src = resolveEntityImageUrl({
            objectFileId: item.photo_object_file_id,
            coverImageId: item.cover_image_id,
            objectUrls,
            coverUrls,
            fallback: fallbackVehicleImage(item.model_name),
          });
          return (
            <div className="flex items-center gap-2.5">
              <CatalogThumbnail src={src} alt={`${item.brand_name} ${item.model_name}`} size="sm" />
              <div>
                <p className="font-medium">{item.vin}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {item.brand_name} {item.model_name} · {item.variant_name}
                </p>
              </div>
            </div>
          );
        },
      },
      { accessorKey: 'branch_name', header: 'Branch' },
      {
        id: 'states',
        header: 'Stage',
        cell: ({ row }) => (
          <div className="flex flex-col items-start gap-1">
            <Badge
              variant={allocationStageVariant[row.original.stage] ?? 'secondary'}
              className="rounded px-2 py-0 text-[11px]"
            >
              {allocationStageLabel[row.original.stage] ?? humanizeEnum(row.original.stage)}
            </Badge>
            {row.original.released_at && row.original.release_reason ? (
              <span className="max-w-56 truncate text-xs text-muted-foreground">
                {row.original.release_reason}
              </span>
            ) : null}
          </div>
        ),
      },
      {
        id: 'actor',
        header: 'Allocated by',
        cell: ({ row }) => row.original.allocated_by_name ?? 'System',
      },
      {
        accessorKey: 'allocated_at',
        header: 'Allocated at',
        cell: ({ getValue }) => formatDate(getValue<string>()),
      },
      {
        id: 'action',
        header: '',
        cell: ({ row }) => (
          <Button size="sm" variant="outline" onClick={() => onOpen(row.original.stock_unit_id)}>
            Open unit
          </Button>
        ),
      },
    ],
    [onOpen, coverUrls, objectUrls],
  );
  return (
    <ServerTable
      data={page.records}
      columns={columns}
      total={page.total}
      query={query}
      isFetching={isFetching}
      emptyTitle="No allocations match this view"
      emptyDescription="Try another allocation state, branch or page-local search."
      onQueryChange={onQueryChange}
    />
  );
}

/** One colour per allocation stage, so a held car, a ready car and a delivered car differ at a glance. */
const allocationStageVariant: Record<string, 'info' | 'indigo' | 'success' | 'secondary' | 'rose'> =
  {
    RESERVED: 'info',
    ALLOCATED: 'info',
    READY_FOR_DELIVERY: 'indigo',
    DELIVERED: 'success',
    RELEASED: 'secondary',
    CANCELLED: 'rose',
  };
const allocationStageLabel: Record<string, string> = {
  RESERVED: 'Reserved',
  ALLOCATED: 'Allocated',
  READY_FOR_DELIVERY: 'Ready for delivery',
  DELIVERED: 'Delivered',
  RELEASED: 'Released',
  CANCELLED: 'Cancelled',
};

function MovementTable({
  page,
  query,
  isFetching,
  onQueryChange,
  onOpen,
}: {
  page: MovementPage;
  query: InventoryQuery;
  isFetching: boolean;
  onQueryChange: (next: Partial<InventoryQuery>) => void;
  onOpen: (stockUnitId: string) => void;
}) {
  const coverUrls = useCatalogCoverUrls(page.records.map((r) => r.cover_image_id)).data;
  const objectUrls = useObjectImageUrls(page.records.map((r) => r.photo_object_file_id)).data;
  const columns = useMemo<ColumnDef<MovementRow>[]>(
    () => [
      {
        accessorKey: 'moved_at',
        header: 'Moved at',
        cell: ({ getValue }) => formatDate(getValue<string>()),
      },
      {
        id: 'vehicle',
        header: 'VIN / vehicle',
        cell: ({ row }) => {
          const item = row.original;
          const src = resolveEntityImageUrl({
            objectFileId: item.photo_object_file_id,
            coverImageId: item.cover_image_id,
            objectUrls,
            coverUrls,
            fallback: fallbackVehicleImage(item.model_name),
          });
          return (
            <div className="flex items-center gap-2.5">
              <CatalogThumbnail src={src} alt={`${item.brand_name} ${item.model_name}`} size="sm" />
              <div>
                <p className="font-medium">{item.vin}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {item.brand_name} {item.model_name} · {item.variant_name}
                </p>
              </div>
            </div>
          );
        },
      },
      {
        id: 'route',
        header: 'Movement',
        cell: ({ row }) => (
          <div>
            <StatusBadge value={row.original.movement_type} />
            <p className="mt-1 text-xs text-muted-foreground">
              {row.original.from_branch_name ?? 'External / intake'} →{' '}
              {row.original.to_branch_name ?? 'No branch change'}
            </p>
          </div>
        ),
      },
      {
        accessorKey: 'reason',
        header: 'Reason',
        cell: ({ getValue }) => {
          const reason = readableReason(getValue<string | null>());
          return (
            <span className="block max-w-xs truncate" title={reason}>
              {reason}
            </span>
          );
        },
      },
      {
        accessorKey: 'moved_by_name',
        header: 'Actor',
        cell: ({ getValue }) => getValue<string | null>() ?? 'System',
      },
      {
        id: 'action',
        header: '',
        cell: ({ row }) => (
          <Button size="sm" variant="outline" onClick={() => onOpen(row.original.stock_unit_id)}>
            Open unit
          </Button>
        ),
      },
    ],
    [onOpen, coverUrls, objectUrls],
  );
  return (
    <ServerTable
      data={page.records}
      columns={columns}
      total={page.total}
      query={query}
      isFetching={isFetching}
      emptyTitle="No stock movements match this view"
      emptyDescription="Try another movement type, branch or page-local search."
      onQueryChange={onQueryChange}
    />
  );
}

function ListWorkspace({
  view,
  query,
  queryScope,
  branches,
  onQueryChange,
  onOpen,
}: {
  view: Exclude<InventoryView, 'dashboard'>;
  query: InventoryQuery;
  queryScope: readonly string[];
  branches: InventoryBranch[];
  onQueryChange: (next: Partial<InventoryQuery>) => void;
  onOpen: (stockUnitId: string) => void;
}) {
  const debouncedSearch = useDebouncedValue(query.search, 300);
  const requestQuery = useMemo(
    () => ({ ...query, search: debouncedSearch }),
    [debouncedSearch, query],
  );
  const stockOptions = useQuery({
    queryKey: ['stock-check-filter-options', ...queryScope, query.branchId],
    queryFn: ({ signal }) => fetchStockCheckFilterOptions(query.branchId, signal),
    retry: retryRpcRead,
    enabled: view === 'stock-check',
    staleTime: 60_000,
  });
  const page = useQuery({
    queryKey: ['inventory-page', view, ...queryScope, requestQuery],
    queryFn: ({ signal }): Promise<InventoryPage> => {
      if (view === 'stock-check') return fetchStockCheckPage(requestQuery, signal);
      if (view === 'allocations') return fetchAllocationPage(requestQuery, signal);
      if (view === 'movements') return fetchMovementPage(requestQuery, signal);
      return fetchStockUnitPage(requestQuery, signal);
    },
    retry: retryRpcRead,
    placeholderData: keepPreviousData,
  });

  if (page.isPending)
    return view === 'stock-check' ? <StockCheckSkeleton /> : <InventoryWorkspaceSkeleton />;
  // A failed background refresh keeps the rows on screen with a notice.
  if (!page.data)
    return (
      <Alert variant="destructive">
        <TriangleAlert className="size-4" />
        <div>
          <AlertTitle>Inventory records are unavailable</AlertTitle>
          <AlertDescription>
            The selected query may be outside your branch scope or the Inventory migration needs
            attention. Reference: GDM-INVENTORY-PAGE.
          </AlertDescription>
        </div>
      </Alert>
    );

  return (
    <div className="space-y-6">
      <RefreshFailedNotice
        show={page.isError}
        retrying={page.isFetching}
        onRetry={() => void page.refetch()}
      />
      {view === 'ageing' ? (
        <StockAgeingSummary
          branchId={query.branchId}
          age={query.age}
          onAgeChange={(age) => onQueryChange({ age, page: 1 })}
        />
      ) : (
        <KpiGrid metrics={pageMetrics(page.data)} />
      )}
      <Card className="sales-consultant-list-card shadow-none">
        <CardHeader className="p-4">
          <Filters
            view={view}
            query={query}
            branches={branches}
            stockOptions={stockOptions.data}
            onQueryChange={onQueryChange}
          />
        </CardHeader>
      </Card>
      {view === 'stock-check' ? (
        <StockCheckTable
          page={page.data as StockCheckPage}
          query={query}
          isFetching={page.isFetching}
          onQueryChange={onQueryChange}
        />
      ) : view === 'allocations' ? (
        <AllocationTable
          page={page.data as AllocationPage}
          query={query}
          isFetching={page.isFetching}
          onQueryChange={onQueryChange}
          onOpen={onOpen}
        />
      ) : view === 'movements' ? (
        <MovementTable
          page={page.data as MovementPage}
          query={query}
          isFetching={page.isFetching}
          onQueryChange={onQueryChange}
          onOpen={onOpen}
        />
      ) : (
        <StockUnitTable
          page={page.data as StockUnitPage}
          query={query}
          isFetching={page.isFetching}
          onQueryChange={onQueryChange}
          onOpen={onOpen}
        />
      )}
    </div>
  );
}

export function InventoryWorkspace({
  spec,
  role,
  slug,
}: {
  spec: PageSpec;
  role: string;
  slug: string;
}) {
  const view = inventoryViewForRoute(role, slug);
  const workspaceSession = useWorkspaceSession();
  const useWorkspaceBootstrap = Boolean(workspaceSession?.organizationId);
  const queryScope = useMemo(
    () =>
      useWorkspaceBootstrap ? workspaceQueryScope(workspaceSession) : (['legacy', role] as const),
    [role, useWorkspaceBootstrap, workspaceSession],
  );
  const bootstrapPermissions: InventoryPermissions | undefined = useWorkspaceBootstrap
    ? {
        organizationId: workspaceSession!.organizationId as string,
        scopeKey: workspaceSession!.scopeKey,
        canStockCheck: hasWorkspacePermission(workspaceSession, 'inventory.stock_check'),
        canView: hasWorkspacePermission(workspaceSession, 'inventory.view'),
        canCreate: hasWorkspacePermission(workspaceSession, 'inventory.create'),
        canUpdate: hasWorkspacePermission(workspaceSession, 'inventory.update'),
        canMove: hasWorkspacePermission(workspaceSession, 'inventory.move'),
        canAllocate: hasWorkspacePermission(workspaceSession, 'inventory.allocate'),
      }
    : undefined;
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const selectedView = view ?? 'units';
  const [allocationHistory, setAllocationHistory] = useState(
    () => searchParams.get('view') === 'history',
  );
  // Vehicle Inventory shows the car list, or one of its extra tabs.
  const [unitsPanel, setUnitsPanel] = useState<'list' | 'orders' | 'models' | 'arrivals' | 'count'>(
    () => {
      const view = searchParams.get('view');
      return view === 'orders' || view === 'models' || view === 'arrivals' || view === 'count'
        ? view
        : 'list';
    },
  );
  const ordersView = unitsPanel === 'orders';
  const [movementLog, setMovementLog] = useState(() => searchParams.get('view') === 'log');
  const [requestKind, setRequestKind] = useState<RequestKindTab>(() =>
    requestKindFromParams(new URLSearchParams(searchParams.toString())),
  );
  const [requestKindCounts, setRequestKindCounts] = useState<Record<RequestKindTab, number> | null>(
    null,
  );
  const [transferView, setTransferView] = useState<TransferView>('OPEN');
  const [transferDialog, setTransferDialog] = useState<'request' | 'send' | null>(null);
  const [transferSummary, setTransferSummary] = useState<{
    counts: Record<TransferView, number>;
    canMove: boolean;
  } | null>(null);
  const onTransferSummary = useCallback(
    (summary: { counts: Record<TransferView, number>; canMove: boolean }) =>
      setTransferSummary(summary),
    [],
  );
  const showOrders = selectedView === 'units' && ordersView;
  const showModels = selectedView === 'units' && unitsPanel === 'models';
  const showArrivals = selectedView === 'units' && unitsPanel === 'arrivals';
  const showCount = selectedView === 'units' && unitsPanel === 'count';
  const [query, setQuery] = useState<InventoryQuery>(() =>
    parseInventoryQuery(searchParams, selectedView),
  );
  const [createOpen, setCreateOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [intakeReceivedAt, setIntakeReceivedAt] = useState('');
  const [selectedStockUnitId, setSelectedStockUnitId] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const legacyPermissions = useQuery({
    queryKey: ['inventory-permissions', ...queryScope, role],
    queryFn: fetchInventoryPermissions,
    enabled: !useWorkspaceBootstrap,
    staleTime: 60_000,
  });
  const permissions = bootstrapPermissions ?? legacyPermissions.data;
  const branches = useQuery({
    queryKey: ['inventory-branches', ...queryScope],
    queryFn: ({ signal }) => fetchInventoryBranches(signal),
    retry: retryRpcRead,
    enabled: Boolean(permissions),
    staleTime: 60_000,
  });
  const manualRefreshRequest = useRef(false);
  const [manualRefreshRemaining, setManualRefreshRemaining] = useState(3);
  const [refreshMessage, setRefreshMessage] = useState<string>();
  const dashboard = useQuery({
    queryKey: ['inventory-dashboard', ...queryScope],
    queryFn: ({ signal }) =>
      fetchInventoryDashboardSnapshot({
        manualRefresh: manualRefreshRequest.current,
        signal,
      }),
    enabled: Boolean(permissions) && selectedView === 'dashboard' && Boolean(permissions?.canView),
  });
  const dashboardBudget = dashboard.data?.manualRefresh;
  const [syncedBudget, setSyncedBudget] = useState(dashboardBudget);
  if (dashboardBudget !== syncedBudget) {
    setSyncedBudget(dashboardBudget);
    if (dashboardBudget?.enforced && dashboardBudget.remaining !== null) {
      setManualRefreshRemaining(dashboardBudget.remaining);
    }
  }
  const dashboardSyncedAt =
    dashboard.data?.cache.synced_at ??
    (dashboard.dataUpdatedAt ? new Date(dashboard.dataUpdatedAt).toISOString() : null);
  const dashboardSyncedLabel = useMemo(() => {
    if (!dashboardSyncedAt) return 'Synced';
    return new Intl.DateTimeFormat('en-IN', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
      timeZone: 'Asia/Kolkata',
    }).format(new Date(dashboardSyncedAt));
  }, [dashboardSyncedAt]);

  async function refreshDashboard() {
    setRefreshMessage(undefined);
    manualRefreshRequest.current = true;
    try {
      const [snapshot] = await Promise.all([
        dashboard.refetch(),
        queryClient.refetchQueries({ queryKey: ['inventory-insights', ...queryScope] }),
        queryClient.refetchQueries({ queryKey: ['inventory-dashboard-work', ...queryScope] }),
      ]);
      if (snapshot.error instanceof ManualDashboardRefreshLimitError) {
        setManualRefreshRemaining(0);
        setRefreshMessage('Refresh limit reached. Try again after the 30-minute window.');
        return;
      }
      if (snapshot.error) {
        setRefreshMessage('Could not refresh right now. Showing the last synced dashboard.');
        return;
      }
      const nextBudget = snapshot.data?.manualRefresh;
      if (nextBudget?.enforced && nextBudget.remaining !== null) {
        setManualRefreshRemaining(nextBudget.remaining);
      } else {
        setManualRefreshRemaining((remaining) => Math.max(0, remaining - 1));
      }
    } finally {
      manualRefreshRequest.current = false;
    }
  }
  useTenantRealtimeInvalidation(permissions?.organizationId, [
    {
      resource: 'inventory',
      queryKeys: [
        ['inventory-page', selectedView, ...queryScope],
        ['stock-check-filter-options', ...queryScope],
        ['inventory-dashboard', ...queryScope],
        ['inventory-unit-detail'],
      ],
    },
  ]);

  const onQueryChange = (next: Partial<InventoryQuery>) => {
    const updated = { ...query, ...next };
    setQuery(updated);
    replaceQueryString(pathname, toInventoryQueryString(updated, selectedView));
  };
  const openUnit = (stockUnitId: string) => setSelectedStockUnitId(stockUnitId);
  const invalidate = useCallback(() => {
    void queryClient.invalidateQueries({
      queryKey: ['inventory-page', selectedView, ...queryScope],
    });
    void queryClient.invalidateQueries({ queryKey: ['inventory-dashboard', ...queryScope] });
    if (selectedStockUnitId)
      void queryClient.invalidateQueries({
        queryKey: ['inventory-unit-detail', selectedStockUnitId, ...queryScope],
      });
  }, [queryClient, queryScope, selectedStockUnitId, selectedView]);

  if (!view)
    return (
      <Alert variant="destructive">
        <TriangleAlert className="size-4" />
        <div>
          <AlertTitle>Unsupported inventory route</AlertTitle>
          <AlertDescription>
            This route has no completed Inventory workspace preset.
          </AlertDescription>
        </div>
      </Alert>
    );
  if ((!useWorkspaceBootstrap && legacyPermissions.isPending) || branches.isPending)
    return selectedView === 'stock-check' ? (
      <StockCheckSkeleton />
    ) : selectedView === 'dashboard' ? (
      <PageShell>
        <InventoryDashboardSkeleton includeHeader />
      </PageShell>
    ) : (
      <InventoryWorkspaceSkeleton kpis={6} />
    );
  const permissionDenied =
    permissions &&
    (selectedView === 'stock-check'
      ? !permissions.canStockCheck && !permissions.canView
      : !permissions.canView);
  if (
    (!useWorkspaceBootstrap && legacyPermissions.isError) ||
    branches.isError ||
    !permissions ||
    permissionDenied
  )
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <ErrorState
          title="Inventory is not available"
          description="Your session, permission, branch scope, or the required Inventory migration needs attention."
          reference="GDM-INVENTORY-ACCESS"
          onRetry={() => {
            if (!useWorkspaceBootstrap) void legacyPermissions.refetch();
            void branches.refetch();
          }}
        />
      </PageShell>
    );
  const branchOptions = branches.data ?? [];
  const canOpenUnits = permissions.canView && selectedView !== 'stock-check';
  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        actionsPlacement={selectedView === 'dashboard' ? 'top' : 'bottom'}
        refresh={selectedView !== 'dashboard'}
        actions={
          <>
            {!spec.readOnly &&
              permissions.canCreate &&
              selectedView !== 'stock-check' &&
              selectedView !== 'allocations' &&
              selectedView !== 'movements' &&
              !showOrders && (
                <Button
                  className="shrink-0"
                  onClick={() => {
                    const now = new Date();
                    const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000);
                    setIntakeReceivedAt(local.toISOString().slice(0, 16));
                    setCreateOpen(true);
                  }}
                >
                  <Plus className="size-4" /> Intake stock unit
                </Button>
              )}
            {!spec.readOnly && permissions.canCreate && selectedView === 'units' && !showOrders && (
              <Button variant="outline" className="shrink-0" onClick={() => setImportOpen(true)}>
                <Upload className="size-4" /> Import stock
              </Button>
            )}
            {selectedView === 'movements' && transferSummary?.canMove && (
              <>
                <Button
                  variant="outline"
                  className="shrink-0"
                  onClick={() => setTransferDialog('request')}
                >
                  <PackageSearch className="size-4" /> Request a car
                </Button>
                <Button className="shrink-0" onClick={() => setTransferDialog('send')}>
                  <Send className="size-4" /> Send a car
                </Button>
              </>
            )}
            {selectedView === 'dashboard' && (
              <DashboardRefreshControl
                onRefresh={() => void refreshDashboard()}
                refreshing={dashboard.isFetching}
                disabled={dashboard.isFetching || manualRefreshRemaining === 0}
                manualRefreshRemaining={manualRefreshRemaining}
                stale={dashboard.data?.cache.status === 'STALE'}
                message={refreshMessage}
                syncedTitle={
                  dashboardSyncedAt ? `Last synced ${dashboardSyncedLabel}` : 'Dashboard synced'
                }
                label={
                  <>
                    <span className="sr-only">Last synced {dashboardSyncedLabel}</span>
                    <span aria-hidden className="tabular-nums">
                      {dashboardSyncedLabel}
                    </span>
                  </>
                }
              />
            )}
          </>
        }
      />
      {selectedView === 'allocations' && (
        <UnderlineTabs
          ariaLabel="Stock allocation views"
          className="mb-4"
          value={allocationHistory ? 'HISTORY' : requestKind}
          onValueChange={(next) => {
            const history = next === 'HISTORY';
            setAllocationHistory(history);
            if (!history) setRequestKind(next as RequestKindTab);
            replaceQueryString(pathname, history ? 'view=history' : `kind=${next}`);
          }}
          tabs={[
            ...requestKinds.map((kind) => ({
              value: kind,
              label: requestKindLabels[kind],
              count: requestKindCounts?.[kind],
            })),
            { value: 'HISTORY', label: 'Allocation history' },
          ]}
        />
      )}
      {selectedView === 'movements' && (
        <UnderlineTabs
          ariaLabel="Stock transfer views"
          className="mb-4"
          value={movementLog ? 'LOG' : transferView}
          onValueChange={(next) => {
            const log = next === 'LOG';
            setMovementLog(log);
            if (!log) setTransferView(next as TransferView);
            replaceQueryString(pathname, log ? 'view=log' : '');
          }}
          tabs={[
            ...transferViews.map((view) => ({
              value: view,
              label: transferViewLabels[view],
              count: transferSummary?.counts[view],
            })),
            { value: 'LOG', label: 'Movement log' },
          ]}
        />
      )}
      {selectedView === 'units' && (
        <UnderlineTabs
          ariaLabel="Vehicle inventory views"
          className="mb-4"
          value={unitsPanel === 'list' ? query.filter : unitsPanel}
          onValueChange={(next) => {
            if (next === 'orders' || next === 'models' || next === 'arrivals' || next === 'count') {
              setUnitsPanel(next);
              replaceQueryString(pathname, `view=${next}`);
              return;
            }
            setUnitsPanel('list');
            onQueryChange({ filter: next as InventoryFilter, page: 1 });
          }}
          tabs={[
            { value: 'models', label: 'By model' },
            { value: 'in-stock', label: 'In stock' },
            { value: 'available', label: 'Available' },
            { value: 'allocated', label: 'Allocated' },
            { value: 'hold', label: 'On hold' },
            { value: 'delivered', label: 'Delivered' },
            { value: 'orders', label: 'On order (future stock)' },
            { value: 'arrivals', label: 'Arrival checks' },
            { value: 'count', label: 'Stock count' },
          ]}
        />
      )}
      {showModels ? (
        <InventoryModelSummary queryScope={queryScope} branches={branchOptions} />
      ) : showCount ? (
        <InventoryStockCount queryScope={queryScope} branches={branchOptions} />
      ) : showArrivals ? (
        <InventoryArrivalChecks
          queryScope={queryScope}
          branches={branchOptions}
          canCheck={permissions.canUpdate}
        />
      ) : showOrders ? (
        <StockOrdersWorkspace queryScope={queryScope} branches={branchOptions} />
      ) : selectedView === 'movements' && !movementLog ? (
        <StockTransfersWorkspace
          queryScope={queryScope}
          branches={branchOptions}
          view={transferView}
          dialogRequest={transferDialog}
          onDialogDone={() => setTransferDialog(null)}
          onSummary={onTransferSummary}
        />
      ) : selectedView === 'allocations' && !allocationHistory ? (
        <InventoryRequestsWorkspace
          queryScope={queryScope}
          branches={branchOptions}
          transferHref={pathname.replace(/stock-allocation.*$/, 'stock-transfer')}
          kind={requestKind}
          onKindCounts={setRequestKindCounts}
        />
      ) : selectedView === 'dashboard' ? (
        dashboard.isPending ? (
          <InventoryDashboardSkeleton />
        ) : !dashboard.data ? (
          <Alert variant="destructive">
            <TriangleAlert className="size-4" />
            <div>
              <AlertTitle>Inventory dashboard is unavailable</AlertTitle>
              <AlertDescription>
                The scoped KPI bundle could not be loaded. Reference: GDM-INVENTORY-DASHBOARD.
              </AlertDescription>
            </div>
          </Alert>
        ) : (
          <InventoryDashboardView
            data={dashboard.data.result}
            role={role}
            scopeKey={queryScope}
            canAllocate={Boolean(permissions?.canAllocate)}
          />
        )
      ) : (
        <ListWorkspace
          view={selectedView}
          query={query}
          queryScope={queryScope}
          branches={branchOptions}
          onQueryChange={onQueryChange}
          onOpen={canOpenUnits ? openUnit : () => undefined}
        />
      )}
      {importOpen && (
        <RecordImportDialog
          kind="STOCK"
          branchId={query.branchId || null}
          branches={branchOptions}
          onClose={() => setImportOpen(false)}
          onImported={invalidate}
        />
      )}
      {permissions.canCreate && (
        <StockIntakeDialog
          key={intakeReceivedAt || 'stock-intake'}
          organizationId={permissions.organizationId}
          branches={branchOptions}
          open={createOpen}
          initialReceivedAt={intakeReceivedAt}
          onOpenChange={setCreateOpen}
          onCreated={invalidate}
        />
      )}
      {canOpenUnits && (
        <StockUnitDetailSheet
          key={selectedStockUnitId ?? 'no-stock-unit'}
          stockUnitId={selectedStockUnitId}
          branches={branchOptions}
          permissions={permissions}
          onOpenChange={(open) => !open && setSelectedStockUnitId(null)}
          onChanged={invalidate}
        />
      )}
    </PageShell>
  );
}
