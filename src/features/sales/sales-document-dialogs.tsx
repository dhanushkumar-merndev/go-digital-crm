'use client';

import { performanceToday } from '@/lib/performance-date-range';
import { useMutation, useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { useRef, useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { DatePickerInput } from '@/components/ui/date-picker-input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { SearchSelect } from '@/components/ui/search-select';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import {
  actionApprovalsKey,
  approvalRequestErrors,
  approvalSentToast,
  askApprovalFor,
} from '@/features/approvals/action-approvals-api';
import { PendingApprovalNotice } from '@/features/approvals/pending-approval-notice';
import { platformErrorText } from '@/features/platform/reason-dialog';
import { salesConsultantKeys } from '@/features/sales-consultant/sales-consultant-cache';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import {
  flattenOptionPages,
  optionPagesQueryOptions,
  optionQueryOptions,
} from '@/lib/query/option-query';
import {
  createBooking,
  decideQuotationApproval,
  fetchBookingQuotationOptions,
  fetchBookingVariantOptions,
  fetchLeadBookableQuotations,
  fetchQuotationLeadOptions,
  quickBookLead,
  saveQuotation,
  transitionBooking,
  transitionQuotation,
  type BookingQuotationOption,
  type BookingRecord,
  type LeadBookableQuotation,
  type QuotationItem,
  type QuotationRecord,
} from './sales-document-api';
import { isSalesDocumentVersionConflict } from './sales-document-query';

const itemTypes = [
  'VEHICLE',
  'ACCESSORY',
  'INSURANCE',
  'SERVICE',
  'DISCOUNT',
  'EXCHANGE',
  'OTHER',
] as const;

const emptyItem = (): QuotationItem => ({
  item_type: 'VEHICLE',
  description: '',
  quantity: 1,
  unit_price: 0,
  adjustment: 0,
});

function currency(value: number) {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 2,
  }).format(value);
}

export function QuotationDialog({
  record,
  open,
  onOpenChange,
  onSaved,
}: {
  record?: QuotationRecord | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}) {
  const workspaceSession = useWorkspaceSession();
  const queryScope = workspaceQueryScope(workspaceSession);
  const [leadId, setLeadId] = useState(record?.lead_id ?? '');
  const [leadSearch, setLeadSearch] = useState('');
  const [items, setItems] = useState<QuotationItem[]>(
    record?.items.length ? record.items : [emptyItem()],
  );
  const requestId = useRef<string | null>(null);
  const debouncedLeadSearch = useDebouncedValue(leadSearch, 300);
  const options = useInfiniteQuery(
    optionPagesQueryOptions({
      queryKey: ['quotation-lead-options', ...queryScope, 'pages', debouncedLeadSearch],
      fetchRows: (offset, limit, signal) =>
        fetchQuotationLeadOptions(debouncedLeadSearch, signal, { offset, limit }),
      enabled: open && !record,
    }),
  );
  const leadRows = flattenOptionPages(options.data);
  const leadOptions = leadRows?.map((option) => ({
    value: option.lead_id,
    label: option.customer_name,
    description: [option.interested_model ?? 'Vehicle TBD', option.branch_name]
      .filter(Boolean)
      .join(' · '),
  }));
  const mutation = useMutation({
    mutationFn: saveQuotation,
    onSuccess: () => {
      requestId.current = null;
      onSaved();
      onOpenChange(false);
    },
  });
  const total = items.reduce(
    (sum, item) => sum + Number(item.quantity) * Number(item.unit_price) + Number(item.adjustment),
    0,
  );
  const updateItem = (index: number, patch: Partial<QuotationItem>) => {
    requestId.current = null;
    setItems((current) =>
      current.map((item, itemIndex) => (itemIndex === index ? { ...item, ...patch } : item)),
    );
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="xl">
        <DialogHeader>
          <DialogTitle>{record ? 'Edit quotation' : 'Create quotation'}</DialogTitle>
          <DialogDescription>
            Totals are recalculated on the server. Discounts above 10% require a distinct approver.
          </DialogDescription>
        </DialogHeader>
        <form
          className="mt-5 space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            requestId.current ??= globalThis.crypto.randomUUID();
            mutation.mutate({
              quotationId: record?.id ?? null,
              expectedVersion: record?.version ?? null,
              leadId,
              items,
              requestId: requestId.current,
            });
          }}
        >
          <div className="grid gap-2">
            <Label>Customer opportunity</Label>
            {record ? (
              <div className="rounded-md border bg-muted/30 px-3 py-2 text-sm">
                <p className="font-medium">{record.customer_name}</p>
                <p className="text-xs text-muted-foreground">
                  {record.interested_model ?? 'Vehicle not specified'} · {record.branch_name}
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                <SearchSelect
                  value={leadId}
                  search={leadSearch}
                  onSearchChange={setLeadSearch}
                  options={leadOptions}
                  isPending={options.isPending}
                  isFetching={options.isFetching}
                  hasMore={options.hasNextPage}
                  onLoadMore={() => void options.fetchNextPage()}
                  isLoadingMore={options.isFetchingNextPage}
                  isError={options.isError}
                  placeholder="Select opportunity"
                  searchPlaceholder="Search customer, phone, model or lead ID"
                  emptyMessage="No opportunity you can quote matches this search."
                  aria-label="Customer opportunity"
                  onValueChange={(value) => {
                    requestId.current = null;
                    setLeadId(value);
                  }}
                />
              </div>
            )}
          </div>
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <div>
                <Label>Line items</Label>
                <p className="text-xs text-muted-foreground">
                  Negative adjustments represent discounts.
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={items.length >= 50}
                onClick={() => {
                  requestId.current = null;
                  setItems((current) => [...current, emptyItem()]);
                }}
              >
                <Plus className="size-4" /> Add item
              </Button>
            </div>
            {items.map((item, index) => (
              <div key={index} className="grid gap-3 rounded-lg border p-3 md:grid-cols-12">
                <div className="md:col-span-3">
                  <Label className="text-xs">Type</Label>
                  <Select
                    value={item.item_type}
                    onValueChange={(value) =>
                      updateItem(index, {
                        item_type: value,
                        ...(value === 'DISCOUNT' ? { unit_price: 0, adjustment: -1 } : {}),
                      })
                    }
                  >
                    <SelectTrigger className="mt-1">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {itemTypes.map((type) => (
                        <SelectItem key={type} value={type}>
                          {type.replaceAll('_', ' ')}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="md:col-span-5">
                  <Label className="text-xs">Description</Label>
                  <Input
                    className="mt-1"
                    value={item.description}
                    maxLength={240}
                    required
                    onChange={(event) => updateItem(index, { description: event.target.value })}
                  />
                </div>
                <div className="md:col-span-2">
                  <Label className="text-xs">Quantity</Label>
                  <Input
                    className="mt-1"
                    type="number"
                    min="0.01"
                    max="1000"
                    step="0.01"
                    value={item.quantity}
                    required
                    onChange={(event) =>
                      updateItem(index, { quantity: Number(event.target.value) })
                    }
                  />
                </div>
                <div className="md:col-span-2">
                  <Label className="text-xs">Unit price</Label>
                  <Input
                    className="mt-1"
                    type="number"
                    min="0"
                    max="1000000000"
                    step="0.01"
                    disabled={item.item_type === 'DISCOUNT'}
                    value={item.unit_price}
                    required
                    onChange={(event) =>
                      updateItem(index, { unit_price: Number(event.target.value) })
                    }
                  />
                </div>
                <div className="md:col-span-3 md:col-start-9">
                  <Label className="text-xs">Adjustment</Label>
                  <Input
                    className="mt-1"
                    type="number"
                    min="-1000000000"
                    max="1000000000"
                    step="0.01"
                    value={item.adjustment}
                    required
                    onChange={(event) =>
                      updateItem(index, { adjustment: Number(event.target.value) })
                    }
                  />
                </div>
                <div className="flex items-end justify-end md:col-span-1">
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    disabled={items.length === 1}
                    aria-label="Remove item"
                    onClick={() => {
                      requestId.current = null;
                      setItems((current) => current.filter((_, itemIndex) => itemIndex !== index));
                    }}
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
          <div className="flex items-center justify-between rounded-lg bg-muted/40 px-4 py-3">
            <span className="text-sm text-muted-foreground">Calculated total</span>
            <span className="text-lg font-semibold">{currency(total)}</span>
          </div>
          {mutation.isError && (
            <Alert variant="destructive">
              <AlertDescription>
                {isSalesDocumentVersionConflict(mutation.error)
                  ? 'This quotation changed elsewhere. Close and reopen it before saving.'
                  : 'The quotation could not be saved. Check the line items, discount and opportunity.'}
              </AlertDescription>
            </Alert>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={mutation.isPending || !leadId || total < 0}>
              {mutation.isPending ? 'Saving…' : record ? 'Save new version' : 'Create quotation'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The quotation a new booking is taken from. `items` is set when the quotation
 * is being priced (or re-priced) in the same save; `quotationId` is null when
 * no quotation exists yet.
 */
export type PricedBookingSource = {
  leadId: string;
  quotationId: string | null;
  expectedVersion: number | null;
  items: QuotationItem[] | null;
  total: number;
  /** The old car on the quotation: paid by the Exchange desk's credit, not off the price. */
  exchange: number;
  label: string;
};

const quotationStatusLabel: Record<LeadBookableQuotation['status'], string> = {
  DRAFT: 'Draft',
  SENT: 'Sent',
  ACCEPTED: 'Accepted',
};

function bookingErrorMessage(error: unknown) {
  if (isSalesDocumentVersionConflict(error))
    return 'The quotation changed. Close and reopen this dialog.';
  switch ((error as { message?: string } | null)?.message) {
    case 'QUOTATION_APPROVAL_REQUIRED':
      return 'This discount needs manager approval. Save the quotation to request approval, then book it once approved.';
    case 'QUOTATION_ALREADY_BOOKED':
      return 'This quotation already has a booking.';
    case 'LEAD_IS_LOST':
      return 'This lead is marked Lost. Reopen it before quoting or booking.';
    case 'QUOTATION_NOT_BOOKABLE':
      return 'The booking amount cannot be more than the quotation total.';
    case 'BOOKING_VARIANT_INVALID':
      return 'That variant is no longer sold. Pick another variant.';
    case 'BOOKING_COLOR_TOO_LONG':
      return 'Keep the colour under 60 characters.';
    default:
      return 'The booking could not be created. Confirm the quotation is still open and unbooked.';
  }
}

/**
 * Creates a booking in one of three ways:
 * - no `leadId`/`priced`: from any accepted quotation in scope (search picker);
 * - `leadId`: from that lead's draft, sent or accepted quotation, which is sent
 *   and accepted in the same save;
 * - `priced`: from the quotation being priced on screen right now.
 * The last two go through `quick_book_lead`, so a lead can be booked straight
 * after contact without first walking the quotation through every status.
 */
export function BookingCreateDialog({
  open,
  onOpenChange,
  onSaved,
  leadId,
  priced,
  onPriceAndBook,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
  leadId?: string | null;
  priced?: PricedBookingSource | null;
  onPriceAndBook?: () => void;
}) {
  const workspaceSession = useWorkspaceSession();
  const queryScope = workspaceQueryScope(workspaceSession);
  const mode = priced ? 'priced' : leadId ? 'lead' : 'accepted';
  const [quotationId, setQuotationId] = useState('');
  const [quotationSearch, setQuotationSearch] = useState('');
  const [amount, setAmount] = useState(() =>
    priced ? String(Math.round(priced.total * 0.1 * 100) / 100) : '',
  );
  const [deliveryDate, setDeliveryDate] = useState('');
  const [financeRequired, setFinanceRequired] = useState(false);
  const [exchangeRequired, setExchangeRequired] = useState(false);
  // The car bought: Inventory matches free cars against variant (and colour, if set).
  const [variantId, setVariantId] = useState('');
  const [variantTouched, setVariantTouched] = useState(false);
  const [color, setColor] = useState('');
  const requestId = useRef<string | null>(null);
  const debouncedQuotationSearch = useDebouncedValue(quotationSearch, 300);
  const options = useQuery(
    optionQueryOptions({
      queryKey: [
        ...salesConsultantKeys.bookingQuotationOptions(queryScope),
        debouncedQuotationSearch,
      ],
      queryFn: ({ signal }) => fetchBookingQuotationOptions(debouncedQuotationSearch, signal),
      enabled: open && mode === 'accepted',
    }),
  );
  const leadQuotations = useQuery(
    optionQueryOptions({
      queryKey: [
        ...salesConsultantKeys.bookingQuotationOptions(queryScope),
        'lead',
        leadId ?? null,
      ],
      queryFn: ({ signal }) => fetchLeadBookableQuotations(leadId!, signal),
      enabled: open && mode === 'lead',
    }),
  );
  // Held rather than derived: submit reads `selected.version` for the optimistic
  // lock, so letting a later search drop the row turned Create booking into a
  // button that quietly did nothing.
  const [picked, setPicked] = useState<BookingQuotationOption | null>(null);
  const selected =
    options.data?.find((option) => option.quotation_id === quotationId) ??
    (picked?.quotation_id === quotationId ? picked : null);
  const leadSelected = leadQuotations.data?.find((option) => option.id === quotationId) ?? null;
  const sourceQuotationId =
    mode === 'priced' ? priced!.quotationId : quotationId ? quotationId : null;
  const variantOptions = useQuery(
    optionQueryOptions({
      queryKey: ['booking-variant-options', ...queryScope, sourceQuotationId],
      queryFn: ({ signal }) => fetchBookingVariantOptions(sourceQuotationId, signal),
      enabled: open,
    }),
  );
  // The quotation's own variant is filled in until the consultant picks another.
  const effectiveVariantId =
    variantTouched || variantId ? variantId : (variantOptions.data?.suggested_variant_id ?? '');
  const chosenVariant = variantOptions.data?.variants.find(
    (variant) => variant.id === effectiveVariantId,
  );
  const quotationOptions =
    mode === 'lead'
      ? leadQuotations.data?.map((option) => ({
          value: option.id,
          label: `${option.quotation_number} · ${quotationStatusLabel[option.status]}`,
          description: currency(option.total_amount),
        }))
      : options.data?.map((option) => ({
          value: option.quotation_id,
          label: `${option.quotation_number} · ${option.customer_name}`,
          description: [
            currency(option.total_amount),
            option.interested_model ?? 'Vehicle TBD',
            option.branch_name,
          ]
            .filter(Boolean)
            .join(' · '),
        }));
  const bookingTotal =
    mode === 'priced'
      ? priced!.total
      : mode === 'lead'
        ? leadSelected?.total_amount
        : selected?.total_amount;
  // An old car on the quotation always goes to the Exchange desk: nobody else can credit it.
  const oldCar =
    mode === 'priced'
      ? priced!.exchange
      : ((mode === 'lead' ? leadSelected?.exchange_value : selected?.exchange_value) ?? 0);
  const withExchange = exchangeRequired || oldCar > 0;
  const ready = mode === 'priced' || (mode === 'lead' ? leadSelected : selected);
  const leadHasNoQuotation =
    mode === 'lead' && leadQuotations.isSuccess && leadQuotations.data.length === 0;
  const mutation = useMutation({
    mutationFn: (input: {
      bookingAmount: number;
      financeRequired: boolean;
      exchangeRequired: boolean;
      expectedDeliveryDate: string | null;
      requestId: string;
      variantId: string | null;
      color: string | null;
    }) => {
      if (mode === 'priced')
        return quickBookLead({
          ...input,
          leadId: priced!.leadId,
          quotationId: priced!.quotationId,
          expectedQuotationVersion: priced!.expectedVersion,
          items: priced!.items,
        });
      if (mode === 'lead')
        return quickBookLead({
          ...input,
          leadId: leadId!,
          quotationId: leadSelected!.id,
          expectedQuotationVersion: leadSelected!.version,
          items: null,
        });
      return createBooking({
        ...input,
        quotationId: selected!.quotation_id,
        expectedQuotationVersion: selected!.version,
      });
    },
    onSuccess: () => {
      requestId.current = null;
      onSaved();
      onOpenChange(false);
    },
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Create booking</DialogTitle>
          <DialogDescription>
            {mode === 'accepted'
              ? 'A booking can only be created once from an accepted quotation.'
              : 'The quotation is marked accepted in the same save, as agreed with the customer.'}
          </DialogDescription>
        </DialogHeader>
        <form
          className="mt-5 space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!ready) return;
            requestId.current ??= globalThis.crypto.randomUUID();
            mutation.mutate({
              bookingAmount: Number(amount),
              financeRequired,
              exchangeRequired: withExchange,
              expectedDeliveryDate: deliveryDate || null,
              requestId: requestId.current,
              variantId: effectiveVariantId || null,
              color: color.trim() || null,
            });
          }}
        >
          {mode === 'priced' ? (
            <div className="rounded-md border bg-muted/30 px-3 py-2 text-sm">
              <p className="font-medium">{priced!.label}</p>
              <p className="text-xs text-muted-foreground">
                Quotation total {currency(priced!.total)}
              </p>
            </div>
          ) : (
            <div className="grid gap-2">
              <Label>{mode === 'lead' ? 'Quotation' : 'Accepted quotation'}</Label>
              <SearchSelect
                value={quotationId}
                search={quotationSearch}
                onSearchChange={setQuotationSearch}
                options={
                  mode === 'lead' && quotationSearch.trim()
                    ? quotationOptions?.filter((option) =>
                        option.label.toLowerCase().includes(quotationSearch.trim().toLowerCase()),
                      )
                    : quotationOptions
                }
                isPending={mode === 'lead' ? leadQuotations.isPending : options.isPending}
                isFetching={mode === 'lead' ? leadQuotations.isFetching : options.isFetching}
                isError={mode === 'lead' ? leadQuotations.isError : options.isError}
                placeholder="Select quotation"
                searchPlaceholder="Search quotation, customer or phone"
                emptyMessage={
                  mode === 'lead'
                    ? 'This lead has no open quotation.'
                    : 'No accepted quotation is available to book.'
                }
                aria-label={mode === 'lead' ? 'Quotation' : 'Accepted quotation'}
                onValueChange={(value) => {
                  requestId.current = null;
                  const option =
                    options.data?.find((candidate) => candidate.quotation_id === value) ?? null;
                  setPicked(option);
                  setQuotationId(value);
                  const total =
                    mode === 'lead'
                      ? leadQuotations.data?.find((candidate) => candidate.id === value)
                          ?.total_amount
                      : option?.total_amount;
                  setAmount(total ? String(Math.round(total * 0.1 * 100) / 100) : '');
                }}
              />
            </div>
          )}
          {leadHasNoQuotation && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-dashed px-3 py-3 text-sm">
              <span className="text-muted-foreground">
                No quotation yet. Price the vehicle and book in one step.
              </span>
              {onPriceAndBook && (
                <Button type="button" size="sm" onClick={onPriceAndBook}>
                  Price and book
                </Button>
              )}
            </div>
          )}
          {mode === 'accepted' && selected && (
            <div className="rounded-md border bg-muted/30 px-3 py-2 text-sm">
              <p className="font-medium">{selected.customer_name}</p>
              <p className="text-xs text-muted-foreground">
                {selected.interested_model ?? 'Vehicle TBD'} · {selected.branch_name} · Total{' '}
                {currency(selected.total_amount)}
              </p>
            </div>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-2">
              <Label htmlFor="booking-amount">Booking amount</Label>
              <Input
                id="booking-amount"
                type="number"
                min="0.01"
                max={bookingTotal}
                step="0.01"
                required
                value={amount}
                onChange={(event) => {
                  requestId.current = null;
                  setAmount(event.target.value);
                }}
              />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="delivery-date">Expected delivery</Label>
              <DatePickerInput
                id="delivery-date"
                min={performanceToday()}
                value={deliveryDate}
                onChange={(value) => {
                  requestId.current = null;
                  setDeliveryDate(value);
                }}
                placeholder="Select expected delivery date"
              />
            </div>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-2">
              <Label htmlFor="booking-variant">Variant booked</Label>
              <Select
                value={effectiveVariantId}
                onValueChange={(value) => {
                  requestId.current = null;
                  setVariantTouched(true);
                  setVariantId(value);
                }}
              >
                <SelectTrigger id="booking-variant" aria-label="Variant booked">
                  <SelectValue
                    placeholder={variantOptions.isPending ? 'Loading variants…' : 'Select variant'}
                  />
                </SelectTrigger>
                <SelectContent>
                  {variantOptions.data?.variants.map((variant) => (
                    <SelectItem key={variant.id} value={variant.id}>
                      {variant.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {variantOptions.data?.suggested_variant_id &&
              effectiveVariantId === variantOptions.data.suggested_variant_id ? (
                <p className="text-xs text-muted-foreground">Taken from the quotation.</p>
              ) : null}
            </div>
            <div className="grid gap-2">
              <Label htmlFor="booking-color">Colour</Label>
              <Input
                id="booking-color"
                maxLength={60}
                value={color}
                placeholder="Any colour"
                onChange={(event) => {
                  requestId.current = null;
                  setColor(event.target.value);
                }}
              />
              {chosenVariant?.colors.length ? (
                <div className="flex flex-wrap gap-1">
                  {chosenVariant.colors.map((option) => (
                    <Button
                      key={option}
                      type="button"
                      size="sm"
                      variant={color === option ? 'default' : 'outline'}
                      className="h-7 px-2 text-xs"
                      onClick={() => {
                        requestId.current = null;
                        setColor(option);
                      }}
                    >
                      {option}
                    </Button>
                  ))}
                </div>
              ) : chosenVariant ? (
                <p className="text-xs text-muted-foreground">
                  No car of this variant in stock here; Inventory will order or transfer one.
                </p>
              ) : null}
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant={financeRequired ? 'default' : 'outline'}
              onClick={() => {
                requestId.current = null;
                setFinanceRequired((value) => !value);
              }}
            >
              Finance {financeRequired ? 'required' : 'not required'}
            </Button>
            <Button
              type="button"
              variant={withExchange ? 'default' : 'outline'}
              disabled={oldCar > 0}
              onClick={() => {
                requestId.current = null;
                setExchangeRequired((value) => !value);
              }}
            >
              Exchange {withExchange ? 'required' : 'not required'}
            </Button>
          </div>
          {oldCar > 0 && bookingTotal ? (
            <p className="text-xs text-muted-foreground">
              Old car {currency(oldCar)}: the Exchange desk takes it in and credits it. The customer
              pays {currency(Math.max(0, bookingTotal - oldCar))}.
            </p>
          ) : null}
          {mutation.isError && (
            <Alert variant="destructive">
              <AlertDescription>{bookingErrorMessage(mutation.error)}</AlertDescription>
            </Alert>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={mutation.isPending || !ready || Number(amount) <= 0 || !effectiveVariantId}
            >
              {mutation.isPending ? 'Creating…' : 'Create booking'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

type QuotationAction =
  'SENT' | 'ACCEPTED' | 'REJECTED' | 'EXPIRED' | 'APPROVED' | 'APPROVAL_REJECTED';
type BookingAction =
  'AWAITING_ALLOCATION' | 'ALLOCATED' | 'READY_FOR_DELIVERY' | 'DELIVERED' | 'CANCELLED';

const transitionLabel: Record<QuotationAction | BookingAction, string> = {
  SENT: 'Mark as sent',
  ACCEPTED: 'Mark as accepted',
  REJECTED: 'Mark as rejected',
  EXPIRED: 'Expire quotation',
  APPROVED: 'Approve discount',
  APPROVAL_REJECTED: 'Reject discount',
  AWAITING_ALLOCATION: 'Mark as waiting for a car',
  ALLOCATED: 'Mark as allocated',
  READY_FOR_DELIVERY: 'Mark as ready for delivery',
  DELIVERED: 'Mark as delivered',
  CANCELLED: 'Cancel booking',
};

export function SalesDocumentActionDialog({
  record,
  action,
  open,
  onOpenChange,
  onSaved,
}: {
  record: QuotationRecord | BookingRecord;
  action: QuotationAction | BookingAction;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}) {
  const [reason, setReason] = useState('');
  const [deliveryDate, setDeliveryDate] = useState(
    'booking_number' in record ? (record.expected_delivery_date ?? '') : '',
  );
  const requestId = useRef<string | null>(null);
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: async () => {
      requestId.current ??= globalThis.crypto.randomUUID();
      if ('quotation_number' in record && !('booking_number' in record)) {
        if (action === 'APPROVED' || action === 'APPROVAL_REJECTED')
          return decideQuotationApproval({
            quotationId: record.id,
            expectedVersion: record.version,
            decision: action === 'APPROVED' ? 'APPROVED' : 'REJECTED',
            comment: reason,
            requestId: requestId.current,
          });
        return transitionQuotation({
          quotationId: record.id,
          expectedVersion: record.version,
          status: action,
          reason,
          requestId: requestId.current,
        });
      }
      try {
        return await transitionBooking({
          bookingId: record.id,
          expectedVersion: record.version,
          status: action,
          reason,
          expectedDeliveryDate: deliveryDate || null,
          requestId: requestId.current,
        });
      } catch (error) {
        const sentTo = await askApprovalFor(error, {
          type: 'BOOKING_CANCELLATION',
          id: record.id,
          change: { reason: reason.trim() },
        });
        toast.add(approvalSentToast(sentTo));
        void queryClient.invalidateQueries({ queryKey: actionApprovalsKey });
        return null;
      }
    },
    onSuccess: () => {
      requestId.current = null;
      onSaved();
      onOpenChange(false);
    },
  });
  const needsReason =
    action === 'REJECTED' ||
    action === 'EXPIRED' ||
    action === 'APPROVAL_REJECTED' ||
    action === 'CANCELLED';
  const label = transitionLabel[action];
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{label}</DialogTitle>
          <DialogDescription>The change is saved on the customer’s timeline.</DialogDescription>
        </DialogHeader>
        <form
          className="mt-5 space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            mutation.mutate();
          }}
        >
          {'booking_number' in record && action === 'CANCELLED' ? (
            <PendingApprovalNotice resourceType="booking" recordId={record.id} />
          ) : null}
          {'booking_number' in record && action !== 'CANCELLED' && (
            <div className="grid gap-2">
              <Label htmlFor="transition-delivery-date">Expected delivery</Label>
              <DatePickerInput
                id="transition-delivery-date"
                min={performanceToday()}
                value={deliveryDate}
                onChange={(value) => {
                  requestId.current = null;
                  setDeliveryDate(value);
                }}
                placeholder="Select expected delivery date"
              />
            </div>
          )}
          <div className="grid gap-2">
            <Label htmlFor="transition-reason">Reason {needsReason ? '' : '(optional)'}</Label>
            <Textarea
              id="transition-reason"
              required={needsReason}
              maxLength={500}
              rows={3}
              value={reason}
              onChange={(event) => {
                requestId.current = null;
                setReason(event.target.value);
              }}
            />
          </div>
          {mutation.isError && (
            <Alert variant="destructive">
              <AlertDescription>
                {isSalesDocumentVersionConflict(mutation.error)
                  ? 'This record changed elsewhere. Close and reopen the action.'
                  : platformErrorText(
                      mutation.error,
                      {
                        ...approvalRequestErrors,
                        DISCOUNT_ABOVE_YOUR_LIMIT:
                          'This discount is above your limit. A higher role has to approve it.',
                      },
                      'The transition was rejected. Check the current state, approval or stock allocation.',
                    )}
              </AlertDescription>
            </Alert>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={mutation.isPending || (needsReason && !reason.trim())}>
              {mutation.isPending ? 'Saving…' : 'Confirm'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export type { BookingAction, QuotationAction };
