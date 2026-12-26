'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  AlarmClock,
  ClipboardList,
  FilePen,
  PackageOpen,
  Plus,
  Search,
  Send,
  ShoppingCart,
  Trash2,
  Truck,
  X,
  XCircle,
} from 'lucide-react';
import { usePathname, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import {
  FormDialog,
  FormDialogCheckbox,
  FormDialogField,
  FormDialogSection,
} from '@/components/shared/form-dialog';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { TablePagination } from '@/components/shared/table-pagination';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { DatePickerInput } from '@/components/ui/date-picker-input';
import { istToday } from '@/components/ui/day-picker';
import { Input } from '@/components/ui/input';
import { Progress } from '@/components/ui/progress';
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
import { Textarea } from '@/components/ui/textarea';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { PageSpec } from '@/lib/domain';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import {
  AccessoryBranchStockPanel,
  AccessoryMovementPanel,
} from '@/features/inventory/accessory-stock-panels';
import {
  fetchAccessoriesSettings,
  fetchAccessoryOrder,
  fetchAccessoryOrders,
  fetchAccessoryPicker,
  fetchAccessorySuppliers,
  fetchReorderSuggestions,
  orderViewLabels,
  orderViews,
  receiveAccessoryOrder,
  rupees,
  saveAccessoryOrder,
  saveAccessorySupplier,
  updateAccessoryOrderStatus,
  type OrderDetail,
  type OrderView,
  type Supplier,
} from './accessories-api';
import {
  accessoryEventLabel,
  dateOnly,
  dateTime,
  InfoItem,
  newRequestId,
  OrderStatusBadge,
  SectionCard,
  TextDialog,
  useAccessoriesAction,
} from './accessories-shared';

// Stock & Orders (owner plan 2026-12-17): branch stock, what to reorder, supplier orders and
// suppliers, and every stock movement. Executives draft orders and receive goods; the Manager
// places orders, adjusts counts and keeps the supplier list.

const tabs = ['stock', 'low', 'orders', 'suppliers', 'movements'] as const;
type Tab = (typeof tabs)[number];
const tabLabels: Record<Tab, string> = {
  stock: 'Branch stock',
  low: 'To reorder',
  orders: 'Supplier orders',
  suppliers: 'Suppliers',
  movements: 'Movements',
};

/** The Accessories Manager (or an organization admin): read from the settings the desk can open. */
export function useAccessoriesLead() {
  const session = useWorkspaceSession();
  const settings = useQuery({
    queryKey: ['accessories', 'settings', ...workspaceQueryScope(session)],
    queryFn: ({ signal }) => fetchAccessoriesSettings(signal),
    staleTime: 5 * 60_000,
  });
  return settings.data?.can_edit ?? false;
}

export function AccessoryStockOrders({ spec }: { spec: PageSpec }) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const initial = searchParams.get('tab') ?? '';
  const [tab, setTab] = useState<Tab>(
    (tabs as readonly string[]).includes(initial) ? (initial as Tab) : 'stock',
  );
  const [draft, setDraft] = useState<DraftSeed | null>(null);
  const [openOrderId, setOpenOrderId] = useState<string | null>(searchParams.get('order'));
  const isLead = useAccessoriesLead();
  const select = (next: Tab) => {
    setTab(next);
    replaceQueryString(pathname, `tab=${next}`);
  };
  const openOrder = (orderId: string | null) => {
    setOpenOrderId(orderId);
    replaceQueryString(pathname, orderId ? `tab=orders&order=${orderId}` : `tab=${tab}`);
  };
  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        actions={
          <Button size="sm" onClick={() => setDraft({ branchId: '', lines: [] })}>
            <Plus className="size-3.5" />
            New supplier order
          </Button>
        }
      />
      <UnderlineTabs
        ariaLabel="Stock and orders"
        value={tab}
        onValueChange={(value) => select(value as Tab)}
        tabs={tabs.map((value) => ({ value, label: tabLabels[value] }))}
      />
      {tab === 'stock' ? <AccessoryBranchStockPanel canAdjust={isLead} /> : null}
      {tab === 'low' ? (
        <ReorderTab
          initialBranch={searchParams.get('branch') ?? ''}
          onOrder={(seed) => setDraft(seed)}
        />
      ) : null}
      {tab === 'orders' ? <OrdersTab onOpen={openOrder} /> : null}
      {tab === 'suppliers' ? <SuppliersTab isLead={isLead} /> : null}
      {tab === 'movements' ? <AccessoryMovementPanel /> : null}
      {draft ? (
        <OrderDialog
          seed={draft}
          onClose={() => setDraft(null)}
          onSaved={(id) => {
            setDraft(null);
            setTab('orders');
            openOrder(id);
          }}
        />
      ) : null}
      <OrderSheet
        orderId={openOrderId}
        isLead={isLead}
        onClose={() => openOrder(null)}
        onEdit={(seed) => setDraft(seed)}
      />
    </PageShell>
  );
}

// ------------------------------------------------------------------ to reorder
function ReorderTab({
  initialBranch,
  onOrder,
}: {
  initialBranch: string;
  onOrder: (seed: DraftSeed) => void;
}) {
  const session = useWorkspaceSession();
  const scope = workspaceQueryScope(session);
  const orders = useQuery({
    queryKey: ['accessories', 'orders', ...scope, 'branches'],
    queryFn: ({ signal }) =>
      fetchAccessoryOrders(
        { view: 'OPEN', branchId: '', search: '', page: 1, pageSize: 25 },
        signal,
      ),
    staleTime: 60_000,
  });
  const branches = orders.data?.branches ?? [];
  const [branchId, setBranchId] = useState(initialBranch);
  const branch = branchId || (branches.length > 0 ? branches[0].id : '');
  const suggestions = useQuery({
    queryKey: ['accessories', 'reorder', ...scope, branch],
    queryFn: ({ signal }) => fetchReorderSuggestions(branch, signal),
    enabled: Boolean(branch),
  });
  const [chosen, setChosen] = useState<string[] | null>(null);
  const rows = suggestions.data ?? [];
  const picked = chosen ?? rows.map((row) => row.accessory_id);
  if (orders.isPending || (branch && suggestions.isPending))
    return <Skeleton className="h-96 rounded-xl" />;
  if (suggestions.isError)
    return (
      <ErrorState
        title="Reorder list could not be loaded"
        reference="GDM-ACCESSORY-REORDER"
        onRetry={() => void suggestions.refetch()}
        retrying={suggestions.isFetching}
      />
    );
  return (
    <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
      <CardContent className="p-0">
        <div className="flex flex-wrap items-end justify-between gap-3 border-b p-4">
          <div>
            <p className="text-sm font-medium text-heading">Items to order</p>
            <p className="text-xs text-muted-foreground">
              Free stock at or under the reorder level, or short for booked cars, with no open order
              covering them.
            </p>
          </div>
          <div className="flex items-end gap-2">
            {branches.length > 1 ? (
              <Select
                value={branch}
                onValueChange={(value) => {
                  setBranchId(String(value));
                  setChosen(null);
                }}
              >
                <SelectTrigger
                  className="h-9 w-48 bg-white text-xs [&>span]:truncate"
                  aria-label="Branch"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {branches.map((item) => (
                    <SelectItem key={item.id} value={item.id}>
                      {item.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : null}
            <Button
              size="sm"
              disabled={picked.length === 0}
              onClick={() =>
                onOrder({
                  branchId: branch,
                  lines: rows
                    .filter((row) => picked.includes(row.accessory_id))
                    .map((row) => ({
                      accessory_id: row.accessory_id,
                      name: row.name,
                      quantity: String(row.suggested_quantity),
                      unit_cost: String(row.unit_cost),
                    })),
                })
              }
            >
              <ShoppingCart className="size-3.5" />
              Order {picked.length} {picked.length === 1 ? 'item' : 'items'}
            </Button>
          </div>
        </div>
        {rows.length === 0 ? (
          <div className="m-4 rounded-md border border-dashed p-10 text-center text-sm text-muted-foreground">
            Nothing to reorder in this branch.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-8">
                    <Checkbox
                      aria-label="Select all items to order"
                      checked={
                        rows.length > 0 && rows.every((row) => picked.includes(row.accessory_id))
                      }
                      onCheckedChange={(checked) =>
                        setChosen(checked === true ? rows.map((row) => row.accessory_id) : [])
                      }
                    />
                  </TableHead>
                  <TableHead>Item</TableHead>
                  <TableHead className="text-right">In stock</TableHead>
                  <TableHead className="text-right">Free</TableHead>
                  <TableHead className="text-right">Reorder at</TableHead>
                  <TableHead className="text-right">Short for jobs</TableHead>
                  <TableHead className="text-right">Order</TableHead>
                  <TableHead className="text-right">Last cost</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((row) => (
                  <TableRow key={row.accessory_id} className="hover:bg-slate-50/80">
                    <TableCell>
                      <Checkbox
                        aria-label={`Order ${row.name}`}
                        checked={picked.includes(row.accessory_id)}
                        onCheckedChange={(checked) =>
                          setChosen(
                            checked === true
                              ? [...picked, row.accessory_id]
                              : picked.filter((id) => id !== row.accessory_id),
                          )
                        }
                      />
                    </TableCell>
                    <TableCell className="text-xs">
                      <span className="block font-medium text-heading">{row.name}</span>
                      <span className="text-[11px] text-muted-foreground">{row.part_number}</span>
                    </TableCell>
                    <TableCell className="text-right text-xs tabular-nums">
                      {row.in_stock}
                    </TableCell>
                    <TableCell
                      className={cn(
                        'text-right text-xs tabular-nums',
                        row.available <= 0 && 'text-rose-700',
                      )}
                    >
                      {row.available}
                    </TableCell>
                    <TableCell className="text-right text-xs tabular-nums">
                      {row.reorder_level}
                    </TableCell>
                    <TableCell className="text-right text-xs tabular-nums">
                      {row.short_for_jobs > 0 ? (
                        <span className="text-amber-700">{row.short_for_jobs}</span>
                      ) : (
                        '—'
                      )}
                    </TableCell>
                    <TableCell className="text-right text-xs font-medium tabular-nums">
                      {row.suggested_quantity}
                    </TableCell>
                    <TableCell className="text-right text-xs tabular-nums">
                      {rupees(row.unit_cost)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// ------------------------------------------------------------------ supplier orders
function OrdersTab({ onOpen }: { onOpen: (id: string) => void }) {
  const session = useWorkspaceSession();
  const scope = workspaceQueryScope(session);
  const [view, setView] = useState<OrderView>('OPEN');
  const [branchId, setBranchId] = useState('');
  const [searchText, setSearchText] = useState('');
  const search = useDebouncedValue(searchText, 300);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<25 | 50 | 100>(25);
  const query = { view, branchId, search, page, pageSize };
  const orders = useQuery({
    queryKey: ['accessories', 'orders', ...scope, query],
    queryFn: ({ signal }) => fetchAccessoryOrders(query, signal),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  if (orders.isPending) return <Skeleton className="h-96 rounded-xl" />;
  if (orders.isError || !orders.data)
    return (
      <ErrorState
        title="Supplier orders could not be loaded"
        reference="GDM-ACCESSORY-ORDERS"
        onRetry={() => void orders.refetch()}
        retrying={orders.isFetching}
      />
    );
  const data = orders.data;
  const k = data.kpis;
  return (
    <div className="space-y-5">
      <KpiGrid
        metrics={[
          {
            label: 'Drafts',
            value: String(k.drafts),
            helper: 'Not sent yet',
            icon: FilePen,
            tone: 'bg-slate-50 text-slate-600',
          },
          {
            label: 'To place',
            value: String(k.to_approve),
            helper: 'Waiting for the Manager',
            icon: Send,
            tone: k.to_approve > 0 ? 'bg-amber-50 text-amber-700' : 'bg-slate-50 text-slate-600',
          },
          {
            label: 'On order',
            value: String(k.on_order),
            helper: rupees(k.on_order_value),
            icon: Truck,
            tone: 'bg-blue-50 text-blue-700',
          },
          {
            label: 'Late',
            value: String(k.overdue),
            helper: 'Past the expected date',
            icon: AlarmClock,
            tone: k.overdue > 0 ? 'bg-rose-50 text-rose-700' : 'bg-slate-50 text-slate-600',
          },
          {
            label: 'Received this month',
            value: String(k.received_month),
            icon: PackageOpen,
            tone: 'bg-emerald-50 text-emerald-700',
          },
        ]}
      />
      <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
        <CardContent className="p-0">
          <div className="space-y-3 border-b p-4">
            <UnderlineTabs
              ariaLabel="Supplier order lists"
              value={view}
              onValueChange={(value) => {
                setView(value as OrderView);
                setPage(1);
              }}
              tabs={orderViews.map((value) => ({
                value,
                label: orderViewLabels[value],
                count: data.view_counts[value] ?? 0,
              }))}
            />
            <div className="flex flex-wrap items-center gap-3">
              <div className="relative min-w-64 flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="h-9 bg-white pr-8 pl-8 text-xs"
                  placeholder="Order number or supplier"
                  value={searchText}
                  onChange={(event) => {
                    setSearchText(event.target.value);
                    setPage(1);
                  }}
                />
                {searchText ? (
                  <button
                    type="button"
                    aria-label="Clear search"
                    onClick={() => setSearchText('')}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-100"
                  >
                    <X className="size-3.5" />
                  </button>
                ) : null}
              </div>
              {data.branches.length > 1 ? (
                <Select
                  value={branchId || 'all'}
                  onValueChange={(value) => {
                    setBranchId(value === 'all' ? '' : String(value));
                    setPage(1);
                  }}
                >
                  <SelectTrigger
                    className="h-9 w-48 bg-white text-xs [&>span]:truncate"
                    aria-label="Branch"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All my branches</SelectItem>
                    {data.branches.map((branch) => (
                      <SelectItem key={branch.id} value={branch.id}>
                        {branch.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : null}
              {searchText || branchId ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setSearchText('');
                    setBranchId('');
                    setPage(1);
                  }}
                >
                  Clear filters
                </Button>
              ) : null}
            </div>
          </div>
          {data.rows.length === 0 ? (
            <div className="m-4 rounded-md border border-dashed p-10 text-center text-sm text-muted-foreground">
              No supplier orders here.
            </div>
          ) : (
            <div className={cn('overflow-x-auto', orders.isFetching && 'opacity-70')}>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Order</TableHead>
                    <TableHead>Supplier</TableHead>
                    <TableHead className="text-right">Units</TableHead>
                    <TableHead className="text-right">Value</TableHead>
                    <TableHead>Expected</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Raised by</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.rows.map((row) => (
                    <TableRow
                      key={row.id}
                      className="cursor-pointer hover:bg-slate-50/80"
                      onClick={() => onOpen(row.id)}
                    >
                      <TableCell>
                        <span className="block font-medium text-heading">{row.po_number}</span>
                        <span className="block text-[11px] text-muted-foreground">
                          {dateOnly(row.created_at)}
                          {data.branches.length > 1 && row.branch_name
                            ? ` · ${row.branch_name}`
                            : ''}
                        </span>
                      </TableCell>
                      <TableCell className="text-xs">{row.supplier_name}</TableCell>
                      <TableCell className="text-right text-xs tabular-nums">
                        {row.units_received > 0 ? `${row.units_received} / ` : ''}
                        {row.units}
                        <span className="block text-[11px] text-muted-foreground">
                          {row.lines} {row.lines === 1 ? 'item' : 'items'}
                        </span>
                      </TableCell>
                      <TableCell className="text-right text-xs tabular-nums">
                        {rupees(row.total_amount)}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-xs">
                        {row.received_at ? (
                          <span className="text-emerald-700">In {dateOnly(row.received_at)}</span>
                        ) : row.expected_on ? (
                          <span className={row.overdue ? 'text-rose-700' : undefined}>
                            {dateOnly(row.expected_on)}
                            {row.overdue ? ' · late' : ''}
                          </span>
                        ) : (
                          '—'
                        )}
                      </TableCell>
                      <TableCell>
                        <OrderStatusBadge status={row.status} />
                      </TableCell>
                      <TableCell className="text-xs">{row.created_by_name ?? '—'}</TableCell>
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
            onPageChange={setPage}
            onPageSizeChange={(size) => {
              setPageSize(size as 25 | 50 | 100);
              setPage(1);
            }}
          />
        </CardContent>
      </Card>
    </div>
  );
}

type DraftLine = { accessory_id: string; name: string; quantity: string; unit_cost: string };
type DraftSeed = {
  branchId: string;
  lines: DraftLine[];
  order?: { id: string; version: number; supplierId: string; expectedOn: string; note: string };
};

function OrderDialog({
  seed,
  onClose,
  onSaved,
}: {
  seed: DraftSeed;
  onClose: () => void;
  onSaved: (id: string) => void;
}) {
  const session = useWorkspaceSession();
  const scope = workspaceQueryScope(session);
  const branchList = useQuery({
    queryKey: ['accessories', 'orders', ...scope, 'branches'],
    queryFn: ({ signal }) =>
      fetchAccessoryOrders(
        { view: 'OPEN', branchId: '', search: '', page: 1, pageSize: 25 },
        signal,
      ),
    staleTime: 60_000,
  });
  const suppliers = useQuery({
    queryKey: ['accessories', 'suppliers', ...scope, false],
    queryFn: ({ signal }) => fetchAccessorySuppliers(false, signal),
  });
  const branches = branchList.data?.branches ?? [];
  const [branchId, setBranchId] = useState(seed.branchId);
  const branch = branchId || (branches.length === 1 ? branches[0].id : '');
  const [supplierId, setSupplierId] = useState(seed.order?.supplierId ?? '');
  const [expectedOn, setExpectedOn] = useState(seed.order?.expectedOn ?? '');
  const [note, setNote] = useState(seed.order?.note ?? '');
  const [lines, setLines] = useState<DraftLine[]>(seed.lines);
  const [itemText, setItemText] = useState('');
  const itemSearch = useDebouncedValue(itemText, 300);
  const [requestId] = useState(newRequestId);
  const items = useQuery({
    queryKey: ['accessories', 'picker', null, branch, itemSearch],
    queryFn: ({ signal }) =>
      fetchAccessoryPicker(
        { model: null, modelId: null, branchId: branch, search: itemSearch },
        signal,
      ),
    enabled: Boolean(branch) && itemSearch.trim().length >= 2,
  });
  const save = useAccessoriesAction(
    saveAccessoryOrder,
    (_input, result) => `${result.po_number} saved as a draft`,
    (result) => onSaved(result.id),
  );
  const total = lines.reduce(
    (sum, line) => sum + (Number(line.quantity) || 0) * (Number(line.unit_cost) || 0),
    0,
  );
  const valid =
    Boolean(branch) &&
    Boolean(supplierId) &&
    lines.length > 0 &&
    lines.every(
      (line) =>
        Number.isInteger(Number(line.quantity)) &&
        Number(line.quantity) >= 1 &&
        Number(line.unit_cost) >= 0 &&
        line.unit_cost !== '',
    );
  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title={seed.order ? 'Edit supplier order' : 'New supplier order'}
      description="Saved as a draft. Send it to the Accessories Manager, who places it with the supplier."
      size="xl"
      submitLabel={`Save draft · ${rupees(total)}`}
      pending={save.isPending}
      submitDisabled={!valid}
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({
          orderId: seed.order?.id ?? null,
          version: seed.order?.version ?? null,
          branchId: branch,
          supplierId,
          expectedOn: expectedOn || null,
          note: note.trim() || null,
          lines: lines.map((line) => ({
            accessory_id: line.accessory_id,
            quantity: Number(line.quantity),
            unit_cost: Number(line.unit_cost),
          })),
          requestId,
        });
      }}
    >
      <FormDialogSection title="Order" columns={2}>
        {branches.length > 1 ? (
          <FormDialogField label="Branch" required>
            <Select
              value={branch}
              onValueChange={(value) => setBranchId(String(value))}
              disabled={Boolean(seed.order)}
            >
              <SelectTrigger className="w-full [&>span]:truncate" aria-label="Branch">
                <SelectValue placeholder="Pick the branch" />
              </SelectTrigger>
              <SelectContent>
                {branches.map((item) => (
                  <SelectItem key={item.id} value={item.id}>
                    {item.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FormDialogField>
        ) : null}
        <FormDialogField label="Supplier" required>
          <Select value={supplierId} onValueChange={(value) => setSupplierId(String(value))}>
            <SelectTrigger className="w-full [&>span]:truncate" aria-label="Supplier">
              <SelectValue
                placeholder={
                  suppliers.isPending
                    ? 'Loading…'
                    : (suppliers.data?.rows ?? []).length === 0
                      ? 'No supplier yet: the Manager adds one'
                      : 'Pick a supplier'
                }
              />
            </SelectTrigger>
            <SelectContent>
              {(suppliers.data?.rows ?? []).map((supplier) => (
                <SelectItem key={supplier.id} value={supplier.id}>
                  {supplier.name} · {supplier.lead_days} days
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="Expected" optional hint="Blank: today plus the supplier's days">
          <DatePickerInput value={expectedOn} min={istToday()} onChange={setExpectedOn} />
        </FormDialogField>
      </FormDialogSection>
      <FormDialogSection title="Items" columns={1}>
        <Input
          value={itemText}
          onChange={(event) => setItemText(event.target.value)}
          placeholder={branch ? 'Add an item: name or part number' : 'Pick the branch first'}
          disabled={!branch}
          aria-label="Search items"
        />
        {itemSearch.trim().length >= 2 && (items.data?.items ?? []).length > 0 ? (
          <div className="max-h-40 overflow-y-auto rounded-lg border">
            {(items.data?.items ?? [])
              .filter((item) => !lines.some((line) => line.accessory_id === item.id))
              .slice(0, 20)
              .map((item) => (
                <button
                  type="button"
                  key={item.id}
                  onClick={() => {
                    setLines((current) => [
                      ...current,
                      {
                        accessory_id: item.id,
                        name: item.name,
                        quantity: '5',
                        unit_cost: String(Math.round(item.price * 0.7)),
                      },
                    ]);
                    setItemText('');
                  }}
                  className="flex w-full items-center justify-between gap-3 border-b px-3 py-2 text-left text-xs last:border-b-0 hover:bg-slate-50"
                >
                  <span>
                    <span className="font-medium text-heading">{item.name}</span>{' '}
                    <span className="text-muted-foreground">{item.part_number}</span>
                  </span>
                  <span className="text-muted-foreground">{item.available} free</span>
                </button>
              ))}
          </div>
        ) : null}
        {lines.length > 0 ? (
          <div className="overflow-x-auto rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Item</TableHead>
                  <TableHead className="w-24">Qty</TableHead>
                  <TableHead className="w-32">Cost each (₹)</TableHead>
                  <TableHead className="text-right">Amount</TableHead>
                  <TableHead className="w-10" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {lines.map((line, index) => (
                  <TableRow key={line.accessory_id}>
                    <TableCell className="text-xs">{line.name}</TableCell>
                    <TableCell>
                      <Input
                        type="number"
                        min={1}
                        className="h-8 text-xs"
                        value={line.quantity}
                        aria-label={`Quantity of ${line.name}`}
                        onChange={(event) =>
                          setLines((current) =>
                            current.map((item, at) =>
                              at === index ? { ...item, quantity: event.target.value } : item,
                            ),
                          )
                        }
                      />
                    </TableCell>
                    <TableCell>
                      <Input
                        type="number"
                        min={0}
                        className="h-8 text-xs"
                        value={line.unit_cost}
                        aria-label={`Cost of ${line.name}`}
                        onChange={(event) =>
                          setLines((current) =>
                            current.map((item, at) =>
                              at === index ? { ...item, unit_cost: event.target.value } : item,
                            ),
                          )
                        }
                      />
                    </TableCell>
                    <TableCell className="text-right text-xs tabular-nums">
                      {rupees((Number(line.quantity) || 0) * (Number(line.unit_cost) || 0))}
                    </TableCell>
                    <TableCell>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-7"
                        aria-label={`Remove ${line.name}`}
                        onClick={() =>
                          setLines((current) => current.filter((_item, at) => at !== index))
                        }
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            Search above, or use To reorder to start from what the branch is short of.
          </p>
        )}
        <FormDialogField label="Note" optional>
          <Textarea
            value={note}
            maxLength={500}
            onChange={(event) => setNote(event.target.value)}
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

function OrderSheet({
  orderId,
  isLead,
  onClose,
  onEdit,
}: {
  orderId: string | null;
  isLead: boolean;
  onClose: () => void;
  onEdit: (seed: DraftSeed) => void;
}) {
  const detail = useQuery({
    queryKey: ['accessories', 'order', orderId],
    queryFn: ({ signal }) => fetchAccessoryOrder(orderId!, signal),
    enabled: Boolean(orderId),
    retry: retryRpcRead,
  });
  return (
    <Sheet open={Boolean(orderId)} onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right" className="flex w-full flex-col gap-0 p-0 sm:max-w-2xl">
        {detail.data && detail.data.id === orderId ? (
          <OrderBody
            key={`${detail.data.id}:${detail.data.version}`}
            order={detail.data}
            isLead={isLead}
            onClose={onClose}
            onEdit={onEdit}
          />
        ) : detail.isError ? (
          <>
            <SheetHeader className="border-b px-6 py-4 pr-12">
              <SheetTitle>Supplier order</SheetTitle>
              <SheetDescription>Could not be opened</SheetDescription>
            </SheetHeader>
            <div className="px-6 py-5">
              <ErrorState
                title="This order could not be opened"
                reference="GDM-ACCESSORY-ORDER"
                onRetry={() => void detail.refetch()}
                retrying={detail.isFetching}
              />
            </div>
          </>
        ) : (
          <>
            <SheetHeader className="border-b px-6 py-4 pr-12">
              <SheetTitle>Supplier order</SheetTitle>
              <SheetDescription>Loading…</SheetDescription>
            </SheetHeader>
            <div className="space-y-3 px-6 py-5">
              <Skeleton className="h-48 rounded-xl" />
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

function OrderBody({
  order,
  isLead,
  onClose,
  onEdit,
}: {
  order: OrderDetail;
  isLead: boolean;
  onClose: () => void;
  onEdit: (seed: DraftSeed) => void;
}) {
  const [dialog, setDialog] = useState<'receive' | 'cancel' | null>(null);
  const status = useAccessoriesAction(
    updateAccessoryOrderStatus,
    (input) =>
      ({
        SUBMIT: 'Sent to the Manager',
        PLACE: 'Placed with the supplier',
        CANCEL: 'Order cancelled',
      })[input.action],
    () => setDialog(null),
  );
  const canReceive = order.status === 'PLACED' || order.status === 'PARTLY_RECEIVED';
  const canCancel =
    order.status === 'DRAFT' ||
    order.status === 'SUBMITTED' ||
    (isLead && (order.status === 'PLACED' || order.status === 'PARTLY_RECEIVED'));
  return (
    <>
      <SheetHeader className="border-b px-6 py-4 pr-12">
        <div className="flex flex-wrap items-center gap-2">
          <SheetTitle>{order.po_number}</SheetTitle>
          <OrderStatusBadge status={order.status} />
        </div>
        <SheetDescription>
          {order.supplier.name} · {order.branch_name} · raised by {order.created_by_name ?? '—'},{' '}
          {dateOnly(order.created_at)}
        </SheetDescription>
      </SheetHeader>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto bg-slate-50/40 px-6 py-5">
        {order.status !== 'CANCELLED' ? (
          <SectionCard title="Order progress">
            {(() => {
              const steps = [
                { label: 'Drafted', done: true },
                {
                  label: 'Sent to Manager',
                  done:
                    Boolean(order.submitted_at) ||
                    order.status === 'PLACED' ||
                    order.status === 'PARTLY_RECEIVED' ||
                    order.status === 'RECEIVED',
                },
                {
                  label: 'Placed',
                  done:
                    Boolean(order.placed_at) ||
                    order.status === 'PLACED' ||
                    order.status === 'PARTLY_RECEIVED' ||
                    order.status === 'RECEIVED',
                },
                {
                  label: order.status === 'PARTLY_RECEIVED' ? 'Partly received' : 'Received',
                  done: order.status === 'RECEIVED',
                },
              ];
              const done = steps.filter((step) => step.done).length;
              return (
                <>
                  <Progress value={Math.round((done / steps.length) * 100)} className="h-1.5" />
                  <ol className="mt-2.5 grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
                    {steps.map((step) => (
                      <li
                        key={step.label}
                        className={cn(
                          'font-medium',
                          step.done ? 'text-emerald-700' : 'text-muted-foreground',
                        )}
                      >
                        {step.label}
                      </li>
                    ))}
                  </ol>
                </>
              );
            })()}
          </SectionCard>
        ) : null}
        <SectionCard title="Items">
          <div className="-mx-4 overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-4">Item</TableHead>
                  <TableHead className="text-right">Ordered</TableHead>
                  <TableHead className="text-right">Received</TableHead>
                  <TableHead className="text-right">Cost</TableHead>
                  <TableHead className="pr-4 text-right">Amount</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {order.lines.map((line) => (
                  <TableRow key={line.id}>
                    <TableCell className="pl-4 text-xs">
                      {line.name}
                      <span className="block text-[11px] text-muted-foreground">
                        {line.part_number} · {line.in_stock} in stock now
                      </span>
                    </TableCell>
                    <TableCell className="text-right text-xs tabular-nums">
                      {line.quantity}
                    </TableCell>
                    <TableCell
                      className={cn(
                        'text-right text-xs tabular-nums',
                        line.received_quantity >= line.quantity && 'text-emerald-700',
                      )}
                    >
                      {line.received_quantity}
                    </TableCell>
                    <TableCell className="text-right text-xs tabular-nums">
                      {rupees(line.unit_cost)}
                    </TableCell>
                    <TableCell className="pr-4 text-right text-xs tabular-nums">
                      {rupees(line.line_total)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <p className="mt-3 text-right text-sm font-semibold text-heading">
            Total {rupees(order.total_amount)}
          </p>
        </SectionCard>
        <SectionCard title="Order">
          <div className="grid gap-3 sm:grid-cols-3">
            <InfoItem label="Supplier">
              {order.supplier.name}
              <span className="block text-xs text-muted-foreground">
                {[order.supplier.contact_name, order.supplier.phone].filter(Boolean).join(' · ') ||
                  '—'}
              </span>
            </InfoItem>
            <InfoItem label="GSTIN">{order.supplier.gstin ?? '—'}</InfoItem>
            <InfoItem label="Expected">
              {order.expected_on ? dateOnly(order.expected_on) : '—'}
            </InfoItem>
            <InfoItem label="Sent to the Manager">
              {order.submitted_at
                ? `${order.submitted_by_name ?? '—'}, ${dateTime(order.submitted_at)}`
                : '—'}
            </InfoItem>
            <InfoItem label="Placed">
              {order.placed_at
                ? `${order.placed_by_name ?? '—'}, ${dateTime(order.placed_at)}`
                : '—'}
            </InfoItem>
            <InfoItem label="Received">
              {order.received_at ? dateTime(order.received_at) : '—'}
            </InfoItem>
          </div>
          {order.note ? <p className="mt-3 text-xs text-slate-700">{order.note}</p> : null}
          {order.cancel_reason ? (
            <p className="mt-3 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-700">
              Cancelled by {order.cancelled_by_name ?? '—'}: {order.cancel_reason}
            </p>
          ) : null}
        </SectionCard>
        <SectionCard title="Timeline">
          <ol className="space-y-2.5">
            {order.events.map((event) => (
              <li key={event.id} className="text-sm">
                <span className="font-medium text-heading">{accessoryEventLabel(event.event)}</span>
                {event.note ? (
                  <span className="block text-xs text-slate-700">{event.note}</span>
                ) : null}
                <span className="block text-[11px] text-muted-foreground">
                  {event.actor_name ?? 'System'} · {dateTime(event.created_at)}
                </span>
              </li>
            ))}
          </ol>
        </SectionCard>
      </div>
      <SheetFooter className="flex-row flex-wrap items-center justify-end gap-2 border-t bg-slate-50/60 px-6 py-3.5">
        {canCancel ? (
          <Button
            variant="outline"
            className="text-destructive"
            onClick={() => setDialog('cancel')}
          >
            <XCircle className="size-4" />
            Cancel order
          </Button>
        ) : null}
        {order.status === 'DRAFT' || (isLead && order.status === 'SUBMITTED') ? (
          <Button
            variant="outline"
            onClick={() =>
              onEdit({
                branchId: order.branch_id,
                lines: order.lines.map((line) => ({
                  accessory_id: line.accessory_id,
                  name: line.name,
                  quantity: String(line.quantity),
                  unit_cost: String(line.unit_cost),
                })),
                order: {
                  id: order.id,
                  version: order.version,
                  supplierId: order.supplier.id,
                  expectedOn: order.expected_on ?? '',
                  note: order.note ?? '',
                },
              })
            }
          >
            <FilePen className="size-4" />
            Edit
          </Button>
        ) : null}
        {order.status === 'DRAFT' && !isLead ? (
          <Button
            disabled={status.isPending}
            onClick={() =>
              status.mutate({
                orderId: order.id,
                version: order.version,
                action: 'SUBMIT',
                note: null,
              })
            }
          >
            <Send className="size-4" />
            Send to the Manager
          </Button>
        ) : null}
        {isLead && (order.status === 'DRAFT' || order.status === 'SUBMITTED') ? (
          <Button
            disabled={status.isPending}
            onClick={() =>
              status.mutate({
                orderId: order.id,
                version: order.version,
                action: 'PLACE',
                note: null,
              })
            }
          >
            <ClipboardList className="size-4" />
            Place with supplier
          </Button>
        ) : null}
        {canReceive ? (
          <Button onClick={() => setDialog('receive')}>
            <PackageOpen className="size-4" />
            Receive goods
          </Button>
        ) : null}
        <Button variant="ghost" onClick={onClose}>
          Close
        </Button>
      </SheetFooter>
      {dialog === 'receive' ? (
        <ReceiveDialog order={order} onClose={() => setDialog(null)} />
      ) : null}
      {dialog === 'cancel' ? (
        <TextDialog
          title={`Cancel ${order.po_number}`}
          description={
            order.status === 'PLACED' || order.status === 'PARTLY_RECEIVED'
              ? 'Tell the supplier too. Anything already received stays in stock.'
              : 'The draft is closed.'
          }
          label="Reason"
          submitLabel="Cancel order"
          destructive
          minLength={3}
          pending={status.isPending}
          onClose={() => setDialog(null)}
          onSubmit={(note) =>
            status.mutate({ orderId: order.id, version: order.version, action: 'CANCEL', note })
          }
        />
      ) : null}
    </>
  );
}

function ReceiveDialog({ order, onClose }: { order: OrderDetail; onClose: () => void }) {
  const open = order.lines.filter((line) => line.received_quantity < line.quantity);
  const [quantities, setQuantities] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      open.map((line) => [line.id, String(line.quantity - line.received_quantity)]),
    ),
  );
  const [note, setNote] = useState('');
  const receive = useAccessoriesAction(
    receiveAccessoryOrder,
    (_input, result) =>
      result.jobs_reserved > 0
        ? `${result.received_units} received; parts reserved for ${result.jobs_reserved} waiting ${result.jobs_reserved === 1 ? 'job' : 'jobs'}`
        : `${result.received_units} received into stock`,
    onClose,
  );
  const lines = open
    .map((line) => ({ line_id: line.id, quantity: Number(quantities[line.id]) || 0 }))
    .filter((line) => line.quantity > 0);
  const tooMany = open.some(
    (line) => (Number(quantities[line.id]) || 0) > line.quantity - line.received_quantity,
  );
  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title={`Receive ${order.po_number}`}
      description="Count what came in. It goes into this branch's stock, and jobs waiting for these parts are reserved first."
      size="lg"
      submitLabel="Receive"
      pending={receive.isPending}
      submitDisabled={lines.length === 0 || tooMany}
      onSubmit={(event) => {
        event.preventDefault();
        receive.mutate({
          orderId: order.id,
          version: order.version,
          lines,
          note: note.trim() || null,
        });
      }}
    >
      <FormDialogSection title="Came in" columns={1}>
        {open.map((line) => (
          <div key={line.id} className="flex items-center justify-between gap-3 text-sm">
            <span>
              {line.name}
              <span className="block text-xs text-muted-foreground">
                {line.quantity - line.received_quantity} still to come
              </span>
            </span>
            <Input
              type="number"
              min={0}
              max={line.quantity - line.received_quantity}
              className="h-8 w-24 text-xs"
              aria-label={`Received of ${line.name}`}
              value={quantities[line.id] ?? '0'}
              onChange={(event) =>
                setQuantities((current) => ({ ...current, [line.id]: event.target.value }))
              }
            />
          </div>
        ))}
        <FormDialogField label="Supplier invoice / note" optional>
          <Input value={note} maxLength={500} onChange={(event) => setNote(event.target.value)} />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

// ------------------------------------------------------------------ suppliers
function SuppliersTab({ isLead }: { isLead: boolean }) {
  const session = useWorkspaceSession();
  const [includeInactive, setIncludeInactive] = useState(false);
  const [editing, setEditing] = useState<Supplier | 'new' | null>(null);
  const suppliers = useQuery({
    queryKey: ['accessories', 'suppliers', ...workspaceQueryScope(session), includeInactive],
    queryFn: ({ signal }) => fetchAccessorySuppliers(includeInactive, signal),
    retry: retryRpcRead,
  });
  if (suppliers.isPending) return <Skeleton className="h-72 rounded-xl" />;
  if (suppliers.isError || !suppliers.data)
    return (
      <ErrorState
        title="Suppliers could not be loaded"
        reference="GDM-ACCESSORY-SUPPLIERS"
        onRetry={() => void suppliers.refetch()}
        retrying={suppliers.isFetching}
      />
    );
  return (
    <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
      <CardContent className="p-0">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b p-4">
          <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <Checkbox
              checked={includeInactive}
              onCheckedChange={(checked) => setIncludeInactive(checked === true)}
            />
            Show switched-off suppliers
          </label>
          {isLead ? (
            <Button size="sm" onClick={() => setEditing('new')}>
              <Plus className="size-3.5" />
              Add supplier
            </Button>
          ) : null}
        </div>
        {suppliers.data.rows.length === 0 ? (
          <div className="m-4 rounded-md border border-dashed p-10 text-center text-sm text-muted-foreground">
            {isLead
              ? 'No suppliers yet. Add the OEM distributor and local vendors you buy from.'
              : 'No suppliers yet. The Accessories Manager adds them.'}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Supplier</TableHead>
                  <TableHead>Contact</TableHead>
                  <TableHead>GSTIN</TableHead>
                  <TableHead className="text-right">Lead days</TableHead>
                  <TableHead className="text-right">Open orders</TableHead>
                  <TableHead>Last order</TableHead>
                  {isLead ? <TableHead className="w-16" /> : null}
                </TableRow>
              </TableHeader>
              <TableBody>
                {suppliers.data.rows.map((supplier) => (
                  <TableRow
                    key={supplier.id}
                    className={cn('hover:bg-slate-50/80', !supplier.active && 'opacity-55')}
                  >
                    <TableCell className="text-xs font-medium text-heading">
                      {supplier.name}
                      {!supplier.active ? (
                        <Badge variant="secondary" className="ml-2 rounded px-1.5 py-0 text-[10px]">
                          Off
                        </Badge>
                      ) : null}
                    </TableCell>
                    <TableCell className="text-xs">
                      {supplier.contact_name ?? '—'}
                      <span className="block text-[11px] text-muted-foreground">
                        {[supplier.phone, supplier.email].filter(Boolean).join(' · ')}
                      </span>
                    </TableCell>
                    <TableCell className="text-xs">{supplier.gstin ?? '—'}</TableCell>
                    <TableCell className="text-right text-xs tabular-nums">
                      {supplier.lead_days}
                    </TableCell>
                    <TableCell className="text-right text-xs tabular-nums">
                      {supplier.open_orders}
                    </TableCell>
                    <TableCell className="text-xs">
                      {supplier.last_order_at ? dateOnly(supplier.last_order_at) : '—'}
                    </TableCell>
                    {isLead ? (
                      <TableCell>
                        <Button size="sm" variant="ghost" onClick={() => setEditing(supplier)}>
                          Edit
                        </Button>
                      </TableCell>
                    ) : null}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
      {editing ? (
        <SupplierDialog
          supplier={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </Card>
  );
}

function SupplierDialog({ supplier, onClose }: { supplier: Supplier | null; onClose: () => void }) {
  const [name, setName] = useState(supplier?.name ?? '');
  const [gstin, setGstin] = useState(supplier?.gstin ?? '');
  const [contact, setContact] = useState(supplier?.contact_name ?? '');
  const [phone, setPhone] = useState(supplier?.phone ?? '');
  const [email, setEmail] = useState(supplier?.email ?? '');
  const [leadDays, setLeadDays] = useState(String(supplier?.lead_days ?? 7));
  const [active, setActive] = useState(supplier?.active ?? true);
  const save = useAccessoriesAction(saveAccessorySupplier, 'Supplier saved', onClose);
  const days = Number(leadDays);
  const gstinOk =
    gstin.trim() === '' ||
    /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/.test(gstin.trim().toUpperCase());
  const valid =
    name.trim().length >= 2 &&
    Number.isInteger(days) &&
    days >= 0 &&
    days <= 120 &&
    gstinOk &&
    (email.trim() === '' || /^\S+@\S+\.\S+$/.test(email.trim()));
  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title={supplier ? `Edit ${supplier.name}` : 'Add supplier'}
      size="md"
      submitLabel="Save supplier"
      pending={save.isPending}
      submitDisabled={!valid}
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({
          supplierId: supplier?.id ?? null,
          version: supplier?.version ?? null,
          supplier: {
            name: name.trim(),
            gstin: gstin.trim().toUpperCase() || null,
            contact_name: contact.trim() || null,
            phone: phone.trim() || null,
            email: email.trim() || null,
            lead_days: days,
            active,
          },
        });
      }}
    >
      <FormDialogSection title="Supplier" columns={2}>
        <FormDialogField label="Name" required className="sm:col-span-2">
          <Input value={name} maxLength={160} onChange={(event) => setName(event.target.value)} />
        </FormDialogField>
        <FormDialogField
          label="GSTIN"
          optional
          hint={
            gstin.trim() && !gstinOk
              ? 'Not a valid GSTIN. Correct it or leave it empty.'
              : undefined
          }
        >
          <Input value={gstin} maxLength={15} onChange={(event) => setGstin(event.target.value)} />
        </FormDialogField>
        <FormDialogField label="Days to deliver" required>
          <Input
            type="number"
            min={0}
            max={120}
            value={leadDays}
            onChange={(event) => setLeadDays(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Contact person" optional>
          <Input
            value={contact}
            maxLength={120}
            onChange={(event) => setContact(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Phone" optional>
          <Input value={phone} maxLength={20} onChange={(event) => setPhone(event.target.value)} />
        </FormDialogField>
        <FormDialogField label="Email" optional className="sm:col-span-2">
          <Input value={email} maxLength={160} onChange={(event) => setEmail(event.target.value)} />
        </FormDialogField>
        <FormDialogCheckbox
          checked={active}
          onCheckedChange={setActive}
          label="Active"
          description="Switched-off suppliers cannot get new orders."
        />
      </FormDialogSection>
    </FormDialog>
  );
}
