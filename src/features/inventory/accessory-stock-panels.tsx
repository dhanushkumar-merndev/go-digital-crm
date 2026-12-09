'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  Boxes,
  CalendarClock,
  CheckCircle2,
  IndianRupee,
  MoreHorizontal,
  PackageCheck,
  PackageX,
  Search,
  Wrench,
} from 'lucide-react';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { DateRangeField } from '@/components/shared/date-range-dialog';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { ErrorState } from '@/components/shared/page-states';
import { TablePagination } from '@/components/shared/table-pagination';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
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
import { formatCompactCurrency, humanizeEnum } from '@/lib/format';
import { cn } from '@/lib/utils';
import {
  accessoryErrorText,
  adjustAccessoryStock,
  fetchAccessoryMovements,
  fetchAccessoryStock,
  fetchFitments,
  fitmentViews,
  setAccessoryReorderLevel,
  updateFitment,
  type AccessoryStockRow,
  type FitmentRow,
  type FitmentView,
} from './accessory-stock-api';
import { fetchInventoryBranches } from './inventory-api';

function shortDate(value: string | null) {
  if (!value) return '—';
  return new Date(value).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });
}

function useBranches() {
  const session = useWorkspaceSession();
  return useQuery({
    queryKey: ['inventory-branches', ...workspaceQueryScope(session)],
    queryFn: ({ signal }) => fetchInventoryBranches(signal),
    staleTime: 5 * 60_000,
  });
}

function BranchFilter({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const branches = useBranches();
  return (
    <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
      Branch
      <Select value={value || 'all'} onValueChange={(next) => onChange(next === 'all' ? '' : next)}>
        <SelectTrigger className="h-8 w-full" aria-label="Branch">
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
  );
}

function SearchFilter({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
}) {
  return (
    <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
      Search
      <div className="relative">
        <Search className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input
          className="h-8 bg-white pl-8 text-[10px]"
          placeholder={placeholder}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      </div>
    </label>
  );
}

export function AccessoryBranchStockPanel() {
  const session = useWorkspaceSession();
  const queryClient = useQueryClient();
  const [branchId, setBranchId] = useState('');
  const [searchText, setSearchText] = useState('');
  const search = useDebouncedValue(searchText, 300);
  const [lowOnly, setLowOnly] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [dialog, setDialog] = useState<{
    kind: 'RECEIVE' | 'ADJUST' | 'LEVEL';
    row: AccessoryStockRow;
  } | null>(null);
  const query = useQuery({
    queryKey: [
      'accessory-stock',
      ...workspaceQueryScope(session),
      branchId,
      search,
      lowOnly,
      page,
      pageSize,
    ],
    queryFn: ({ signal }) =>
      fetchAccessoryStock({ branchId, search, lowOnly, page, pageSize }, signal),
    placeholderData: keepPreviousData,
  });
  if (query.isPending) return <Skeleton className="h-96 rounded-xl" />;
  if (query.isError || !query.data)
    return (
      <ErrorState
        title="Branch stock could not be loaded"
        reference="GDM-ACCESSORY-STOCK"
        onRetry={() => void query.refetch()}
      />
    );
  const data = query.data;
  return (
    <div className="space-y-5">
      <KpiGrid
        metrics={[
          {
            label: 'Units in stock',
            value: data.kpis.units.toLocaleString('en-IN'),
            helper: `${data.kpis.items} accessories`,
            icon: Boxes,
            tone: 'bg-blue-50 text-blue-600',
          },
          {
            label: 'Stock value',
            value: formatCompactCurrency(data.kpis.stock_value),
            helper: 'At selling price',
            icon: IndianRupee,
            tone: 'bg-emerald-50 text-emerald-600',
          },
          {
            label: 'Reserved',
            value: String(data.kpis.reserved),
            helper: 'Held for booked cars',
            icon: PackageCheck,
            tone: 'bg-violet-50 text-violet-600',
          },
          {
            label: 'Low stock',
            value: String(data.kpis.low),
            helper: 'At or below reorder level',
            icon: AlertTriangle,
            tone: 'bg-amber-50 text-amber-600',
          },
        ]}
      />
      <Card className="sales-consultant-list-card border-slate-200/90 shadow-none">
        <CardContent className="p-4">
          <div className="grid grid-cols-1 items-end gap-2.5 sm:grid-cols-[2fr_1fr_auto]">
            <SearchFilter
              value={searchText}
              onChange={(value) => {
                setSearchText(value);
                setPage(1);
              }}
              placeholder="Accessory or part number"
            />
            <BranchFilter
              value={branchId}
              onChange={(value) => {
                setBranchId(value);
                setPage(1);
              }}
            />
            <label className="flex h-8 items-center gap-2 text-xs">
              <Checkbox
                checked={lowOnly}
                onCheckedChange={(checked) => {
                  setLowOnly(checked === true);
                  setPage(1);
                }}
              />
              Low stock only
            </label>
          </div>
        </CardContent>
      </Card>
      <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
        <CardContent className="p-0">
          {data.rows.length === 0 ? (
            <div className="m-4 rounded-md border border-dashed p-10 text-center text-sm text-muted-foreground">
              No accessories match.
            </div>
          ) : (
            <div className={cn('overflow-x-auto', query.isFetching && 'opacity-70')}>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Accessory</TableHead>
                    <TableHead>Branch</TableHead>
                    <TableHead className="text-right">In stock</TableHead>
                    <TableHead className="text-right">Reserved</TableHead>
                    <TableHead className="text-right">Free</TableHead>
                    <TableHead className="text-right">Reorder at</TableHead>
                    <TableHead className="text-right">Ordered on bookings</TableHead>
                    <TableHead className="w-28" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.rows.map((row) => (
                    <TableRow key={`${row.accessory_id}:${row.branch_id}`}>
                      <TableCell>
                        <span className="block font-medium text-heading">{row.name}</span>
                        <span className="text-xs text-muted-foreground">
                          {row.part_number} · {humanizeEnum(row.category)}
                        </span>
                      </TableCell>
                      <TableCell>{row.branch_name}</TableCell>
                      <TableCell className="text-right tabular-nums">
                        {row.quantity}
                        {row.quantity === 0 ? (
                          <Badge variant="destructive" className="ml-2">
                            Out
                          </Badge>
                        ) : row.is_low ? (
                          <Badge variant="warning" className="ml-2">
                            Low
                          </Badge>
                        ) : null}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{row.reserved}</TableCell>
                      <TableCell className="text-right font-medium tabular-nums">
                        {row.available}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{row.reorder_level}</TableCell>
                      <TableCell className="text-right tabular-nums">
                        {row.on_order_for_bookings}
                      </TableCell>
                      <TableCell>
                        {data.can_manage ? (
                          <div className="flex items-center justify-end gap-1">
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => setDialog({ kind: 'RECEIVE', row })}
                            >
                              Receive
                            </Button>
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button size="icon" variant="ghost" aria-label="More actions">
                                  <MoreHorizontal className="size-4" />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                <DropdownMenuItem
                                  onSelect={() => setDialog({ kind: 'ADJUST', row })}
                                >
                                  Adjust stock (count, damage)
                                </DropdownMenuItem>
                                <DropdownMenuItem
                                  onSelect={() => setDialog({ kind: 'LEVEL', row })}
                                >
                                  Set reorder level
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </div>
                        ) : null}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          <TablePagination
            page={page}
            pageSize={pageSize}
            total={data.total}
            hasNextPage={page * pageSize < data.total}
            onPageChange={setPage}
            onPageSizeChange={(size) => {
              setPageSize(size);
              setPage(1);
            }}
          />
        </CardContent>
      </Card>
      {dialog ? (
        <StockDialog
          kind={dialog.kind}
          row={dialog.row}
          onClose={() => setDialog(null)}
          onDone={() => {
            setDialog(null);
            void queryClient.invalidateQueries({ queryKey: ['accessory-stock'] });
            void queryClient.invalidateQueries({ queryKey: ['accessories-catalog'] });
          }}
        />
      ) : null}
    </div>
  );
}

function StockDialog({
  kind,
  row,
  onClose,
  onDone,
}: {
  kind: 'RECEIVE' | 'ADJUST' | 'LEVEL';
  row: AccessoryStockRow;
  onClose: () => void;
  onDone: () => void;
}) {
  const [quantity, setQuantity] = useState(kind === 'LEVEL' ? String(row.reorder_level) : '');
  const [reason, setReason] = useState('');
  const amount = Number.parseInt(quantity, 10);
  const mutation = useMutation({
    mutationFn: () =>
      kind === 'LEVEL'
        ? setAccessoryReorderLevel(row.accessory_id, row.branch_id, amount)
        : adjustAccessoryStock({
            accessoryId: row.accessory_id,
            branchId: row.branch_id,
            kind,
            quantity: amount,
            reason,
          }),
    onSuccess: () => {
      toast.add({ type: 'success', title: 'Stock updated', description: row.name });
      onDone();
    },
  });
  const title =
    kind === 'RECEIVE' ? 'Receive stock' : kind === 'ADJUST' ? 'Adjust stock' : 'Reorder level';
  const invalid =
    Number.isNaN(amount) ||
    (kind === 'RECEIVE' && amount <= 0) ||
    (kind === 'ADJUST' && (amount === 0 || reason.trim().length < 5)) ||
    (kind === 'LEVEL' && amount < 0);
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={title}
      description={`${row.name} · ${row.branch_name} · ${row.quantity} in stock`}
      submitLabel="Save"
      pending={mutation.isPending}
      submitDisabled={invalid}
      error={mutation.error ? accessoryErrorText(mutation.error) : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        mutation.mutate();
      }}
    >
      <FormDialogSection title={title} columns={2}>
        <FormDialogField
          label={
            kind === 'RECEIVE'
              ? 'Quantity received'
              : kind === 'ADJUST'
                ? 'Change (+ or −)'
                : 'Warn at or below'
          }
          required
          hint={kind === 'ADJUST' ? 'e.g. −2 for damaged pieces, +1 found in a count' : undefined}
        >
          <Input
            inputMode="numeric"
            value={quantity}
            onChange={(event) => setQuantity(event.target.value.replace(/[^\d-]/g, ''))}
          />
        </FormDialogField>
        {kind !== 'LEVEL' ? (
          <FormDialogField
            label={kind === 'RECEIVE' ? 'Supplier / invoice' : 'Reason'}
            required={kind === 'ADJUST'}
            optional={kind === 'RECEIVE'}
          >
            <Textarea value={reason} onChange={(event) => setReason(event.target.value)} />
          </FormDialogField>
        ) : null}
      </FormDialogSection>
    </FormDialog>
  );
}

const fitmentLabels: Record<FitmentView, string> = {
  TO_FIT: 'To fit',
  ORDERED: 'Ordered',
  ALLOCATED: 'Reserved',
  FITTED: 'Fitted',
  CANCELLED: 'Cancelled',
  ALL: 'All',
};
const fitmentVariant: Record<FitmentRow['status'], 'warning' | 'info' | 'success' | 'secondary'> = {
  ORDERED: 'warning',
  ALLOCATED: 'info',
  FITTED: 'success',
  CANCELLED: 'secondary',
};

export function AccessoryFitmentPanel() {
  const session = useWorkspaceSession();
  const queryClient = useQueryClient();
  const [view, setView] = useState<FitmentView>('TO_FIT');
  const [branchId, setBranchId] = useState('');
  const [searchText, setSearchText] = useState('');
  const search = useDebouncedValue(searchText, 300);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [cancelling, setCancelling] = useState<FitmentRow | null>(null);
  const query = useQuery({
    queryKey: [
      'accessory-fitment',
      ...workspaceQueryScope(session),
      view,
      branchId,
      search,
      page,
      pageSize,
    ],
    queryFn: ({ signal }) => fetchFitments({ view, branchId, search, page, pageSize }, signal),
    placeholderData: keepPreviousData,
  });
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['accessory-fitment'] });
    void queryClient.invalidateQueries({ queryKey: ['accessory-stock'] });
  };
  const act = useMutation({
    mutationFn: ({ row, action }: { row: FitmentRow; action: 'ALLOCATE' | 'FIT' }) =>
      updateFitment(row.id, row.version, action),
    onSuccess: (_data, { row, action }) => {
      toast.add({
        type: 'success',
        title: action === 'FIT' ? 'Marked fitted' : 'Stock reserved',
        description: `${row.accessory_name} · ${row.booking_number}`,
      });
      refresh();
    },
    onError: (error) =>
      toast.add({ type: 'error', title: 'Not done', description: accessoryErrorText(error) }),
  });
  if (query.isPending) return <Skeleton className="h-96 rounded-xl" />;
  if (query.isError || !query.data)
    return (
      <ErrorState
        title="The fitment queue could not be loaded"
        reference="GDM-ACCESSORY-FITMENT"
        onRetry={() => void query.refetch()}
      />
    );
  const data = query.data;
  return (
    <div className="space-y-5">
      <KpiGrid
        metrics={[
          {
            label: 'To fit',
            value: String(data.counts.TO_FIT),
            helper: `${data.counts.ALLOCATED} with stock reserved`,
            icon: Wrench,
            tone: 'bg-amber-50 text-amber-600',
          },
          {
            label: 'Due in 7 days',
            value: String(data.kpis.due_7d),
            helper: 'Delivery soon',
            icon: CalendarClock,
            tone: 'bg-blue-50 text-blue-600',
          },
          {
            label: 'Overdue',
            value: String(data.kpis.overdue),
            helper: 'Past the delivery date',
            icon: PackageX,
            tone: 'bg-rose-50 text-rose-600',
          },
          {
            label: 'Fitted, 30 days',
            value: String(data.kpis.fitted_30d),
            helper: `${formatCompactCurrency(data.kpis.revenue_30d)} sold`,
            icon: CheckCircle2,
            tone: 'bg-emerald-50 text-emerald-600',
          },
        ]}
      />
      <Card className="sales-consultant-list-card border-slate-200/90 shadow-none">
        <CardContent className="p-4">
          <div className="grid grid-cols-1 items-end gap-2.5 sm:grid-cols-[1.6fr_1fr_1fr]">
            <SearchFilter
              value={searchText}
              onChange={(value) => {
                setSearchText(value);
                setPage(1);
              }}
              placeholder="Booking, customer or accessory"
            />
            <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
              Status
              <Select
                value={view}
                onValueChange={(next) => {
                  setView(next as FitmentView);
                  setPage(1);
                }}
              >
                <SelectTrigger className="h-8 w-full" aria-label="Fitment status">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {fitmentViews.map((key) => (
                    <SelectItem key={key} value={key}>
                      {fitmentLabels[key]} ({data.counts[key]})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <BranchFilter
              value={branchId}
              onChange={(value) => {
                setBranchId(value);
                setPage(1);
              }}
            />
          </div>
        </CardContent>
      </Card>
      <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
        <CardContent className="p-0">
          {data.rows.length === 0 ? (
            <div className="m-4 rounded-md border border-dashed p-10 text-center text-sm text-muted-foreground">
              {view === 'TO_FIT' ? 'Nothing to fit right now.' : 'No accessories match.'}
            </div>
          ) : (
            <div className={cn('overflow-x-auto', query.isFetching && 'opacity-70')}>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Booking</TableHead>
                    <TableHead>Accessory</TableHead>
                    <TableHead className="text-right">Qty</TableHead>
                    <TableHead>Car</TableHead>
                    <TableHead>Delivery</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="w-36" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.rows.map((row) => {
                    const overdue =
                      (row.status === 'ORDERED' || row.status === 'ALLOCATED') &&
                      row.expected_delivery_date !== null &&
                      new Date(row.expected_delivery_date) < new Date(new Date().toDateString());
                    return (
                      <TableRow key={row.id}>
                        <TableCell>
                          <span className="block font-medium text-heading">
                            {row.booking_number}
                          </span>
                          <span className="text-xs text-muted-foreground">
                            {row.customer_name ?? '—'} · {row.branch_name}
                          </span>
                        </TableCell>
                        <TableCell>
                          <span className="block">{row.accessory_name}</span>
                          <span className="text-xs text-muted-foreground">
                            {row.part_number} · {row.branch_quantity} in branch stock
                          </span>
                        </TableCell>
                        <TableCell className="text-right tabular-nums">{row.quantity}</TableCell>
                        <TableCell className="font-mono text-xs">
                          {row.vin ?? (
                            <span className="font-sans text-muted-foreground">No car yet</span>
                          )}
                        </TableCell>
                        <TableCell className={cn(overdue && 'font-medium text-rose-700')}>
                          {shortDate(row.expected_delivery_date)}
                          {overdue ? <span className="block text-xs">Overdue</span> : null}
                        </TableCell>
                        <TableCell>
                          <Badge variant={fitmentVariant[row.status]}>
                            {fitmentLabels[row.status === 'ALLOCATED' ? 'ALLOCATED' : row.status]}
                          </Badge>
                          {row.status === 'FITTED' ? (
                            <span className="mt-1 block text-xs text-muted-foreground">
                              {row.fitted_by_name ?? '—'} · {shortDate(row.fitted_at)}
                            </span>
                          ) : null}
                        </TableCell>
                        <TableCell>
                          {data.can_manage && row.status !== 'CANCELLED' ? (
                            <div className="flex items-center justify-end gap-1">
                              {row.status === 'ORDERED' ? (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  disabled={act.isPending}
                                  onClick={() => act.mutate({ row, action: 'ALLOCATE' })}
                                >
                                  Reserve
                                </Button>
                              ) : null}
                              {row.status === 'ORDERED' || row.status === 'ALLOCATED' ? (
                                <Button
                                  size="sm"
                                  disabled={act.isPending}
                                  onClick={() => act.mutate({ row, action: 'FIT' })}
                                >
                                  Mark fitted
                                </Button>
                              ) : null}
                              <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                  <Button size="icon" variant="ghost" aria-label="More actions">
                                    <MoreHorizontal className="size-4" />
                                  </Button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent align="end">
                                  <DropdownMenuItem onSelect={() => setCancelling(row)}>
                                    {row.status === 'FITTED'
                                      ? 'Remove and return to stock'
                                      : 'Cancel'}
                                  </DropdownMenuItem>
                                </DropdownMenuContent>
                              </DropdownMenu>
                            </div>
                          ) : null}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          )}
          <TablePagination
            page={page}
            pageSize={pageSize}
            total={data.total}
            hasNextPage={page * pageSize < data.total}
            onPageChange={setPage}
            onPageSizeChange={(size) => {
              setPageSize(size);
              setPage(1);
            }}
          />
        </CardContent>
      </Card>
      {cancelling ? (
        <CancelFitmentDialog
          row={cancelling}
          onClose={() => setCancelling(null)}
          onDone={() => {
            setCancelling(null);
            refresh();
          }}
        />
      ) : null}
    </div>
  );
}

function CancelFitmentDialog({
  row,
  onClose,
  onDone,
}: {
  row: FitmentRow;
  onClose: () => void;
  onDone: () => void;
}) {
  const [reason, setReason] = useState('');
  const mutation = useMutation({
    mutationFn: () => updateFitment(row.id, row.version, 'CANCEL', reason),
    onSuccess: () => {
      toast.add({ type: 'success', title: 'Accessory cancelled', description: row.booking_number });
      onDone();
    },
  });
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={row.status === 'FITTED' ? 'Remove and return to stock' : 'Cancel accessory'}
      description={`${row.accessory_name} × ${row.quantity} · ${row.booking_number}`}
      submitLabel="Confirm"
      destructive
      pending={mutation.isPending}
      submitDisabled={reason.trim().length < 5}
      error={mutation.error ? accessoryErrorText(mutation.error) : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        mutation.mutate();
      }}
    >
      <FormDialogSection title="Why">
        <FormDialogField label="Reason" required hint="At least 5 characters">
          <Textarea value={reason} onChange={(event) => setReason(event.target.value)} />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

const movementVariant: Record<string, 'success' | 'info' | 'warning' | 'secondary'> = {
  RECEIVED: 'success',
  FITTED: 'info',
  RETURNED: 'warning',
  ADJUSTED: 'secondary',
};

export function AccessoryMovementPanel() {
  const session = useWorkspaceSession();
  const [branchId, setBranchId] = useState('');
  const [searchText, setSearchText] = useState('');
  const search = useDebouncedValue(searchText, 300);
  const [range, setRange] = useState({ from: '', to: '' });
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const query = useQuery({
    queryKey: [
      'accessory-movements',
      ...workspaceQueryScope(session),
      branchId,
      search,
      range,
      page,
      pageSize,
    ],
    queryFn: ({ signal }) =>
      fetchAccessoryMovements({ branchId, search, ...range, page, pageSize }, signal),
    placeholderData: keepPreviousData,
  });
  return (
    <div className="space-y-4">
      <Card className="sales-consultant-list-card border-slate-200/90 shadow-none">
        <CardContent className="p-4">
          <div className="grid grid-cols-1 items-end gap-2.5 sm:grid-cols-[2fr_1fr_1.1fr]">
            <SearchFilter
              value={searchText}
              onChange={(value) => {
                setSearchText(value);
                setPage(1);
              }}
              placeholder="Accessory, part number or reason"
            />
            <BranchFilter
              value={branchId}
              onChange={(value) => {
                setBranchId(value);
                setPage(1);
              }}
            />
            <div className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
              Date
              <DateRangeField
                value={range}
                pastOnly
                title="Movement date range"
                description="Show stock movements in this period (IST)."
                placeholder="Any date"
                className="h-8 px-2.5 text-[10px]"
                aria-label="Movement date range"
                onApply={(next) => {
                  setRange(next);
                  setPage(1);
                }}
              />
            </div>
          </div>
        </CardContent>
      </Card>
      <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
        <CardContent className="p-0">
          {query.isPending ? (
            <Skeleton className="h-64" />
          ) : query.isError || !query.data ? (
            <ErrorState
              title="Movements could not be loaded"
              reference="GDM-ACCESSORY-MOVEMENTS"
              onRetry={() => void query.refetch()}
            />
          ) : query.data.rows.length === 0 ? (
            <div className="m-4 rounded-md border border-dashed p-10 text-center text-sm text-muted-foreground">
              No stock movements match.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>When</TableHead>
                    <TableHead>Accessory</TableHead>
                    <TableHead>Branch</TableHead>
                    <TableHead>Movement</TableHead>
                    <TableHead className="text-right">Change</TableHead>
                    <TableHead className="text-right">After</TableHead>
                    <TableHead>Reason</TableHead>
                    <TableHead>By</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {query.data.rows.map((row) => (
                    <TableRow key={row.id}>
                      <TableCell className="text-xs">
                        {new Date(row.created_at).toLocaleString('en-IN', {
                          day: '2-digit',
                          month: 'short',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </TableCell>
                      <TableCell>
                        <span className="block">{row.accessory_name}</span>
                        <span className="text-xs text-muted-foreground">{row.part_number}</span>
                      </TableCell>
                      <TableCell>{row.branch_name}</TableCell>
                      <TableCell>
                        <Badge variant={movementVariant[row.movement_type] ?? 'secondary'}>
                          {humanizeEnum(row.movement_type)}
                        </Badge>
                      </TableCell>
                      <TableCell
                        className={cn(
                          'text-right font-medium tabular-nums',
                          row.quantity_change > 0 ? 'text-emerald-700' : 'text-rose-700',
                        )}
                      >
                        {row.quantity_change > 0 ? `+${row.quantity_change}` : row.quantity_change}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {row.quantity_after}
                      </TableCell>
                      <TableCell className="max-w-56 truncate text-xs" title={row.reason ?? ''}>
                        {row.reason ?? '—'}
                      </TableCell>
                      <TableCell className="text-xs">{row.actor_name ?? 'System'}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          {query.data ? (
            <TablePagination
              page={page}
              pageSize={pageSize}
              total={query.data.total}
              hasNextPage={page * pageSize < query.data.total}
              onPageChange={setPage}
              onPageSizeChange={(size) => {
                setPageSize(size);
                setPage(1);
              }}
            />
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}
