'use client';

import { useMutation, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import {
  ArrowLeft,
  Box,
  CarFront,
  CheckCircle2,
  IndianRupee,
  PackagePlus,
  Save,
  ShieldCheck,
  Tags,
  Wrench,
} from 'lucide-react';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import {
  hasWorkspacePermission,
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { useSalesConsultantCache } from '@/features/sales-consultant/sales-consultant-cache';
import { BookingCreateDialog } from './sales-document-dialogs';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { DatePickerInput } from '@/components/ui/date-picker-input';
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
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import {
  flattenOptionPages,
  optionPagesQueryOptions,
  optionQueryOptions,
} from '@/lib/query/option-query';
import {
  fetchQuotationLeadOptions,
  fetchQuotationRules,
  fetchQuotationVariantPricing,
  fetchQuotationVehicleOptions,
  saveQuotation,
  type QuotationItem,
  type QuotationLeadOption,
  type QuotationRecord,
} from './sales-document-api';
import { fetchLeadExchangeValue } from '@/features/exchange/exchange-api';
import {
  AccessoryPickerDialog,
  pickedAccessoriesTotal,
  type PickedAccessory,
} from '@/features/accessories/accessory-picker';
import { isSalesDocumentVersionConflict } from './sales-document-query';

type PriceKey =
  | 'vehicle'
  | 'insurance'
  | 'registration'
  | 'accessories'
  | 'warranty'
  | 'service'
  | 'exchange'
  | 'corporate'
  | 'dealer'
  | 'additional';
type PriceState = Record<PriceKey, string>;

const priceRows: Array<{
  key: PriceKey;
  label: string;
  icon: typeof CarFront;
  adjustment?: boolean;
}> = [
  { key: 'vehicle', label: 'Ex-showroom Price', icon: CarFront },
  { key: 'insurance', label: 'Insurance', icon: ShieldCheck },
  { key: 'registration', label: 'Registration Charges', icon: IndianRupee },
  { key: 'accessories', label: 'Other accessories', icon: Box },
  { key: 'warranty', label: 'Extended Warranty', icon: ShieldCheck },
  { key: 'service', label: 'Service Package', icon: Wrench },
  { key: 'exchange', label: 'Exchange Value', icon: Tags, adjustment: true },
  { key: 'corporate', label: 'Corporate Offer', icon: Tags, adjustment: true },
  { key: 'dealer', label: 'Dealer Discount', icon: Tags, adjustment: true },
  { key: 'additional', label: 'Additional Discount', icon: Tags, adjustment: true },
];

const emptyPrices = (): PriceState => ({
  vehicle: '',
  insurance: '',
  registration: '',
  accessories: '',
  warranty: '',
  service: '',
  exchange: '',
  corporate: '',
  dealer: '',
  additional: '',
});
const asAmount = (value: string) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
};
const money = (value: number) =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(value);

function initialPricing(record?: QuotationRecord | null): PriceState {
  const values = emptyPrices();
  if (!record) return values;
  for (const item of record.items) {
    const description = item.description.toLowerCase();
    const amount = String(Math.abs(item.adjustment || item.quantity * item.unit_price));
    if (item.item_type === 'VEHICLE') values.vehicle = String(item.unit_price);
    else if (item.item_type === 'INSURANCE') values.insurance = String(item.unit_price);
    else if (item.item_type === 'ACCESSORY' && !item.accessory_id && !item.accessory_pack_id)
      values.accessories = String(
        asAmount(values.accessories) + item.quantity * item.unit_price || '',
      );
    else if (item.item_type === 'SERVICE' && description.includes('warranty'))
      values.warranty = String(item.unit_price);
    else if (item.item_type === 'SERVICE') values.service = String(item.unit_price);
    else if (item.item_type === 'OTHER' && description.includes('registration'))
      values.registration = String(item.unit_price);
    else if (
      item.item_type === 'EXCHANGE' ||
      (item.item_type === 'DISCOUNT' && description === 'exchange value')
    )
      values.exchange = amount;
    else if (item.item_type === 'DISCOUNT' && description.includes('corporate'))
      values.corporate = amount;
    else if (item.item_type === 'DISCOUNT' && description.includes('dealer'))
      values.dealer = amount;
    else if (item.item_type === 'DISCOUNT') values.additional = amount;
  }
  return values;
}

/** Accessories picked from the catalogue or a pack; plain amounts stay in Other accessories. */
function initialAccessories(record?: QuotationRecord | null): PickedAccessory[] {
  return (record?.items ?? []).flatMap((item) => {
    if (item.item_type !== 'ACCESSORY') return [];
    const id = item.accessory_pack_id ?? item.accessory_id;
    if (!id) return [];
    return [
      {
        kind: item.accessory_pack_id ? ('pack' as const) : ('item' as const),
        id,
        name: item.description,
        quantity: item.quantity,
        unitPrice: item.unit_price,
        free: Boolean(item.free_offer),
      },
    ];
  });
}

function initialVehicle(record?: QuotationRecord | null) {
  const description = record?.items.find((item) => item.item_type === 'VEHICLE')?.description ?? '';
  const parts = description.split(' · ').map((part) => part.trim());
  return { model: parts[0] ?? '', variant: parts[1] ?? '', colour: parts[2] ?? '' };
}

function initialValidity(record?: QuotationRecord | null) {
  const saved = record?.items
    .find((item) => item.item_type === 'OTHER' && item.description.startsWith('Validity: '))
    ?.description.slice(10);
  if (saved) return saved;
  const date = new Date();
  date.setDate(date.getDate() + 30);
  return date.toISOString().slice(0, 10);
}

export function QuotationCreateView({
  record,
  initialLeadId,
  onBack,
  onSaved,
}: {
  record?: QuotationRecord | null;
  initialLeadId?: string | null;
  onBack: () => void;
  onSaved: () => void;
}) {
  const workspaceSession = useWorkspaceSession();
  const queryScope = workspaceQueryScope(workspaceSession);
  const vehicle = initialVehicle(record);
  const [search, setSearch] = useState(initialLeadId ?? '');
  const [leadId, setLeadId] = useState(record?.lead_id ?? initialLeadId ?? '');
  const [isBrowsingLeads, setIsBrowsingLeads] = useState(() => !initialLeadId);
  const [model, setModel] = useState(vehicle.model || record?.interested_model || '');
  const [variant, setVariant] = useState(vehicle.variant);
  const [colour, setColour] = useState(vehicle.colour);
  const [validUntil, setValidUntil] = useState(() => initialValidity(record));
  const [enteredPrices, setPrices] = useState<PriceState>(() => initialPricing(record));
  const [exchangeEdited, setExchangeEdited] = useState(false);
  const [pickedAccessories, setPickedAccessories] = useState<PickedAccessory[]>(() =>
    initialAccessories(record),
  );
  const [accessoryPickerOpen, setAccessoryPickerOpen] = useState(false);
  const pickedAccessoryTotal = pickedAccessoriesTotal(pickedAccessories);
  const requestId = useRef<string | null>(null);
  const debounced = useDebouncedValue(search, 300);
  const leads = useInfiniteQuery(
    optionPagesQueryOptions({
      queryKey: ['quotation-lead-options', ...queryScope, 'pages', debounced],
      fetchRows: (offset, limit, signal) =>
        fetchQuotationLeadOptions(debounced, signal, { offset, limit }),
      enabled: !record && isBrowsingLeads,
    }),
  );
  const leadsRows = flattenOptionPages(leads.data);
  // The chosen customer decides the branch, and the branch decides which
  // vehicles can be quoted. Deriving it from the current search page meant a
  // second search emptied the vehicle list under a customer already chosen.
  const [pickedLead, setPickedLead] = useState<QuotationLeadOption | null>(null);
  const seededLead = useQuery(
    optionQueryOptions({
      queryKey: ['quotation-lead-options', ...queryScope, 'seed', initialLeadId],
      queryFn: ({ signal }) => fetchQuotationLeadOptions(initialLeadId ?? '', signal),
      enabled: Boolean(!record && initialLeadId),
    }),
  );
  const seededMatch = initialLeadId
    ? (seededLead.data?.find((item) => item.lead_id === initialLeadId) ?? null)
    : null;
  const selected =
    leadsRows?.find((item) => item.lead_id === leadId) ??
    (pickedLead?.lead_id === leadId ? pickedLead : undefined) ??
    (leadId === initialLeadId ? (seededMatch ?? undefined) : undefined);
  const branchId = selected?.branch_id ?? record?.branch_id ?? '';
  const vehicleOptions = useQuery(
    optionQueryOptions({
      queryKey: ['quotation-vehicle-options', ...queryScope, branchId],
      // The URL-seeded lead establishes `branchId` just after mount. Let this
      // small branch option request settle rather than cancelling it during
      // that hand-off and leaving the model picker empty.
      queryFn: () => fetchQuotationVehicleOptions(branchId),
      enabled: Boolean(branchId),
    }),
  );
  // Price-list defaults for the chosen variant. Only when creating: editing an
  // existing quotation must never silently restate its saved figures as today's
  // list price, which is what makes a re-sent quote disagree with the first one.
  const pricing = useQuery(
    optionQueryOptions({
      queryKey: ['quotation-variant-pricing', ...queryScope, branchId, model, variant],
      queryFn: ({ signal }) => fetchQuotationVariantPricing(branchId, model, variant, signal),
      enabled: Boolean(!record && branchId && model && variant),
    }),
  );
  // Applied once per model/variant pair, so switching variant refills but
  // editing a filled-in figure is not undone by the next refetch. Only unset
  // columns are written, so a tenant with no price list keeps manual entry.
  const appliedPricingKey = useRef('');
  useEffect(() => {
    if (record) return;
    const key = `${branchId}|${model}|${variant}`;
    if (!pricing.data || appliedPricingKey.current === key) return;
    appliedPricingKey.current = key;
    const defaults = pricing.data;
    setPrices((current) => ({
      ...current,
      vehicle:
        defaults.ex_showroom_price != null ? String(defaults.ex_showroom_price) : current.vehicle,
      insurance:
        defaults.insurance_amount != null ? String(defaults.insurance_amount) : current.insurance,
      registration:
        defaults.registration_amount != null
          ? String(defaults.registration_amount)
          : current.registration,
    }));
  }, [record, branchId, model, variant, pricing.data]);

  // The old car's value from the Exchange desk (owner decision 2026-12-16): the agreed price
  // once the customer accepted, else the current offer. It fills an empty Exchange Value until the
  // consultant types in it, so a figure they typed is never replaced.
  const exchangeLeadId = record?.lead_id ?? leadId;
  const exchangeValue = useQuery(
    optionQueryOptions({
      queryKey: ['lead-exchange-value', ...queryScope, exchangeLeadId],
      queryFn: ({ signal }) => fetchLeadExchangeValue(exchangeLeadId, signal),
      enabled: Boolean(exchangeLeadId),
    }),
  );
  const exchangePrefill =
    !record && exchangeValue.data?.value != null ? String(exchangeValue.data.value) : '';
  const prices: PriceState = useMemo(
    () =>
      exchangeEdited || enteredPrices.exchange.trim() || !exchangePrefill
        ? enteredPrices
        : { ...enteredPrices, exchange: exchangePrefill },
    [enteredPrices, exchangeEdited, exchangePrefill],
  );

  // The dealership's own discount limit for this person; 10% is only the default until it loads.
  const rules = useQuery(
    optionQueryOptions({
      queryKey: ['quotation-rules', ...queryScope, branchId],
      queryFn: ({ signal }) => fetchQuotationRules(branchId, signal),
      enabled: Boolean(branchId),
    }),
  );

  const mutation = useMutation({ mutationFn: saveQuotation, onSuccess: onSaved });
  const salesConsultantCache = useSalesConsultantCache();
  // Book now prices, sends, accepts and books in one save for a customer who
  // agrees on the spot, with or without a test drive first.
  const canBook =
    hasWorkspacePermission(workspaceSession, 'booking.manage') &&
    hasWorkspacePermission(workspaceSession, 'quotation.manage') &&
    (!record || record.status === 'DRAFT');
  const [bookingOpen, setBookingOpen] = useState(false);

  const additions =
    asAmount(prices.insurance) +
    asAmount(prices.registration) +
    asAmount(prices.accessories) +
    pickedAccessoryTotal +
    asAmount(prices.warranty) +
    asAmount(prices.service);
  // The old car is a payment the Exchange desk credits when it takes the car in, so it never lowers
  // the price or counts as a discount. Without that desk nobody checks it, and it does both.
  const exchangeDesk = rules.data?.exchange_desk ?? true;
  const oldCar = exchangeDesk ? asAmount(prices.exchange) : 0;
  const discounts =
    (exchangeDesk ? 0 : asAmount(prices.exchange)) +
    asAmount(prices.corporate) +
    asAmount(prices.dealer) +
    asAmount(prices.additional);
  const gross = asAmount(prices.vehicle) + additions;
  const total = Math.max(0, gross - discounts);
  const discountLimit = Math.min(
    rules.data?.limit_by_role
      ? (rules.data.limit_amount ?? Infinity)
      : (gross * (rules.data?.limit_percent ?? 10)) / 100,
    rules.data?.owner_over ?? Infinity,
  );
  const requiresApproval = gross > 0 && discounts > discountLimit;
  const valid = Boolean(
    leadId &&
    model.trim() &&
    validUntil &&
    asAmount(prices.vehicle) > 0 &&
    discounts + oldCar <= gross,
  );

  const items = useMemo<QuotationItem[]>(() => {
    const result: QuotationItem[] = [
      {
        item_type: 'VEHICLE',
        description: [model, variant, colour]
          .map((value) => value.trim())
          .filter(Boolean)
          .join(' · '),
        quantity: 1,
        unit_price: asAmount(prices.vehicle),
        adjustment: 0,
      },
    ];
    const additionsToSave: Array<[PriceKey, string, QuotationItem['item_type']]> = [
      ['insurance', 'Insurance', 'INSURANCE'],
      ['registration', 'Registration Charges', 'OTHER'],
      ['accessories', 'Accessories', 'ACCESSORY'],
      ['warranty', 'Extended Warranty', 'SERVICE'],
      ['service', 'Service Package', 'SERVICE'],
    ];
    for (const [key, description, itemType] of additionsToSave) {
      const amount = asAmount(prices[key]);
      if (amount > 0)
        result.push({
          item_type: itemType,
          description,
          quantity: 1,
          unit_price: amount,
          adjustment: 0,
        });
    }
    for (const line of pickedAccessories)
      result.push({
        item_type: 'ACCESSORY',
        description: line.name,
        quantity: line.quantity,
        unit_price: line.unitPrice,
        adjustment: 0,
        ...(line.kind === 'pack' ? { accessory_pack_id: line.id } : { accessory_id: line.id }),
      });
    const adjustmentsToSave: Array<[PriceKey, string, QuotationItem['item_type']]> = [
      ['exchange', 'Exchange Value', 'EXCHANGE'],
      ['corporate', 'Corporate Offer', 'DISCOUNT'],
      ['dealer', 'Dealer Discount', 'DISCOUNT'],
      ['additional', 'Additional Discount', 'DISCOUNT'],
    ];
    for (const [key, description, itemType] of adjustmentsToSave) {
      const amount = asAmount(prices[key]);
      if (amount > 0)
        result.push({
          item_type: itemType,
          description,
          quantity: 1,
          unit_price: 0,
          adjustment: -amount,
        });
    }
    result.push({
      item_type: 'OTHER',
      description: `Validity: ${validUntil}`,
      quantity: 1,
      unit_price: 0,
      adjustment: 0,
    });
    return result;
  }, [colour, model, pickedAccessories, prices, validUntil, variant]);

  const submit = () => {
    if (!valid) return;
    requestId.current ??= crypto.randomUUID();
    mutation.mutate({
      quotationId: record?.id ?? null,
      expectedVersion: record?.version ?? null,
      leadId,
      items,
      requestId: requestId.current,
    });
  };
  const chooseLead = (value: string) => {
    setLeadId(value);
    const lead = leadsRows?.find((item) => item.lead_id === value) ?? null;
    setPickedLead(lead);
    if (lead?.interested_model) setModel(lead.interested_model);
    setVariant('');
    setColour('');
    requestId.current = null;
  };

  // A row-level Create quotation action carries its lead id in the URL. Once
  // its one scoped option arrives, apply the same defaults as a manual choice.
  // Done as a render-phase adjustment rather than an effect so the default is
  // applied in the same commit the option lands in, with no flash of an empty
  // model field and no cascading render.
  const urlLeadModel = !record && initialLeadId ? (selected?.interested_model ?? '') : '';
  const [appliedUrlLeadModel, setAppliedUrlLeadModel] = useState('');
  if (urlLeadModel && urlLeadModel !== appliedUrlLeadModel) {
    setAppliedUrlLeadModel(urlLeadModel);
    if (!model) setModel(urlLeadModel);
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <button className="mb-2 flex items-center gap-1 text-sm text-primary" onClick={onBack}>
            <ArrowLeft className="size-4" /> Quotations
          </button>
          <h1 className="text-2xl font-bold tracking-tight text-heading">
            {record ? 'Revise Quotation' : 'Create Quotation'}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Create a professional quotation for your customer.
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={onBack}>
            Cancel
          </Button>
          <Button
            variant={canBook && !requiresApproval ? 'outline' : 'default'}
            disabled={!valid || mutation.isPending}
            onClick={submit}
          >
            <Save className="size-4" />
            {mutation.isPending ? 'Saving…' : requiresApproval ? 'Request Approval' : 'Save Draft'}
          </Button>
          {canBook && !requiresApproval && (
            <Button disabled={!valid || mutation.isPending} onClick={() => setBookingOpen(true)}>
              <CheckCircle2 className="size-4" /> Book now
            </Button>
          )}
        </div>
      </div>
      {bookingOpen && (
        <BookingCreateDialog
          open
          onOpenChange={setBookingOpen}
          priced={{
            leadId,
            quotationId: record?.id ?? null,
            expectedVersion: record?.version ?? null,
            items,
            total,
            exchange: oldCar,
            label: [
              selected?.customer_name ?? record?.customer_name,
              [model, variant].filter(Boolean).join(' '),
            ]
              .filter(Boolean)
              .join(' · '),
          }}
          onSaved={() => {
            salesConsultantCache.invalidate('lead.updated', { leadId });
            onSaved();
          }}
        />
      )}
      {mutation.isError && (
        <Alert variant="destructive">
          <AlertDescription>
            {isSalesDocumentVersionConflict(mutation.error)
              ? 'This quotation changed elsewhere. Return to the list and reopen it.'
              : (mutation.error as { message?: string } | null)?.message === 'LEAD_IS_LOST'
                ? 'This lead is marked Lost. Reopen it before creating a quotation.'
                : 'The quotation could not be saved. Check the customer and pricing values.'}
          </AlertDescription>
        </Alert>
      )}

      <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,2fr)_380px]">
        <Card className="shadow-none">
          <CardHeader>
            <CardTitle className="text-base">Vehicle & Pricing Details</CardTitle>
          </CardHeader>
          <CardContent className="space-y-5">
            <div className="grid gap-4 lg:grid-cols-2">
              <div className="space-y-2">
                <Label>
                  Customer <span className="text-destructive">*</span>
                </Label>
                {record ? (
                  <div className="flex h-10 items-center rounded-md border px-3 text-sm">
                    {record.customer_name} · {record.phone ?? 'No phone'}
                  </div>
                ) : (
                  <>
                    <SearchSelect
                      value={leadId}
                      search={search}
                      onSearchChange={(value) => {
                        setIsBrowsingLeads(true);
                        setSearch(value);
                      }}
                      options={[
                        ...(selected &&
                        !leadsRows?.some((item) => item.lead_id === selected.lead_id)
                          ? [selected]
                          : []),
                        ...(leadsRows ?? []),
                      ].map((item) => ({
                        value: item.lead_id,
                        label: item.customer_name,
                        description: [item.phone ?? 'No phone', item.interested_model]
                          .filter(Boolean)
                          .join(' · '),
                      }))}
                      isPending={isBrowsingLeads && leads.isPending}
                      isFetching={isBrowsingLeads && leads.isFetching}
                      hasMore={leads.hasNextPage}
                      onLoadMore={() => void leads.fetchNextPage()}
                      isLoadingMore={leads.isFetchingNextPage}
                      isError={isBrowsingLeads && leads.isError}
                      placeholder="Select customer opportunity"
                      searchPlaceholder="Search customer name, phone or lead ID"
                      emptyMessage="No opportunity you can quote matches this search."
                      aria-label="Customer opportunity"
                      onValueChange={chooseLead}
                    />
                  </>
                )}
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <VehicleSelect
                  label="Model"
                  value={model}
                  options={vehicleOptions.data?.models ?? []}
                  awaitingCustomer={!branchId}
                  loading={Boolean(branchId) && vehicleOptions.isPending}
                  onChange={setModel}
                  required
                />
                <VehicleSelect
                  label="Variant"
                  value={variant}
                  options={vehicleOptions.data?.variants ?? []}
                  awaitingCustomer={!branchId}
                  loading={Boolean(branchId) && vehicleOptions.isPending}
                  onChange={setVariant}
                />
                <VehicleSelect
                  label="Colour"
                  value={colour}
                  options={vehicleOptions.data?.colors ?? []}
                  awaitingCustomer={!branchId}
                  loading={Boolean(branchId) && vehicleOptions.isPending}
                  onChange={setColour}
                />
                <div className="space-y-2">
                  <Label>Branch</Label>
                  <div className="flex h-10 items-center truncate rounded-md border bg-muted/30 px-3 text-sm">
                    {selected?.branch_name ?? record?.branch_name ?? 'Select customer first'}
                  </div>
                </div>
              </div>
            </div>

            <div className="divide-y rounded-lg border">
              {priceRows.map((row) => {
                const Icon = row.icon;
                return (
                  <Fragment key={row.key}>
                    {row.key === 'accessories' ? (
                      <div className="grid items-center gap-3 px-4 py-3 sm:grid-cols-[minmax(0,1fr)_260px]">
                        <div className="flex items-center gap-3">
                          <span className="grid size-8 place-items-center rounded-full bg-blue-50 text-blue-600">
                            <PackagePlus className="size-4" />
                          </span>
                          <div className="min-w-0">
                            <Label>Accessories</Label>
                            <p className="truncate text-[11px] text-muted-foreground">
                              {pickedAccessories.length
                                ? pickedAccessories
                                    .map(
                                      (line) =>
                                        (line.quantity > 1
                                          ? `${line.name} ×${line.quantity}`
                                          : line.name) + (line.free ? ' (free)' : ''),
                                    )
                                    .join(', ')
                                : 'A pack for the model or single items; fitted by the Accessories desk'}
                            </p>
                          </div>
                        </div>
                        <div className="flex items-center justify-end gap-2">
                          <span className="text-sm font-medium tabular-nums">
                            {money(pickedAccessoryTotal)}
                          </span>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={!model.trim() || !branchId}
                            onClick={() => setAccessoryPickerOpen(true)}
                          >
                            {pickedAccessories.length ? 'Change' : 'Choose'}
                          </Button>
                        </div>
                      </div>
                    ) : null}
                    <div className="grid items-center gap-3 px-4 py-3 sm:grid-cols-[minmax(0,1fr)_260px]">
                      <div className="flex items-center gap-3">
                        <span
                          className={`grid size-8 place-items-center rounded-full ${row.adjustment ? 'bg-rose-50 text-rose-600' : 'bg-blue-50 text-blue-600'}`}
                        >
                          <Icon className="size-4" />
                        </span>
                        <Label htmlFor={`quotation-${row.key}`}>
                          {row.label}
                          {row.key === 'vehicle' && <span className="text-destructive"> *</span>}
                        </Label>
                      </div>
                      <div className="relative">
                        <span
                          className={`absolute left-3 top-1/2 -translate-y-1/2 text-sm ${row.adjustment ? 'text-rose-600' : 'text-muted-foreground'}`}
                        >
                          {row.adjustment ? '- ₹' : '₹'}
                        </span>
                        <Input
                          id={`quotation-${row.key}`}
                          className={`pl-10 text-right font-medium ${row.adjustment ? 'text-rose-600' : ''}`}
                          type="number"
                          min="0"
                          max="1000000000"
                          step="1"
                          value={prices[row.key]}
                          placeholder="0"
                          onChange={(event) => {
                            requestId.current = null;
                            if (row.key === 'exchange') setExchangeEdited(true);
                            setPrices((current) => ({ ...current, [row.key]: event.target.value }));
                          }}
                        />
                        {row.key === 'exchange' && exchangeValue.data ? (
                          <p className="mt-1 text-right text-[11px] text-muted-foreground">
                            {exchangeValue.data.agreed ? 'Agreed' : 'Offered'} by the Exchange desk:{' '}
                            {money(exchangeValue.data.value ?? 0)}
                            {exchangeValue.data.agreed || !exchangeValue.data.offer_valid_until
                              ? ''
                              : `, valid till ${new Date(
                                  `${exchangeValue.data.offer_valid_until}T00:00:00`,
                                ).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })}`}
                          </p>
                        ) : null}
                      </div>
                    </div>
                  </Fragment>
                );
              })}
            </div>
            {accessoryPickerOpen ? (
              <AccessoryPickerDialog
                open
                onOpenChange={setAccessoryPickerOpen}
                model={model}
                branchId={branchId}
                value={pickedAccessories}
                onChange={(lines) => {
                  requestId.current = null;
                  setPickedAccessories(lines);
                }}
              />
            ) : null}
            <div className="max-w-sm space-y-2">
              <Label htmlFor="quotation-validity">
                Quotation Validity <span className="text-destructive">*</span>
              </Label>
              <DatePickerInput
                id="quotation-validity"
                min={new Date().toISOString().slice(0, 10)}
                value={validUntil}
                clearable={false}
                onChange={setValidUntil}
                placeholder="Select validity date"
              />
            </div>
          </CardContent>
        </Card>

        <div className="sticky top-20">
          <Card className="shadow-none">
            <CardHeader>
              <CardTitle className="text-base">Price Summary</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4 text-sm">
              <SummaryRow label="Vehicle Price" value={asAmount(prices.vehicle)} />
              <SummaryRow label="Add-ons" value={additions} />
              <SummaryRow label="Discounts" value={-discounts} negative />
              <div className="border-t pt-4">
                <div className="flex justify-between text-base text-blue-700">
                  <strong>Final On-Road Price</strong>
                  <strong>{money(total)}</strong>
                </div>
              </div>
              {oldCar > 0 && (
                <div className="space-y-2">
                  <SummaryRow label="Old car (exchange)" value={-oldCar} negative />
                  <div className="flex justify-between">
                    <strong>Customer pays</strong>
                    <strong>{money(Math.max(0, total - oldCar))}</strong>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    The old car is credited to the booking when the Exchange desk takes it in.
                  </p>
                </div>
              )}
              {requiresApproval && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800">
                  The discount is above your limit of {money(discountLimit)}. Saving sends this
                  quotation for approval.
                </div>
              )}
              {discounts > 0 && (
                <div className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-700">
                  <CheckCircle2 className="size-4" /> Customer saves {money(discounts)}
                </div>
              )}
              <Button className="w-full" disabled={!valid || mutation.isPending} onClick={submit}>
                <Save className="size-4" />
                {mutation.isPending
                  ? 'Saving…'
                  : requiresApproval
                    ? 'Request Approval'
                    : 'Save Draft'}
              </Button>
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}

function VehicleSelect({
  label,
  value,
  options,
  onChange,
  required,
  awaitingCustomer,
  loading,
}: {
  label: string;
  value: string;
  options: string[];
  onChange: (value: string) => void;
  required?: boolean;
  awaitingCustomer?: boolean;
  loading?: boolean;
}) {
  const values = value && !options.includes(value) ? [value, ...options] : options;
  return (
    <div className="space-y-2">
      <Label>
        {label}
        {required && <span className="text-destructive"> *</span>}
      </Label>
      {awaitingCustomer && !value ? (
        <div className="flex h-10 items-center truncate rounded-md border bg-muted/30 px-3 text-sm text-muted-foreground">
          Select customer first
        </div>
      ) : loading ? (
        <div
          role="status"
          aria-label={`Loading ${label.toLowerCase()} options`}
          className="flex h-10 items-center rounded-md border bg-muted/30 px-3 text-sm text-muted-foreground"
        >
          Loading {label.toLowerCase()} options…
        </div>
      ) : options.length ? (
        <Select value={value} onValueChange={onChange}>
          <SelectTrigger>
            <SelectValue placeholder={`Select ${label.toLowerCase()}`} />
          </SelectTrigger>
          <SelectContent>
            {values.map((option) => (
              <SelectItem key={option} value={option}>
                {option}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : (
        <Input
          value={value}
          maxLength={120}
          placeholder={`Enter ${label.toLowerCase()}`}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </div>
  );
}

function SummaryRow({
  label,
  value,
  negative,
}: {
  label: string;
  value: number;
  negative?: boolean;
}) {
  return (
    <div className={`flex justify-between ${negative && value ? 'text-rose-600' : ''}`}>
      <span>{label}</span>
      <strong>{negative && value ? `- ${money(Math.abs(value))}` : money(Math.abs(value))}</strong>
    </div>
  );
}
