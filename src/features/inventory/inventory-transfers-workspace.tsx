'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowRight,
  CalendarClock,
  CheckCircle2,
  Inbox,
  MoreHorizontal,
  Search,
  Send,
  Timer,
  Truck,
  XCircle,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { DateRangeField } from '@/components/shared/date-range-dialog';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { ErrorState } from '@/components/shared/page-states';
import { TablePagination } from '@/components/shared/table-pagination';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { DatePickerInput } from '@/components/ui/date-picker-input';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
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
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import { cn } from '@/lib/utils';
import { fetchStockUnitPage, type InventoryBranch } from './inventory-api';
import { parseInventoryQuery } from './inventory-query';
import {
  createStockTransfer,
  fetchTransferCandidates,
  fetchTransferPage,
  transferErrorText,
  updateStockTransfer,
  type TransferQuery,
  type TransferRow,
  type TransferView,
} from './inventory-transfers-api';
import { fetchStockUnitDetail, setStockUnitDetails } from './inventory-api';

export const transferViewLabels: Record<TransferView, string> = {
  OPEN: 'Open',
  TO_SEND: 'To send',
  TO_RECEIVE: 'To receive',
  IN_TRANSIT: 'In transit',
  MY_REQUESTS: 'My requests',
  CLOSED: 'Closed',
  ALL: 'All',
};
const statusLabel: Record<TransferRow['status'], string> = {
  REQUESTED: 'Requested',
  DISPATCHED: 'In transit',
  RECEIVED: 'Received',
  REJECTED: 'Rejected',
  CANCELLED: 'Cancelled',
};
const statusVariant: Record<
  TransferRow['status'],
  'warning' | 'info' | 'success' | 'destructive' | 'secondary'
> = {
  REQUESTED: 'warning',
  DISPATCHED: 'info',
  RECEIVED: 'success',
  REJECTED: 'destructive',
  CANCELLED: 'secondary',
};

function shortDate(value: string | null) {
  if (!value) return '—';
  return new Date(value).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });
}

type RowAction = 'DISPATCH' | 'RECEIVE' | 'REJECT' | 'CANCEL' | 'RESCHEDULE';

/**
 * The transfer list. The page header owns the view tabs (with Movement log) and the
 * Request / Send buttons, so the page has one tab row like Vehicle Inventory.
 */
export function StockTransfersWorkspace({
  queryScope,
  branches,
  view,
  dialogRequest,
  onDialogDone,
  onSummary,
}: {
  queryScope: readonly unknown[];
  branches: InventoryBranch[];
  view: TransferView;
  dialogRequest: 'request' | 'send' | null;
  onDialogDone: () => void;
  onSummary: (summary: { counts: Record<TransferView, number>; canMove: boolean }) => void;
}) {
  const queryClient = useQueryClient();
  const [query, setQuery] = useState<TransferQuery>({
    view,
    branchId: '',
    search: '',
    from: '',
    to: '',
    page: 1,
    pageSize: 25,
  });
  const [searchText, setSearchText] = useState('');
  const search = useDebouncedValue(searchText, 300);
  const effective = {
    ...query,
    view,
    search,
    page: search === query.search && view === query.view ? query.page : 1,
  };
  const [dialog, setDialog] = useState<
    | { type: 'request' }
    | { type: 'send' }
    | { type: 'action'; action: RowAction; row: TransferRow }
    | null
  >(null);
  const page = useQuery({
    queryKey: ['inventory-transfers', ...queryScope, effective],
    queryFn: ({ signal }) => fetchTransferPage(effective, signal),
    placeholderData: keepPreviousData,
    meta: { toast: false },
  });
  const change = (next: Partial<TransferQuery>) => setQuery({ ...effective, page: 1, ...next });
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['inventory-transfers'] });
    void queryClient.invalidateQueries({ queryKey: ['inventory-page'] });
    void queryClient.invalidateQueries({ queryKey: ['inventory-dashboard'] });
  };

  const summary = page.data;
  useEffect(() => {
    if (summary) onSummary({ counts: summary.counts, canMove: summary.can_move });
  }, [summary, onSummary]);
  const openDialog = dialog ?? (dialogRequest ? { type: dialogRequest } : null);
  const closeDialog = () => {
    setDialog(null);
    onDialogDone();
  };

  if (page.isPending) return <Skeleton className="h-96 rounded-xl" />;
  if (page.isError || !page.data)
    return (
      <ErrorState
        title="Transfers could not be loaded"
        description="Try again in a moment."
        reference="GDM-INVENTORY-TRANSFERS"
        onRetry={() => void page.refetch()}
      />
    );
  const data = page.data;
  const counts = data.counts;

  return (
    <div className="space-y-5">
      <KpiGrid
        metrics={[
          {
            label: 'To send',
            value: String(counts.TO_SEND),
            helper: 'Other branches asked for these',
            icon: Send,
            tone: 'bg-amber-50 text-amber-700',
          },
          {
            label: 'To receive',
            value: String(counts.TO_RECEIVE),
            helper: 'On the way to your branch',
            icon: Inbox,
            tone: 'bg-blue-50 text-blue-700',
          },
          {
            label: 'In transit',
            value: String(counts.IN_TRANSIT),
            helper: data.kpis.avg_transit_days
              ? `Average ${data.kpis.avg_transit_days} days on the road`
              : 'Cars between branches',
            icon: Truck,
            tone: 'bg-cyan-50 text-cyan-700',
          },
          {
            label: 'Late',
            value: String(data.kpis.late),
            helper: 'Past the expected arrival',
            icon: Timer,
            tone: data.kpis.late ? 'bg-rose-50 text-rose-700' : 'bg-slate-100 text-slate-600',
          },
          {
            label: 'Received, 30 days',
            value: String(data.kpis.received_30d),
            helper: 'Accepted into a branch',
            icon: CheckCircle2,
            tone: 'bg-emerald-50 text-emerald-700',
          },
          {
            label: 'Rejected, 30 days',
            value: String(data.kpis.rejected_30d),
            helper: 'Sent back on arrival',
            icon: XCircle,
            tone: 'bg-rose-50 text-rose-700',
          },
        ]}
      />

      <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
        <CardContent className="space-y-4 p-4">
          <div className="grid grid-cols-1 items-end gap-2.5 sm:grid-cols-[2fr_1fr_1.1fr]">
            <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
              Search
              <div className="relative">
                <Search className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="h-8 bg-white pl-8 text-[10px]"
                  placeholder="Transfer no., VIN or model"
                  value={searchText}
                  onChange={(event) => setSearchText(event.target.value)}
                />
              </div>
            </label>
            <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
              Branch
              <Select
                value={query.branchId || 'all'}
                onValueChange={(value) => change({ branchId: value === 'all' ? '' : value })}
              >
                <SelectTrigger className="h-8 w-full" aria-label="Branch">
                  <SelectValue />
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
            <div className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
              Requested
              <DateRangeField
                value={{ from: query.from, to: query.to }}
                pastOnly
                title="Requested date range"
                description="Show transfers raised in this period (IST)."
                placeholder="Any date"
                className="h-8 px-2.5 text-[10px]"
                aria-label="Requested date range"
                onApply={(range) => change({ from: range.from, to: range.to })}
              />
            </div>
          </div>

          {data.rows.length === 0 ? (
            <div className="rounded-md border border-dashed p-10 text-center text-sm text-muted-foreground">
              {query.view === 'OPEN'
                ? 'No open transfers. Use Request a car or Send a car to move stock between branches.'
                : 'No transfers match these filters.'}
            </div>
          ) : (
            <div className={cn('overflow-x-auto', page.isFetching && 'opacity-70')}>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Transfer</TableHead>
                    <TableHead>Car</TableHead>
                    <TableHead>Route</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Reason</TableHead>
                    <TableHead className="w-28" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.rows.map((row) => {
                    const mineToCancel =
                      row.status === 'REQUESTED' &&
                      (row.requested_by === data.viewer_id || data.is_lead);
                    return (
                      <TableRow key={row.id}>
                        <TableCell>
                          <span className="block font-medium text-heading">
                            {row.transfer_number}
                          </span>
                          <span className="text-xs text-muted-foreground">
                            {row.origin === 'SEND' ? 'Sent' : 'Requested'} by{' '}
                            {row.requested_by_name ?? '—'} · {shortDate(row.requested_at)}
                          </span>
                        </TableCell>
                        <TableCell>
                          <span className="block">{row.vehicle}</span>
                          <span className="font-mono text-xs text-muted-foreground">
                            {row.vin}
                            {row.color ? ` · ${row.color}` : ''}
                          </span>
                        </TableCell>
                        <TableCell>
                          <span className="flex items-center gap-1.5 text-sm">
                            {row.from_branch_name}
                            <ArrowRight className="size-3.5 text-muted-foreground" />
                            {row.to_branch_name}
                          </span>
                          {row.needed_by && row.status === 'REQUESTED' ? (
                            <span className="text-xs text-muted-foreground">
                              Needed by {shortDate(row.needed_by)}
                            </span>
                          ) : null}
                        </TableCell>
                        <TableCell>
                          <Badge variant={statusVariant[row.status]}>
                            {statusLabel[row.status]}
                          </Badge>
                          {row.status === 'DISPATCHED' ? (
                            <span
                              className={cn(
                                'mt-1 block text-xs',
                                row.is_late ? 'font-medium text-rose-700' : 'text-muted-foreground',
                              )}
                            >
                              {row.is_late ? 'Late · ' : ''}ETA {shortDate(row.eta)}
                              {row.transporter ? ` · ${row.transporter}` : ''}
                            </span>
                          ) : null}
                          {row.status === 'RECEIVED' ? (
                            <span className="mt-1 block text-xs text-muted-foreground">
                              {row.received_by_name ?? '—'} · {shortDate(row.received_at)}
                            </span>
                          ) : null}
                        </TableCell>
                        <TableCell className="max-w-56">
                          <span className="line-clamp-2 text-xs" title={row.reason}>
                            {row.reason}
                          </span>
                          {row.closed_reason ? (
                            <span className="mt-1 block text-xs text-rose-700">
                              {row.closed_reason}
                            </span>
                          ) : null}
                        </TableCell>
                        <TableCell>
                          <div className="flex items-center justify-end gap-1">
                            {data.can_move && row.status === 'REQUESTED' && row.can_send ? (
                              <Button
                                size="sm"
                                onClick={() =>
                                  setDialog({ type: 'action', action: 'DISPATCH', row })
                                }
                              >
                                Dispatch
                              </Button>
                            ) : null}
                            {data.can_move && row.status === 'DISPATCHED' && row.can_receive ? (
                              <Button
                                size="sm"
                                onClick={() =>
                                  setDialog({ type: 'action', action: 'RECEIVE', row })
                                }
                              >
                                Accept
                              </Button>
                            ) : null}
                            {data.can_move && (row.status === 'DISPATCHED' || mineToCancel) ? (
                              <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                  <Button size="icon" variant="ghost" aria-label="More actions">
                                    <MoreHorizontal className="size-4" />
                                  </Button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent align="end">
                                  {row.status === 'DISPATCHED' && row.can_receive ? (
                                    <DropdownMenuItem
                                      onSelect={() =>
                                        setDialog({ type: 'action', action: 'REJECT', row })
                                      }
                                    >
                                      Reject on arrival
                                    </DropdownMenuItem>
                                  ) : null}
                                  {row.status === 'DISPATCHED' ? (
                                    <DropdownMenuItem
                                      onSelect={() =>
                                        setDialog({ type: 'action', action: 'RESCHEDULE', row })
                                      }
                                    >
                                      Change arrival date
                                    </DropdownMenuItem>
                                  ) : null}
                                  {mineToCancel ? (
                                    <DropdownMenuItem
                                      onSelect={() =>
                                        setDialog({ type: 'action', action: 'CANCEL', row })
                                      }
                                    >
                                      Cancel request
                                    </DropdownMenuItem>
                                  ) : null}
                                </DropdownMenuContent>
                              </DropdownMenu>
                            ) : null}
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          )}
          <TablePagination
            page={effective.page}
            pageSize={effective.pageSize}
            total={data.total}
            hasNextPage={effective.page * effective.pageSize < data.total}
            onPageChange={(next) => setQuery({ ...effective, page: next })}
            onPageSizeChange={(size) =>
              setQuery({ ...effective, page: 1, pageSize: size as TransferQuery['pageSize'] })
            }
          />
        </CardContent>
      </Card>

      {openDialog?.type === 'request' ? (
        <RequestCarDialog
          branches={branches}
          onClose={closeDialog}
          onDone={() => {
            closeDialog();
            refresh();
          }}
        />
      ) : null}
      {openDialog?.type === 'send' ? (
        <SendCarDialog
          myBranches={branches}
          allBranches={data.branches}
          queryScope={queryScope}
          onClose={closeDialog}
          onDone={() => {
            closeDialog();
            refresh();
          }}
        />
      ) : null}
      {dialog?.type === 'action' ? (
        <TransferActionDialog
          action={dialog.action}
          row={dialog.row}
          onClose={() => setDialog(null)}
          onDone={() => {
            setDialog(null);
            refresh();
          }}
        />
      ) : null}
    </div>
  );
}

function RequestCarDialog({
  branches,
  onClose,
  onDone,
}: {
  branches: InventoryBranch[];
  onClose: () => void;
  onDone: () => void;
}) {
  const [toBranchId, setToBranchId] = useState(branches[0]?.id ?? '');
  const [searchText, setSearchText] = useState('');
  const search = useDebouncedValue(searchText, 300);
  const [unitId, setUnitId] = useState('');
  const [reason, setReason] = useState('');
  const [neededBy, setNeededBy] = useState('');
  const candidates = useQuery({
    queryKey: ['inventory-transfer-candidates', toBranchId, search],
    queryFn: ({ signal }) => fetchTransferCandidates(toBranchId, search, signal),
    enabled: Boolean(toBranchId),
    placeholderData: keepPreviousData,
  });
  const mutation = useMutation({
    mutationFn: () =>
      createStockTransfer({
        stockUnitId: unitId,
        toBranchId,
        origin: 'REQUEST',
        reason,
        neededBy,
      }),
    onSuccess: (result) => {
      toast.add({
        type: 'success',
        title: `Car requested · ${result.transfer_number}`,
        description: 'The branch holding it will dispatch it.',
      });
      onDone();
    },
  });
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Request a car from another branch"
      description="Pick a free car another showroom holds. That branch dispatches it, and you accept it when it arrives."
      submitLabel="Send request"
      pendingLabel="Requesting…"
      pending={mutation.isPending}
      submitDisabled={!unitId || !toBranchId || reason.trim().length < 5}
      error={mutation.error ? transferErrorText(mutation.error) : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        mutation.mutate();
      }}
    >
      <FormDialogSection title="Where it should come to" columns={2}>
        <FormDialogField label="Your branch" required>
          <Select
            value={toBranchId}
            onValueChange={(value) => {
              setToBranchId(value);
              setUnitId('');
            }}
          >
            <SelectTrigger aria-label="Your branch">
              <SelectValue placeholder="Select branch" />
            </SelectTrigger>
            <SelectContent>
              {branches.map((branch) => (
                <SelectItem key={branch.id} value={branch.id}>
                  {branch.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="Needed by" optional>
          <DatePickerInput value={neededBy} onChange={setNeededBy} aria-label="Needed by" />
        </FormDialogField>
      </FormDialogSection>
      <FormDialogSection title="Car">
        <FormDialogField label="Search free cars in other branches" hint="Model, VIN or colour">
          <Input value={searchText} onChange={(event) => setSearchText(event.target.value)} />
        </FormDialogField>
        <div className="max-h-56 space-y-1 overflow-y-auto rounded-md border bg-white p-1">
          {(candidates.data ?? []).map((car) => (
            <button
              key={car.stock_unit_id}
              type="button"
              onClick={() => setUnitId(car.stock_unit_id)}
              className={cn(
                'flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-slate-50',
                unitId === car.stock_unit_id && 'bg-blue-50 ring-1 ring-blue-200',
              )}
            >
              <span className="min-w-0">
                <span className="block truncate font-medium">{car.vehicle}</span>
                <span className="block truncate text-xs text-muted-foreground">
                  {car.vin} · {car.color ?? '—'}
                </span>
              </span>
              <span className="shrink-0 text-right text-xs text-muted-foreground">
                {car.branch_name}
                <span className="block">{car.days_in_stock}d in stock</span>
              </span>
            </button>
          ))}
          {candidates.data && candidates.data.length === 0 ? (
            <p className="p-3 text-sm text-muted-foreground">
              No free car in another branch matches.
            </p>
          ) : null}
        </div>
      </FormDialogSection>
      <FormDialogSection title="Why">
        <FormDialogField label="Reason" required hint="At least 5 characters">
          <Textarea
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            placeholder="e.g. Customer booked this colour at our showroom"
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

function SendCarDialog({
  myBranches,
  allBranches,
  queryScope,
  onClose,
  onDone,
}: {
  myBranches: InventoryBranch[];
  allBranches: InventoryBranch[];
  queryScope: readonly unknown[];
  onClose: () => void;
  onDone: () => void;
}) {
  const [searchText, setSearchText] = useState('');
  const search = useDebouncedValue(searchText, 300);
  const [unit, setUnit] = useState<{ id: string; branchId: string } | null>(null);
  const [toBranchId, setToBranchId] = useState('');
  const [transporter, setTransporter] = useState('');
  const [eta, setEta] = useState('');
  const [reason, setReason] = useState('');
  const units = useQuery({
    queryKey: ['inventory-transfer-send-units', ...queryScope, search],
    queryFn: ({ signal }) =>
      fetchStockUnitPage(
        { ...parseInventoryQuery(new URLSearchParams(), 'units'), filter: 'available', search },
        signal,
      ),
    placeholderData: keepPreviousData,
  });
  const myBranchIds = new Set(myBranches.map((branch) => branch.id));
  const mutation = useMutation({
    mutationFn: () =>
      createStockTransfer({
        stockUnitId: unit?.id ?? '',
        toBranchId,
        origin: 'SEND',
        reason,
        transporter,
        eta,
      }),
    onSuccess: (result) => {
      toast.add({
        type: 'success',
        title: `Car dispatched · ${result.transfer_number}`,
        description: 'It is in transit until the other branch accepts it.',
      });
      onDone();
    },
  });
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Send a car to another branch"
      description="The car goes in transit now. The receiving branch accepts it on arrival, or rejects it with a reason."
      submitLabel="Dispatch"
      pendingLabel="Dispatching…"
      pending={mutation.isPending}
      submitDisabled={!unit || !toBranchId || reason.trim().length < 5}
      error={mutation.error ? transferErrorText(mutation.error) : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        mutation.mutate();
      }}
    >
      <FormDialogSection title="Car from your branch">
        <FormDialogField label="Find a free car" hint="VIN, model or colour">
          <Input value={searchText} onChange={(event) => setSearchText(event.target.value)} />
        </FormDialogField>
        <div className="max-h-48 space-y-1 overflow-y-auto rounded-md border bg-white p-1">
          {(units.data?.records ?? [])
            .filter((record) => myBranchIds.has(record.branch_id))
            .map((record) => (
              <button
                key={record.id}
                type="button"
                onClick={() => setUnit({ id: record.id, branchId: record.branch_id })}
                className={cn(
                  'flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-slate-50',
                  unit?.id === record.id && 'bg-blue-50 ring-1 ring-blue-200',
                )}
              >
                <span className="min-w-0">
                  <span className="block truncate font-medium">
                    {record.model_name} {record.variant_name}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {record.vin} · {record.color ?? '—'}
                  </span>
                </span>
                <span className="shrink-0 text-xs text-muted-foreground">{record.branch_name}</span>
              </button>
            ))}
        </div>
      </FormDialogSection>
      <FormDialogSection title="Delivery" columns={2}>
        <FormDialogField label="To branch" required>
          <Select value={toBranchId} onValueChange={setToBranchId}>
            <SelectTrigger aria-label="To branch">
              <SelectValue placeholder="Select branch" />
            </SelectTrigger>
            <SelectContent>
              {allBranches
                .filter((branch) => branch.id !== unit?.branchId)
                .map((branch) => (
                  <SelectItem key={branch.id} value={branch.id}>
                    {branch.name}
                  </SelectItem>
                ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="Expected arrival" optional>
          <DatePickerInput value={eta} onChange={setEta} aria-label="Expected arrival" />
        </FormDialogField>
        <FormDialogField label="Transporter" optional>
          <Input
            value={transporter}
            onChange={(event) => setTransporter(event.target.value)}
            placeholder="e.g. Own driver, VRL Logistics"
          />
        </FormDialogField>
      </FormDialogSection>
      <FormDialogSection title="Why">
        <FormDialogField label="Reason" required hint="At least 5 characters">
          <Textarea value={reason} onChange={(event) => setReason(event.target.value)} />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

const actionCopy: Record<
  RowAction,
  { title: string; submit: string; needsReason: boolean; destructive?: boolean }
> = {
  DISPATCH: { title: 'Dispatch the car', submit: 'Dispatch', needsReason: false },
  RECEIVE: { title: 'Accept the car', submit: 'Accept into stock', needsReason: false },
  REJECT: { title: 'Reject on arrival', submit: 'Reject', needsReason: true, destructive: true },
  CANCEL: {
    title: 'Cancel the request',
    submit: 'Cancel request',
    needsReason: true,
    destructive: true,
  },
  RESCHEDULE: { title: 'Change arrival date', submit: 'Save date', needsReason: false },
};

function TransferActionDialog({
  action,
  row,
  onClose,
  onDone,
}: {
  action: RowAction;
  row: TransferRow;
  onClose: () => void;
  onDone: () => void;
}) {
  const copy = actionCopy[action];
  const [reason, setReason] = useState('');
  const [transporter, setTransporter] = useState(row.transporter ?? '');
  const [eta, setEta] = useState(row.eta ?? '');
  const [yard, setYard] = useState('');
  const [key, setKey] = useState('');
  const mutation = useMutation({
    mutationFn: async () => {
      const result = await updateStockTransfer({
        transferId: row.id,
        version: row.version,
        action,
        reason,
        transporter,
        eta,
      });
      // On accept, record where the car now stands in this branch.
      if (action === 'RECEIVE' && (yard.trim() || key.trim())) {
        const unit = await fetchStockUnitDetail(row.stock_unit_id);
        await setStockUnitDetails({
          stockUnitId: unit.id,
          expectedVersion: unit.version,
          purchaseCost: unit.purchase_cost ?? null,
          yardLocation: yard,
          keyLocation: key,
        });
      }
      return result;
    },
    onSuccess: () => {
      toast.add({ type: 'success', title: copy.title, description: row.transfer_number });
      onDone();
    },
  });
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={copy.title}
      description={`${row.transfer_number} · ${row.vehicle} · ${row.from_branch_name} → ${row.to_branch_name}`}
      submitLabel={copy.submit}
      destructive={copy.destructive}
      pending={mutation.isPending}
      submitDisabled={
        (copy.needsReason && reason.trim().length < 5) || (action === 'RESCHEDULE' && !eta)
      }
      error={mutation.error ? transferErrorText(mutation.error) : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        mutation.mutate();
      }}
    >
      {action === 'DISPATCH' || action === 'RESCHEDULE' ? (
        <FormDialogSection title="Delivery" columns={2}>
          <FormDialogField
            label="Expected arrival"
            optional={action === 'DISPATCH'}
            required={action === 'RESCHEDULE'}
          >
            <DatePickerInput value={eta} onChange={setEta} aria-label="Expected arrival" />
          </FormDialogField>
          {action === 'DISPATCH' ? (
            <FormDialogField label="Transporter" optional>
              <Input value={transporter} onChange={(event) => setTransporter(event.target.value)} />
            </FormDialogField>
          ) : null}
        </FormDialogSection>
      ) : null}
      {action === 'RECEIVE' ? (
        <p className="flex items-start gap-2 text-sm text-muted-foreground">
          <CalendarClock className="mt-0.5 size-4 shrink-0" />
          The car joins {row.to_branch_name} as Available. Check it over before accepting; if it
          arrived damaged, reject it instead.
        </p>
      ) : null}
      {action === 'RECEIVE' ? (
        <FormDialogSection title="Where it is now" columns={2}>
          <FormDialogField label="Yard location" optional>
            <Input
              maxLength={80}
              value={yard}
              placeholder="e.g. Yard B · Bay 12"
              onChange={(event) => setYard(event.target.value)}
            />
          </FormDialogField>
          <FormDialogField label="Key location" optional>
            <Input
              maxLength={80}
              value={key}
              placeholder="e.g. Key cabinet, hook 34"
              onChange={(event) => setKey(event.target.value)}
            />
          </FormDialogField>
        </FormDialogSection>
      ) : null}
      {copy.needsReason ? (
        <FormDialogSection title="Why">
          <FormDialogField label="Reason" required hint="At least 5 characters">
            <Textarea value={reason} onChange={(event) => setReason(event.target.value)} />
          </FormDialogField>
        </FormDialogSection>
      ) : null}
    </FormDialog>
  );
}
