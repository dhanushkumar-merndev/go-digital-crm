'use client';

import { useInfiniteQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { Input } from '@/components/ui/input';
import { SearchSelect } from '@/components/ui/search-select';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import { flattenOptionPages, optionPagesQueryOptions } from '@/lib/query/option-query';
import { fetchQuotationLeadOptions } from '@/features/sales/sales-document-api';
import { requestExchangeValuation, transmissions } from './exchange-api';
import { numberOrNull, useExchangeAction } from './exchange-shared';

const fuels = ['Petrol', 'Diesel', 'CNG', 'Electric', 'Hybrid', 'LPG'];
const ownerships = ['1st owner', '2nd owner', '3rd owner', '4th owner or more'];
const thisYear = new Date().getFullYear();

/**
 * Sales asks the Exchange desk to value a customer's old car (owner decision 2026-12-16): from the
 * lead, before booking, or from a booking. The desk inspects and prices it; the offer comes back
 * here and on the quotation.
 */
export function ExchangeRequestDialog({
  leadId,
  bookingId,
  customerLabel,
  onClose,
  onDone,
}: {
  /** Fixed lead (My Leads, Customer 360). Without it and without a booking, the person picks one. */
  leadId?: string | null;
  bookingId?: string | null;
  customerLabel?: string | null;
  onClose: () => void;
  onDone?: (caseId: string) => void;
}) {
  const session = useWorkspaceSession();
  const scope = workspaceQueryScope(session);
  const [pickedLead, setPickedLead] = useState(leadId ?? '');
  const [search, setSearch] = useState('');
  const debounced = useDebouncedValue(search, 300);
  const choosing = !leadId && !bookingId;
  const leads = useInfiniteQuery(
    optionPagesQueryOptions({
      queryKey: ['quotation-lead-options', ...scope, 'pages', debounced],
      fetchRows: (offset, limit, signal) =>
        fetchQuotationLeadOptions(debounced, signal, { offset, limit }),
      enabled: choosing,
    }),
  );
  const leadRows = flattenOptionPages(leads.data) ?? [];
  const [car, setCar] = useState({
    registration: '',
    brand: '',
    model: '',
    variant: '',
    model_year: '',
    fuel_type: '',
    transmission: '',
    odometer_km: '',
    ownership: '',
    colour: '',
  });
  const [expected, setExpected] = useState('');
  const [note, setNote] = useState('');
  const requestId = useRef(crypto.randomUUID());
  const save = useExchangeAction(
    requestExchangeValuation,
    'Valuation asked: the Exchange desk is told',
    (result) => {
      onDone?.(result.id);
      onClose();
    },
  );
  const year = numberOrNull(car.model_year);
  const km = numberOrNull(car.odometer_km);
  const ready =
    (choosing ? Boolean(pickedLead) : true) &&
    car.registration.trim().length >= 4 &&
    car.brand.trim().length >= 2 &&
    car.model.trim().length >= 1 &&
    year !== null &&
    year >= 1980 &&
    year <= thisYear + 1 &&
    km !== null &&
    km >= 0;
  const set = (key: keyof typeof car) => (value: string) =>
    setCar((current) => ({ ...current, [key]: value }));

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Ask for a valuation"
      description={
        customerLabel
          ? `${customerLabel}: the Exchange desk inspects the old car and makes an offer.`
          : 'The Exchange desk inspects the old car and makes an offer. You see the offer here and on the quotation.'
      }
      size="lg"
      submitLabel="Ask for valuation"
      pending={save.isPending}
      submitDisabled={!ready}
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({
          leadId: choosing ? pickedLead : (leadId ?? null),
          bookingId: bookingId ?? null,
          vehicleId: null,
          vehicle: {
            registration: car.registration.trim(),
            brand: car.brand.trim(),
            model: car.model.trim(),
            variant: car.variant.trim() || undefined,
            model_year: year,
            fuel_type: car.fuel_type || undefined,
            transmission: car.transmission || undefined,
            odometer_km: km,
            ownership: car.ownership || undefined,
            colour: car.colour.trim() || undefined,
          },
          expectedValue: numberOrNull(expected),
          note: note.trim() || null,
          requestId: requestId.current,
        });
      }}
    >
      {choosing ? (
        <FormDialogSection title="Customer" columns={1}>
          <FormDialogField label="Enquiry" required>
            <SearchSelect
              value={pickedLead}
              search={search}
              onSearchChange={setSearch}
              options={leadRows.map((item) => ({
                value: item.lead_id,
                label: item.customer_name,
                description: [item.phone ?? 'No phone', item.interested_model]
                  .filter(Boolean)
                  .join(' · '),
              }))}
              isPending={leads.isPending}
              isFetching={leads.isFetching}
              hasMore={leads.hasNextPage}
              onLoadMore={() => void leads.fetchNextPage()}
              isLoadingMore={leads.isFetchingNextPage}
              isError={leads.isError}
              placeholder="Select the customer's enquiry"
              searchPlaceholder="Search customer name, phone or lead ID"
              emptyMessage="No open enquiry of yours matches this search."
              aria-label="Enquiry"
              onValueChange={setPickedLead}
            />
          </FormDialogField>
        </FormDialogSection>
      ) : null}
      <FormDialogSection title="Old car" columns={2}>
        <FormDialogField label="Registration" required>
          <Input
            value={car.registration}
            maxLength={24}
            placeholder="KA 01 AB 1234"
            onChange={(event) => set('registration')(event.target.value.toUpperCase())}
          />
        </FormDialogField>
        <FormDialogField label="Make" required>
          <Input
            value={car.brand}
            maxLength={80}
            placeholder="e.g. Hyundai"
            onChange={(event) => set('brand')(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Model" required>
          <Input
            value={car.model}
            maxLength={80}
            placeholder="e.g. i20"
            onChange={(event) => set('model')(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Variant" optional>
          <Input
            value={car.variant}
            maxLength={120}
            onChange={(event) => set('variant')(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Year" required>
          <Input
            inputMode="numeric"
            value={car.model_year}
            placeholder={String(thisYear - 5)}
            onChange={(event) => set('model_year')(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Kilometres" required>
          <Input
            inputMode="numeric"
            value={car.odometer_km}
            onChange={(event) => set('odometer_km')(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Fuel" optional>
          <Select value={car.fuel_type} onValueChange={set('fuel_type')}>
            <SelectTrigger className="w-full [&>span]:truncate" aria-label="Fuel">
              <SelectValue placeholder="Pick" />
            </SelectTrigger>
            <SelectContent>
              {fuels.map((value) => (
                <SelectItem key={value} value={value}>
                  {value}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="Transmission" optional>
          <Select value={car.transmission} onValueChange={set('transmission')}>
            <SelectTrigger className="w-full [&>span]:truncate" aria-label="Transmission">
              <SelectValue placeholder="Pick" />
            </SelectTrigger>
            <SelectContent>
              {transmissions.map((value) => (
                <SelectItem key={value} value={value}>
                  {value === 'MANUAL' || value === 'AUTOMATIC'
                    ? value[0] + value.slice(1).toLowerCase()
                    : value}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="Owners" optional>
          <Select value={car.ownership} onValueChange={set('ownership')}>
            <SelectTrigger className="w-full [&>span]:truncate" aria-label="Owners">
              <SelectValue placeholder="Pick" />
            </SelectTrigger>
            <SelectContent>
              {ownerships.map((value) => (
                <SelectItem key={value} value={value}>
                  {value}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
      </FormDialogSection>
      <FormDialogSection title="Customer's expectation" columns={2}>
        <FormDialogField label="Expected price (₹)" optional>
          <Input
            inputMode="numeric"
            value={expected}
            onChange={(event) => setExpected(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Colour" optional>
          <Input
            value={car.colour}
            maxLength={60}
            onChange={(event) => set('colour')(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Note for the Exchange desk" optional className="sm:col-span-2">
          <Textarea
            value={note}
            maxLength={2000}
            placeholder="e.g. Car is at the customer's office in Whitefield; available after 5 pm"
            onChange={(event) => setNote(event.target.value)}
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}
