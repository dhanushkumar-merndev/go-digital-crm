'use client';

import { performanceToday } from '@/lib/performance-date-range';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CalendarClock,
  MoreHorizontal,
  PackageCheck,
  Search,
  Send,
  Timer,
  Truck,
  UserRound,
} from 'lucide-react';
import { DateRangeField } from '@/components/shared/date-range-dialog';
import { useEffect, useState } from 'react';
import { ErrorState } from '@/components/shared/page-states';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { TablePagination } from '@/components/shared/table-pagination';
import { Badge } from '@/components/ui/badge';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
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
  const date = new Date(`${performanceToday()}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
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
  newOrderOpen = false,
  onNewOrderOpenChange,
  onCanOrderChange,
}: {
  queryScope: readonly unknown[];
  branches: InventoryBranch[];
  newOrderOpen?: boolean;
  onNewOrderOpenChange?: (open: boolean) => void;
  onCanOrderChange?: (canOrder: boolean) => void;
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
  useEffect(() => {
    onCanOrderChange?.(Boolean(page.data?.can_order));
  }, [onCanOrderChange, page.data?.can_order]);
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
      <Card className="sales-consultant-list-card border-slate-200/90 shadow-none">
        <CardContent className="p-4">
          <div className="grid grid-cols-1 items-end gap-2.5 sm:grid-cols-[1.6fr_1fr_1.1fr_1fr]">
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
            <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
              Status
              <Select
                value={query.status}
                onValueChange={(status) => change({ status: status as OrderStatusFilter })}
              >
                <SelectTrigger className="h-8 w-full" aria-label="Status">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {orderStatuses.map((status) => (
                    <SelectItem key={status} value={status}>
                      {statusLabels[status]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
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
        </CardContent>
      </Card>
      <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
        <CardContent className="p-0">
          {data.rows.length === 0 ? (
            <div className="m-4 rounded-md border border-dashed p-10 text-center text-sm text-muted-foreground">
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
      {newOrderOpen || dialog?.type === 'new' ? (
        <NewStockOrderDialog
          branches={branches}
          onClose={() => {
            setDialog(null);
            onNewOrderOpenChange?.(false);
          }}
          onDone={() => {
            onNewOrderOpenChange?.(false);
            invalidateInventoryOrders(queryClient);
          }}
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
  });
  const valid =
    branchId &&
    variantId &&
    expectedAt &&
    (forBooking || (Number.isInteger(qty) && qty >= 1 && qty <= 50));
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={forBooking ? `Order a car for ${forBooking.bookingNumber}` : 'Order stock'}
      description={
        forBooking
          ? `${forBooking.vehicle}. Receiving it allocates it to this booking straight away.`
          : 'Record an order placed with the OEM or supplier so everyone sees what arrives when.'
      }
      submitLabel="Place order"
      pendingLabel="Placing…"
      pending={create.isPending}
      submitDisabled={!valid}
      error={create.error ? stockOrderErrorText(create.error) : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        create.mutate();
      }}
    >
      <FormDialogSection title="The order">
        {!forBooking ? (
          <>
            <FormDialogField label="Variant" className="sm:col-span-2">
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
            </FormDialogField>
            <FormDialogField label="Branch">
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
            </FormDialogField>
            <FormDialogField label="Number of cars">
              <Input
                id="order-qty"
                inputMode="numeric"
                value={quantity}
                onChange={(event) => setQuantity(event.target.value.replace(/\D/g, ''))}
              />
            </FormDialogField>
          </>
        ) : null}
        <FormDialogField label="Colour">
          <Input
            id="order-color"
            maxLength={60}
            value={color}
            onChange={(event) => setColor(event.target.value)}
            placeholder="Any colour"
          />
        </FormDialogField>
        <FormDialogField label="Expected arrival">
          <DatePickerInput
            value={expectedAt}
            onChange={setExpectedAt}
            clearable={false}
            aria-label="Expected arrival"
          />
        </FormDialogField>
        <FormDialogField label="OEM / supplier">
          <Input
            id="order-supplier"
            maxLength={120}
            value={supplier}
            onChange={(event) => setSupplier(event.target.value)}
            placeholder="e.g. Tata Motors"
          />
        </FormDialogField>
        <FormDialogField label="PO number">
          <Input
            id="order-po"
            maxLength={60}
            value={poNumber}
            onChange={(event) => setPoNumber(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Notes" className="sm:col-span-2">
          <Textarea
            id="order-notes"
            rows={2}
            maxLength={1000}
            value={notes}
            onChange={(event) => setNotes(event.target.value)}
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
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
  });
  const valid = units.every((unit) => /^[A-HJ-NPR-Z0-9]{17}$/i.test(unit.vin.trim()));
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`Receive cars on ${row.order_number}`}
      description={`${row.vehicle} · ${due} still due. Each car joins sales stock as Available${row.booking ? ` and the first goes to ${row.booking.booking_number}` : ''}.`}
      submitLabel={`Receive ${units.length} car${units.length === 1 ? '' : 's'}`}
      pendingLabel="Receiving…"
      pending={receive.isPending}
      submitDisabled={!valid}
      error={receive.error ? stockOrderErrorText(receive.error) : undefined}
      footerExtra="VIN is 17 letters and digits (no I, O or Q)."
      onSubmit={(event) => {
        event.preventDefault();
        receive.mutate();
      }}
    >
      <FormDialogSection title="Cars that arrived" columns={1}>
        {units.map((unit, index) => (
          <div key={index} className="grid gap-2 rounded-lg border bg-white p-3 sm:grid-cols-4">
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
                type="button"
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
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="justify-self-start"
            onClick={() => setUnits([...units, blank()])}
          >
            Add another car
          </Button>
        ) : null}
      </FormDialogSection>
    </FormDialog>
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
  });
  const titles = {
    dispatch: `Mark ${row.order_number} dispatched`,
    reschedule: `Change arrival of ${row.order_number}`,
    cancel: `Cancel ${row.order_number}`,
  };
  const valid = mode === 'cancel' ? reason.trim().length >= 5 : Boolean(expectedAt);
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={titles[mode]}
      description={`${row.vehicle} · ${row.quantity - row.received_quantity} car(s) due${row.booking ? ` · for ${row.booking.booking_number}` : ''}`}
      size="md"
      submitLabel={mode === 'cancel' ? 'Cancel order' : 'Save'}
      pendingLabel="Saving…"
      cancelLabel="Back"
      destructive={mode === 'cancel'}
      pending={save.isPending}
      submitDisabled={!valid}
      error={save.error ? stockOrderErrorText(save.error) : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
    >
      <FormDialogSection
        title={
          mode === 'dispatch'
            ? 'Dispatch details'
            : mode === 'cancel'
              ? 'Why it is cancelled'
              : 'New arrival date'
        }
      >
        {mode !== 'cancel' ? (
          <FormDialogField label="Expected arrival" required className="sm:col-span-2">
            <DatePickerInput
              value={expectedAt}
              onChange={setExpectedAt}
              clearable={false}
              aria-label="Expected arrival"
            />
          </FormDialogField>
        ) : null}
        {mode === 'dispatch' ? (
          <>
            <FormDialogField label="Transporter" optional>
              <Input
                placeholder="e.g. TCI Express"
                value={transporter}
                onChange={(event) => setTransporter(event.target.value)}
              />
            </FormDialogField>
            <FormDialogField label="LR number" optional>
              <Input value={lrNumber} onChange={(event) => setLrNumber(event.target.value)} />
            </FormDialogField>
            <FormDialogField label="OEM invoice number" optional className="sm:col-span-2">
              <Input
                value={invoiceNumber}
                onChange={(event) => setInvoiceNumber(event.target.value)}
              />
            </FormDialogField>
          </>
        ) : null}
        {mode !== 'dispatch' ? (
          <FormDialogField
            label={mode === 'cancel' ? 'Reason' : 'Why'}
            required={mode === 'cancel'}
            optional={mode !== 'cancel'}
            hint={mode === 'cancel' ? 'At least 5 characters' : undefined}
            className="sm:col-span-2"
          >
            <Textarea
              rows={2}
              maxLength={300}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder={mode === 'cancel' ? 'e.g. OEM stopped this variant' : 'e.g. Port delay'}
            />
          </FormDialogField>
        ) : null}
      </FormDialogSection>
    </FormDialog>
  );
}
