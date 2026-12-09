'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CarFront,
  CheckCircle2,
  Clock3,
  Hand,
  Inbox,
  MoreHorizontal,
  PackagePlus,
  Repeat2,
  Search,
  UserRound,
  XCircle,
} from 'lucide-react';
import { usePathname, useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { ErrorState } from '@/components/shared/page-states';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { TablePagination } from '@/components/shared/table-pagination';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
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
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { DateRangeField } from '@/components/shared/date-range-dialog';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { assignFleetCar, fetchFleetCandidates, fleetErrorText } from './inventory-fleet-api';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import { AllocateForBookingDialog } from './allocate-for-booking-dialog';
import { releaseStockAllocation, type InventoryBranch } from './inventory-api';
import { NewStockOrderDialog } from './inventory-orders-workspace';
import {
  fetchInventoryAssignees,
  fetchInventoryRequestEvents,
  fetchInventoryRequests,
  inventoryRequestErrorText,
  requestKinds,
  requestStatuses,
  updateInventoryRequest,
  type InventoryRequestQuery,
  type InventoryRequestRow,
  type RequestKindTab,
  type RequestMine,
  type RequestStatusFilter,
} from './inventory-requests-api';

// Stock Allocation = the Inventory request queue (AGENTS.md §54.7 §12-13). Bookings that need a
// car, test drives that need a fleet car, and cars to replace or release land here. Executives
// take a request, work it and close it; the manager sees everyone's and can reassign.

export const requestKindLabels: Record<RequestKindTab, string> = {
  BOOKING_CAR: 'Booking cars',
  TEST_DRIVE_CAR: 'Test-drive cars',
  CHANGES: 'Replace / release',
};
const statusLabels: Record<RequestStatusFilter, string> = {
  OPEN: 'Open',
  PENDING: 'Pending',
  IN_PROCESS: 'In process',
  DONE: 'Done',
  CANCELLED: 'Cancelled',
  FAILED: 'Failed',
  ALL: 'All',
};
const rowKindLabels: Record<InventoryRequestRow['kind'], string> = {
  BOOKING_CAR: 'Booking car',
  TEST_DRIVE_CAR: 'Test-drive car',
  REPLACE_CAR: 'Replace car',
  RELEASE_CAR: 'Release car',
};
const statusVariant = {
  PENDING: 'warning',
  IN_PROCESS: 'info',
  DONE: 'success',
  CANCELLED: 'secondary',
  FAILED: 'destructive',
} as const;
type BadgeVariant =
  'warning' | 'info' | 'success' | 'secondary' | 'destructive' | 'indigo' | 'violet';

/** What the row is actually waiting on, in words: Ordered, Dispatched, Finding a car, Allocated. */
function rowStatus(
  row: InventoryRequestRow,
  now: number,
): {
  label: string;
  variant: BadgeVariant;
  hint?: string;
} {
  const open = row.status === 'PENDING' || row.status === 'IN_PROCESS';
  if (open && row.stock_order) {
    const arrivalDue =
      row.stock_order.expected_at &&
      new Date(`${row.stock_order.expected_at.slice(0, 10)}T23:59:59`).getTime() < now;
    return row.stock_order.status === 'DISPATCHED'
      ? {
          label: 'Dispatched',
          variant: 'violet',
          hint: arrivalDue ? 'Due: has it arrived?' : undefined,
        }
      : {
          label: 'Ordered',
          variant: 'indigo',
          hint: arrivalDue ? 'Due: has it arrived?' : undefined,
        };
  }
  if (row.status === 'IN_PROCESS') {
    if (row.kind === 'RELEASE_CAR') return { label: 'Releasing', variant: 'info' };
    if (row.kind === 'REPLACE_CAR') return { label: 'Finding a new car', variant: 'info' };
    return { label: 'Finding a car', variant: 'info' };
  }
  if (row.status === 'DONE') {
    const done: Record<InventoryRequestRow['kind'], string> = {
      BOOKING_CAR: 'Allocated',
      TEST_DRIVE_CAR: 'Car assigned',
      REPLACE_CAR: 'Replaced',
      RELEASE_CAR: 'Released',
    };
    return { label: done[row.kind], variant: 'success' };
  }
  return { label: statusLabels[row.status], variant: statusVariant[row.status] };
}

const eventLabels: Record<string, string> = {
  opened: 'Request opened',
  claimed: 'Taken',
  unclaimed: 'Dropped back to the queue',
  reassigned: 'Reassigned',
  done: 'Done',
  cancelled: 'Cancelled',
  failed: 'Marked failed',
  reopened: 'Reopened',
  note: 'Note',
};

const dayMs = 86_400_000;
function daysFrom(value: string, now: number) {
  return Math.max(0, Math.floor((now - new Date(value).getTime()) / dayMs));
}
function shortDate(value: string | null) {
  if (!value) return '—';
  return new Date(value).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });
}
function dateTime(value: string) {
  return new Date(value).toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function parseQuery(params: URLSearchParams): InventoryRequestQuery {
  const kind = params.get('kind');
  const status = params.get('status');
  const mine = params.get('mine');
  const size = Number(params.get('size'));
  return {
    kind: (requestKinds as readonly string[]).includes(kind ?? '')
      ? (kind as RequestKindTab)
      : 'BOOKING_CAR',
    status: (requestStatuses as readonly string[]).includes(status ?? '')
      ? (status as RequestStatusFilter)
      : 'OPEN',
    mine: mine === 'MINE' || mine === 'UNCLAIMED' ? mine : 'ALL',
    search: params.get('q') ?? '',
    from: /^\d{4}-\d{2}-\d{2}$/.test(params.get('from') ?? '')
      ? (params.get('from') as string)
      : '',
    to: /^\d{4}-\d{2}-\d{2}$/.test(params.get('to') ?? '') ? (params.get('to') as string) : '',
    page: Math.max(1, Number(params.get('page')) || 1),
    pageSize: size === 50 || size === 100 ? size : 25,
  };
}
function toQueryString(query: InventoryRequestQuery) {
  const params = new URLSearchParams();
  if (query.kind !== 'BOOKING_CAR') params.set('kind', query.kind);
  if (query.status !== 'OPEN') params.set('status', query.status);
  if (query.mine !== 'ALL') params.set('mine', query.mine);
  if (query.search) params.set('q', query.search);
  if (query.from) params.set('from', query.from);
  if (query.to) params.set('to', query.to);
  if (query.page > 1) params.set('page', String(query.page));
  if (query.pageSize !== 25) params.set('size', String(query.pageSize));
  return params.toString();
}

type Dialogs =
  | { type: 'pick'; row: InventoryRequestRow }
  | { type: 'fleet'; row: InventoryRequestRow }
  | { type: 'replace'; row: InventoryRequestRow }
  | { type: 'release'; row: InventoryRequestRow }
  | { type: 'fail'; row: InventoryRequestRow }
  | { type: 'note'; row: InventoryRequestRow }
  | { type: 'reassign'; row: InventoryRequestRow }
  | { type: 'order'; row: InventoryRequestRow }
  | null;

/** The kind tab a request URL points at (the page header owns the tab row). */
export function requestKindFromParams(params: URLSearchParams): RequestKindTab {
  return parseQuery(params).kind;
}

export function InventoryRequestsWorkspace({
  queryScope,
  branches,
  transferHref,
  kind,
  onKindCounts,
}: {
  queryScope: readonly unknown[];
  branches: InventoryBranch[];
  transferHref: string;
  kind: RequestKindTab;
  onKindCounts: (counts: Record<RequestKindTab, number>) => void;
}) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const [query, setQuery] = useState(() => parseQuery(new URLSearchParams(searchParams)));
  const [searchText, setSearchText] = useState(query.search);
  const search = useDebouncedValue(searchText, 300);
  const [dialog, setDialog] = useState<Dialogs>(null);
  const [timelineFor, setTimelineFor] = useState<InventoryRequestRow | null>(null);
  const [now] = useState(() => Date.now());
  const effective = {
    ...query,
    kind,
    search,
    page: search === query.search && kind === query.kind ? query.page : 1,
  };

  const page = useQuery({
    queryKey: ['inventory-requests', ...queryScope, effective],
    queryFn: ({ signal }) => fetchInventoryRequests(effective, signal),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });

  const kindCounts = page.data?.kind_counts;
  useEffect(() => {
    if (kindCounts) onKindCounts(kindCounts);
  }, [kindCounts, onKindCounts]);
  const change = (next: Partial<InventoryRequestQuery>) => {
    const updated = { ...effective, page: 1, ...next };
    setQuery(updated);
    replaceQueryString(pathname, toQueryString(updated));
  };
  const refresh = () => {
    for (const key of [
      'inventory-requests',
      'inventory-insights',
      'inventory-dashboard',
      'inventory-page',
    ])
      void queryClient.invalidateQueries({ queryKey: [key] });
  };

  const act = useMutation({
    meta: { toast: false },
    mutationFn: updateInventoryRequest,
    onSuccess: (_result, input) => {
      const titles: Record<string, string> = {
        CLAIM: 'You are working this request',
        UNCLAIM: 'Back in the queue',
        REASSIGN: 'Request reassigned',
        FAIL: 'Marked failed',
        NOTE: 'Note added',
        REOPEN: 'Request reopened',
      };
      toast.add({ type: 'success', title: titles[input.action] ?? 'Saved' });
      setDialog(null);
      refresh();
    },
    onError: (error) => {
      toast.add({
        type: 'error',
        title: 'Not saved',
        description: inventoryRequestErrorText(error),
      });
      refresh();
    },
  });

  if (page.isPending)
    return (
      <div className="space-y-4">
        <Skeleton className="h-24" />
        <Skeleton className="h-96" />
      </div>
    );
  if (page.isError || !page.data)
    return (
      <ErrorState
        title="The request queue could not be loaded"
        description="Try again. If it keeps failing, your Inventory permission or branch may have changed."
        reference="GDM-INVENTORY-REQUESTS"
        onRetry={() => void page.refetch()}
      />
    );

  const data = page.data;
  const rows = data.rows;
  return (
    <div className="space-y-5">
      <KpiGrid
        metrics={[
          {
            label: 'Waiting to be taken',
            value: String(data.unclaimed_open),
            helper: 'Open requests nobody has taken',
            icon: Inbox,
            tone: 'bg-amber-50 text-amber-700',
          },
          {
            label: 'Mine open',
            value: String(data.mine_open),
            helper: 'Requests you are working',
            icon: UserRound,
            tone: 'bg-blue-50 text-blue-700',
          },
          {
            label: 'In process',
            value: String(data.status_counts.IN_PROCESS),
            helper: requestKindLabels[query.kind],
            icon: Hand,
          },
          {
            label: 'Done',
            value: String(data.status_counts.DONE),
            helper: requestKindLabels[query.kind],
            icon: CheckCircle2,
            tone: 'bg-emerald-50 text-emerald-700',
          },
          {
            label: 'Failed',
            value: String(data.status_counts.FAILED),
            helper: 'Could not be met',
            icon: XCircle,
            tone: 'bg-rose-50 text-rose-700',
          },
          {
            label: 'Cancelled',
            value: String(data.status_counts.CANCELLED),
            helper: 'Booking lost or cancelled',
            icon: Clock3,
            tone: 'bg-slate-100 text-slate-600',
          },
        ]}
      />

      <Card className="sales-consultant-list-card border-slate-200/90 shadow-none">
        <CardContent className="p-4">
          <div className="grid grid-cols-1 items-end gap-2.5 sm:grid-cols-[1.6fr_1fr_1fr_1.1fr]">
            <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
              Search
              <div className="relative">
                <Search className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="h-8 bg-white pl-8 text-[10px]"
                  placeholder="Booking no., customer or VIN"
                  value={searchText}
                  onChange={(event) => setSearchText(event.target.value)}
                />
              </div>
            </label>
            <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
              Status
              <Select
                value={query.status}
                onValueChange={(value) => change({ status: value as RequestStatusFilter })}
              >
                <SelectTrigger className="h-8 w-full" aria-label="Status">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {requestStatuses.map((status) => (
                    <SelectItem key={status} value={status}>
                      {statusLabels[status]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <div className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
              Raised
              <DateRangeField
                value={{ from: query.from, to: query.to }}
                pastOnly
                title="Raised date range"
                description="Show requests raised in this period (IST)."
                placeholder="Any date"
                className="h-8 px-2.5 text-[10px]"
                aria-label="Raised date range"
                onApply={(range) => change({ from: range.from, to: range.to })}
              />
            </div>
            <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
              Taken by
              <Select
                value={query.mine}
                onValueChange={(value) => change({ mine: value as RequestMine })}
              >
                <SelectTrigger className="h-8 w-full" aria-label="Taken by">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="ALL">Everyone&apos;s</SelectItem>
                  <SelectItem value="MINE">Mine</SelectItem>
                  <SelectItem value="UNCLAIMED">Not taken yet</SelectItem>
                </SelectContent>
              </Select>
            </label>
          </div>
        </CardContent>
      </Card>
      <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
        <CardContent className="p-0">
          {rows.length === 0 ? (
            <div className="m-4 rounded-md border border-dashed p-10 text-center text-sm text-muted-foreground">
              {query.status === 'OPEN'
                ? `No open ${requestKindLabels[query.kind].toLowerCase()} requests. Nothing is waiting.`
                : 'No requests match these filters.'}
            </div>
          ) : (
            <div className={cn('overflow-x-auto', page.isFetching && 'opacity-70')}>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Request</TableHead>
                    <TableHead>Customer</TableHead>
                    <TableHead>Wants</TableHead>
                    <TableHead>Car</TableHead>
                    <TableHead>Due</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="w-10" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((row) => (
                    <RequestRow
                      key={row.id}
                      row={row}
                      viewerId={data.viewer_id}
                      now={now}
                      isLead={data.is_lead}
                      canAct={data.can_act}
                      busy={act.isPending}
                      onAction={(action) =>
                        act.mutate({ requestId: row.id, version: row.version, action })
                      }
                      onDialog={(type) => setDialog({ type, row } as Dialogs)}
                      onTimeline={() => setTimelineFor(row)}
                    />
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          <TablePagination
            page={effective.page}
            pageSize={effective.pageSize}
            total={data.total}
            onPageChange={(next) => change({ page: next })}
            onPageSizeChange={(size) => change({ pageSize: size as 25 | 50 | 100 })}
          />
        </CardContent>
      </Card>

      {(dialog?.type === 'pick' || dialog?.type === 'replace') && dialog.row.booking ? (
        <AllocateForBookingDialog
          bookingId={dialog.row.booking.id}
          open
          onOpenChange={(open) => {
            if (!open) {
              setDialog(null);
              refresh();
            }
          }}
          transferHref={transferHref}
          replace={
            dialog.type === 'replace' && dialog.row.allocation
              ? {
                  allocationId: dialog.row.allocation.id,
                  allocationVersion: dialog.row.allocation.version,
                  vin: dialog.row.allocation.vin,
                }
              : null
          }
        />
      ) : null}
      {dialog?.type === 'order' && dialog.row.booking?.variant_id ? (
        <NewStockOrderDialog
          branches={branches}
          forBooking={{
            bookingId: dialog.row.booking.id,
            bookingNumber: dialog.row.booking.booking_number,
            branchId: dialog.row.branch_id,
            variantId: dialog.row.booking.variant_id,
            vehicle: dialog.row.booking.vehicle ?? 'Booked variant',
            color: dialog.row.booking.color,
          }}
          onClose={() => setDialog(null)}
          onDone={refresh}
        />
      ) : null}
      {dialog?.type === 'fleet' ? (
        <AssignFleetDialog row={dialog.row} onClose={() => setDialog(null)} onDone={refresh} />
      ) : null}
      {dialog?.type === 'release' ? (
        <ReleaseDialog row={dialog.row} onClose={() => setDialog(null)} onDone={refresh} />
      ) : null}
      {dialog?.type === 'fail' || dialog?.type === 'note' ? (
        <ReasonDialog
          row={dialog.row}
          mode={dialog.type}
          busy={act.isPending}
          onClose={() => setDialog(null)}
          onSubmit={(note) =>
            act.mutate({
              requestId: dialog.row.id,
              version: dialog.row.version,
              action: dialog.type === 'fail' ? 'FAIL' : 'NOTE',
              note,
            })
          }
        />
      ) : null}
      {dialog?.type === 'reassign' ? (
        <ReassignDialog
          row={dialog.row}
          busy={act.isPending}
          onClose={() => setDialog(null)}
          onSubmit={(assignee, note) =>
            act.mutate({
              requestId: dialog.row.id,
              version: dialog.row.version,
              action: 'REASSIGN',
              assignee,
              note,
            })
          }
        />
      ) : null}
      <TimelineSheet row={timelineFor} onClose={() => setTimelineFor(null)} />
    </div>
  );
}

function RequestRow({
  row,
  viewerId,
  now,
  isLead,
  canAct,
  busy,
  onAction,
  onDialog,
  onTimeline,
}: {
  row: InventoryRequestRow;
  viewerId: string;
  now: number;
  isLead: boolean;
  canAct: boolean;
  busy: boolean;
  onAction: (action: 'CLAIM' | 'UNCLAIM' | 'REOPEN') => void;
  onDialog: (
    type: 'pick' | 'fleet' | 'replace' | 'release' | 'fail' | 'note' | 'reassign' | 'order',
  ) => void;
  onTimeline: () => void;
}) {
  const open = row.status === 'PENDING' || row.status === 'IN_PROCESS';
  const mine = row.claimed_by === viewerId;
  const takenByOther = Boolean(row.claimed_by) && !mine;
  const mayWork = canAct && open && (!takenByOther || isLead);
  // A booking whose request is done still holds its car: it can be replaced or released here.
  const mayChangeCar =
    canAct &&
    Boolean(row.allocation) &&
    (mayWork || (row.status === 'DONE' && row.kind !== 'RELEASE_CAR'));
  const booking = row.booking;
  const due = booking?.expected_delivery_date ?? row.test_drive?.scheduled_at ?? row.due_at;
  const late = open && due ? new Date(due).getTime() < now - dayMs : false;
  const status = rowStatus(row, now);
  const age = daysFrom(row.created_at, now);

  return (
    <TableRow className="align-top">
      <TableCell>
        <button type="button" onClick={onTimeline} className="text-left">
          <span className="block font-medium hover:underline">
            {booking?.booking_number ?? (row.test_drive ? 'Test drive' : rowKindLabels[row.kind])}
          </span>
          <span className="text-xs text-muted-foreground">
            {rowKindLabels[row.kind]} · {age === 0 ? 'today' : `${age}d ago`}
            {row.branch_name ? ` · ${row.branch_name}` : ''}
          </span>
        </button>
        {row.reason && row.kind !== 'BOOKING_CAR' ? (
          <p className="mt-1 max-w-64 text-xs text-muted-foreground">{row.reason}</p>
        ) : null}
      </TableCell>
      <TableCell>
        <span className="block">
          {booking?.customer_name ?? row.test_drive?.customer_name ?? '—'}
        </span>
        <span className="text-xs text-muted-foreground">
          {booking?.consultant_name ?? row.test_drive?.consultant_name ?? 'No consultant'}
        </span>
        {booking?.cancel_requested ? (
          <Badge variant="destructive" className="mt-1">
            Cancellation requested
          </Badge>
        ) : null}
      </TableCell>
      <TableCell>
        {booking ? (
          <>
            <span className="block">{booking.vehicle ?? 'Variant not recorded'}</span>
            <span className="text-xs text-muted-foreground">{booking.color ?? 'Any colour'}</span>
          </>
        ) : row.test_drive ? (
          <>
            <span className="block">{row.test_drive.requested_vehicle ?? 'Model not given'}</span>
            <span className="text-xs text-muted-foreground">
              Test drive · {shortDate(row.test_drive.scheduled_at)}
            </span>
          </>
        ) : (
          '—'
        )}
      </TableCell>
      <TableCell>
        {row.allocation ? (
          <>
            <span className="block font-mono text-xs">{row.allocation.vin}</span>
            <span className="text-xs text-muted-foreground">{row.allocation.color ?? ''}</span>
          </>
        ) : row.stock_order && open ? (
          <>
            <span className="block text-xs font-medium">
              On order · {row.stock_order.order_number}
            </span>
            <span className="text-xs text-muted-foreground">
              {row.stock_order.status === 'DISPATCHED' ? 'Dispatched, ' : ''}arrives{' '}
              {shortDate(row.stock_order.expected_at)}
            </span>
          </>
        ) : row.kind === 'TEST_DRIVE_CAR' && row.status === 'DONE' ? (
          <span className="text-xs font-medium text-emerald-700">Fleet car assigned</span>
        ) : (
          <span className="text-xs text-muted-foreground">No car yet</span>
        )}
      </TableCell>
      <TableCell>
        <span className={cn('block', late && 'font-medium text-rose-700')}>{shortDate(due)}</span>
        {late ? <span className="text-xs text-rose-700">Late</span> : null}
      </TableCell>
      <TableCell>
        <Badge variant={status.variant}>{status.label}</Badge>
        {status.hint ? (
          <span className="mt-1 block text-xs font-medium text-amber-700">{status.hint}</span>
        ) : null}
        <span className="mt-1 block text-xs text-muted-foreground">
          {open
            ? row.claimed_by_name
              ? mine
                ? 'You'
                : row.claimed_by_name
              : 'Not taken'
            : `${row.closed_by_name ?? 'System'} · ${shortDate(row.closed_at)}`}
        </span>
        {!open && row.outcome_note ? (
          <span className="block max-w-48 text-xs text-muted-foreground">{row.outcome_note}</span>
        ) : null}
      </TableCell>
      <TableCell>
        <div className="flex items-center justify-end gap-1">
          {canAct && open && !row.claimed_by ? (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => onAction('CLAIM')}>
              Take it
            </Button>
          ) : null}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="icon" variant="ghost" aria-label="Request actions">
                <MoreHorizontal className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              {mayWork && row.kind === 'TEST_DRIVE_CAR' && row.test_drive ? (
                <DropdownMenuItem onSelect={() => onDialog('fleet')}>
                  <CarFront className="size-4" /> Assign fleet car
                </DropdownMenuItem>
              ) : null}
              {mayWork && row.kind === 'BOOKING_CAR' && booking && !row.allocation ? (
                <DropdownMenuItem onSelect={() => onDialog('pick')}>
                  <CarFront className="size-4" /> Pick a car
                </DropdownMenuItem>
              ) : null}
              {mayWork &&
              row.kind === 'BOOKING_CAR' &&
              booking?.variant_id &&
              !row.allocation &&
              !row.stock_order ? (
                <DropdownMenuItem onSelect={() => onDialog('order')}>
                  <PackagePlus className="size-4" /> Order a car for this booking
                </DropdownMenuItem>
              ) : null}
              {mayChangeCar && row.kind !== 'RELEASE_CAR' ? (
                <DropdownMenuItem onSelect={() => onDialog('replace')}>
                  <Repeat2 className="size-4" /> Replace car
                </DropdownMenuItem>
              ) : null}
              {mayChangeCar ? (
                <DropdownMenuItem onSelect={() => onDialog('release')}>
                  <XCircle className="size-4" />
                  {row.kind === 'RELEASE_CAR' ? 'Release the car' : 'Cancel allocation'}
                </DropdownMenuItem>
              ) : null}
              {mayWork ? (
                <DropdownMenuItem onSelect={() => onDialog('fail')}>Mark failed</DropdownMenuItem>
              ) : null}
              {canAct && open && (mine || (isLead && row.claimed_by)) ? (
                <DropdownMenuItem onSelect={() => onAction('UNCLAIM')}>
                  Put back in the queue
                </DropdownMenuItem>
              ) : null}
              {isLead && open ? (
                <DropdownMenuItem onSelect={() => onDialog('reassign')}>
                  Reassign to…
                </DropdownMenuItem>
              ) : null}
              {canAct && row.status === 'FAILED' ? (
                <DropdownMenuItem onSelect={() => onAction('REOPEN')}>Reopen</DropdownMenuItem>
              ) : null}
              <DropdownMenuSeparator />
              {canAct ? (
                <DropdownMenuItem onSelect={() => onDialog('note')}>Add a note</DropdownMenuItem>
              ) : null}
              <DropdownMenuItem onSelect={onTimeline}>Timeline</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </TableCell>
    </TableRow>
  );
}

function ReleaseDialog({
  row,
  onClose,
  onDone,
}: {
  row: InventoryRequestRow;
  onClose: () => void;
  onDone: () => void;
}) {
  const isRelease = row.kind === 'RELEASE_CAR';
  const [reason, setReason] = useState(
    isRelease ? (row.booking?.cancel_reason ?? row.reason ?? '') : '',
  );
  const [requestId] = useState(() => crypto.randomUUID());
  const release = useMutation({
    meta: { toast: false },
    mutationFn: () => {
      const allocation = row.allocation;
      if (!allocation) throw new Error('NO_ALLOCATION');
      return releaseStockAllocation({
        allocationId: allocation.id,
        expectedAllocationVersion: allocation.version,
        expectedStockVersion: allocation.unit_version,
        reason: reason.trim(),
        requestId,
      });
    },
    onSuccess: () => {
      toast.add({
        type: 'success',
        title: `${row.allocation?.vin ?? 'Car'} released`,
        description: row.booking?.cancel_requested
          ? 'The car is back in free stock and the booking is now cancelled.'
          : 'The car is back in free stock. The booking is waiting for a car again and a new request was opened.',
      });
      onDone();
      onClose();
    },
  });
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`${isRelease ? 'Release' : 'Cancel allocation of'} ${row.allocation?.vin ?? 'the car'}`}
      description={
        row.booking?.cancel_requested
          ? `The booking ${row.booking.booking_number} is being cancelled. Releasing the car cancels it.`
          : `${row.booking?.booking_number ?? 'The booking'} goes back to waiting for a car, and a new booking request opens so it is not forgotten.`
      }
      size="md"
      submitLabel="Release the car"
      pendingLabel="Releasing…"
      cancelLabel="Keep the car"
      destructive
      pending={release.isPending}
      submitDisabled={reason.trim().length < 5}
      error={release.error ? inventoryRequestErrorText(release.error) : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        release.mutate();
      }}
    >
      <FormDialogSection title="Why it is released" columns={1}>
        <FormDialogField label="Reason" required hint="At least 5 characters">
          <Textarea
            rows={3}
            maxLength={500}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            placeholder="e.g. Customer changed to the automatic"
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

function ReasonDialog({
  row,
  mode,
  busy,
  onClose,
  onSubmit,
}: {
  row: InventoryRequestRow;
  mode: 'fail' | 'note';
  busy: boolean;
  onClose: () => void;
  onSubmit: (note: string) => void;
}) {
  const [note, setNote] = useState('');
  const fail = mode === 'fail';
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={`${fail ? 'Mark failed' : 'Add a note'}: ${row.booking?.booking_number ?? rowKindLabels[row.kind]}`}
      description={
        fail
          ? 'Use this when the request cannot be met (no car can be found or ordered). It can be reopened later.'
          : 'Notes go on the request timeline, for the team and the manager.'
      }
      size="md"
      submitLabel={fail ? 'Mark failed' : 'Add note'}
      pendingLabel="Saving…"
      destructive={fail}
      pending={busy}
      submitDisabled={note.trim().length < (fail ? 5 : 1)}
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit(note.trim());
      }}
    >
      <FormDialogSection title={fail ? 'Why it failed' : 'Note'} columns={1}>
        <FormDialogField
          label={fail ? 'Reason' : 'Note'}
          required
          hint={fail ? 'At least 5 characters' : undefined}
        >
          <Textarea
            rows={3}
            maxLength={500}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder={
              fail ? 'e.g. Variant discontinued by the OEM' : 'e.g. Called OEM, car ships Friday'
            }
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

function ReassignDialog({
  row,
  busy,
  onClose,
  onSubmit,
}: {
  row: InventoryRequestRow;
  busy: boolean;
  onClose: () => void;
  onSubmit: (assignee: string, note: string) => void;
}) {
  const [assignee, setAssignee] = useState('');
  const [note, setNote] = useState('');
  const people = useQuery({
    queryKey: ['inventory-assignees', row.branch_id],
    queryFn: ({ signal }) => fetchInventoryAssignees(row.branch_id, signal),
    staleTime: 60_000,
  });
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={`Reassign ${row.booking?.booking_number ?? 'request'}`}
      description={`${row.claimed_by_name ? `Now with ${row.claimed_by_name}.` : 'Nobody has taken it yet.'} The person you pick sees it under Mine.`}
      size="md"
      submitLabel="Reassign"
      pendingLabel="Reassigning…"
      pending={busy}
      submitDisabled={!assignee}
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit(assignee, note.trim());
      }}
    >
      <FormDialogSection title="New owner" columns={1}>
        <FormDialogField label="Person" required>
          <Select value={assignee} onValueChange={setAssignee}>
            <SelectTrigger className="w-full">
              <SelectValue placeholder={people.isPending ? 'Loading…' : 'Pick a person'} />
            </SelectTrigger>
            <SelectContent>
              {(people.data ?? [])
                .filter((person) => person.id !== row.claimed_by)
                .map((person) => (
                  <SelectItem key={person.id} value={person.id}>
                    {person.name} · {person.role}
                  </SelectItem>
                ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="Why" optional>
          <Textarea
            rows={2}
            maxLength={300}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder="e.g. Ravi is on leave this week"
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

function TimelineSheet({ row, onClose }: { row: InventoryRequestRow | null; onClose: () => void }) {
  const events = useQuery({
    queryKey: ['inventory-request-events', row?.id, row?.version],
    queryFn: ({ signal }) => fetchInventoryRequestEvents(row!.id, signal),
    enabled: Boolean(row),
  });
  return (
    <Sheet open={Boolean(row)} onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right" className="flex w-full flex-col gap-0 p-0 sm:max-w-lg">
        <SheetHeader className="border-b p-4 pr-12">
          <SheetTitle>
            {row?.booking?.booking_number ?? (row ? rowKindLabels[row.kind] : 'Request')}
          </SheetTitle>
          <SheetDescription>
            {row ? `${rowKindLabels[row.kind]} · opened ${dateTime(row.created_at)}` : ''}
          </SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
          {row?.booking ? (
            <FormDialogSection title="Booking details" columns={2}>
              <FormDialogField label="Customer">
                <span className="text-sm font-normal text-heading">
                  {row.booking.customer_name ?? '—'}
                </span>
              </FormDialogField>
              <FormDialogField label="Consultant">
                <span className="text-sm font-normal text-heading">
                  {row.booking.consultant_name ?? '—'}
                </span>
              </FormDialogField>
              <FormDialogField label="Vehicle">
                <span className="text-sm font-normal text-heading">
                  {row.booking.vehicle ?? 'Not recorded'}
                </span>
              </FormDialogField>
              <FormDialogField label="Colour">
                <span className="text-sm font-normal text-heading">
                  {row.booking.color ?? 'Any'}
                </span>
              </FormDialogField>
              <FormDialogField label="Delivery">
                <span className="text-sm font-normal text-heading">
                  {shortDate(row.booking.expected_delivery_date)}
                </span>
              </FormDialogField>
              <FormDialogField label="Booking status">
                <span className="text-sm font-normal capitalize text-heading">
                  {row.booking.status.replaceAll('_', ' ').toLowerCase()}
                </span>
              </FormDialogField>
              <FormDialogField label="Allocated car" className="sm:col-span-2">
                <span className="font-mono text-xs font-normal text-heading">
                  {row.allocation?.vin ?? 'None yet'}
                </span>
              </FormDialogField>
            </FormDialogSection>
          ) : null}
          <FormDialogSection title="Request timeline" columns={1}>
            <ol className="space-y-3 border-l border-slate-200 pl-4">
              {events.isPending ? (
                <Skeleton className="h-16" />
              ) : (
                (events.data ?? []).map((event) => (
                  <li key={event.id} className="relative">
                    <span className="absolute -left-[21px] top-1.5 size-2.5 rounded-full bg-primary" />
                    <p className="text-sm font-medium text-heading">
                      {eventLabels[event.event] ?? event.event}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {dateTime(event.created_at)} · {event.actor_name ?? 'System'}
                    </p>
                    {event.note ? (
                      <p className="mt-0.5 text-sm text-heading">{event.note}</p>
                    ) : null}
                  </li>
                ))
              )}
            </ol>
          </FormDialogSection>
        </div>
        <SheetFooter className="flex-row justify-end gap-2 border-t bg-slate-50/60 p-4">
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

function AssignFleetDialog({
  row,
  onClose,
  onDone,
}: {
  row: InventoryRequestRow;
  onClose: () => void;
  onDone: () => void;
}) {
  const [chosen, setChosen] = useState('');
  const candidates = useQuery({
    queryKey: ['inventory-fleet-candidates', row.id],
    queryFn: ({ signal }) => fetchFleetCandidates(row.id, signal),
  });
  const mutation = useMutation({
    mutationFn: () => assignFleetCar(row.id, row.version, chosen),
    onSuccess: (result) => {
      toast.add({
        type: 'success',
        title: 'Fleet car assigned',
        description: `${result.registration_number} for ${row.test_drive?.customer_name ?? 'the test drive'}`,
      });
      onDone();
      onClose();
    },
  });
  const list = candidates.data?.candidates ?? [];
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Assign a fleet car"
      description={`${row.test_drive?.customer_name ?? 'Customer'} · wants ${row.test_drive?.requested_vehicle ?? 'a test drive'} · ${shortDate(row.test_drive?.scheduled_at ?? null)}`}
      submitLabel="Assign car"
      pendingLabel="Assigning…"
      pending={mutation.isPending}
      submitDisabled={!chosen}
      error={mutation.error ? fleetErrorText(mutation.error) : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        mutation.mutate();
      }}
    >
      <FormDialogSection
        title="Fleet cars free at that time"
        description="Same model first. Cars that are not ready say why."
      >
        {candidates.isPending ? (
          <Skeleton className="h-40" />
        ) : list.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No fleet car in this branch is free at that time. Move the drive or add a car to the
            fleet.
          </p>
        ) : (
          <div className="max-h-72 space-y-1 overflow-y-auto rounded-md border bg-white p-1">
            {list.map((car) => (
              <button
                key={car.stock_unit_id}
                type="button"
                disabled={!car.ready}
                onClick={() => setChosen(car.stock_unit_id)}
                className={cn(
                  'flex w-full items-center justify-between gap-3 rounded px-2 py-2 text-left text-sm',
                  car.ready ? 'hover:bg-slate-50' : 'cursor-not-allowed opacity-60',
                  chosen === car.stock_unit_id && 'bg-blue-50 ring-1 ring-blue-200',
                )}
              >
                <span className="min-w-0">
                  <span className="block truncate font-medium text-heading">
                    {car.vehicle}
                    {car.same_variant ? (
                      <Badge variant="success" className="ml-2">
                        Same variant
                      </Badge>
                    ) : car.same_model ? (
                      <Badge variant="info" className="ml-2">
                        Same model
                      </Badge>
                    ) : null}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {car.registration_number ?? 'No registration'} · {car.color ?? '—'}
                    {car.odometer_km !== null
                      ? ` · ${car.odometer_km.toLocaleString('en-IN')} km`
                      : ''}
                  </span>
                </span>
                <span
                  className={cn(
                    'shrink-0 text-xs',
                    car.ready ? 'text-emerald-700' : 'text-amber-700',
                  )}
                >
                  {car.ready ? 'Ready' : car.blocker}
                </span>
              </button>
            ))}
          </div>
        )}
      </FormDialogSection>
    </FormDialog>
  );
}
