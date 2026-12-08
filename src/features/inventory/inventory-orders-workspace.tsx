'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CalendarClock,
  MoreHorizontal,
  PackageCheck,
  PackagePlus,
  Search,
  Send,
  Timer,
  Truck,
  UserRound,
} from 'lucide-react';
import { DateRangeField } from '@/components/shared/date-range-dialog';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { useState } from 'react';
import { ErrorState } from '@/components/shared/page-states';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { TablePagination } from '@/components/shared/table-pagination';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { DatePickerInput } from '@/components/ui/date-picker-input';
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
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SearchSelect } from '@/components/ui/search-select';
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
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import { fetchVariantOptions, type InventoryBranch } from './inventory-api';
import {
  createStockOrder,
  fetchStockOrders,
  orderStatuses,
  receiveStockOrder,
  stockOrderErrorText,
  updateStockOrder,
  type OrderStatusFilter,
  type ReceivedUnitInput,
  type StockOrderQuery,
  type StockOrderRow,
} from './inventory-orders-api';

// Vehicle Inventory → "On order": cars ordered but not yet in the yard, with what arrives when.

const statusLabels: Record<OrderStatusFilter, string> = {
  OPEN: 'On the way',
  LATE: 'Late',
  ORDERED: 'Ordered',
  DISPATCHED: 'Dispatched',
  ARRIVED: 'Arrived',
  CANCELLED: 'Cancelled',
  ALL: 'All',
};
const statusVariant = {
  ORDERED: 'info',
  DISPATCHED: 'violet',
  ARRIVED: 'success',
  CANCELLED: 'secondary',
} as const;

function day(value: string | null) {
  if (!value) return '—';
  return new Date(value).toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}
function plusDays(days: number) {
  const date = new Date();
  date.setDate(date.getDate() + days);
  return date.toISOString().slice(0, 10);
}

export type OrderForBooking = {
  bookingId: string;
  bookingNumber: string;
  branchId: string;
  variantId: string;
  vehicle: string;
  color: string | null;
};

export function invalidateInventoryOrders(queryClient: ReturnType<typeof useQueryClient>) {
  for (const key of [
    'inventory-orders',
    'inventory-requests',
    'inventory-page',
    'inventory-insights',
    'inventory-dashboard',
  ])
    void queryClient.invalidateQueries({ queryKey: [key] });
}

export function StockOrdersWorkspace({
  queryScope,
  branches,
}: {
  queryScope: readonly unknown[];
  branches: InventoryBranch[];
}) {
  const queryClient = useQueryClient();
  const [query, setQuery] = useState<StockOrderQuery>({
    status: 'OPEN',
    branchId: '',
    search: '',
    from: '',
    to: '',
    page: 1,
    pageSize: 25,
  });
  const [searchText, setSearchText] = useState('');
  const search = useDebouncedValue(searchText, 300);
  const effective = { ...query, search, page: search === query.search ? query.page : 1 };
  const [dialog, setDialog] = useState<
    | { type: 'new' }
    | { type: 'dispatch' | 'reschedule' | 'receive' | 'cancel'; row: StockOrderRow }
    | null
  >(null);

  const page = useQuery({
    queryKey: ['inventory-orders', ...queryScope, effective],
    queryFn: ({ signal }) => fetchStockOrders(effective, signal),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const change = (next: Partial<StockOrderQuery>) => setQuery({ ...effective, page: 1, ...next });

  if (page.isPending) return <Skeleton className="h-96" />;
  if (page.isError || !page.data)
    return (
      <ErrorState
        title="Orders could not be loaded"
        description="Try again in a moment."
        reference="GDM-INVENTORY-ORDERS"
        onRetry={() => void page.refetch()}
      />
    );
  const data = page.data;
  const kpis = data.kpis;
  return (
    <div className="space-y-5">
      <KpiGrid
        metrics={[
          {
            label: 'Cars on the way',
            value: String(kpis.units_on_the_way),
            helper: `${kpis.open_orders} open orders`,
            icon: Truck,
            tone: 'bg-violet-50 text-violet-700',
          },
          {
            label: 'Due this week',
            value: String(kpis.due_this_week),
            helper: 'Open orders arriving in 7 days',
            icon: CalendarClock,
            tone: 'bg-cyan-50 text-cyan-700',
          },
          {
            label: 'Late',
            value: String(kpis.late),
            helper: 'Past their expected date',
            icon: Timer,
            tone: kpis.late ? 'bg-rose-50 text-rose-700' : undefined,
          },
          {
            label: 'For customers',
            value: String(kpis.for_bookings),
            helper: 'Ordered for a booking',
            icon: UserRound,
            tone: 'bg-blue-50 text-blue-700',
          },
          {
            label: 'Dispatched',
            value: String(kpis.dispatched),
            helper: 'Left the OEM / supplier',
            icon: Send,
            tone: 'bg-amber-50 text-amber-700',
          },
          {
            label: 'Arrived this month',
            value: String(kpis.arrived_this_month),
            helper: 'Cars received from orders',
            icon: PackageCheck,
            tone: 'bg-emerald-50 text-emerald-700',
          },
        ]}
      />
      <UnderlineTabs
        ariaLabel="Order status"
        value={query.status}
        onValueChange={(status) => change({ status })}
        tabs={orderStatuses.map((status) => ({ value: status, label: statusLabels[status] }))}
        rightSlot={
          data.can_order ? (
            <Button size="sm" onClick={() => setDialog({ type: 'new' })}>
              <PackagePlus className="size-4" /> Order stock
            </Button>
          ) : null
        }
      />
      <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
        <CardContent className="space-y-4 p-4">
          <div className="grid grid-cols-1 items-end gap-2.5 sm:grid-cols-[2fr_1.2fr_1fr]">
            <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
              Search
              <div className="relative">
                <Search className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="h-8 bg-white pl-8 text-[10px]"
                  placeholder="Order no., PO, model, supplier or booking"
                  value={searchText}
                  onChange={(event) => setSearchText(event.target.value)}
                />
              </div>
            </label>
            <div className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
              Expected arrival
              <DateRangeField
                value={{ from: query.from, to: query.to }}

                title="Expected arrival range"
                description="Show orders due to arrive in this period."
                placeholder="Any date"
                className="h-8 px-2.5 text-[10px]"
                aria-label="Expected arrival range"
                onApply={(range) => change({ from: range.from, to: range.to })}
              />
            </div>
            {branches.length > 1 ? (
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
                    <SelectItem value="all">All branches</SelectItem>
                    {branches.map((branch) => (
                      <SelectItem key={branch.id} value={branch.id}>
                        {branch.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </label>
            ) : null}
          </div>
          {data.rows.length === 0 ? (
            <div className="rounded-md border border-dashed p-10 text-center text-sm text-muted-foreground">
              {query.status === 'OPEN'
                ? 'Nothing is on order. Use Order stock when you place an order with the OEM.'
                : 'No orders match these filters.'}
            </div>
          ) : (
            <div className={cn('overflow-x-auto', page.isFetching && 'opacity-70')}>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Order</TableHead>
                    <TableHead>Vehicle</TableHead>
                    <TableHead>Cars</TableHead>
                    <TableHead>Expected</TableHead>
                    <TableHead>Supplier / PO</TableHead>
                    <TableHead>Transport</TableHead>
                    <TableHead>For</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="w-10" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.rows.map((row) => {
                    const open = row.status === 'ORDERED' || row.status === 'DISPATCHED';
                    return (
                      <TableRow key={row.id} className="align-top">
                        <TableCell>
                          <span className="block font-medium">{row.order_number}</span>
                          <span className="text-xs text-muted-foreground">
                            {day(row.created_at)} · {row.ordered_by_name ?? '—'}
                          </span>
                        </TableCell>
                        <TableCell>
                          <span className="block">{row.vehicle}</span>
                          <span className="text-xs text-muted-foreground">
                            {row.color ?? 'Any colour'}
                            {branches.length > 1 && row.branch_name ? ` · ${row.branch_name}` : ''}
                          </span>
                        </TableCell>
                        <TableCell className="tabular-nums">
                          {row.received_quantity}/{row.quantity}
                          <span className="block text-xs text-muted-foreground">arrived</span>
                        </TableCell>
                        <TableCell>
                          <span className={cn('block', row.is_late && 'font-medium text-rose-700')}>
                            {day(row.expected_at)}
                          </span>
                          {row.is_late ? <span className="text-xs text-rose-700">Late</span> : null}
                          {row.arrived_at ? (
                            <span className="text-xs text-muted-foreground">
                              in {day(row.arrived_at)}
                            </span>
                          ) : null}
                        </TableCell>
                        <TableCell>
                          <span className="block">{row.supplier ?? '—'}</span>
                          <span className="text-xs text-muted-foreground">
                            {row.po_number ?? 'No PO'}
                            {row.invoice_number ? ` · Inv ${row.invoice_number}` : ''}
                          </span>
                        </TableCell>
                        <TableCell>
                          <span className="block">{row.transporter ?? '—'}</span>
                          <span className="text-xs text-muted-foreground">
                            {row.lr_number ? `LR ${row.lr_number}` : ''}
                          </span>
                        </TableCell>
                        <TableCell>
                          {row.booking ? (
                            <>
                              <span className="block">{row.booking.booking_number}</span>
                              <span className="text-xs text-muted-foreground">
                                {row.booking.customer_name ?? ''}
                              </span>
                            </>
                          ) : (
                            <span className="text-xs text-muted-foreground">Stock</span>
                          )}
                        </TableCell>
                        <TableCell>
                          <Badge variant={statusVariant[row.status]}>
                            {statusLabels[row.status]}
                          </Badge>
                          {row.cancel_reason ? (
                            <span className="mt-1 block max-w-44 text-xs text-muted-foreground">
                              {row.cancel_reason}
                            </span>
                          ) : null}
                          {row.received_vins.length ? (
                            <span className="mt-1 block font-mono text-[11px] text-muted-foreground">
                              {row.received_vins.join(', ')}
                            </span>
                          ) : null}
                        </TableCell>
                        <TableCell>
                          {open && data.can_order ? (
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button size="icon" variant="ghost" aria-label="Order actions">
                                  <MoreHorizontal className="size-4" />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                <DropdownMenuItem
                                  onSelect={() => setDialog({ type: 'receive', row })}
                                >
                                  Receive cars
                                </DropdownMenuItem>
                                {row.status === 'ORDERED' ? (
                                  <DropdownMenuItem
                                    onSelect={() => setDialog({ type: 'dispatch', row })}
                                  >
                                    Mark dispatched
                                  </DropdownMenuItem>
                                ) : null}
                                <DropdownMenuItem
                                  onSelect={() => setDialog({ type: 'reschedule', row })}
                                >
                                  Change arrival date
                                </DropdownMenuItem>
                                {data.is_lead ? (
                                  <DropdownMenuItem
                                    onSelect={() => setDialog({ type: 'cancel', row })}
                                  >
                                    Cancel order
                                  </DropdownMenuItem>
                                ) : null}
                              </DropdownMenuContent>
                            </DropdownMenu>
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
            page={effective.page}
            pageSize={effective.pageSize}
            total={data.total}
            onPageChange={(next) => change({ page: next })}
            onPageSizeChange={(size) => change({ pageSize: size as 25 | 50 | 100 })}
          />
        </CardContent>
      </Card>
      {dialog?.type === 'new' ? (
        <NewStockOrderDialog
          branches={branches}
          onClose={() => setDialog(null)}
          onDone={() => invalidateInventoryOrders(queryClient)}
        />
      ) : null}
      {dialog && dialog.type !== 'new' ? (
        dialog.type === 'receive' ? (
          <ReceiveOrderDialog
            row={dialog.row}
            onClose={() => setDialog(null)}
            onDone={() => invalidateInventoryOrders(queryClient)}
          />
        ) : (
          <OrderChangeDialog
            row={dialog.row}
            mode={dialog.type}
            onClose={() => setDialog(null)}
            onDone={() => invalidateInventoryOrders(queryClient)}
          />
        )
      ) : null}
    </div>
  );
}

/** Place an order with the OEM. With `forBooking` the car is for that customer (one car). */
export function NewStockOrderDialog({
  branches,
  forBooking,
  onClose,
  onDone,
}: {
  branches: InventoryBranch[];
  forBooking?: OrderForBooking | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const [branchId, setBranchId] = useState(
    forBooking?.branchId ?? (branches.length === 1 ? (branches[0]?.id ?? '') : ''),
  );
  const [variantId, setVariantId] = useState(forBooking?.variantId ?? '');
  const [variantSearch, setVariantSearch] = useState('');
  const debouncedVariantSearch = useDebouncedValue(variantSearch, 300);
  const [color, setColor] = useState(forBooking?.color ?? '');
  const [quantity, setQuantity] = useState('1');
  const [expectedAt, setExpectedAt] = useState(plusDays(14));
  const [supplier, setSupplier] = useState('');
  const [poNumber, setPoNumber] = useState('');
  const [notes, setNotes] = useState('');
  const variants = useQuery({
    queryKey: ['inventory-variant-options', 'order', debouncedVariantSearch],
    queryFn: ({ signal }) => fetchVariantOptions(debouncedVariantSearch, signal),
    enabled: !forBooking,
    placeholderData: keepPreviousData,
  });
  const qty = Number(quantity);
  const create = useMutation({
    meta: { toast: false },
    mutationFn: () =>
      createStockOrder({
        branchId,
        variantId,
        color,
        quantity: forBooking ? 1 : qty,
        expectedAt,
        supplier,
        poNumber,
        bookingId: forBooking?.bookingId ?? null,
        notes,
      }),
    onSuccess: (result) => {
      toast.add({
        type: 'success',
        title: `${result.order_number} placed`,
        description: forBooking
          ? `${forBooking.bookingNumber} is In process; the car goes to the customer when it arrives.`
          : 'It shows under On order until the cars arrive.',
      });
      onDone();
      onClose();
    },
    onError: (error) =>
      toast.add({
        type: 'error',
        title: 'Order not placed',
        description: stockOrderErrorText(error),
      }),
  });
  const valid =
    branchId &&
    variantId &&
    expectedAt &&
    (forBooking || (Number.isInteger(qty) && qty >= 1 && qty <= 50));
  return (
    <Dialog open onOpenChange={(open) => !open && !create.isPending && onClose()}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>
            {forBooking ? `Order a car for ${forBooking.bookingNumber}` : 'Order stock'}
          </DialogTitle>
          <DialogDescription>
            {forBooking
              ? `${forBooking.vehicle}. Receiving it allocates it to this booking straight away.`
              : 'Record an order placed with the OEM or supplier so everyone sees what arrives when.'}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          {!forBooking ? (
            <>
              <div className="space-y-1.5 sm:col-span-2">
                <Label>Variant</Label>
                <SearchSelect
                  value={variantId}
                  onValueChange={setVariantId}
                  options={(variants.data ?? []).map((option) => ({
                    value: option.id,
                    label: option.label,
                  }))}
                  search={variantSearch}
                  onSearchChange={setVariantSearch}
                  isPending={variants.isPending}
                  isFetching={variants.isFetching}
                  isError={variants.isError}
                  placeholder="Search model or variant"
                />
              </div>
              <div className="space-y-1.5">
                <Label>Branch</Label>
                <Select value={branchId} onValueChange={setBranchId}>
                  <SelectTrigger>
                    <SelectValue placeholder="Pick a branch" />
                  </SelectTrigger>
                  <SelectContent>
                    {branches.map((branch) => (
                      <SelectItem key={branch.id} value={branch.id}>
                        {branch.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="order-qty">Number of cars</Label>
                <Input
                  id="order-qty"
                  inputMode="numeric"
                  value={quantity}
                  onChange={(event) => setQuantity(event.target.value.replace(/\D/g, ''))}
                />
              </div>
            </>
          ) : null}
          <div className="space-y-1.5">
            <Label htmlFor="order-color">Colour</Label>
            <Input
              id="order-color"
              maxLength={60}
              value={color}
              onChange={(event) => setColor(event.target.value)}
              placeholder="Any colour"
            />
          </div>
          <div className="space-y-1.5">
            <Label>Expected arrival</Label>
            <DatePickerInput
              value={expectedAt}
              onChange={setExpectedAt}
              clearable={false}
              aria-label="Expected arrival"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="order-supplier">OEM / supplier</Label>
            <Input
              id="order-supplier"
              maxLength={120}
              value={supplier}
              onChange={(event) => setSupplier(event.target.value)}
              placeholder="e.g. Tata Motors"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="order-po">PO number</Label>
            <Input
              id="order-po"
              maxLength={60}
              value={poNumber}
              onChange={(event) => setPoNumber(event.target.value)}
            />
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="order-notes">Notes</Label>
            <Textarea
              id="order-notes"
              rows={2}
              maxLength={1000}
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={create.isPending}>
            Cancel
          </Button>
          <Button disabled={!valid || create.isPending} onClick={() => create.mutate()}>
            {create.isPending ? 'Placing…' : 'Place order'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ReceiveOrderDialog({
  row,
  onClose,
  onDone,
}: {
  row: StockOrderRow;
  onClose: () => void;
  onDone: () => void;
}) {
  const due = row.quantity - row.received_quantity;
  const blank = (): ReceivedUnitInput => ({
    vin: '',
    chassis_number: '',
    engine_number: '',
    color: row.color ?? '',
  });
  const [units, setUnits] = useState<ReceivedUnitInput[]>(() => [blank()]);
  const setField = (index: number, field: keyof ReceivedUnitInput, value: string) =>
    setUnits((current) =>
      current.map((unit, position) => (position === index ? { ...unit, [field]: value } : unit)),
    );
  const receive = useMutation({
    meta: { toast: false },
    mutationFn: () => receiveStockOrder({ orderId: row.id, version: row.version, units }),
    onSuccess: (result) => {
      toast.add({
        type: 'success',
        title: `${units.length} car${units.length === 1 ? '' : 's'} received on ${row.order_number}`,
        description: result.allocated_vin
          ? `${result.allocated_vin} was allocated to ${row.booking?.booking_number ?? 'the booking'}.`
          : result.status === 'ARRIVED'
            ? 'The order is complete. The cars are in free stock.'
            : `${row.quantity - result.received_quantity} still to come.`,
      });
      onDone();
      onClose();
    },
    onError: (error) =>
      toast.add({ type: 'error', title: 'Not received', description: stockOrderErrorText(error) }),
  });
  const valid = units.every((unit) => /^[A-HJ-NPR-Z0-9]{17}$/i.test(unit.vin.trim()));
  return (
    <Dialog open onOpenChange={(open) => !open && !receive.isPending && onClose()}>
      <DialogContent size="lg" className="max-h-[88dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Receive cars on {row.order_number}</DialogTitle>
          <DialogDescription>
            {row.vehicle} · {due} still due. Each car joins sales stock as Available
            {row.booking ? ` and the first goes to ${row.booking.booking_number}` : ''}.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {units.map((unit, index) => (
            <div key={index} className="grid gap-2 rounded-md border p-3 sm:grid-cols-4">
              <Input
                aria-label="VIN"
                placeholder="VIN (17)"
                maxLength={17}
                className="font-mono uppercase sm:col-span-2"
                value={unit.vin}
                onChange={(event) => setField(index, 'vin', event.target.value)}
              />
              <Input
                aria-label="Engine number"
                placeholder="Engine no."
                className="font-mono uppercase"
                value={unit.engine_number}
                onChange={(event) => setField(index, 'engine_number', event.target.value)}
              />
              <Input
                aria-label="Colour"
                placeholder="Colour"
                value={unit.color}
                onChange={(event) => setField(index, 'color', event.target.value)}
              />
              <Input
                aria-label="Chassis number"
                placeholder="Chassis no. (blank = VIN)"
                className="font-mono uppercase sm:col-span-3"
                value={unit.chassis_number}
                onChange={(event) => setField(index, 'chassis_number', event.target.value)}
              />
              {units.length > 1 ? (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setUnits(units.filter((_, position) => position !== index))}
                >
                  Remove
                </Button>
              ) : null}
            </div>
          ))}
          {units.length < due ? (
            <Button variant="outline" size="sm" onClick={() => setUnits([...units, blank()])}>
              Add another car
            </Button>
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={receive.isPending}>
            Cancel
          </Button>
          <Button disabled={!valid || receive.isPending} onClick={() => receive.mutate()}>
            {receive.isPending
              ? 'Receiving…'
              : `Receive ${units.length} car${units.length === 1 ? '' : 's'}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function OrderChangeDialog({
  row,
  mode,
  onClose,
  onDone,
}: {
  row: StockOrderRow;
  mode: 'dispatch' | 'reschedule' | 'cancel';
  onClose: () => void;
  onDone: () => void;
}) {
  const [expectedAt, setExpectedAt] = useState(row.expected_at.slice(0, 10));
  const [transporter, setTransporter] = useState(row.transporter ?? '');
  const [lrNumber, setLrNumber] = useState(row.lr_number ?? '');
  const [invoiceNumber, setInvoiceNumber] = useState(row.invoice_number ?? '');
  const [reason, setReason] = useState('');
  const save = useMutation({
    meta: { toast: false },
    mutationFn: () =>
      updateStockOrder({
        orderId: row.id,
        version: row.version,
        action: mode === 'dispatch' ? 'DISPATCH' : mode === 'reschedule' ? 'RESCHEDULE' : 'CANCEL',
        expectedAt,
        transporter,
        lrNumber,
        invoiceNumber,
        reason,
      }),
    onSuccess: () => {
      toast.add({
        type: 'success',
        title:
          mode === 'dispatch'
            ? `${row.order_number} dispatched`
            : mode === 'reschedule'
              ? 'Arrival date changed'
              : `${row.order_number} cancelled`,
      });
      onDone();
      onClose();
    },
    onError: (error) =>
      toast.add({ type: 'error', title: 'Not saved', description: stockOrderErrorText(error) }),
  });
  const titles = {
    dispatch: `Mark ${row.order_number} dispatched`,
    reschedule: `Change arrival of ${row.order_number}`,
    cancel: `Cancel ${row.order_number}`,
  };
  const valid = mode === 'cancel' ? reason.trim().length >= 5 : Boolean(expectedAt);
  return (
    <Dialog open onOpenChange={(open) => !open && !save.isPending && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{titles[mode]}</DialogTitle>
          <DialogDescription>
            {row.vehicle} · {row.quantity - row.received_quantity} car(s) due
            {row.booking ? ` · for ${row.booking.booking_number}` : ''}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          {mode !== 'cancel' ? (
            <div className="space-y-1.5 sm:col-span-2">
              <Label>Expected arrival</Label>
              <DatePickerInput
                value={expectedAt}
                onChange={setExpectedAt}
                clearable={false}
                aria-label="Expected arrival"
              />
            </div>
          ) : null}
          {mode === 'dispatch' ? (
            <>
              <Input
                aria-label="Transporter"
                placeholder="Transporter"
                value={transporter}
                onChange={(event) => setTransporter(event.target.value)}
              />
              <Input
                aria-label="LR number"
                placeholder="LR number"
                value={lrNumber}
                onChange={(event) => setLrNumber(event.target.value)}
              />
              <Input
                aria-label="Invoice number"
                placeholder="OEM invoice number"
                className="sm:col-span-2"
                value={invoiceNumber}
                onChange={(event) => setInvoiceNumber(event.target.value)}
              />
            </>
          ) : null}
          {mode !== 'dispatch' ? (
            <Textarea
              className="sm:col-span-2"
              rows={2}
              maxLength={300}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder={
                mode === 'cancel' ? 'Why is the order cancelled? (required)' : 'Why (optional)'
              }
            />
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={save.isPending}>
            Back
          </Button>
          <Button
            variant={mode === 'cancel' ? 'destructive' : 'default'}
            disabled={!valid || save.isPending}
            onClick={() => save.mutate()}
          >
            {mode === 'cancel' ? 'Cancel order' : 'Save'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
