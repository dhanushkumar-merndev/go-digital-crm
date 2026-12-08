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
import { useState } from 'react';
import { ErrorState } from '@/components/shared/page-states';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { TablePagination } from '@/components/shared/table-pagination';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet';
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
import { UnderlineTabs } from '@/components/shared/underline-tabs';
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

const kindLabels: Record<RequestKindTab, string> = {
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
  | { type: 'replace'; row: InventoryRequestRow }
  | { type: 'release'; row: InventoryRequestRow }
  | { type: 'fail'; row: InventoryRequestRow }
  | { type: 'note'; row: InventoryRequestRow }
  | { type: 'reassign'; row: InventoryRequestRow }
  | { type: 'order'; row: InventoryRequestRow }
  | null;

export function InventoryRequestsWorkspace({
  queryScope,
  branches,
  transferHref,
}: {
  queryScope: readonly unknown[];
  branches: InventoryBranch[];
  transferHref: string;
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
  const effective = { ...query, search, page: search === query.search ? query.page : 1 };

  const page = useQuery({
    queryKey: ['inventory-requests', ...queryScope, effective],
    queryFn: ({ signal }) => fetchInventoryRequests(effective, signal),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });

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
            helper: kindLabels[query.kind],
            icon: Hand,
          },
          {
            label: 'Done',
            value: String(data.status_counts.DONE),
            helper: kindLabels[query.kind],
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

      <UnderlineTabs
        ariaLabel="Request kinds"
        value={query.kind}
        onValueChange={(kind) => change({ kind })}
        tabs={requestKinds.map((kind) => ({
          value: kind,
          label: kindLabels[kind],
          count: data.kind_counts[kind],
        }))}
      />

      <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
        <CardContent className="space-y-4 p-4">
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

          {rows.length === 0 ? (
            <div className="rounded-md border border-dashed p-10 text-center text-sm text-muted-foreground">
              {query.status === 'OPEN'
                ? `No open ${kindLabels[query.kind].toLowerCase()} requests. Nothing is waiting.`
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
  onDialog: (type: 'pick' | 'replace' | 'release' | 'fail' | 'note' | 'reassign' | 'order') => void;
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
        ) : (
          <span className="text-xs text-muted-foreground">No car yet</span>
        )}
      </TableCell>
      <TableCell>
        <span className={cn('block', late && 'font-medium text-rose-700')}>{shortDate(due)}</span>
        {late ? <span className="text-xs text-rose-700">Late</span> : null}
      </TableCell>
      <TableCell>
        <Badge variant={statusVariant[row.status]}>{statusLabels[row.status]}</Badge>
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
    onError: (error) =>
      toast.add({
        type: 'error',
        title: 'Not released',
        description: inventoryRequestErrorText(error),
      }),
  });
  return (
    <Dialog open onOpenChange={(open) => !open && !release.isPending && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {isRelease ? 'Release' : 'Cancel allocation of'} {row.allocation?.vin}
          </DialogTitle>
          <DialogDescription>
            {row.booking?.cancel_requested
              ? `The booking ${row.booking.booking_number} is being cancelled. Releasing the car cancels it.`
              : `${row.booking?.booking_number ?? 'The booking'} goes back to waiting for a car, and a new booking request opens so it is not forgotten.`}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">
          <Label htmlFor="release-reason">Reason (required)</Label>
          <Textarea
            id="release-reason"
            rows={3}
            maxLength={500}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            placeholder="e.g. Customer changed to the automatic"
          />
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={release.isPending}>
            Keep the car
          </Button>
          <Button
            variant="destructive"
            disabled={reason.trim().length < 5 || release.isPending}
            onClick={() => release.mutate()}
          >
            {release.isPending ? 'Releasing…' : 'Release the car'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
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
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {fail ? 'Mark failed' : 'Add a note'}:{' '}
            {row.booking?.booking_number ?? rowKindLabels[row.kind]}
          </DialogTitle>
          <DialogDescription>
            {fail
              ? 'Use this when the request cannot be met (no car can be found or ordered). It can be reopened later.'
              : 'Notes go on the request timeline, for the team and the manager.'}
          </DialogDescription>
        </DialogHeader>
        <Textarea
          rows={3}
          maxLength={500}
          value={note}
          onChange={(event) => setNote(event.target.value)}
          placeholder={
            fail ? 'e.g. Variant discontinued by the OEM' : 'e.g. Called OEM, car ships Friday'
          }
        />
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant={fail ? 'destructive' : 'default'}
            disabled={busy || note.trim().length < (fail ? 5 : 1)}
            onClick={() => onSubmit(note.trim())}
          >
            {fail ? 'Mark failed' : 'Add note'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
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
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Reassign {row.booking?.booking_number ?? 'request'}</DialogTitle>
          <DialogDescription>
            {row.claimed_by_name ? `Now with ${row.claimed_by_name}.` : 'Nobody has taken it yet.'}{' '}
            The person you pick sees it under Mine.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <Select value={assignee} onValueChange={setAssignee}>
            <SelectTrigger>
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
          <Textarea
            rows={2}
            maxLength={300}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder="Why (optional)"
          />
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button disabled={!assignee || busy} onClick={() => onSubmit(assignee, note.trim())}>
            Reassign
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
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
      <SheetContent side="right" className="w-full max-w-lg overflow-y-auto p-6 sm:w-[480px]">
        <SheetTitle>
          {row?.booking?.booking_number ?? (row ? rowKindLabels[row.kind] : 'Request')}
        </SheetTitle>
        <SheetDescription>
          {row ? `${rowKindLabels[row.kind]} · opened ${dateTime(row.created_at)}` : ''}
        </SheetDescription>
        {row?.booking ? (
          <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-2 rounded-md border p-3 text-sm">
            <dt className="text-muted-foreground">Customer</dt>
            <dd>{row.booking.customer_name ?? '—'}</dd>
            <dt className="text-muted-foreground">Consultant</dt>
            <dd>{row.booking.consultant_name ?? '—'}</dd>
            <dt className="text-muted-foreground">Vehicle</dt>
            <dd>{row.booking.vehicle ?? 'Not recorded'}</dd>
            <dt className="text-muted-foreground">Colour</dt>
            <dd>{row.booking.color ?? 'Any'}</dd>
            <dt className="text-muted-foreground">Delivery</dt>
            <dd>{shortDate(row.booking.expected_delivery_date)}</dd>
            <dt className="text-muted-foreground">Booking status</dt>
            <dd>{row.booking.status.replaceAll('_', ' ').toLowerCase()}</dd>
            <dt className="text-muted-foreground">Car</dt>
            <dd className="font-mono text-xs">{row.allocation?.vin ?? 'None yet'}</dd>
          </dl>
        ) : null}
        <ol className="mt-5 space-y-3 border-l pl-4">
          {events.isPending ? (
            <Skeleton className="h-16" />
          ) : (
            (events.data ?? []).map((event) => (
              <li key={event.id} className="relative">
                <span className="absolute -left-[21px] top-1.5 size-2.5 rounded-full bg-primary" />
                <p className="text-sm font-medium">{eventLabels[event.event] ?? event.event}</p>
                <p className="text-xs text-muted-foreground">
                  {dateTime(event.created_at)} · {event.actor_name ?? 'System'}
                </p>
                {event.note ? <p className="mt-0.5 text-sm">{event.note}</p> : null}
              </li>
            ))
          )}
        </ol>
      </SheetContent>
    </Sheet>
  );
}
