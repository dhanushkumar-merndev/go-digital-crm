'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  BadgeCheck,
  CalendarDays,
  IndianRupee,
  Plus,
  ReceiptText,
  Search,
  ShoppingBag,
  Trash2,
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
import { KpiGrid, kpiGridColumns } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { TablePagination } from '@/components/shared/table-pagination';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { DatePickerInput } from '@/components/ui/date-picker-input';
import { istToday } from '@/components/ui/day-picker';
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
import { Textarea } from '@/components/ui/textarea';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { Metric, PageSpec } from '@/lib/domain';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import {
  cancelCounterSale,
  createCounterSale,
  decideCounterSale,
  fetchAccessoriesSettings,
  fetchAccessoryPicker,
  fetchCounterSale,
  fetchCounterSales,
  paymentModeLabels,
  paymentModes,
  rupees,
  saleViewLabels,
  saleViews,
  searchAccessoryCustomers,
  type CustomerHit,
  type PaymentMode,
  type SaleDetail,
  type SaleView,
} from './accessories-api';
import { AccessoryJobSheet } from './accessories-job-sheet';
import {
  accessoryEventLabel,
  dateOnly,
  dateTime,
  discountPercent,
  InfoItem,
  JobStageBadge,
  newRequestId,
  SaleStatusBadge,
  SectionCard,
  TextDialog,
  useAccessoriesAction,
} from './accessories-shared';

// Counter Sales (owner plan 2026-12-17): accessories sold over the counter after delivery, to a
// customer on file or a walk-in. Items come out of the branch's stock. The bill itself is made in
// the dealer's DMS; the CRM keeps its number, the payment and, when the customer wants it fitted,
// opens a fitting job. A discount above the Executive's limit waits for the Manager.

type Query = { view: SaleView; branchId: string; search: string; page: number; pageSize: number };

function parseQuery(params: URLSearchParams): Query {
  const view = params.get('view') ?? '';
  const size = Number(params.get('size'));
  return {
    view: (saleViews as readonly string[]).includes(view) ? (view as SaleView) : 'TODAY',
    branchId: params.get('branch') ?? '',
    search: params.get('q') ?? '',
    page: Math.max(1, Number(params.get('page')) || 1),
    pageSize: size === 50 || size === 100 ? size : 25,
  };
}

function toQueryString(query: Query, saleId: string | null) {
  const params = new URLSearchParams();
  params.set('view', query.view);
  if (query.branchId) params.set('branch', query.branchId);
  if (query.search) params.set('q', query.search);
  if (query.page > 1) params.set('page', String(query.page));
  if (query.pageSize !== 25) params.set('size', String(query.pageSize));
  if (saleId) params.set('sale', saleId);
  return params.toString();
}

const emptyText: Record<SaleView, string> = {
  TODAY: 'Nothing sold at the counter today.',
  MONTH: 'Nothing sold at the counter this month.',
  PENDING: 'No sale is waiting for a discount approval.',
  CANCELLED: 'No sale was cancelled.',
  ALL: 'No counter sales match these filters.',
};

export function AccessoryCounterSales({ spec, role }: { spec: PageSpec; role: string }) {
  const session = useWorkspaceSession();
  const scope = workspaceQueryScope(session);
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [query, setQuery] = useState(() => parseQuery(new URLSearchParams(searchParams)));
  const [openSaleId, setOpenSaleId] = useState<string | null>(searchParams.get('sale'));
  const [openJobId, setOpenJobId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [searchText, setSearchText] = useState(query.search);
  const search = useDebouncedValue(searchText, 300);
  const effective = { ...query, search, page: search === query.search ? query.page : 1 };

  const page = useQuery({
    queryKey: ['accessories', 'sales', ...scope, effective],
    queryFn: ({ signal }) => fetchCounterSales(effective, signal),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const sync = (next: Query, saleId: string | null) =>
    replaceQueryString(pathname, toQueryString(next, saleId));
  const change = (next: Partial<Query>) => {
    const updated = { ...effective, page: 1, ...next };
    setQuery(updated);
    sync(updated, openSaleId);
  };
  const openSale = (saleId: string | null) => {
    setOpenSaleId(saleId);
    sync(effective, saleId);
  };

  const filtersOn = Boolean(searchText || query.branchId);
  const header = (
    <PageHeader
      spec={{ ...spec, primaryAction: undefined }}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          {filtersOn ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setSearchText('');
                change({ branchId: '', search: '' });
              }}
            >
              Clear filters
            </Button>
          ) : null}
          <Button size="sm" onClick={() => setCreating(true)} disabled={!page.data}>
            <Plus className="size-3.5" />
            New counter sale
          </Button>
        </div>
      }
    />
  );
  if (page.isPending)
    return (
      <PageShell>
        {header}
        <Skeleton className="h-10 rounded-lg" />
        <div className={cn('grid gap-2.5', kpiGridColumns(4))}>
          {Array.from({ length: 4 }, (_, index) => (
            <Skeleton key={index} className="h-[118px] rounded-xl" />
          ))}
        </div>
        <Skeleton className="h-96 rounded-xl" />
      </PageShell>
    );
  if (page.isError || !page.data)
    return (
      <PageShell>
        {header}
        <ErrorState
          title="Counter sales could not be loaded"
          description="Try again. If it keeps failing, your Accessories permission or branch may have changed."
          reference="GDM-ACCESSORY-SALES"
          onRetry={() => void page.refetch()}
          retrying={page.isFetching}
        />
      </PageShell>
    );

  const data = page.data;
  const k = data.kpis;
  const metrics: Metric[] = [
    {
      label: 'Sold today',
      value: rupees(k.today_value),
      icon: IndianRupee,
      tone: 'bg-emerald-50 text-emerald-700',
      href: `/${role}/counter-sales?view=TODAY`,
    },
    {
      label: 'This month',
      value: rupees(k.month_value),
      helper: `${k.month_count} ${k.month_count === 1 ? 'sale' : 'sales'}`,
      icon: CalendarDays,
      tone: 'bg-blue-50 text-blue-700',
      href: `/${role}/counter-sales?view=MONTH`,
    },
    {
      label: 'Average bill',
      value: rupees(k.average_bill),
      helper: 'This month',
      icon: ReceiptText,
      tone: 'bg-violet-50 text-violet-700',
    },
    {
      label: 'Waiting approval',
      value: String(k.pending),
      helper: 'Discount above the limit',
      icon: BadgeCheck,
      tone: k.pending > 0 ? 'bg-amber-50 text-amber-700' : 'bg-slate-50 text-slate-600',
      href: `/${role}/counter-sales?view=PENDING`,
    },
  ];

  return (
    <PageShell>
      {header}
      <UnderlineTabs
        ariaLabel="Counter sale lists"
        value={query.view}
        onValueChange={(view) => change({ view: view as SaleView })}
        tabs={saleViews.map((view) => ({
          value: view,
          label: saleViewLabels[view],
          count: data.view_counts[view] ?? 0,
        }))}
      />
      <KpiGrid metrics={metrics} />

      <Card className="sales-consultant-list-card border-slate-200/90 shadow-none">
        <CardContent className="p-4">
          <div
            className={cn(
              'grid grid-cols-1 items-end gap-3 sm:grid-cols-2',
              data.branches.length > 1 ? 'xl:grid-cols-[2fr_1fr]' : '',
            )}
          >
            <label className="grid min-w-0 gap-1.5 text-xs font-medium text-label">
              Search
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="h-9 bg-white pr-8 pl-8 text-xs"
                  placeholder="Sale, customer, phone, DMS bill"
                  value={searchText}
                  onChange={(event) => setSearchText(event.target.value)}
                />
                {searchText ? (
                  <button
                    type="button"
                    aria-label="Clear search"
                    onClick={() => setSearchText('')}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                  >
                    <X className="size-3.5" />
                  </button>
                ) : null}
              </div>
            </label>
            {data.branches.length > 1 ? (
              <label className="grid min-w-0 gap-1.5 text-xs font-medium text-label">
                Branch
                <Select
                  value={query.branchId || 'all'}
                  onValueChange={(value) => change({ branchId: value === 'all' ? '' : value })}
                >
                  <SelectTrigger
                    className="h-9 w-full bg-white text-xs [&>span]:truncate"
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
              </label>
            ) : null}
          </div>
        </CardContent>
      </Card>

      <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
        <CardContent className="p-0">
          {data.rows.length === 0 ? (
            <div className="m-4 rounded-md border border-dashed p-10 text-center text-sm text-muted-foreground">
              {emptyText[query.view]}
            </div>
          ) : (
            <div className={cn('overflow-x-auto', page.isFetching && 'opacity-70')}>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Sale</TableHead>
                    <TableHead>Customer</TableHead>
                    <TableHead>Items</TableHead>
                    <TableHead className="text-right">Bill</TableHead>
                    <TableHead>Payment</TableHead>
                    <TableHead>Fitting</TableHead>
                    <TableHead>Status</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.rows.map((row) => (
                    <TableRow
                      key={row.id}
                      className="cursor-pointer hover:bg-slate-50/80"
                      onClick={() => openSale(row.id)}
                    >
                      <TableCell>
                        <span className="block font-medium text-heading">{row.sale_number}</span>
                        <span className="block text-[11px] text-muted-foreground">
                          {dateTime(row.sold_at)}
                          {data.branches.length > 1 && row.branch_name
                            ? ` · ${row.branch_name}`
                            : ''}
                        </span>
                      </TableCell>
                      <TableCell className="max-w-44">
                        <span className="block truncate text-heading">
                          {row.customer_name ?? 'Walk-in'}
                        </span>
                        <span className="block text-[11px] text-muted-foreground">
                          {row.customer_phone ?? '—'}
                          {row.walk_in ? ' · walk-in' : ''}
                        </span>
                      </TableCell>
                      <TableCell className="max-w-56 text-xs">
                        <span className="block truncate" title={row.items ?? ''}>
                          {row.items ?? '—'}
                        </span>
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-right text-xs tabular-nums">
                        {rupees(row.total)}
                        {row.discount > 0 ? (
                          <span className="block text-[11px] text-muted-foreground">
                            {rupees(row.discount)} off
                          </span>
                        ) : null}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-xs">
                        {paymentModeLabels[row.payment_mode]}
                        <span className="block text-[11px] text-muted-foreground">
                          {row.dms_bill_number ? `DMS ${row.dms_bill_number}` : 'No DMS bill no.'}
                        </span>
                      </TableCell>
                      <TableCell className="text-xs">
                        {row.job ? (
                          <JobStageBadge stage={row.job.stage} />
                        ) : (
                          <span className="text-muted-foreground">Not needed</span>
                        )}
                      </TableCell>
                      <TableCell>
                        <SaleStatusBadge status={row.status} />
                        <span className="block text-[11px] text-muted-foreground">
                          {row.sold_by_name ?? ''}
                        </span>
                      </TableCell>
                    </TableRow>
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

      {creating ? (
        <NewSaleDialog
          branches={data.branches}
          defaultBranch={query.branchId || (data.branches.length === 1 ? data.branches[0].id : '')}
          isLead={data.is_lead}
          onClose={() => setCreating(false)}
          onCreated={(id) => {
            setCreating(false);
            openSale(id);
          }}
        />
      ) : null}
      <SaleSheet
        saleId={openSaleId}
        onClose={() => openSale(null)}
        onOpenJob={(jobId) => {
          openSale(null);
          setOpenJobId(jobId);
        }}
      />
      <AccessoryJobSheet jobId={openJobId} onClose={() => setOpenJobId(null)} />
    </PageShell>
  );
}

// ------------------------------------------------------------------ new sale
type Line = { accessory_id: string; name: string; mrp: number; quantity: string; price: string };

function NewSaleDialog({
  branches,
  defaultBranch,
  isLead,
  onClose,
  onCreated,
}: {
  branches: Array<{ id: string; name: string }>;
  defaultBranch: string;
  isLead: boolean;
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const [branchId, setBranchId] = useState(defaultBranch);
  const [customer, setCustomer] = useState<CustomerHit | null>(null);
  const [walkIn, setWalkIn] = useState(false);
  const [walkInName, setWalkInName] = useState('');
  const [walkInPhone, setWalkInPhone] = useState('');
  const [customerText, setCustomerText] = useState('');
  const customerSearch = useDebouncedValue(customerText, 300);
  const [itemText, setItemText] = useState('');
  const itemSearch = useDebouncedValue(itemText, 300);
  const [lines, setLines] = useState<Line[]>([]);
  const [paymentMode, setPaymentMode] = useState<PaymentMode>('UPI');
  const [paymentReference, setPaymentReference] = useState('');
  const [dmsBill, setDmsBill] = useState('');
  const [needsFitting, setNeedsFitting] = useState(false);
  const [fittingOn, setFittingOn] = useState(istToday());
  const [note, setNote] = useState('');
  const [requestId] = useState(newRequestId);

  const customers = useQuery({
    queryKey: ['accessories', 'customer-search', customerSearch],
    queryFn: ({ signal }) => searchAccessoryCustomers(customerSearch, signal),
    enabled: !walkIn && !customer && customerSearch.trim().length >= 3,
  });
  const items = useQuery({
    queryKey: ['accessories', 'picker', null, branchId, itemSearch],
    queryFn: ({ signal }) =>
      fetchAccessoryPicker({ model: null, modelId: null, branchId, search: itemSearch }, signal),
    enabled: Boolean(branchId),
  });
  const settings = useQuery({
    queryKey: ['accessories', 'settings'],
    queryFn: ({ signal }) => fetchAccessoriesSettings(signal),
    staleTime: 5 * 60_000,
  });
  const create = useAccessoriesAction(
    createCounterSale,
    (_input, result) =>
      result.status === 'PENDING_APPROVAL'
        ? `${result.sale_number} saved; the discount waits for the Manager`
        : `${result.sale_number} sold`,
    (result) => onCreated(result.id),
  );

  const mrpTotal = lines.reduce((sum, line) => sum + line.mrp * (Number(line.quantity) || 0), 0);
  const total = lines.reduce(
    (sum, line) => sum + (Number(line.price) || 0) * (Number(line.quantity) || 0),
    0,
  );
  const off = discountPercent(mrpTotal, total);
  const limit = settings.data?.executive_discount_limit_pct ?? 10;
  const needsApproval = !isLead && off !== null && off > limit;
  const linesValid =
    lines.length > 0 &&
    lines.every((line) => {
      const qty = Number(line.quantity);
      const price = Number(line.price);
      return Number.isInteger(qty) && qty >= 1 && qty <= 50 && price > 0 && price <= line.mrp;
    });
  const customerValid = walkIn
    ? walkInName.trim().length >= 2 &&
      /^[6-9]\d{9}$/.test(walkInPhone.replace(/\D/g, '').slice(-10))
    : Boolean(customer);
  const valid = Boolean(branchId) && linesValid && customerValid && (!needsFitting || fittingOn);

  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title="New counter sale"
      description="Items come out of this branch's stock. Make the bill in the DMS and note its number here."
      size="xl"
      submitLabel={needsApproval ? 'Save and ask the Manager' : `Sell for ${rupees(total)}`}
      pending={create.isPending}
      submitDisabled={!valid}
      onSubmit={(event) => {
        event.preventDefault();
        create.mutate({
          branchId,
          customerId: walkIn ? null : (customer?.id ?? null),
          walkInName: walkIn ? walkInName.trim() : null,
          walkInPhone: walkIn ? walkInPhone.replace(/\D/g, '').slice(-10) : null,
          lines: lines.map((line) => ({
            accessory_id: line.accessory_id,
            quantity: Number(line.quantity),
            unit_price: Number(line.price),
          })),
          paymentMode,
          paymentReference: paymentReference.trim() || null,
          dmsBillNumber: dmsBill.trim() || null,
          needsFitting,
          fittingOn: needsFitting ? fittingOn : null,
          note: note.trim() || null,
          requestId,
        });
      }}
    >
      <FormDialogSection title="Customer" columns={2}>
        {branches.length > 1 ? (
          <FormDialogField label="Branch" required>
            <Select
              value={branchId}
              onValueChange={(value) => {
                setBranchId(String(value));
                setLines([]);
              }}
            >
              <SelectTrigger className="w-full [&>span]:truncate" aria-label="Branch">
                <SelectValue placeholder="Pick the branch" />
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
        ) : null}
        <FormDialogCheckbox
          checked={walkIn}
          onCheckedChange={(checked) => {
            setWalkIn(checked);
            setCustomer(null);
          }}
          label="Walk-in, not a customer on file"
          description="Give their name and mobile number instead."
        />
        {walkIn ? (
          <>
            <FormDialogField label="Name" required>
              <Input
                value={walkInName}
                maxLength={120}
                onChange={(event) => setWalkInName(event.target.value)}
              />
            </FormDialogField>
            <FormDialogField label="Mobile" required>
              <Input
                value={walkInPhone}
                inputMode="tel"
                maxLength={14}
                onChange={(event) => setWalkInPhone(event.target.value)}
                placeholder="10-digit mobile"
              />
            </FormDialogField>
          </>
        ) : customer ? (
          <div className="flex items-center justify-between gap-3 rounded-lg border bg-slate-50 px-3 py-2 text-sm sm:col-span-2">
            <span>
              <span className="font-medium text-heading">{customer.name}</span>
              <span className="block text-xs text-muted-foreground">
                {customer.phone ?? '—'}
                {customer.last_booking ? ` · ${customer.last_booking}` : ''}
              </span>
            </span>
            <Button type="button" variant="ghost" size="sm" onClick={() => setCustomer(null)}>
              Change
            </Button>
          </div>
        ) : (
          <div className="grid gap-1.5 sm:col-span-2">
            <Input
              value={customerText}
              onChange={(event) => setCustomerText(event.target.value)}
              placeholder="Search by mobile number or name (3+ characters)"
              aria-label="Search customer"
            />
            {(customers.data ?? []).length > 0 ? (
              <div className="max-h-40 overflow-y-auto rounded-lg border">
                {(customers.data ?? []).map((hit) => (
                  <button
                    type="button"
                    key={hit.id}
                    onClick={() => setCustomer(hit)}
                    className="flex w-full items-center justify-between gap-3 border-b px-3 py-2 text-left text-xs last:border-b-0 hover:bg-slate-50"
                  >
                    <span className="font-medium text-heading">{hit.name}</span>
                    <span className="text-muted-foreground">
                      {hit.phone ?? '—'}
                      {hit.last_booking ? ` · ${hit.last_booking}` : ''}
                    </span>
                  </button>
                ))}
              </div>
            ) : customerSearch.trim().length >= 3 && customers.isSuccess ? (
              <p className="text-[11px] text-muted-foreground">
                No customer found. Tick “Walk-in” to sell to someone new.
              </p>
            ) : null}
          </div>
        )}
      </FormDialogSection>

      <FormDialogSection title="Items" columns={1}>
        <Input
          value={itemText}
          onChange={(event) => setItemText(event.target.value)}
          placeholder={branchId ? 'Search items by name or part number' : 'Pick the branch first'}
          disabled={!branchId}
          aria-label="Search items"
        />
        {branchId ? (
          <div className="max-h-40 overflow-y-auto rounded-lg border">
            {(items.data?.items ?? [])
              .filter((item) => !lines.some((line) => line.accessory_id === item.id))
              .slice(0, 30)
              .map((item) => (
                <button
                  type="button"
                  key={item.id}
                  disabled={item.available < 1}
                  onClick={() =>
                    setLines((current) => [
                      ...current,
                      {
                        accessory_id: item.id,
                        name: item.name,
                        mrp: item.price,
                        quantity: '1',
                        price: String(item.price),
                      },
                    ])
                  }
                  className="flex w-full items-center justify-between gap-3 border-b px-3 py-2 text-left text-xs last:border-b-0 hover:bg-slate-50 disabled:opacity-50"
                >
                  <span className="min-w-0">
                    <span className="block truncate font-medium text-heading">{item.name}</span>
                    <span className="block text-[11px] text-muted-foreground">
                      {item.part_number} ·{' '}
                      {item.available > 0 ? `${item.available} in stock` : 'Out of stock'}
                    </span>
                  </span>
                  <span className="shrink-0 tabular-nums">{rupees(item.price)}</span>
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
                  <TableHead className="w-20">Qty</TableHead>
                  <TableHead className="w-32">Price each</TableHead>
                  <TableHead className="text-right">Amount</TableHead>
                  <TableHead className="w-10" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {lines.map((line, index) => (
                  <TableRow key={line.accessory_id}>
                    <TableCell className="text-xs">
                      {line.name}
                      <span className="block text-[11px] text-muted-foreground">
                        MRP {rupees(line.mrp)}
                      </span>
                    </TableCell>
                    <TableCell>
                      <Input
                        type="number"
                        min={1}
                        max={50}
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
                        min={1}
                        max={line.mrp}
                        className="h-8 text-xs"
                        value={line.price}
                        aria-label={`Price of ${line.name}`}
                        onChange={(event) =>
                          setLines((current) =>
                            current.map((item, at) =>
                              at === index ? { ...item, price: event.target.value } : item,
                            ),
                          )
                        }
                      />
                    </TableCell>
                    <TableCell className="text-right text-xs tabular-nums">
                      {rupees((Number(line.price) || 0) * (Number(line.quantity) || 0))}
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
            <div className="flex flex-wrap items-center justify-end gap-4 border-t bg-slate-50 px-3 py-2 text-xs">
              <span className="text-muted-foreground">MRP {rupees(mrpTotal)}</span>
              {off ? (
                <span className={needsApproval ? 'text-amber-700' : 'text-muted-foreground'}>
                  {off}% off{needsApproval ? ` · above ${limit}%, the Manager approves` : ''}
                </span>
              ) : null}
              <span className="font-semibold text-heading">Bill {rupees(total)}</span>
            </div>
          </div>
        ) : null}
      </FormDialogSection>

      <FormDialogSection title="Payment and fitting" columns={2}>
        <FormDialogField label="Paid by" required>
          <Select
            value={paymentMode}
            onValueChange={(value) => setPaymentMode(value as PaymentMode)}
          >
            <SelectTrigger className="w-full [&>span]:truncate" aria-label="Payment mode">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {paymentModes.map((mode) => (
                <SelectItem key={mode} value={mode}>
                  {paymentModeLabels[mode]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="Payment reference" optional hint="UPI / card / cheque reference">
          <Input
            value={paymentReference}
            maxLength={80}
            onChange={(event) => setPaymentReference(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="DMS bill number" optional hint="The bill is made in the DMS">
          <Input
            value={dmsBill}
            maxLength={60}
            onChange={(event) => setDmsBill(event.target.value)}
          />
        </FormDialogField>
        <FormDialogCheckbox
          checked={needsFitting}
          onCheckedChange={setNeedsFitting}
          label="Fit it on the car"
          description="Opens a fitting job on the desk for the day you pick."
        />
        {needsFitting ? (
          <FormDialogField label="Fit on" required>
            <DatePickerInput
              value={fittingOn}
              min={istToday()}
              onChange={setFittingOn}
              clearable={false}
            />
          </FormDialogField>
        ) : null}
        <FormDialogField label="Note" optional className="sm:col-span-2">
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

// ------------------------------------------------------------------ sale sheet
function SaleSheet({
  saleId,
  onClose,
  onOpenJob,
}: {
  saleId: string | null;
  onClose: () => void;
  onOpenJob: (jobId: string) => void;
}) {
  const detail = useQuery({
    queryKey: ['accessories', 'sale', saleId],
    queryFn: ({ signal }) => fetchCounterSale(saleId!, signal),
    enabled: Boolean(saleId),
    retry: retryRpcRead,
  });
  return (
    <Sheet open={Boolean(saleId)} onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right" className="flex w-full flex-col gap-0 p-0 sm:max-w-2xl">
        {detail.data && detail.data.id === saleId ? (
          <SaleBody
            key={detail.data.id}
            sale={detail.data}
            onClose={onClose}
            onOpenJob={onOpenJob}
          />
        ) : detail.isError ? (
          <>
            <SheetHeader className="border-b px-6 py-4 pr-12">
              <SheetTitle>Counter sale</SheetTitle>
              <SheetDescription>Could not be opened</SheetDescription>
            </SheetHeader>
            <div className="px-6 py-5">
              <ErrorState
                title="This sale could not be opened"
                description="It may be in a branch you no longer cover. Refresh the list."
                reference="GDM-ACCESSORY-SALE"
                onRetry={() => void detail.refetch()}
                retrying={detail.isFetching}
              />
            </div>
          </>
        ) : (
          <>
            <SheetHeader className="border-b px-6 py-4 pr-12">
              <SheetTitle>Counter sale</SheetTitle>
              <SheetDescription>Loading…</SheetDescription>
            </SheetHeader>
            <div className="space-y-3 px-6 py-5">
              <Skeleton className="h-20 rounded-xl" />
              <Skeleton className="h-48 rounded-xl" />
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

function SaleBody({
  sale,
  onClose,
  onOpenJob,
}: {
  sale: SaleDetail;
  onClose: () => void;
  onOpenJob: (jobId: string) => void;
}) {
  const [dialog, setDialog] = useState<'approve' | 'decline' | 'cancel' | null>(null);
  const decide = useAccessoriesAction(
    decideCounterSale,
    (input) => (input.approve ? 'Discount approved; sold' : 'Sale declined'),
    () => setDialog(null),
  );
  const cancel = useAccessoriesAction(cancelCounterSale, 'Sale cancelled; stock put back', () =>
    setDialog(null),
  );
  return (
    <>
      <SheetHeader className="border-b px-6 py-4 pr-12">
        <div className="flex flex-wrap items-center gap-2">
          <SheetTitle>{sale.sale_number}</SheetTitle>
          <SaleStatusBadge status={sale.status} />
        </div>
        <SheetDescription>
          {sale.customer?.name ?? sale.walk_in_name ?? 'Walk-in'} · {sale.branch_name} · sold by{' '}
          {sale.sold_by_name ?? '—'}, {dateTime(sale.sold_at)}
        </SheetDescription>
      </SheetHeader>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto bg-slate-50/40 px-6 py-5">
        <SectionCard title="Items">
          <div className="-mx-4 overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-4">Item</TableHead>
                  <TableHead className="text-right">Qty</TableHead>
                  <TableHead className="text-right">Price</TableHead>
                  <TableHead className="pr-4 text-right">Amount</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {sale.lines.map((line) => (
                  <TableRow key={line.id}>
                    <TableCell className="pl-4 text-xs">
                      {line.name}
                      <span className="block text-[11px] text-muted-foreground">
                        {line.part_number}
                      </span>
                    </TableCell>
                    <TableCell className="text-right text-xs tabular-nums">
                      {line.quantity}
                    </TableCell>
                    <TableCell className="text-right text-xs tabular-nums">
                      {rupees(line.unit_price)}
                      {line.unit_price < line.mrp ? (
                        <span className="block text-[11px] text-muted-foreground">
                          MRP {rupees(line.mrp)}
                        </span>
                      ) : null}
                    </TableCell>
                    <TableCell className="pr-4 text-right text-xs tabular-nums">
                      {rupees(line.line_total)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <div className="mt-3 grid gap-3 sm:grid-cols-3">
            <InfoItem label="MRP">{rupees(sale.mrp_total)}</InfoItem>
            <InfoItem label="Discount">
              {rupees(sale.discount)} ({sale.discount_pct}%)
            </InfoItem>
            <InfoItem label="Bill">{rupees(sale.total)}</InfoItem>
          </div>
        </SectionCard>
        <SectionCard title="Payment">
          <div className="grid gap-3 sm:grid-cols-3">
            <InfoItem label="Paid by">{paymentModeLabels[sale.payment_mode]}</InfoItem>
            <InfoItem label="Reference">{sale.payment_reference ?? '—'}</InfoItem>
            <InfoItem label="DMS bill">{sale.dms_bill_number ?? '—'}</InfoItem>
            <InfoItem label="Customer">
              {sale.customer?.name ?? sale.walk_in_name ?? 'Walk-in'}
              <span className="block text-xs text-muted-foreground">
                {sale.customer?.phone ?? sale.walk_in_phone ?? ''}
              </span>
            </InfoItem>
            {sale.approved_by_name ? (
              <InfoItem label="Discount approved by">
                {sale.approved_by_name}, {dateTime(sale.approved_at)}
              </InfoItem>
            ) : null}
            {sale.cancelled_at ? (
              <InfoItem label="Cancelled">
                {sale.cancelled_by_name}, {dateTime(sale.cancelled_at)}
                <span className="block text-xs text-muted-foreground">{sale.cancel_reason}</span>
              </InfoItem>
            ) : null}
          </div>
          {sale.note ? <p className="mt-3 text-xs text-slate-700">{sale.note}</p> : null}
        </SectionCard>
        <SectionCard title="Fitting">
          {sale.job ? (
            <div className="flex items-center justify-between gap-3 text-sm">
              <span className="flex items-center gap-2">
                {sale.job.job_number} <JobStageBadge stage={sale.job.stage} />
                {sale.fitting_on ? (
                  <span className="text-xs text-muted-foreground">
                    on {dateOnly(sale.fitting_on)}
                  </span>
                ) : null}
              </span>
              <Button size="sm" variant="outline" onClick={() => onOpenJob(sale.job!.id)}>
                Open job
              </Button>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              {sale.needs_fitting ? 'Opens when the sale is approved.' : 'Taken away, not fitted.'}
            </p>
          )}
        </SectionCard>
        <SectionCard title="Timeline">
          <ol className="space-y-2.5">
            {sale.events.map((event) => (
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
        {sale.is_lead && sale.status === 'PENDING_APPROVAL' ? (
          <>
            <Button variant="outline" onClick={() => setDialog('decline')}>
              Decline
            </Button>
            <Button onClick={() => setDialog('approve')}>
              <BadgeCheck className="size-4" />
              Approve discount
            </Button>
          </>
        ) : null}
        {sale.is_lead && sale.status === 'COMPLETED' ? (
          <Button
            variant="outline"
            className="text-destructive"
            onClick={() => setDialog('cancel')}
          >
            <XCircle className="size-4" />
            Cancel sale…
          </Button>
        ) : null}
        <Button variant="ghost" onClick={onClose}>
          Close
        </Button>
      </SheetFooter>
      {dialog === 'approve' ? (
        <FormDialog
          open
          onOpenChange={(value) => !value && setDialog(null)}
          title={`Approve ${sale.sale_number}`}
          description={`${sale.discount_pct}% off MRP (${rupees(sale.discount)}). The items leave stock and the sale is complete.`}
          size="md"
          submitLabel="Approve"
          pending={decide.isPending}
          onSubmit={(event) => {
            event.preventDefault();
            decide.mutate({ saleId: sale.id, version: sale.version, approve: true, note: null });
          }}
        >
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <ShoppingBag className="size-4" />
            Bill {rupees(sale.total)}
          </p>
        </FormDialog>
      ) : null}
      {dialog === 'decline' || dialog === 'cancel' ? (
        <TextDialog
          title={
            dialog === 'decline' ? `Decline ${sale.sale_number}` : `Cancel ${sale.sale_number}`
          }
          description={
            dialog === 'decline'
              ? 'Nothing leaves stock. The person who made it is told why.'
              : 'The items go back to stock and any fitting job is cancelled. Refund the customer in the DMS.'
          }
          label="Reason"
          submitLabel={dialog === 'decline' ? 'Decline' : 'Cancel sale'}
          destructive
          minLength={dialog === 'decline' ? 3 : 5}
          pending={decide.isPending || cancel.isPending}
          onClose={() => setDialog(null)}
          onSubmit={(text) =>
            dialog === 'decline'
              ? decide.mutate({
                  saleId: sale.id,
                  version: sale.version,
                  approve: false,
                  note: text,
                })
              : cancel.mutate({ saleId: sale.id, version: sale.version, reason: text })
          }
        />
      ) : null}
    </>
  );
}
